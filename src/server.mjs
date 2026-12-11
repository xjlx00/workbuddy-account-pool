import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { once } from 'node:events';
import { PoolError } from './scheduler.mjs';
import { validateSettings } from './store.mjs';
import { requestedModel } from './service.mjs';
import { UsageObserver, failureDetail, BENCHING_KINDS } from './usage.mjs';
import { requestIdentity, requestTask, requestFingerprint, constrainPayload } from './protection.mjs';
import { workerPolicyHeaders } from './worker-policy.mjs';
import { sessionAffinity } from './affinity.mjs';

const publicDir = new URL('../public/', import.meta.url);
const routes = new Set(['/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/web_search']);
function equal(a, b) { const x = Buffer.from(a || ''); const y = Buffer.from(b || ''); return x.length === y.length && timingSafeEqual(x, y); }
function json(res, status, value, headers = {}) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(value)); }
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
// The worker hop uses node:http, not fetch: undici's fixed 300 s headers/body timeouts would cut long
// answers (the worker sends headers for a non-streaming answer only once it is complete) whatever
// requestTimeoutMs says. The caller's signal enforces the deadline instead.
function postToWorker(url, headers, payload, signal) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(payload) }, signal }, (res) => {
      res.on('error', () => {}); // readers get errors through iteration; an unread body must not crash the process
      const header = (name) => { const value = res.headers[name]; return Array.isArray(value) ? value.join(', ') : value ?? null; };
      resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, header, body: res,
        async text() { const chunks = []; for await (const chunk of res) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); } });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
async function body(req, maxBodyMb = 8, uploadTimeoutMs = 30000) {
  const chunks = []; let size = 0;
  const timer = setTimeout(() => req.destroy(new PoolError('UPLOAD_TIMEOUT', '请求上传超时', 408, 0)), uploadTimeoutMs);
  try {
    for await (const chunk of req) { size += chunk.length; if (size > maxBodyMb * 1024 * 1024) throw new PoolError('BODY_TOO_LARGE', `请求体不能超过 ${maxBodyMb} MiB；可在后台修改请求体大小上限`, 413); chunks.push(chunk); }
  } finally { clearTimeout(timer); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new PoolError('INVALID_JSON', '请求内容不是有效 JSON', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PoolError('INVALID_BODY', '请求必须是 JSON 对象', 400);
  return value;
}
function errorResponse(res, error) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const status = error.status || 500;
  // Retry-After only where retrying later can help: a busy pool (429) or no account available right now (503).
  const retry = error.retryAfter && (status === 429 || status === 503) ? { 'retry-after': String(error.retryAfter) } : error.retryAfter === 0 ? { 'x-pool-retryable': 'false' } : {};
  json(res, status, { error: { type: status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error', code: error.code || 'INTERNAL_ERROR', message: error instanceof PoolError || status < 500 ? error.message : '请求处理失败，请查看账号状态', ...(error.retryAfter === 0 ? { retryable: false } : {}), ...(error.operation ? { operation: error.operation } : {}) } }, retry);
}
const UNASSIGNED_KINDS = { POOL_QUEUE_FULL: 'queue_full', POOL_WAIT_TIMEOUT: 'queue_timeout', NO_ELIGIBLE_ACCOUNT: 'no_account', MODEL_NOT_FOUND: 'model_not_found', MODEL_DENIED: 'model', USER_BUSY: 'user_limit', USER_RATE_LIMIT: 'user_limit', DAILY_BUDGET_EXCEEDED: 'budget', TASK_STEP_LIMIT: 'task_limit', CIRCUIT_OPEN: 'circuit', REQUEST_QUARANTINED: 'quarantine', DUPLICATE_OPERATION: 'duplicate', IDEMPOTENCY_CONFLICT: 'duplicate' };
// Ledger row for a request that failed before any account was assigned (accountId null keeps it out of per-account stats).
function unassigned(requestId, model, path, status, failureKind, ms, cancelled = false) {
  return { requestId, accountId: null, model, path, ok: false, status, usageMissing: true, upstreamAttempts: 0, failureKind, cancelled, ...(ms === null ? {} : { ms }) };
}
export function createPoolServer(service, { apiOnly = false } = {}) {
  const store = service.store;
  const active = new Map();
  let readingBodies = 0;
  // A failed pool.json write must not replace the upstream's answer; the scheduler's block still applies,
  // and the failed write shows on the dashboard as a save error.
  const persistAttention = (id, kind) => { try { store.patchAccount(id, { attention: kind }); } catch {} };
  const server = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const controller = new AbortController(); let finishRequest;
    active.set(controller, new Promise((resolve) => { finishRequest = resolve; }));
    let audit;
    req.on('aborted', () => controller.abort());
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const host = req.headers.host || '';
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new PoolError('INVALID_HOST', '只接受本机访问', 403);
      if (req.headers.origin && req.headers.origin !== `http://${host}`) throw new PoolError('INVALID_ORIGIN', '不允许跨站请求', 403);
      const url = new URL(req.url, `http://${host}`);
      const management = url.pathname.startsWith('/api/') || ['/', '/app.js', '/style.css', '/policy-fields.js'].includes(url.pathname);
      if (management && (apiOnly || ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'].some((name) => req.headers[name]))) throw new PoolError('MANAGEMENT_LOCAL_ONLY', '此入口不提供管理页面和管理接口', 403, 0);
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, service: 'workbuddy-account-pool', version: '0.2.0', pid: process.pid });
      if (req.method === 'GET' && ['/', '/app.js', '/style.css', '/policy-fields.js'].includes(url.pathname)) {
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const types = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'policy-fields.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8' };
        res.writeHead(200, { 'content-type': types[name], 'cache-control': 'no-store' }); return res.end(readFileSync(new URL(name, publicDir)));
      }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.headers['x-api-key'] || '');
      const admin = equal(token, store.keys.adminToken);
      if (url.pathname.startsWith('/api/')) {
        if (!admin) throw new PoolError('ADMIN_REQUIRED', '请输入管理令牌', 401);
        if (url.pathname === '/api/status' && req.method === 'GET') return json(res, 200, service.snapshot());
        if (url.pathname === '/api/connection' && req.method === 'GET') return json(res, 200, { baseUrl: service.apiBaseUrl || `http://${host}/v1`, apiKey: store.keys.apiToken });
        if (url.pathname === '/api/protection/resume' && req.method === 'POST') { const input = await body(req); if (typeof input.key !== 'string') throw new PoolError('INVALID_CIRCUIT', '请选择暂停记录', 400, 0); service.protection.resume(input.key); service.scheduler.wake(); return json(res, 200, { ok: true }); }
        if (url.pathname === '/api/settings' && req.method === 'PUT') {
          const input = await body(req);
          let settings;
          try { settings = validateSettings(input, store.state.settings); }
          catch (error) { throw new PoolError('INVALID_SETTINGS', error.message, 400); }
          store.save({ ...store.state, settings }); service.scheduler.wake();
          return json(res, 200, { ok: true, settings });
        }
        if (url.pathname === '/api/accounts' && req.method === 'POST') {
          const input = await body(req);
          return json(res, 201, { ok: true, account: store.addAccount(input.name, input.region, input) });
        }
        if (url.pathname === '/api/checkin/all' && req.method === 'POST') return json(res, 200, await service.checkinAll());
        if (url.pathname === '/api/verify/all' && req.method === 'POST') return json(res, 200, await service.verifier.verifyAll(controller.signal));
        const match = url.pathname.match(/^\/api\/accounts\/([0-9a-f-]{36})(?:\/(login|refresh|quota|checkin|verify))?$/);
        if (match) {
          const [, id, action] = match; const account = service.account(id);
          if (!action && req.method === 'PATCH') return json(res, 200, { ok: true, account: service.updateAccount(id, await body(req)) });
          if (!action && req.method === 'DELETE') return json(res, 200, await service.deleteAccount(id));
          if (action === 'login') {
            if (req.method === 'POST') return json(res, 200, await service.startLogin(id));
            if (req.method === 'GET') return json(res, 200, await service.pollLogin(id));
            if (req.method === 'DELETE') return json(res, 200, await service.cancelLogin(id));
          }
          if (action === 'refresh' && req.method === 'POST') return json(res, 200, { ok: true, ...(await service.refreshCatalog(account)) });
          if (action === 'quota' && req.method === 'GET') return json(res, 200, { ok: true, quota: await service.quota(account) });
          if (action === 'checkin' && ['GET', 'POST'].includes(req.method)) return json(res, 200, await service.checkin(id, req.method === 'POST'));
          if (action === 'verify' && req.method === 'POST') return json(res, 200, await service.verifier.verify(id, controller.signal));
        }
        throw new PoolError('NOT_FOUND', '接口不存在', 404);
      }
      if (!equal(token, store.keys.apiToken) && !(admin && !apiOnly)) throw new PoolError('API_KEY_REQUIRED', 'API Key 无效', 401);
      if (req.method === 'GET' && url.pathname === '/v1/models') return json(res, 200, await service.models());
      const counting = url.pathname === '/v1/messages/count_tokens';
      if (req.method !== 'POST' || (!routes.has(url.pathname) && !counting)) throw new PoolError('NOT_FOUND', '第一版支持聊天、搜索和模型列表；图片视频尚未接入', 404);
      audit = { requestId: randomUUID(), started: Date.now(), path: url.pathname, model: '', counting, recorded: false };
      if (readingBodies >= Math.min(32, store.state.settings.maxTotalConcurrent * 2)) throw new PoolError('POOL_QUEUE_FULL', '正在上传的请求过多，请稍后再试', 429);
      let payload; readingBodies++;
      try { payload = await body(req, store.state.settings.maxBodyMb, store.state.settings.uploadTimeoutMs); } finally { readingBodies--; }
      if (payload.model != null && typeof payload.model !== 'string') throw new PoolError('INVALID_MODEL', 'model 必须是字符串', 400);
      if (url.pathname === '/v1/responses' && payload.previous_response_id) throw new PoolError('STATELESS_INPUT_REQUIRED', '请发送完整 input 历史；暂不支持 previous_response_id', 400);
      const nativeSearch = url.pathname === '/v1/messages' && Array.isArray(payload.tools) && payload.tools.some((t) => t && (t.type === 'web_search_20250305' || (t.type === 'web_search' && t.name === 'web_search')));
      const requested = nativeSearch || url.pathname === '/v1/web_search' ? '' : requestedModel(payload);
      if (requested && !/^[\x20-\x7e]{1,200}$/.test(requested)) throw new PoolError('INVALID_MODEL', '模型名称无效', 400);
      const requestId = audit.requestId; const started = audit.started; audit.model = requested;
      const caller = requestIdentity(req, payload, store.state.settings);
      audit.callerId = caller;
      const task = requestTask(req, payload);
      const estimate = constrainPayload(payload, store.state.settings, nativeSearch || url.pathname === '/v1/web_search');
      const fingerprint = requestFingerprint(url.pathname, payload, req);
      audit.requestHash = fingerprint;
      const guard = service.protection;
      guard.checkRejection(fingerprint);
      const operation = counting ? null : guard.beginOperation(caller, req.headers['idempotency-key'], fingerprint, requestId);
      const timer = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), store.state.settings.requestTimeoutMs);
      const admissionLimit = store.state.settings.queueLimit + Math.min(store.state.settings.maxTotalConcurrent, store.state.settings.maxConcurrent * Math.max(1, service.eligible().length));
      if ((service.admitted || 0) >= admissionLimit) {
        clearTimeout(timer);
        guard.finishOperation(operation);
        if (!counting) { service.record({ ...unassigned(requestId, nativeSearch ? 'web-search' : requested, url.pathname, 429, 'queue_full', 0), callerId: caller, requestHash: fingerprint, localCode: 'POOL_QUEUE_FULL' }); audit.recorded = true; }
        throw new PoolError('POOL_QUEUE_FULL', '账号池繁忙，等待队列已满', 429);
      }
      service.admitted = (service.admitted || 0) + 1;
      let lease; let record; let upstream; let reservation; let sent = false; let model = nativeSearch ? 'web-search' : '';
      try {
        if (!counting) reservation = guard.admit(caller, estimate, task);
        // Resolve once the catalogs are loaded, so an id that an account lists is never mistaken for a client alias.
        if (!model) model = await abortable(service.route(url.pathname, payload), controller.signal);
        const baseCandidates = await abortable(service.candidates(model, payload), controller.signal);
        guard.assertCircuit(baseCandidates(), model);
        if (!counting && baseCandidates().length && !baseCandidates().some((a) => guard.accountAvailable(a, estimate))) throw new PoolError('DAILY_BUDGET_EXCEEDED', '可用账号的今日预算已用完', 429, 3600);
        const candidates = () => baseCandidates().filter((a) => guard.checkCircuit(a, model) && (counting || guard.accountAvailable(a, estimate)));
        if (controller.signal.aborted) throw new PoolError('REQUEST_TIMEOUT', '请求已取消或超时', 504);
        // Say why nothing can serve the model now instead of queueing a request no account will take.
        if (!candidates().length) throw service.unroutable(model);
        if (counting) {
          const account = candidates()[0];
          if (!account) throw service.unroutable(model);
          return json(res, 200, await service.workers.json(account, url.pathname, { method: 'POST', body: { ...payload, model }, signal: controller.signal }));
        }
        // Search has no prompt cache to keep, so it stays on plain rotation.
        const session = model === 'web-search' ? null : sessionAffinity(req, payload, url.pathname, caller, model);
        lease = await service.scheduler.acquire(candidates, model, controller.signal, { affinity: session?.key });
        reservation.attach(lease.account);
        const attemptedAccounts = new Set();
        for (let attempt = 1; ; attempt++) {
          attemptedAccounts.add(lease.account.id);
          record = { requestId, accountId: lease.account.id, callerId: caller, taskId: task, requestHash: fingerprint, reservedTokens: estimate.reservedTokens, reservedCredits: estimate.reservedCredits, model, path: url.pathname, ok: false, status: 0, usageMissing: true, upstreamAttempts: null };
          if (lease.affinity) Object.assign(record, { affinity: lease.affinity, sessionKey: session.key.slice(0, 12), sessionSource: session.source });
          record.attempt = attempt;
          const worker = await abortable(service.workers.ensure(lease.account), controller.signal);
          if (controller.signal.aborted) throw new PoolError('REQUEST_TIMEOUT', '请求已取消或超时', 504);
          const headers = { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json', ...workerPolicyHeaders(store.state.settings) };
          for (const key of ['anthropic-version', 'anthropic-beta', 'x-conversation-id', 'idempotency-key']) if (req.headers[key]) headers[key] = req.headers[key];
          const outgoing = { ...estimate.payload };
          delete outgoing.user;
          const conversation = req.headers['x-conversation-id'] || outgoing.conversation_id;
          if (typeof conversation === 'string' && conversation) { const scoped = createHash('sha256').update(caller + ':' + conversation).digest('hex'); headers['x-conversation-id'] = scoped; outgoing.conversation_id = scoped; }
          if (url.pathname !== '/v1/web_search' && !nativeSearch) outgoing.model = model + (String(payload.model || '').endsWith('[1m]') && url.pathname === '/v1/messages' ? '[1m]' : '');
          // A stream stays pinned. Only a completed, explicit upstream 429 before any client
          // response can move to another account; ambiguous failures are never replayed.
          await service.scheduler.dispatch(lease.account.id, model, controller.signal);
          guard.checkRejection(fingerprint); guard.assertCircuit([lease.account], model);
          guard.operationSent(operation, lease.account.id); sent = true;
          upstream = await postToWorker(worker.url + url.pathname, headers, JSON.stringify(outgoing), controller.signal);
          record.status = upstream.status;
          record.upstreamAttempts = Number(upstream.header('x-pool-upstream-attempts')) || 0;
          // Absent when the worker rejected the request itself: such failures are never held against the account.
          const fromUpstream = upstream.header('x-pool-upstream-status') != null;
          if (!fromUpstream && record.upstreamAttempts === 0 && upstream.status >= 400 && upstream.status < 500) { sent = false; record.notDispatched = true; }
          record.upstreamStatus = Number(upstream.header('x-pool-upstream-status')) || upstream.status;
          // Cool down by the upstream's own hint; the worker's Retry-After may be a default it made up (5 s for search).
          const hint = upstream.header('x-pool-retry-after-ms');
          const cooldownMs = hint == null ? undefined : Math.max(1000, Number(hint) || 0);
          const sse = upstream.header('content-type')?.includes('text/event-stream');
          const observer = new UsageObserver(sse);
          const responseHeaders = { 'content-type': upstream.header('content-type') || 'application/json', 'cache-control': 'no-store', 'x-pool-request-id': requestId };
          const reportFailure = (detail) => {
            const outcome = failureDetail(record.upstreamStatus, detail, fromUpstream);
            if (upstream.header('x-pool-upstream-code')) {
              const code = String(upstream.header('x-pool-upstream-code')).slice(0, 80);
              const rawOutcome = failureDetail(record.upstreamStatus, { error: { code } }, fromUpstream);
              outcome.upstreamCode = code;
              if (['rate_limit', 'channel', 'account', 'quota', 'auth'].includes(rawOutcome.kind)) { outcome.kind = rawOutcome.kind; if (rawOutcome.retryable === false) outcome.retryable = false; }
            }
            if (upstream.header('x-pool-retryable') === 'false') outcome.retryable = false;
            Object.assign(record, outcome, { failureKind: outcome.kind });
            if (BENCHING_KINDS.has(outcome.kind)) persistAttention(lease.account.id, outcome.kind);
            service.scheduler.report(lease.account.id, { status: record.upstreamStatus, kind: outcome.kind, model, retryAfterMs: cooldownMs });
            guard.report(lease.account, model, fingerprint, outcome);
            return outcome;
          };
          if (upstream.header('retry-after') != null) responseHeaders['retry-after'] = upstream.header('retry-after');
          if (!upstream.ok) {
            const raw = await upstream.text();
            let detail; try { detail = JSON.parse(raw); } catch { detail = {}; }
            const outcome = reportFailure(detail);
            const canFailover = upstream.status === 429 && fromUpstream && record.upstreamStatus === 429
              && record.upstreamAttempts === 1 && outcome.kind === 'rate_limit' && outcome.retryable !== false
              && !sse && !nativeSearch && url.pathname !== '/v1/web_search'
              && attempt < 3 && !controller.signal.aborted && !res.headersSent;
            if (canFailover) {
              // Do not wait for or revisit a rejected account. Existing queued requests keep priority.
              lease.release();
              // With the session key the conversation goes back to its own account if that one is free,
              // or moves along with this request to the account that takes it.
              const nextLease = service.scheduler.pick(() => candidates().filter((a) => !attemptedAccounts.has(a.id) && reservation.canRetry(a)), model, { affinity: session?.key });
              if (nextLease) {
                try { reservation.retry(nextLease.account); }
                catch (error) { nextLease.release(); throw error; }
                service.record({ ...record, willRetry: true, ms: Date.now() - started });
                lease = nextLease; record = null; upstream = null; sent = false;
                continue;
              }
            }
            if (outcome.retryable === false) { responseHeaders['x-pool-retryable'] = 'false'; if (detail.error && typeof detail.error === 'object') detail.error.retryable = false; }
            res.writeHead(upstream.status, responseHeaders); res.end(outcome.retryable === false && detail.error ? JSON.stringify(detail) : raw); return;
          }
          res.writeHead(upstream.status, responseHeaders);
          try {
            for await (const chunk of upstream.body) {
              observer.chunk(chunk);
              if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
            }
            Object.assign(record, observer.finish());
            record.ok = !observer.error;
            if (observer.error) {
              reportFailure(observer.error);
            }
            if (record.ok) service.scheduler.success(lease.account.id);
            res.end();
          } finally { if (!record.ok) Object.assign(record, observer.finish()); }
          break;
        }
      } catch (error) {
        const aborted = controller.signal.aborted; const cancelled = aborted && res.destroyed;
        const kind = cancelled ? 'cancelled' : aborted ? 'timeout' : null;
        if (record) { record.cancelled = cancelled; record.failureKind ||= kind || 'transport'; }
        // Requests that never reached an account are logged too, so queue-full, unknown models and empty pools show up.
        else if (!counting) record = { ...unassigned(requestId, model || requested, url.pathname, cancelled ? 499 : aborted ? 504 : error.status || 500, kind || UNASSIGNED_KINDS[error.code] || 'request', null, cancelled), localCode: error.code || 'INTERNAL_ERROR' };
        if (aborted && !res.destroyed) throw new PoolError('REQUEST_TIMEOUT', '请求超时；未在超时后换账号重发', 504);
        throw error;
      } finally {
        // A body left unread (error or abort) is destroyed so the worker sees the close and stops the upstream call.
        if (upstream && !upstream.body.readableEnded) upstream.body.destroy();
        clearTimeout(timer); lease?.release(); service.admitted--;
        // Unknown usage or an ambiguous disconnect retains the reservation, including across restart.
        try { reservation?.finish(record, sent); } catch { /* protection.error closes further admissions */ }
        try { guard.finishOperation(operation, record); } catch { /* a pending operation is never silently retried */ }
        if (record) { service.record({ ...record, callerId: caller, requestHash: fingerprint, ms: Date.now() - started }); audit.recorded = true; }
      }
    } catch (error) {
      if (audit && !audit.recorded && !audit.counting) service.record({ ...unassigned(audit.requestId, audit.model, audit.path, error.status || 500, UNASSIGNED_KINDS[error.code] || 'request', Date.now() - audit.started), callerId: audit.callerId || null, requestHash: audit.requestHash || null, localCode: error.code || 'INTERNAL_ERROR' });
      errorResponse(res, error);
    }
    finally { active.delete(controller); finishRequest(); }
  });
  server.requestTimeout = 0; server.headersTimeout = 15000; // Uploads use the live, per-body timer above.
  server.shutdown = async () => { for (const c of active.keys()) c.abort(); const closed = new Promise((resolve) => server.close(resolve)); server.closeAllConnections(); await Promise.allSettled([...active.values()]); await service.close(); await closed; };
  return server;
}
