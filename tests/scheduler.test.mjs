import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../src/scheduler.mjs';
import { defaults as productionDefaults } from '../src/store.mjs';
const defaults = { ...productionDefaults, accountRpm: 0, totalRpm: 0, accountMinIntervalMs: 0, maxTotalConcurrent: 1024 };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const accounts = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
test('300 sequential requests distribute exactly 100 per account', async () => {
  const scheduler = new Scheduler(() => defaults);
  const counts = { A: 0, B: 0, C: 0 };
  for (let i = 0; i < 300; i++) { const lease = await scheduler.acquire(() => accounts, 'm'); counts[lease.account.id]++; lease.release(); lease.release(); }
  assert.deepEqual(counts, { A: 100, B: 100, C: 100 });
  assert.equal(scheduler.state('A').inFlight, 0); scheduler.close();
});
test('rotation stays fair when consecutive requests have different candidate lists', async () => {
  const scheduler = new Scheduler(() => defaults);
  const [A, , C] = accounts; const counts = {};
  for (let i = 0; i < 600; i++) {
    // x is only on A and C (per-account catalogs); y is on every account.
    const [model, list] = i % 2 ? ['y', accounts] : ['x', [A, C]];
    const lease = await scheduler.acquire(() => list, model);
    counts[model + ':' + lease.account.id] = (counts[model + ':' + lease.account.id] || 0) + 1; lease.release();
  }
  // A single shared cursor sent every x to A and never picked C at all.
  assert.equal(counts['x:A'], 150); assert.equal(counts['x:C'], 150);
  for (const id of ['A', 'B', 'C']) assert.ok(Object.keys(counts).some((key) => key.endsWith(':' + id)), JSON.stringify(counts));
  scheduler.close();
});
test('reservations are atomic across concurrent arrivals, and bounded queues drain', async () => {
  const scheduler = new Scheduler(() => ({ ...defaults, maxConcurrent: 1, queueLimit: 30 }));
  const peak = new Map();
  await Promise.all(Array.from({ length: 30 }, async () => {
    const lease = await scheduler.acquire(() => accounts, 'm');
    peak.set(lease.account.id, Math.max(peak.get(lease.account.id) || 0, scheduler.state(lease.account.id).inFlight));
    await delay(5); lease.release();
  }));
  assert.deepEqual([...peak.values()], [1, 1, 1]); assert.equal(scheduler.waiting.length, 0); scheduler.close();
});
test('queue overflow, cancellation and pause do not leak a reservation', async () => {
  const scheduler = new Scheduler(() => ({ ...defaults, maxConcurrent: 1, queueLimit: 1 }));
  let available = [accounts[0]];
  const first = await scheduler.acquire(() => available, 'm');
  const controller = new AbortController();
  const waiting = scheduler.acquire(() => available, 'm', controller.signal);
  await assert.rejects(scheduler.acquire(() => available, 'm'), { code: 'POOL_QUEUE_FULL' });
  controller.abort(); await assert.rejects(waiting, { code: 'CLIENT_ABORTED' });
  assert.equal(scheduler.state('A').inFlight, 1);
  const pausedWait = scheduler.acquire(() => available, 'm'); available = []; scheduler.wake();
  await assert.rejects(pausedWait, { code: 'NO_ELIGIBLE_ACCOUNT' });
  first.release(); assert.equal(scheduler.state('A').inFlight, 0); scheduler.close();
});
test('cooldown is per account; model denial does not block other models', async () => {
  const scheduler = new Scheduler(() => ({ ...defaults, queueTimeoutMs: 1000 }));
  scheduler.report('A', { status: 429, retryAfterMs: 120 });
  const b = await scheduler.acquire(() => accounts, 'm'); assert.equal(b.account.id, 'B'); b.release();
  const queued = scheduler.acquire(() => [accounts[0]], 'm');
  const a = await queued; assert.equal(a.account.id, 'A'); a.release();
  scheduler.report('A', { kind: 'model', model: 'm', status: 403 });
  const other = await scheduler.acquire(() => [accounts[0]], 'another-model'); other.release();
  scheduler.reset('A'); assert.equal(scheduler.state('A').deniedModels.size, 0); scheduler.close();
});
test('an unexplained 403 cools the account; an account rejection takes it out until reset', async () => {
  const scheduler = new Scheduler(() => defaults);
  scheduler.report('A', { status: 403, kind: 'forbidden' }); scheduler.report('B', { status: 403, kind: 'account' });
  assert.ok(scheduler.state('A').cooldownUntil > Date.now()); assert.equal(scheduler.state('B').blocked, 'account');
  const c = await scheduler.acquire(() => accounts, 'm'); assert.equal(c.account.id, 'C'); c.release();
  scheduler.reset('B'); const b = await scheduler.acquire(() => accounts.slice(1), 'm'); assert.equal(b.account.id, 'B'); b.release();
  scheduler.close();
});
test('a full queue for a busy model does not turn away a request an idle account can serve', async () => {
  const scheduler = new Scheduler(() => ({ ...defaults, maxConcurrent: 1, queueLimit: 2 }));
  const [A, B] = accounts;
  const busy = await scheduler.acquire(() => [A], 'x');
  const queued = [scheduler.acquire(() => [A], 'x'), scheduler.acquire(() => [A], 'x')];
  const idle = await scheduler.acquire(() => [B], 'y'); assert.equal(idle.account.id, 'B');
  await assert.rejects(scheduler.acquire(() => [A], 'x'), { code: 'POOL_QUEUE_FULL' });
  // Queued requests keep their order once A frees up.
  busy.release(); const next = await queued[0]; assert.equal(next.account.id, 'A');
  idle.release(); next.release(); (await queued[1]).release(); scheduler.close();
});
test('waiting expires, shutdown rejects queued requests', async () => {
  const scheduler = new Scheduler(() => ({ ...defaults, maxConcurrent: 1, queueTimeoutMs: 30 }));
  const first = await scheduler.acquire(() => [accounts[0]], 'm');
  await assert.rejects(scheduler.acquire(() => [accounts[0]], 'm'), { code: 'POOL_WAIT_TIMEOUT' });
  const queued = scheduler.acquire(() => [accounts[0]], 'm'); scheduler.close();
  await assert.rejects(queued, { code: 'POOL_STOPPED' }); first.release();
});
