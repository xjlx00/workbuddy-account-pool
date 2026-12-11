export class UsageObserver {
  constructor(sse) { this.sse = sse; this.buffer = ''; this.bytes = 0; this.usage = {}; this.sawUsage = false; this.completed = false; this.error = null; this.decoder = new TextDecoder(); }
  observe(value) {
    if (!value || typeof value !== 'object') return;
    if (value.error || value.type === 'error' || value.type === 'response.failed') this.error = value.error || value.response?.error || { code: 'STREAM_ERROR' };
    const u = value.usage || value.message?.usage || value.response?.usage;
    if (u && typeof u === 'object') {
      for (const [key, aliases] of Object.entries({ inputTokens: ['prompt_tokens', 'input_tokens'], outputTokens: ['completion_tokens', 'output_tokens'], cachedTokens: ['cached_tokens', 'cache_read_input_tokens'], credit: ['credit'] })) {
        for (const alias of aliases) if (Number.isFinite(u[alias]) && u[alias] >= 0) { this.usage[key] = u[alias]; this.sawUsage = true; break; }
      }
      const aliases = [u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens, u.prompt_cache_hit_tokens, u.cached_tokens, u.cache_read_tokens, u.cache_read_input_tokens].filter((value) => Number.isSafeInteger(value) && value >= 0);
      if (aliases.length) { this.usage.cachedTokens = Math.max(...aliases); this.usage.cacheUsageVerified = true; this.sawUsage = true; }
      if (u.pool_cache_usage && typeof u.pool_cache_usage === 'object') {
        this.usage.cacheInputTokens = u.pool_cache_usage.input_tokens;
        this.usage.cacheUsageVerified = true;
        const actual = u.pool_cache_usage.cached_tokens;
        if (Number.isSafeInteger(actual) && actual >= 0) this.usage.cachedTokens = actual;
        else delete this.usage.cachedTokens;
      }
    }
    if (['message_stop', 'response.completed', 'response.incomplete'].includes(value.type) || value.choices?.some((c) => c.finish_reason)) this.completed = true;
    if (value.type === 'response.incomplete') this.incomplete = true;
  }
  chunk(chunk) {
    this.bytes += chunk.length;
    this.buffer += this.decoder.decode(chunk, { stream: true });
    if (!this.sse) {
      if (this.buffer.length > 16 * 1024 * 1024) { this.buffer = ''; this.tooLarge = true; }
      return;
    }
    let i;
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, i).trim(); this.buffer = this.buffer.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') { this.completed = true; continue; }
      try { this.observe(JSON.parse(raw)); } catch {}
    }
    if (this.buffer.length > 2 * 1024 * 1024) this.buffer = '';
  }
  finish() {
    this.buffer += this.decoder.decode();
    if (!this.sse && !this.tooLarge) { try { this.observe(JSON.parse(this.buffer)); this.completed = !this.error; } catch { this.error = { code: 'INVALID_RESPONSE' }; } }
    if (this.sse && !this.completed && !this.error) this.error = { code: 'STREAM_INTERRUPTED' };
    return { ...this.usage, usageMissing: !this.sawUsage, incomplete: this.incomplete === true };
  }
}
// Failure kinds that take an account out of rotation until someone re-enables it.
export const BENCHING_KINDS = new Set(['auth', 'quota', 'account']);
const AUTH_CODES = new Set(['authentication_error', 'upstream_auth_error', 'auth_expired', 'web_search_auth']);
const RATE_CODES = new Set(['14003', '15001', '6003']);
const ACCOUNT_CODES = new Set(['11140']);
const QUOTA_TEXT = /insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)|insufficient[_ ](?:balance|credits?)|credits?[_ ](?:balance|exhausted)|余额不足|积分不足/i;
const ACCOUNT_TEXT = /账号(?:已)?(?:被)?(?:禁用|封禁|冻结|停用)|account (?:is |has been )?(?:disabled|banned|suspended|blocked|deactivated)/i;
// Only the error object's own fields are read, never the whole body: worker messages can echo client
// input (tool names, prompt text), and a substring such as "load balancer" must not read as "balance".
function errorFields(body) {
  const e = body?.error && typeof body.error === 'object' ? body.error : body && typeof body === 'object' ? body : {};
  return { code: String(e.code ?? '').toLowerCase(), type: String(e.type ?? '').toLowerCase(), message: String(e.message ?? e.msg ?? '') };
}
export function failureDetail(status, body, upstream = true) {
  const fields = errorFields(body); const error = body?.error && typeof body.error === 'object' ? body.error : body;
  const kind = classifyFailure(status, body, upstream);
  const retryable = upstream && (['channel', 'account', 'auth', 'quota', 'model'].includes(kind) || error?.retry_policy?.retry === false || error?.retryable === false) ? false : undefined;
  // Keep codes, never an upstream message that might echo prompts or credentials.
  return { kind, upstreamCode: fields.code.slice(0, 80), upstreamErrorType: fields.type.slice(0, 80), ...(retryable === false ? { retryable: false } : {}) };
}
// `upstream` is false when the worker rejected the request itself, without any upstream response:
// that is a problem with the request and never a reason to bench or cool the account.
export function classifyFailure(status, body, upstream = true) {
  const fallback = status >= 500 ? 'upstream' : status >= 400 ? 'request' : 'stream';
  if (!upstream) return fallback;
  const { code, type, message } = errorFields(body);
  if (status === 401 || AUTH_CODES.has(code) || AUTH_CODES.has(type)) return 'auth';
  if (code === 'insufficient_quota' || code === '6004' || QUOTA_TEXT.test(message)) return 'quota';
  if (ACCOUNT_CODES.has(code)) return 'account';
  if (code === '11128' || code === 'channel_rejected' || type === 'upstream_channel_error') return 'channel';
  if (status === 429 || RATE_CODES.has(code) || code.includes('rate_limit') || type.includes('rate_limit')) return 'rate_limit';
  if (status === 403 && (ACCOUNT_CODES.has(code) || ACCOUNT_TEXT.test(message))) return 'account';
  if ([403, 404].includes(status) && /model|模型/i.test(message)) return 'model';
  if (status === 403) return 'forbidden';
  return fallback;
}
export function summarize(rows) {
  const byAccount = {};
  for (const row of rows) {
    if (!row.accountId) continue;
    const s = byAccount[row.accountId] ||= { assigned: 0, succeeded: 0, failed: 0, cancelled: 0, inputTokens: null, outputTokens: null, cachedTokens: null, credit: null, knownUsage: 0, upstreamAttempts: 0, unknownAttempts: 0 };
    s.assigned++; s.upstreamAttempts += row.upstreamAttempts || 0;
    if (row.upstreamAttempts == null) s.unknownAttempts++;
    if (row.cancelled) s.cancelled++; else if (row.ok) s.succeeded++; else s.failed++;
    if (!row.usageMissing) s.knownUsage++;
    for (const k of ['inputTokens', 'outputTokens', 'cachedTokens']) if (typeof row[k] === 'number') s[k] = (s[k] ?? 0) + row[k];
    if (typeof row.credit === 'number') s.credit = (s.credit ?? 0) + row.credit;
  }
  return byAccount;
}
