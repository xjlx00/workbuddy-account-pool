import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { fixture } from './fixtures.mjs';
import { Store, defaults, settingsWithProtection } from '../src/store.mjs';
import { constrainPayload, Protection } from '../src/protection.mjs';

async function update(f, settings, admin = true) {
  return f.request('/api/settings', settings, { method: 'PUT', admin });
}
const chat = (text = 'hello') => ({ model: 'mock-model', messages: [{ role: 'user', content: text }], max_tokens: 3000 });

test('all new limits save through admin API, reject invalid values atomically and survive reload', async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  const changes = { maxInputTokens: 131072, maxOutputTokens: 8192, maxBodyMb: 2, maxImages: 8, imageTokenReserve: 4096, maxInputDepth: 50, uploadTimeoutMs: 45000, firstByteTimeoutMs: 0, workerQueueTimeoutMs: 45000, searchTimeoutMs: 45000, idempotencyTtlHours: 48, quarantineMinutes: 20, circuitWindowMinutes: 10 };
  assert.equal((await update(f, changes, false)).status, 401);
  const response = await update(f, changes); assert.equal(response.status, 200);
  const saved = (await response.json()).settings;
  for (const [key, value] of Object.entries(changes)) assert.equal(saved[key], value);
  assert.deepEqual(new Store(f.dir).state.settings, saved);
  for (const bad of [{ maxBodyMb: 33 }, { maxImages: -1 }, { imageTokenReserve: -1 }, { maxInputDepth: 101 }, { uploadTimeoutMs: 0 }, { firstByteTimeoutMs: -1 }, { workerQueueTimeoutMs: -1 }, { searchTimeoutMs: 0 }, { idempotencyTtlHours: 0 }, { quarantineMinutes: 0 }, { circuitWindowMinutes: 0 }]) {
    assert.equal((await update(f, bad)).status, 400);
    assert.deepEqual(f.store.state.settings, saved);
  }
  const status = await (await f.request('/api/status', undefined, { admin: true })).json(); assert.equal(status.limitsSettingsLoaded, true);
  assert.equal(settingsWithProtection({ maxInputTokens: 131072, maxOutputTokens: 8192, region: 'global' }).maxBodyMb, 8);
});

test('configured images, reserves and nesting limits apply without bypassing text input limits', () => {
  const image = { input: [{ type: 'input_image', image_url: 'https://example.invalid/image' }] };
  assert.throws(() => constrainPayload(image, { ...defaults, maxImages: 0 }), { code: 'TOO_MANY_IMAGES' });
  assert.equal(constrainPayload(image, { ...defaults, imageTokenReserve: 100 }).inputTokens + 100, constrainPayload(image, { ...defaults, imageTokenReserve: 200 }).inputTokens);
  let nested = 'hello'; for (let i = 0; i < 15; i++) nested = { item: nested };
  assert.throws(() => constrainPayload({ input: nested }, { ...defaults, maxInputDepth: 10 }), { code: 'INPUT_TOO_DEEP' });
  assert.doesNotThrow(() => constrainPayload({ input: nested }, { ...defaults, maxInputDepth: 30 }));
});

test('request size changes affect new requests and oversize input never starts a worker', async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  await update(f, { maxBodyMb: 1, maxInputTokens: 2000000 });
  const response = await f.request('/v1/chat/completions', chat('x'.repeat(1100000)));
  assert.equal(response.status, 413); assert.equal((await response.json()).error.code, 'BODY_TOO_LARGE');
  assert.equal(f.workers.running.size, 0);
  await update(f, { maxBodyMb: 2 });
  const count = await f.request('/v1/messages/count_tokens', chat('x'.repeat(1100000)));
  assert.equal(count.status, 200); await count.text(); assert.equal(f.state.calls.length, 0);
});

test('slow uploads use the configured total deadline and close the connection', async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  await update(f, { uploadTimeoutMs: 1000 });
  const started = Date.now();
  await new Promise((resolve, reject) => {
    const req = httpRequest(f.base + '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + f.store.keys.apiToken, 'content-type': 'application/json', 'content-length': 10000 } });
    const deadline = setTimeout(() => { req.destroy(); reject(new Error('Upload deadline did not apply')); }, 4000);
    req.on('error', () => { clearTimeout(deadline); resolve(); });
    req.write('{"messages":[');
  });
  assert.ok(Date.now() - started >= 900); assert.equal(f.workers.running.size, 0);
});

test('first-byte changes reach an already running worker and caller headers cannot override them', { timeout: 15000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const warm = await f.request('/v1/chat/completions', chat()); assert.equal(warm.status, 200); await warm.text();
  const pid = [...f.workers.running.values()][0].child.pid;
  f.state.headerDelayMs = 1300;
  await update(f, { firstByteTimeoutMs: 1000 });
  const timed = await f.request('/v1/chat/completions', chat('timeout'));
  assert.ok(timed.status >= 400, await timed.text());
  await update(f, { firstByteTimeoutMs: 2000 });
  const accepted = await f.request('/v1/chat/completions', chat('accept'), { headers: { 'x-pool-first-byte-timeout-ms': '1' } });
  assert.equal(accepted.status, 200, await accepted.text());
  assert.equal([...f.workers.running.values()][0].child.pid, pid);
  assert.equal(f.state.calls.length, 3);
});

test('search deadline changes apply independently of the overall timeout', { timeout: 10000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); f.state.searchDelayMs = 1300;
  await update(f, { searchTimeoutMs: 1000 });
  const timed = await f.request('/v1/web_search', { query: 'example' }); assert.ok(timed.status >= 400, await timed.text());
  await update(f, { searchTimeoutMs: 2000 });
  const accepted = await f.request('/v1/web_search', { query: 'other example' }); assert.equal(accepted.status, 200, await accepted.text());
  assert.equal(f.state.calls.length, 2);
});

test('deduplication, quarantine and circuit windows use saved settings and retain pending operations', async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  Object.assign(f.store.state.settings, { idempotencyTtlHours: 2, quarantineMinutes: 2, circuitWindowMinutes: 2 });
  let now = 100000000;
  const guard = new Protection(f.store, { now: () => now });
  const operation = guard.beginOperation('u', 'pending', 'hash', 'r');
  const finished = guard.beginOperation('u', 'finished', 'hash2', 'r2'); guard.operationSent(finished, 'a'); guard.finishOperation(finished, { ok: true, status: 200 });
  now += 3600001;
  assert.throws(() => guard.beginOperation('u', 'finished', 'hash2', 'r3'), { code: 'DUPLICATE_OPERATION' });
  now += 3600001;
  assert.throws(() => guard.beginOperation('u', 'pending', 'hash', 'r4'), { code: 'DUPLICATE_OPERATION' });
  guard.beginOperation('u', 'finished', 'hash2', 'r5'); assert.ok(guard.state.operations[operation]);
  guard.report({ id: 'a', region: 'cn' }, 'm', 'content1', { kind: 'channel' });
  now += 120001;
  assert.doesNotThrow(() => guard.checkRejection('content1'));
  guard.report({ id: 'b', region: 'cn' }, 'm', 'content2', { kind: 'channel' });
  assert.equal(guard.checkCircuit({ region: 'cn' }, 'm'), true);
  guard.report({ id: 'a', region: 'cn' }, 'm', 'content3', { kind: 'channel' });
  assert.equal(guard.checkCircuit({ region: 'cn' }, 'm'), false);
  const disk = JSON.parse(readFileSync(join(f.dir, 'protection.json'), 'utf8')); assert.equal(disk.rejected.content3.until, now + 120000);
});
