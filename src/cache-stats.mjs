import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const MINUTE = 60000, WEEK = 7 * 86400000;
export const cachePeriods = { '1h': 3600000, '12h': 12 * 3600000, '24h': 86400000, '7d': WEEK, all: null };
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
const empty = () => ({ requests: 0, knownCalls: 0, unknownCalls: 0, invalidCalls: 0, zeroInputCalls: 0, excludedCalls: 0, inputTokens: 0, cachedTokens: 0 });
function add(target, source) { for (const key of Object.keys(empty())) target[key] += source[key]; }

export function cacheSample(row) {
  if (!row.accountId || row.notDispatched || row.upstreamAttempts === 0 || row.path === '/v1/web_search') return { state: 'excluded', rate: null };
  const input = Object.hasOwn(row, 'cacheInputTokens') ? row.cacheInputTokens : row.inputTokens;
  const cached = row.cachedTokens;
  // Older protocol conversions inserted zero placeholders. They cannot prove a cache miss.
  const legacyZero = ['/v1/messages', '/v1/responses'].includes(row.path) && cached === 0 && !row.cacheUsageVerified;
  if (input == null || cached == null || legacyZero) return { state: 'unknown', rate: null };
  if (!validCount(input) || !validCount(cached) || cached > input) return { state: 'invalid', rate: null };
  if (input === 0) return { state: 'zero_input', inputTokens: 0, cachedTokens: 0, rate: null };
  return { state: 'known', inputTokens: input, cachedTokens: cached, rate: cached / input };
}
function contribution(row) {
  const sample = cacheSample(row), result = empty(); result.requests = 1;
  result[{ known: 'knownCalls', unknown: 'unknownCalls', invalid: 'invalidCalls', zero_input: 'zeroInputCalls', excluded: 'excludedCalls' }[sample.state]] = 1;
  if (sample.state === 'known') { result.inputTokens = sample.inputTokens; result.cachedTokens = sample.cachedTokens; }
  return result;
}
const summary = (totals) => ({ ...totals, rate: totals.inputTokens > 0 ? totals.cachedTokens / totals.inputTokens : null });
const identity = (row) => typeof row.id === 'string' && row.id ? row.id : createHash('sha256').update(JSON.stringify(row)).digest('hex');
function validTotals(value) { return value && Object.keys(empty()).every((key) => validCount(value[key])) && value.cachedTokens <= value.inputTokens && value.requests === value.knownCalls + value.unknownCalls + value.invalidCalls + value.zeroInputCalls + value.excludedCalls; }

// Bounded minute buckets for seven days plus cumulative totals. The request ledger can be compacted
// without losing totals. Only counts, timestamps and recent opaque record IDs are stored here.
export class CacheStats {
  constructor(file, rows, save, { now = Date.now } = {}) {
    this.file = file; this.save = save; this.now = now; this.error = ''; this.disabled = false;
    const fresh = !existsSync(file);
    try {
      this.state = fresh ? { version: 1, since: null, totals: empty(), buckets: {}, seen: [] } : JSON.parse(readFileSync(file, 'utf8'));
      const s = this.state;
      if (s.version !== 1 || !(s.since === null || Number.isFinite(s.since)) || !validTotals(s.totals) || !s.buckets || typeof s.buckets !== 'object' || Array.isArray(s.buckets) || !Object.entries(s.buckets).every(([key, value]) => /^\d+$/.test(key) && validTotals(value)) || !Array.isArray(s.seen) || s.seen.length > 10000 || !s.seen.every((id) => typeof id === 'string') || new Set(s.seen).size !== s.seen.length) throw new Error('Invalid cache statistics');
      this.seen = new Set(s.seen);
      let changed = fresh;
      for (const row of rows) changed = this.include(row) || changed;
      if (changed) this.persist();
    } catch { this.error = 'CACHE_STATS_INVALID'; this.disabled = true; this.state = null; }
  }
  prune() { const cutoff = Math.floor((this.now() - WEEK) / MINUTE); for (const key of Object.keys(this.state.buckets)) if (Number(key) < cutoff) delete this.state.buckets[key]; }
  include(row) {
    const at = Date.parse(row.time); if (!Number.isFinite(at) || at > this.now()) return false;
    const id = identity(row); if (this.seen.has(id)) return false;
    const part = contribution(row), s = this.state;
    s.since = s.since === null ? at : Math.min(s.since, at); add(s.totals, part); this.prune();
    if (at >= this.now() - WEEK) add(s.buckets[Math.floor(at / MINUTE)] ||= empty(), part);
    s.seen.push(id); this.seen.add(id);
    while (s.seen.length > 10000) this.seen.delete(s.seen.shift());
    return true;
  }
  persist() { try { this.save(this.file, this.state); this.error = ''; } catch { this.error = 'CACHE_STATS_SAVE_FAILED'; } }
  record(row) { if (!this.disabled && this.include(row)) this.persist(); }
  snapshot() {
    if (!this.state) return { error: this.error, windows: null };
    const now = this.now(); const windows = {};
    for (const [key, duration] of Object.entries(cachePeriods)) {
      const totals = empty(), cutoff = duration === null ? null : Math.floor((now - duration) / MINUTE);
      if (duration === null) add(totals, this.state.totals);
      else for (const [minute, bucket] of Object.entries(this.state.buckets)) if (Number(minute) >= cutoff && Number(minute) <= Math.floor(now / MINUTE)) add(totals, bucket);
      windows[key] = summary(totals);
    }
    return { error: this.error, since: this.state.since, asOf: now, resolutionMs: MINUTE, windows };
  }
}
