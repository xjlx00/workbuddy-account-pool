import { randomUUID, createHash } from 'node:crypto';
import { PoolError } from './scheduler.mjs';
import { UsageObserver, failureDetail, BENCHING_KINDS } from './usage.mjs';
import { constrainPayload, requestFingerprint } from './protection.mjs';
import { workerPolicyHeaders } from './worker-policy.mjs';

const path = '/v1/chat/completions';
const messages = {
  callable: '验证通过，当前可以调用。',
  account: '上游明确拒绝此账号，可能已被封禁或限制，请到官方页面确认。',
  auth: '登录已失效，请重新登录后再验证。',
  quota: '账号额度不足，请补充额度后再验证。',
  rate_limit: '上游临时限流，稍后再验证，不能据此判断封号。',
  channel: '上游通道拒绝请求，不能据此判断封号。',
  forbidden: '上游拒绝访问，未明确说明封号原因。',
  model: '此模型不可用，不能据此判断封号。',
  request: '验证请求被拒绝，可能是模型参数不兼容，不能据此判断封号。',
  upstream: '上游服务异常，暂时无法判断账号状态。',
  stream: '回复不完整，暂时无法判断账号状态。',
  timeout: '验证超时，暂时无法判断账号状态。',
  cancelled: '验证已取消。',
  transport: '连接异常，暂时无法判断账号状态。',
};

export class AccountVerifier {
  constructor(service) { this.service = service; this.pending = new Map(); this.results = new Map(); this.batch = null; }
  allowed(account) { return account.uid && !['duplicate', 'credential_storage'].includes(account.attention) && !this.service.identityOwner(account.id, account); }
  verify(id, externalSignal) {
    if (this.pending.has(id)) return this.pending.get(id);
    const service = this.service; service.pruneLogins();
    const account = service.account(id);
    if (!this.allowed(account)) throw new PoolError('LOGIN_REQUIRED', '请先在有效账号条目中完成登录', 409, 0);
    if (service.loginStates.has(id) || service.loginBusy.has(id) || service.scheduler.state(id).inFlight) throw new PoolError('ACCOUNT_BUSY', '请等待此账号的调用或登录结束后再验证', 409, 0);
    // Install the lock before any asynchronous work, including catalog and worker startup.
    const pending = Promise.resolve().then(() => this.run(account, externalSignal)).finally(() => { this.pending.delete(id); service.scheduler.wake(); });
    this.pending.set(id, pending); service.scheduler.wake(); return pending;
  }
  verifyAll(signal) {
    if (this.batch) return this.batch;
    const accounts = this.service.store.state.accounts.filter((a) => this.allowed(a));
    const pending = (async () => {
      const results = [];
      // One account at a time keeps this manual check small and makes partial failures visible.
      for (const account of accounts) {
        if (signal?.aborted) break;
        try { results.push({ accountId: account.id, ...(await this.verify(account.id, signal)) }); }
        catch (error) {
          const verification = { state: 'not_tested', at: new Date().toISOString(), message: error instanceof PoolError ? error.message : '验证未完成，请稍后再试。', code: error.code || 'INTERNAL_ERROR' };
          if (this.service.store.state.accounts.some((a) => a.id === account.id)) this.results.set(account.id, verification);
          results.push({ accountId: account.id, ok: false, verification });
        }
      }
      return { ok: true, results, summary: { total: results.length, callable: results.filter((r) => r.verification.state === 'callable').length, restricted: results.filter((r) => r.verification.state === 'account').length, other: results.filter((r) => !['callable', 'account'].includes(r.verification.state)).length } };
    })().finally(() => { this.batch = null; });
    this.batch = pending; return pending;
  }
  async run(account, externalSignal) {
    const service = this.service, store = service.store, guard = service.protection;
    const started = Date.now(), requestId = randomUUID();
    const signal = AbortSignal.any([AbortSignal.timeout(Math.min(30000, store.state.settings.requestTimeoutMs)), ...(externalSignal ? [externalSignal] : [])]);
    let lease, reservation, operation, response, fingerprint, sent = false;
    const caller = createHash('sha256').update('admin-account-verification').digest('hex');
    const record = { requestId, accountId: account.id, purpose: 'account_verification', callerId: caller, path, model: '', ok: false, status: 0, usageMissing: true, upstreamAttempts: 0 };
    let result;
    try {
      await service.verifyIdentity(account, signal);
      const list = await service.workers.json(account, '/v1/models?all=1', { signal });
      if (signal.aborted) throw signal.reason;
      const catalog = { at: Date.now(), models: (list.data || []).filter((m) => !m.supplemented), error: '' };
      if (list.poolCatalogVerified !== true || !catalog.models.length) throw new PoolError('CATALOG_UNAVAILABLE', '模型目录未就绪，未发起模型验证，请刷新模型或重新登录。', 409, 0);
      service.catalogs.set(account.id, catalog);
      const settings = store.state.settings;
      const lightModels = catalog.models.filter((m) => m.can_disable_thinking === true || m.can_disable_thinking !== false && (m.supports_reasoning === false || m.capabilities?.reasoning === false));
      const model = lightModels.find((m) => m.id === settings.fastModel) || lightModels.find((m) => /flash|fast|mini|haiku/i.test(m.id)) || lightModels[0] || catalog.models.find((m) => m.id === settings.fastModel) || catalog.models.find((m) => m.id === settings.defaultModel) || catalog.models[0];
      record.model = model.id;
      const payload = { model: model.id, messages: [{ role: 'user', content: '只回复 OK' }], stream: false, max_tokens: Math.min(8, settings.maxOutputTokens), ...(model.can_disable_thinking === true ? { reasoning_effort: 'none' } : {}) };
      const estimate = constrainPayload(payload, settings);
      // Account scope keeps a refusal on one account from quarantining the whole batch's fixed prompt.
      fingerprint = requestFingerprint(path, payload, { headers: { 'x-pool-task': 'account-verification:' + account.id } });
      Object.assign(record, { requestHash: fingerprint, reservedTokens: estimate.reservedTokens, reservedCredits: estimate.reservedCredits });
      guard.checkRejection(fingerprint); guard.assertCircuit([account], model.id);
      operation = guard.beginOperation(caller, requestId, fingerprint, requestId);
      reservation = guard.admit(caller, estimate);
      if (!guard.accountAvailable(account, estimate)) throw new PoolError('DAILY_BUDGET_EXCEEDED', '此账号今日预算已用完，未发起验证。', 429, 0);
      // Manual checks can inspect paused/previously rejected accounts without enabling normal traffic.
      lease = await service.scheduler.acquire(() => [account], model.id, signal, { diagnostic: true });
      reservation.attach(account);
      const worker = await service.workers.ensure(account);
      await service.scheduler.dispatch(account.id, model.id, signal, { diagnostic: true });
      guard.checkRejection(fingerprint); guard.assertCircuit([account], model.id);
      guard.operationSent(operation, account.id); sent = true; record.upstreamAttempts = null;
      response = await fetch(worker.url + path, { method: 'POST', headers: { authorization: 'Bearer ' + worker.token, 'content-type': 'application/json', ...workerPolicyHeaders(service.store.state.settings) }, body: JSON.stringify(estimate.payload), signal });
      record.status = response.status;
      record.upstreamAttempts = Number(response.headers.get('x-pool-upstream-attempts')) || 0;
      const fromUpstream = response.headers.has('x-pool-upstream-status');
      record.upstreamStatus = Number(response.headers.get('x-pool-upstream-status')) || response.status;
      if (!fromUpstream && record.upstreamAttempts === 0 && response.status >= 400 && response.status < 500) { sent = false; record.notDispatched = true; }
      const raw = await response.text();
      let value; try { value = JSON.parse(raw); } catch { value = {}; }
      const observer = new UsageObserver(false); observer.chunk(Buffer.from(raw)); Object.assign(record, observer.finish());
      const choice = value.choices?.[0];
      record.ok = response.ok && !observer.error && Boolean(choice?.message && ['stop', 'length'].includes(choice.finish_reason));
      if (record.ok) { service.scheduler.success(account.id); result = { state: 'callable', message: messages.callable }; }
      else {
        const outcome = failureDetail(record.upstreamStatus, value, fromUpstream);
        const code = response.headers.get('x-pool-upstream-code');
        if (code) {
          const coded = failureDetail(record.upstreamStatus, { error: { code } }, fromUpstream); outcome.upstreamCode = String(code).slice(0, 80);
          if (['rate_limit', 'channel', 'account', 'quota', 'auth'].includes(coded.kind)) Object.assign(outcome, { kind: coded.kind, ...(coded.retryable === false ? { retryable: false } : {}) });
        }
        if (response.headers.get('x-pool-retryable') === 'false') outcome.retryable = false;
        Object.assign(record, outcome, { failureKind: outcome.kind });
        if (BENCHING_KINDS.has(outcome.kind)) { try { store.patchAccount(account.id, { attention: outcome.kind }); } catch {} }
        const hint = response.headers.get('x-pool-retry-after-ms');
        service.scheduler.report(account.id, { status: record.upstreamStatus, kind: outcome.kind, model: model.id, ...(hint === null ? {} : { retryAfterMs: Math.max(1000, Number(hint) || 0) }) });
        guard.report(account, model.id, fingerprint, outcome);
        result = { state: outcome.kind, message: messages[outcome.kind] || messages.request };
      }
    } catch (error) {
      const state = signal.aborted ? externalSignal?.aborted ? 'cancelled' : 'timeout' : error instanceof PoolError ? 'not_tested' : 'transport';
      record.status ||= signal.aborted ? 504 : error.status || 502;
      record.cancelled = state === 'cancelled';
      record.failureKind ||= state; record.localCode = signal.aborted ? externalSignal?.aborted ? 'CLIENT_ABORTED' : 'REQUEST_TIMEOUT' : error.code || 'CONNECTION_ERROR';
      result = { state, message: error.code === 'WORKER_ERROR' ? '无法读取账号身份或模型目录，请刷新模型或重新登录。' : error instanceof PoolError ? error.message : messages[state], code: record.localCode };
    } finally {
      await response?.body?.cancel().catch(() => {});
      lease?.release();
      try { reservation?.finish(record, sent); } catch { /* Further calls stop on protection.error. */ }
      try { guard.finishOperation(operation, record); } catch { /* Unsettled calls remain recorded. */ }
      service.record({ ...record, ms: Date.now() - started });
    }
    const verification = { ...result, at: new Date().toISOString(), model: record.model, ms: Date.now() - started, upstreamAttempts: record.upstreamAttempts, ...(record.upstreamStatus ? { upstreamStatus: record.upstreamStatus } : {}), ...(record.upstreamCode ? { upstreamCode: record.upstreamCode } : {}) };
    this.results.set(account.id, verification);
    if (sent) service.quotaCache.delete(account.id);
    return { ok: record.ok, verification };
  }
}
