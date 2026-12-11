import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson } from './store.mjs';
import { PoolError } from './scheduler.mjs';

const MAX_KEYS = 10000;
const digest = (value) => createHash('sha256').update(value).digest('hex');
function canonical(value) { if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'; if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'; return JSON.stringify(value); }
const denied = (code, message, status = 429, retryAfter = 60) => new PoolError(code, message, status, retryAfter);
function empty() { return { version: 1, days: {}, operations: {}, rejected: {}, circuits: {}, events: [], scheduler: {} }; }
function bucket(day, scope) { return day[scope] ||= { requests: 0, tokens: 0, credits: 0 }; }
export function requestIdentity(req, payload, settings) {
  const raw = req.headers['x-pool-user'] ?? payload.user;
  if (raw === undefined || raw === '') { if (settings.requireUserId) throw denied('USER_ID_REQUIRED', '项目后端必须传入 X-Pool-User 用户标识', 400, 0); return digest('legacy-client'); }
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._:@-]{1,128}$/.test(raw)) throw denied('INVALID_USER_ID', '用户标识只接受 1–128 位字母、数字及 . _ : @ -', 400, 0);
  return digest(raw);
}
export function requestFingerprint(path, payload, req = { headers: {} }) {
  const { user, ...content } = payload;
  return digest(canonical({ path, content, version: req.headers['anthropic-version'], beta: req.headers['anthropic-beta'], conversation: req.headers['x-conversation-id'], task: req.headers['x-pool-task'] }));
}
export function requestTask(req, payload) { const value = req.headers['x-pool-task'] ?? req.headers['x-conversation-id'] ?? payload.conversation_id; if (value === undefined || value === '') return null; if (typeof value !== 'string' || value.length > 200) throw denied('INVALID_TASK_ID', '任务标识必须是 1–200 位字符串', 400, 0); return digest(value); }
export function constrainPayload(payload, settings, search = false) {
  let images = 0;
  function forEstimate(value, depth = 0) { if (depth > settings.maxInputDepth) throw denied('INPUT_TOO_DEEP', `请求嵌套层级超过 ${settings.maxInputDepth} 层`, 400, 0); if (!value || typeof value !== 'object') return value; if (Array.isArray(value)) return value.map((part) => forEstimate(part, depth + 1)); const image = ['image', 'image_url', 'input_image'].includes(value.type); if (image) images++; return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, image && ['source', 'image_url', 'image', 'url', 'data'].includes(key) ? '[image data reserved]' : forEstimate(part, depth + 1)])); }
  const estimated = forEstimate(payload);
  const outgoing = structuredClone(payload);
  if (images > settings.maxImages) throw denied('TOO_MANY_IMAGES', `单次最多接受 ${settings.maxImages} 张图片，本次 ${images} 张`, 400, 0);
  const { max_tokens, max_completion_tokens, max_output_tokens, stream, user, model, ...input } = estimated;
  // A conservative byte-based local estimate, including system/tools. Image cost remains an explicit reserve.
  const inputTokens = Buffer.byteLength(JSON.stringify(input)) + images * settings.imageTokenReserve;
  if (inputTokens > settings.maxInputTokens) throw denied('INPUT_BUDGET_EXCEEDED', `输入估算 ${inputTokens} tokens，超过单次上限 ${settings.maxInputTokens}；请缩短上下文或在后台调整单次输入上限`, 413, 0);
  const limits = [max_tokens, max_completion_tokens, max_output_tokens].filter((value) => value !== undefined);
  if (limits.some((value) => !Number.isSafeInteger(value) || value < 1 || value > settings.maxOutputTokens)) throw denied('OUTPUT_BUDGET_EXCEEDED', `申请的输出上限 ${limits.join(' / ')} 无效或超过本项目上限 ${settings.maxOutputTokens}；请在后台调整最大输出，或降低调用端参数`, 400, 0);
  const outputTokens = search ? settings.defaultOutputTokens : limits.length ? Math.min(...limits) : settings.defaultOutputTokens;
  // A single cap survives all three protocol converters.
  delete outgoing.max_completion_tokens;
  if (!search) { if ('input' in outgoing) outgoing.max_output_tokens = outputTokens; else outgoing.max_tokens = outputTokens; }
  return { payload: outgoing, inputTokens, reservedTokens: inputTokens + outputTokens, reservedCredits: (inputTokens + outputTokens) / 1000 * settings.creditPer1kTokens };
}

export class Protection {
  constructor(store, { now = Date.now } = {}) {
    this.store = store; this.now = now; this.file = join(store.dir, 'protection.json'); this.activeUsers = new Map(); this.userStarts = new Map(); this.error = '';
    this.state = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '')) : empty();
    if (this.state.version !== 1 || !['days', 'operations', 'rejected', 'circuits', 'scheduler'].every((key) => this.state[key] && typeof this.state[key] === 'object') || !Array.isArray(this.state.events)) throw new Error('protection.json 格式无效，请先检查保护记录，禁止静默清空');
    const nonnegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const invalidBudget = Object.values(this.state.days).some((day) => !day || typeof day !== 'object' || Array.isArray(day) || Object.values(day).some((row) => !row || !['requests', 'tokens', 'credits'].every((key) => nonnegative(row[key]))));
    const invalidOperation = Object.values(this.state.operations).some((op) => !op || !nonnegative(op.at) || !['pending', 'completed', 'failed', 'unknown'].includes(op.state) || typeof op.requestId !== 'string' || typeof op.fingerprint !== 'string');
    const invalidRates = ['starts', 'dispatched'].some((key) => this.state.scheduler[key] !== undefined && (!Array.isArray(this.state.scheduler[key]) || !this.state.scheduler[key].every(nonnegative))) || Object.values(this.state.scheduler.accounts || {}).some((account) => !account || !nonnegative(account.cooldownUntil) || !nonnegative(account.strikes) || ['starts', 'dispatched'].some((key) => account[key] !== undefined && (!Array.isArray(account[key]) || !account[key].every(nonnegative))));
    if (invalidBudget || invalidOperation || invalidRates || Object.values(this.state.scheduler.accounts || {}).some((row) => row.blocked !== undefined && !['', 'auth', 'quota', 'account'].includes(row.blocked)) || Object.values(this.state.rejected).some((row) => !row || !nonnegative(row.until)) || Object.values(this.state.circuits).some((row) => !row || row.blocked !== true || !nonnegative(row.at))) throw new Error('protection.json 内容无效，已停止启动，请核查保护记录');
    if (Object.values(this.state.operations).some((op) => op.state === 'pending')) this.change((next) => { for (const op of Object.values(next.operations)) if (op.state === 'pending') op.state = 'unknown'; });
  }
  settings() { return this.store.state.settings; }
  day() { return new Intl.DateTimeFormat('en-CA', { timeZone: this.settings().budgetTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.now()); }
  change(fn) {
    const next = structuredClone(this.state); const result = fn(next);
    try { atomicJson(this.file, next); } catch { this.error = 'PROTECTION_SAVE_FAILED'; throw denied('PROTECTION_SAVE_FAILED', '保护记录保存失败，已停止接收新调用', 503, 0); }
    this.state = next; this.error = ''; return result;
  }
  prune(next) {
    const now = this.now();
    for (const [key, value] of Object.entries(next.operations)) if (now - value.at > this.settings().idempotencyTtlHours * 3600000 && value.state !== 'pending') delete next.operations[key];
    for (const [key, value] of Object.entries(next.rejected)) if (value.until <= now) delete next.rejected[key];
    for (const day of Object.keys(next.days).sort().slice(0, -7)) delete next.days[day];
    next.events = next.events.filter((event) => event.at > now - this.settings().circuitWindowMinutes * 60000).slice(-256);
  }
  beginOperation(caller, key, fingerprint, requestId) {
    if (this.error) throw denied('PROTECTION_SAVE_FAILED', '保护记录保存失败，请先处理存储问题', 503, 0);
    if (key === undefined || key === '') { if (this.settings().requireIdempotencyKey) throw denied('IDEMPOTENCY_KEY_REQUIRED', '项目后端必须传入 Idempotency-Key 业务请求 ID', 400, 0); return null; }
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(key)) throw denied('INVALID_IDEMPOTENCY_KEY', '业务请求 ID 无效', 400, 0);
    const id = digest(caller + ':' + key); const old = this.state.operations[id];
    if (old && (old.state === 'pending' || this.now() - old.at <= this.settings().idempotencyTtlHours * 3600000)) { const error = denied(old.fingerprint !== fingerprint ? 'IDEMPOTENCY_CONFLICT' : 'DUPLICATE_OPERATION', old.fingerprint !== fingerprint ? '同一业务请求 ID 不能提交不同内容' : '此业务请求已受理，请勿重复执行', 409, 0); error.operation = { requestId: old.requestId, state: old.state }; throw error; }
    this.change((next) => { this.prune(next); if (Object.keys(next.operations).length >= MAX_KEYS) throw denied('OPERATION_LIMIT', '业务去重记录已满，请稍后再提交'); next.operations[id] = { fingerprint, requestId, at: this.now(), state: 'pending', sent: false }; });
    return id;
  }
  operationSent(id, accountId) { if (id) this.change((next) => { next.operations[id].sent = true; next.operations[id].accountId = accountId; }); }
  finishOperation(id, record) { if (!id) return; this.change((next) => { const op = next.operations[id]; if (!op) return; if (!op.sent || record?.notDispatched) delete next.operations[id]; else { op.state = record?.ok ? 'completed' : ['transport', 'timeout', 'cancelled', 'stream'].includes(record?.failureKind) ? 'unknown' : 'failed'; op.status = record?.status || 0; } }); }
  checkRejection(fingerprint) { const hit = this.state.rejected[fingerprint]; if (hit?.until > this.now()) throw denied('REQUEST_QUARANTINED', '相同内容已被上游明确拒绝，请修正后再提交', 403, 0); }
  checkCircuit(account, model) { return !this.state.circuits[`${account.region}:${model}`]?.blocked; }
  assertCircuit(accounts, model) { if (accounts.length && accounts.every((a) => !this.checkCircuit(a, model))) throw denied('CIRCUIT_OPEN', '该区域模型因多账号异常已暂停，请在管理页核查后恢复', 503, 0); }
  report(account, model, fingerprint, detail) {
    if (!['channel', 'account'].includes(detail.kind) && !(detail.retryable === false && !['auth', 'quota', 'model'].includes(detail.kind))) return;
    this.change((next) => {
      this.prune(next);
      if (Object.keys(next.rejected).length >= MAX_KEYS && !next.rejected[fingerprint]) throw denied('QUARANTINE_LIMIT', '异常请求记录已满，已暂停接收新调用', 503, 0);
      next.rejected[fingerprint] = { until: this.now() + this.settings().quarantineMinutes * 60000, kind: detail.kind };
      if (!['channel', 'account'].includes(detail.kind)) return;
      const key = `${account.region}:${model}`;
      next.events.push({ key, accountId: account.id, at: this.now() });
      if (new Set(next.events.filter((event) => event.key === key).map((event) => event.accountId)).size >= this.settings().circuitThreshold) next.circuits[key] = { blocked: true, at: this.now(), reason: detail.kind };
    });
  }
  resume(key) { if (!Object.hasOwn(this.state.circuits, key)) throw denied('CIRCUIT_NOT_FOUND', '没有此暂停记录', 404, 0); this.change((next) => { delete next.circuits[key]; next.events = next.events.filter((event) => event.key !== key); }); }
  checkBudget(value, scope, estimate, request = 1) {
    if (scope.startsWith('t:')) { if (this.settings().taskMaxRequests > 0 && (value?.requests || 0) + request > this.settings().taskMaxRequests) throw denied('TASK_STEP_LIMIT', '此任务今日调用次数已达到上限，请检查是否陷入循环', 429, 3600); return; }
    const settings = this.settings(); const prefix = scope === 'total' ? 'total' : scope.startsWith('u:') ? 'user' : 'account';
    for (const [suffix, field, amount] of [['Requests', 'requests', request], ['Tokens', 'tokens', estimate.reservedTokens], ['Credits', 'credits', estimate.reservedCredits]]) if (settings[prefix + 'Daily' + suffix] > 0 && (value?.[field] || 0) + amount > settings[prefix + 'Daily' + suffix] + 1e-9) throw denied('DAILY_BUDGET_EXCEEDED', `${prefix === 'user' ? '此用户' : prefix === 'account' ? '此账号' : '整个项目'}今日${suffix === 'Requests' ? '请求' : suffix === 'Tokens' ? 'tokens' : '积分'}预算不足：已占用 ${Number(value?.[field] || 0).toFixed(3)}，本次预留 ${amount.toFixed(3)}，上限 ${settings[prefix + 'Daily' + suffix]}；后台设置项 ${prefix + 'Daily' + suffix}`, 429, 3600);
  }
  accountAvailable(account, estimate) { try { this.checkBudget(this.state.days[this.day()]?.['a:' + account.id], 'a:' + account.id, estimate); return true; } catch { return false; } }
  admit(caller, estimate, task = null) {
    const settings = this.settings(), now = this.now();
    for (const [id, starts] of this.userStarts) if (!this.activeUsers.has(id) && (starts.at(-1) || 0) < now - 60000) this.userStarts.delete(id);
    if ((this.activeUsers.get(caller) || 0) >= settings.userMaxConcurrent) throw denied('USER_BUSY', '此用户已有处理中或排队的请求', 429, 1);
    const starts = (this.userStarts.get(caller) || []).filter((at) => now - at < 60000);
    if (settings.userRpm > 0 && starts.length >= settings.userRpm) throw denied('USER_RATE_LIMIT', '此用户提交过快，请稍后再试', 429, Math.max(1, Math.ceil((starts[0] + 60000 - now) / 1000)));
    const day = this.day(); const scopes = ['total', 'u:' + caller, ...(task ? ['t:' + caller + ':' + task] : [])];
    this.change((next) => { this.prune(next); const rows = next.days[day] ||= {}; if (Object.keys(rows).length >= MAX_KEYS && scopes.some((scope) => !rows[scope])) throw denied('USER_TRACKING_LIMIT', '当日用户或任务记录已满'); for (const scope of scopes) this.checkBudget(rows[scope], scope, estimate); for (const scope of scopes) { const row = bucket(rows, scope); row.requests++; row.tokens += estimate.reservedTokens; row.credits += estimate.reservedCredits; } });
    this.userStarts.set(caller, [...starts, now]); this.activeUsers.set(caller, (this.activeUsers.get(caller) || 0) + 1);
    let accountId = null, settled = false;
    const retryScopes = (account) => [...scopes, 'a:' + account.id];
    return {
      attach: (account) => { this.change((next) => { const rows = next.days[day]; const scope = 'a:' + account.id; this.checkBudget(rows[scope], scope, estimate); const row = bucket(rows, scope); row.requests++; row.tokens += estimate.reservedTokens; row.credits += estimate.reservedCredits; }); accountId = account.id; },
      canRetry: (account) => {
        const rows = this.state.days[day] || {};
        try { for (const scope of retryScopes(account)) this.checkBudget(rows[scope], scope, estimate); return true; }
        catch (error) { if (['DAILY_BUDGET_EXCEEDED', 'TASK_STEP_LIMIT'].includes(error.code)) return false; throw error; }
      },
      retry: (account) => {
        // Keep the rejected attempt's unknown usage reserved. Each additional upstream attempt
        // needs its own budget, but remains in the same user concurrency slot and operation ID.
        this.change((next) => {
          const rows = next.days[day]; const extra = retryScopes(account);
          for (const scope of extra) this.checkBudget(rows[scope], scope, estimate);
          for (const scope of extra) { const row = bucket(rows, scope); row.requests++; row.tokens += estimate.reservedTokens; row.credits += estimate.reservedCredits; }
        });
        accountId = account.id;
      },
      finish: (record, sent) => {
        if (settled) return; settled = true;
        const active = Math.max(0, (this.activeUsers.get(caller) || 1) - 1); if (active) this.activeUsers.set(caller, active); else this.activeUsers.delete(caller);
        this.change((next) => {
          const rows = next.days[day] ||= {};
          const actualTokens = sent ? Number.isFinite(record?.inputTokens) && record.inputTokens >= 0 && Number.isFinite(record?.outputTokens) && record.outputTokens >= 0 ? record.inputTokens + record.outputTokens : estimate.reservedTokens : 0;
          const actualCredits = sent ? Number.isFinite(record?.credit) && record.credit >= 0 ? record.credit : estimate.reservedCredits : 0;
          for (const scope of [...scopes, ...(accountId ? ['a:' + accountId] : [])]) { const row = bucket(rows, scope); row.tokens = Math.max(0, row.tokens + actualTokens - estimate.reservedTokens); row.credits = Math.max(0, row.credits + actualCredits - estimate.reservedCredits); if (!sent) row.requests = Math.max(0, row.requests - 1); }
        });
      },
    };
  }
  snapshot() { const rows = this.state.days[this.day()] || {}; return { error: this.error, day: this.day(), total: rows.total || { requests: 0, tokens: 0, credits: 0 }, trackedUsers: Object.keys(rows).filter((key) => key.startsWith('u:')).length, circuits: this.state.circuits, operations: Object.keys(this.state.operations).length }; }
}
