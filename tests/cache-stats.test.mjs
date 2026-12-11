import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CacheStats, cacheSample } from '../src/cache-stats.mjs';
import { Store, atomicJson } from '../src/store.mjs';
import { UsageObserver } from '../src/usage.mjs';
import { fixture } from './fixtures.mjs';

const NOW = Date.UTC(2026, 10, 10, 20, 0, 0), HOUR = 3600000;
const row = (id, age, inputTokens = 100, cachedTokens = 50) => ({ id, time: new Date(NOW - age * HOUR).toISOString(), accountId: 'a', path: '/v1/chat/completions', upstreamAttempts: 1, inputTokens, cachedTokens });
function directory(t) { const dir = mkdtempSync(join(tmpdir(), 'workbuddy-cache-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('cache rates distinguish known zero, unknown, invalid, zero input and undispatched calls', () => {
  assert.equal(cacheSample(row('a', 0, 10, 0)).rate, 0);
  assert.equal(cacheSample({ ...row('a', 0), cachedTokens: undefined }).state, 'unknown');
  assert.equal(cacheSample({ ...row('a', 0), inputTokens: undefined }).state, 'unknown');
  for (const value of [-1, 101, Infinity, 0.5]) assert.equal(cacheSample(row('a', 0, 100, value)).state, 'invalid');
  assert.equal(cacheSample(row('a', 0, 0, 0)).state, 'zero_input');
  assert.equal(cacheSample({ ...row('a', 0), upstreamAttempts: 0 }).state, 'excluded');
  assert.equal(cacheSample({ ...row('a', 0), path: '/v1/web_search' }).state, 'excluded');
  assert.equal(cacheSample({ ...row('a', 0, 10, 0), path: '/v1/messages' }).state, 'unknown');
  assert.equal(cacheSample({ ...row('a', 0, 10, 0), path: '/v1/messages', cacheUsageVerified: true }).rate, 0);
  assert.equal(cacheSample({ ...row('a', 0), cacheInputTokens: null }).state, 'unknown');
});

test('all five periods use token-weighted averages and exclude incomplete or invalid usage', (t) => {
  const rows = [row('a', 0.25, 100, 100), row('b', 0.5, 900, 0), row('c', 2, 1000, 500), row('d', 13, 1000, 500), row('e', 48, 1000, 500), row('f', 200, 1000, 500), { ...row('unknown', 0.2), cachedTokens: undefined }, row('invalid', 0.2, 10, 30), { ...row('local', 0.2), accountId: null }];
  const stats = new CacheStats(join(directory(t), 'cache-stats.json'), rows, atomicJson, { now: () => NOW });
  const result = stats.snapshot();
  assert.equal(result.windows['1h'].rate, 0.1); assert.equal(result.windows['1h'].knownCalls, 2);
  assert.equal(result.windows['1h'].unknownCalls, 1); assert.equal(result.windows['1h'].invalidCalls, 1); assert.equal(result.windows['1h'].excludedCalls, 1);
  assert.equal(result.windows['12h'].inputTokens, 2000); assert.equal(result.windows['24h'].inputTokens, 3000);
  assert.equal(result.windows['7d'].inputTokens, 4000); assert.equal(result.windows.all.inputTokens, 5000);
  assert.equal(result.windows.all.cachedTokens, 2100); assert.equal(result.resolutionMs, 60000);
});

test('minute bucket boundaries and empty periods keep an unknown rate instead of zero', (t) => {
  const stats = new CacheStats(join(directory(t), 'cache-stats.json'), [row('edge', 1), row('outside', 1 + 1 / 60)], atomicJson, { now: () => NOW });
  assert.equal(stats.snapshot().windows['1h'].knownCalls, 1);
  let later = NOW + 8 * 86400000;
  stats.now = () => later;
  assert.equal(stats.snapshot().windows['7d'].rate, null); assert.equal(stats.snapshot().windows.all.knownCalls, 2);
});

test('cumulative totals survive restart and removal of old request rows without double importing', (t) => {
  const dir = directory(t), file = join(dir, 'cache-stats.json');
  const original = [row('old', 200), row('recent', 1)];
  const stats = new CacheStats(file, original, atomicJson, { now: () => NOW });
  stats.record(row('new', 0));
  const reopened = new CacheStats(file, [original[1], row('new', 0)], atomicJson, { now: () => NOW });
  assert.equal(reopened.snapshot().windows.all.knownCalls, 3);
  assert.equal(reopened.snapshot().windows['7d'].knownCalls, 2);
  reopened.record(row('new', 0)); assert.equal(reopened.snapshot().windows.all.knownCalls, 3);
  const disk = readFileSync(file, 'utf8'); assert.equal(disk.includes('accountId'), false); assert.equal(disk.includes('prompt'), false);
});

test('store bootstraps retained historical rows once and cache totals persist separately', (t) => {
  const dir = directory(t); const store = new Store(dir);
  store.record(row('saved', 1));
  store.rows = []; writeFileSync(store.ledgerFile, '');
  const reopened = new Store(dir);
  assert.equal(reopened.rows.length, 0); assert.equal(reopened.cacheStats.snapshot().windows.all.knownCalls, 1);
});

test('all-time counts stay intact across the actual 10000-row ledger compaction', (t) => {
  const dir = directory(t);
  const rows = Array.from({ length: 10000 }, (_, i) => row('history-' + i, 1, 10, 5));
  writeFileSync(join(dir, 'requests.jsonl'), rows.map((value) => JSON.stringify(value)).join('\n') + '\n');
  const store = new Store(dir); store.record(row('after-compaction', 0, 10, 0));
  assert.equal(store.rows.length, 5000);
  assert.equal(store.cacheStats.snapshot().windows.all.knownCalls, 10001);
  const reopened = new Store(dir);
  assert.equal(reopened.rows.length, 5000); assert.equal(reopened.cacheStats.snapshot().windows.all.knownCalls, 10001);
  assert.equal(reopened.cacheStats.snapshot().windows.all.cachedTokens, 50000);
});

test('bad statistics stay intact and save failures are reported without breaking requests', (t) => {
  const dir = directory(t), file = join(dir, 'cache-stats.json'); writeFileSync(file, '{bad');
  const corrupt = new CacheStats(file, [row('a', 0)], atomicJson, { now: () => NOW });
  assert.equal(corrupt.snapshot().error, 'CACHE_STATS_INVALID'); corrupt.record(row('b', 0)); assert.equal(readFileSync(file, 'utf8'), '{bad');
  const failed = new CacheStats(join(dir, 'other.json'), [], () => { throw new Error('disk full'); }, { now: () => NOW });
  assert.doesNotThrow(() => failed.record(row('c', 0))); assert.equal(failed.snapshot().error, 'CACHE_STATS_SAVE_FAILED');
});

test('usage parser accepts alias values and pool metadata overrides protocol placeholder zeros', () => {
  function observe(usage) { const observer = new UsageObserver(false); observer.chunk(Buffer.from(JSON.stringify({ usage, choices: [{ finish_reason: 'stop' }] }))); return observer.finish(); }
  assert.equal(observe({ prompt_tokens: 10, cached_tokens: 0, prompt_cache_hit_tokens: 4 }).cachedTokens, 4);
  assert.equal(observe({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: -1 } }).cachedTokens, undefined);
  const unknown = observe({ input_tokens: 100, cache_read_input_tokens: 0, pool_cache_usage: { input_tokens: null, cached_tokens: null } });
  assert.equal(unknown.cachedTokens, undefined); assert.equal(unknown.cacheInputTokens, null);
  const known = observe({ input_tokens: 10, cache_read_input_tokens: 0, pool_cache_usage: { input_tokens: 10, cached_tokens: 4 } });
  assert.equal(known.cachedTokens, 4); assert.equal(known.cacheInputTokens, 10);
});

test('real workers preserve actual cache usage for all protocols and streaming modes', { timeout: 20000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/responses']) for (const stream of [false, true]) {
    const payload = path === '/v1/responses' ? { model: 'mock-model', input: 'hello', max_output_tokens: 100, stream } : { model: 'mock-model', messages: [{ role: 'user', content: 'hello' }], max_tokens: 100, stream };
    const response = await f.request(path, payload); assert.equal(response.status, 200); await response.text();
    const snapshot = f.service.snapshot();
    assert.equal(snapshot.requests[0].cache.rate, 0.3, path + ' stream=' + stream);
  }
  assert.equal(f.service.snapshot().cacheStats.windows.all.knownCalls, 6);
  const denied = await f.request('/api/status'); assert.equal(denied.status, 401);
  const admin = await (await f.request('/api/status', undefined, { admin: true })).json(); assert.equal(admin.cacheStats.windows.all.cachedTokens, 18);
  f.state.usage = { prompt_tokens: 10, completion_tokens: 5 };
  for (const path of ['/v1/messages', '/v1/responses']) {
    const payload = path === '/v1/responses' ? { model: 'mock-model', input: 'unknown' } : { model: 'mock-model', messages: [{ role: 'user', content: 'unknown' }], max_tokens: 100 };
    const response = await f.request(path, payload); assert.equal(response.status, 200); await response.text();
    assert.equal(f.service.snapshot().requests[0].cache.state, 'unknown');
  }
});
