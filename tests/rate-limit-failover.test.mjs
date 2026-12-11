import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.mjs';
import { Protection } from '../src/protection.mjs';

const cases = [
  ['/v1/chat/completions', { messages: [{ role: 'user', content: 'test' }] }],
  ['/v1/messages', { messages: [{ role: 'user', content: 'test' }], max_tokens: 100 }],
  ['/v1/responses', { input: 'test' }],
];

for (const [path, input] of cases) for (const stream of [false, true]) {
  test(`explicit 429 falls back before client output: ${path}, stream=${stream}`, { timeout: 30000 }, async (t) => {
    const f = await fixture(); t.after(() => f.close());
    f.state.accountModes.set('user-0', 'rate-limit');
    const payload = { model: 'mock-model', ...input, stream };
    const options = { headers: { 'x-pool-user': 'person', 'idempotency-key': 'one-step', 'x-conversation-id': 'session' } };
    const response = await f.request(path, payload, options);
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.text(); assert.match(text, /hello user-1/); assert.doesNotMatch(text, /rate limited/);
    assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-1']);
    assert.equal(f.state.calls[0].body.conversation_id, f.state.calls[1].body.conversation_id);
    // The response and both ledger attempts share one logical operation.
    assert.equal(f.store.rows.length, 2); const [rejected, success] = f.store.rows;
    assert.equal(rejected.requestId, success.requestId); assert.equal(success.requestId, response.headers.get('x-pool-request-id'));
    assert.equal(rejected.willRetry, true); assert.equal(rejected.failureKind, 'rate_limit'); assert.equal(rejected.upstreamCode, '14003');
    assert.equal(success.ok, true); assert.equal(success.attempt, 2);
    const repeated = await f.request(path, payload, options); assert.equal(repeated.status, 409);
    assert.equal((await repeated.json()).error.operation.state, 'completed'); assert.equal(f.state.calls.length, 2);
    assert.equal(f.service.protection.activeUsers.size, 0); assert.equal(f.service.admitted, 0);
    assert.ok([...f.service.scheduler.states.values()].every((s) => s.inFlight === 0));
    const rows = f.service.protection.state.days[f.service.protection.day()];
    assert.equal(rows.total.requests, 2); assert.equal(rows.total.tokens, rejected.reservedTokens + success.inputTokens + success.outputTokens);
    assert.equal(rows['a:' + rejected.accountId].tokens, rejected.reservedTokens, 'unknown rejected usage stays reserved');
    assert.equal(rows['a:' + success.accountId].tokens, success.inputTokens + success.outputTokens);
    assert.equal(new Protection(f.store).snapshot().total.tokens, rows.total.tokens);
    assert.equal((await (await f.request('/api/status', undefined, { admin: true })).json()).rateLimitFailoverLoaded, true);
  });
}

test('all accounts limited stops after three distinct accounts and preserves final Retry-After', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 5 }); t.after(() => f.close()); f.state.mode = 'rate-limit';
  const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] });
  assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), '2'); await response.text();
  assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-1', 'user-2']);
  assert.deepEqual(f.store.rows.map((r) => r.attempt), [1, 2, 3]);
  assert.ok(f.store.state.accounts.slice(0, 3).every((a) => f.service.scheduler.state(a.id).cooldownUntil > Date.now()));
  assert.equal(f.service.protection.activeUsers.size, 0);
});

for (const setting of ['totalDailyRequests', 'userDailyRequests', 'taskMaxRequests']) {
  test(`fallback respects ${setting} without dispatching an extra attempt`, { timeout: 30000 }, async (t) => {
    const f = await fixture(); t.after(() => f.close()); f.state.accountModes.set('user-0', 'rate-limit');
    f.store.state.settings[setting] = 1;
    const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] }, { headers: { 'x-pool-task': 'task' } });
    assert.equal(response.status, 429); await response.text(); assert.equal(f.state.calls.length, 1);
    assert.equal(f.service.protection.snapshot().total.requests, 1); assert.equal(f.service.protection.activeUsers.size, 0);
  });
}

test('explicit retry:false prevents account fallback on an upstream 429', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.accountModes.set('user-0', 'rate-limit-no-retry');
  const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] });
  assert.equal(response.status, 429); assert.equal(response.headers.get('x-pool-retryable'), 'false'); await response.text();
  assert.equal(f.state.calls.length, 1);
});

test('an unavailable alternate account returns the original 429 without waiting for cooldown', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); f.state.mode = 'rate-limit';
  const started = Date.now(); const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] });
  assert.equal(response.status, 429); await response.text(); assert.equal(f.state.calls.length, 1);
  assert.ok(Date.now() - started < 5000); assert.equal(f.service.scheduler.waiting.length, 0);
});

test('fallback releases the old slot with total concurrency one and skips an exhausted account', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  Object.assign(f.store.state.settings, { maxTotalConcurrent: 1, accountDailyRequests: 1 });
  f.state.accountModes.set('user-0', 'rate-limit');
  f.service.protection.change((next) => { next.days[f.service.protection.day()] = { ['a:' + f.store.state.accounts[1].id]: { requests: 1, tokens: 0, credits: 0 } }; });
  const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] });
  assert.equal(response.status, 200); assert.match(await response.text(), /hello user-2/);
  assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-2']);
  assert.equal(f.service.protection.snapshot().total.requests, 2); assert.equal(f.service.admitted, 0);
});

test('an ambiguous failure on the fallback account stops without trying a third account', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  f.state.accountModes.set('user-0', 'rate-limit'); f.state.accountModes.set('user-1', 'server-error');
  const response = await f.request('/v1/chat/completions', { model: 'mock-model', ...cases[0][1] });
  assert.equal(response.status, 503); await response.text();
  assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-1']);
  assert.equal(f.service.protection.activeUsers.size, 0); assert.equal(f.service.protection.snapshot().total.requests, 2);
});

test('cancelling the fallback stream retains its operation and never dispatches another account', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.delayMs = 500;
  f.state.accountModes.set('user-0', 'rate-limit'); const controller = new AbortController();
  const payload = { model: 'mock-model', ...cases[0][1], stream: true };
  const options = { headers: { 'x-pool-user': 'person', 'idempotency-key': 'cancel-step' } };
  const response = await f.request('/v1/chat/completions', payload, { ...options, signal: controller.signal });
  await response.body.getReader().read(); controller.abort();
  for (let i = 0; i < 100 && f.service.admitted; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-1']);
  assert.equal(f.service.admitted, 0); assert.equal(f.service.protection.activeUsers.size, 0);
  const repeated = await f.request('/v1/chat/completions', payload, options);
  assert.equal(repeated.status, 409); assert.equal((await repeated.json()).error.operation.state, 'unknown');
  assert.equal(f.state.calls.length, 2);
});
