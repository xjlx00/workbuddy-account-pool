import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.mjs';
import { createPoolServer } from '../src/server.mjs';
import { Protection } from '../src/protection.mjs';
import { callPool } from '../examples/project-client.mjs';

const chat = (text = 'test', extra = {}) => ({ model: 'mock-model', messages: [{ role: 'user', content: text }], ...extra });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await delay(10); } assert.fail('condition did not become true'); }
const user = (id, key) => ({ headers: { 'x-pool-user': id, ...(key ? { 'idempotency-key': key } : {}) } });

test('duplicate and conflicting operation IDs never reach another worker, including after completion', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.delayMs = 150;
  const first = f.request('/v1/chat/completions', chat(), user('u1', 'job-1'));
  await until(() => f.state.calls.length === 1);
  const duplicate = await f.request('/v1/chat/completions', chat(), user('u1', 'job-1')); assert.equal(duplicate.status, 409); assert.equal((await duplicate.json()).error.code, 'DUPLICATE_OPERATION');
  const conflict = await f.request('/v1/chat/completions', chat('other content'), user('u1', 'job-1')); assert.equal(conflict.status, 409); assert.equal((await conflict.json()).error.code, 'IDEMPOTENCY_CONFLICT');
  const response = await first; assert.equal(response.status, 200); await response.text();
  const completed = await f.request('/v1/chat/completions', chat(), user('u1', 'job-1')); assert.equal(completed.status, 409); assert.equal((await completed.json()).error.operation.state, 'completed');
  assert.equal(f.state.calls.length, 1);
  const otherUser = await f.request('/v1/chat/completions', chat(), user('u2', 'job-1')); assert.equal(otherUser.status, 200); await otherUser.text(); assert.equal(f.state.calls.length, 2);
  assert.equal(JSON.stringify(f.store.rows).includes('job-1'), false); assert.equal(JSON.stringify(f.store.rows).includes('"u1"'), false);
});

test('project mode requires trusted caller IDs and operation IDs before workers start; bad budgets do not dispatch', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); Object.assign(f.store.state.settings, { requireUserId: true, requireIdempotencyKey: true });
  const missingUser = await f.request('/v1/chat/completions', chat()); assert.equal(missingUser.status, 400); assert.equal((await missingUser.json()).error.code, 'USER_ID_REQUIRED');
  const missingKey = await f.request('/v1/chat/completions', chat(), user('u1')); assert.equal(missingKey.status, 400); assert.equal((await missingKey.json()).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  const excessive = await f.request('/v1/chat/completions', chat('x'.repeat(f.store.state.settings.maxInputTokens)), user('u1', 'large')); assert.equal(excessive.status, 413); await excessive.text();
  const output = await f.request('/v1/chat/completions', chat('hello', { max_tokens: 100000 }), user('u1', 'output')); assert.equal(output.status, 400); await output.text();
  assert.equal(f.workers.running.size, 0); assert.equal(f.state.calls.length, 0);
});

test('all three protocols enforce user budgets, preserve output caps and namespace conversation IDs', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); Object.assign(f.store.state.settings, { userDailyRequests: 1, defaultOutputTokens: 120, maxOutputTokens: 200 });
  const cases = [ ['/v1/chat/completions', chat()], ['/v1/messages', { model: 'mock-model', messages: [{ role: 'user', content: 'hello' }], max_tokens: 150 }], ['/v1/responses', { model: 'mock-model', input: 'hello', max_output_tokens: 180 }] ];
  for (const [i, [path, payload]] of cases.entries()) {
    const options = user('person-' + i, 'job'); options.headers['x-conversation-id'] = 'same-session';
    const response = await f.request(path, payload, options); assert.equal(response.status, 200, await response.clone().text()); await response.text();
    assert.equal(f.state.calls.at(-1).body.max_tokens, [120, 150, 180][i]);
    const overBudget = await f.request(path, payload, user('person-' + i, 'another-job')); assert.equal(overBudget.status, 429); assert.equal((await overBudget.json()).error.code, 'DAILY_BUDGET_EXCEEDED');
  }
  assert.equal(f.state.calls.length, 3); assert.equal(new Set(f.state.calls.map((call) => call.body.conversation_id)).size, 3);
  assert.ok(f.store.rows.filter((row) => row.ok).every((row) => row.callerId?.length === 64 && row.reservedTokens > 0));
});

test('one busy user cannot occupy other users slots and total concurrency remains bounded', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); Object.assign(f.store.state.settings, { userMaxConcurrent: 1, maxTotalConcurrent: 2 }); f.state.delayMs = 100;
  const first = f.request('/v1/chat/completions', chat('one'), user('u1', 'one'));
  await until(() => f.state.calls.length === 1);
  const busy = await f.request('/v1/chat/completions', chat('two'), user('u1', 'two')); assert.equal(busy.status, 429); assert.equal((await busy.json()).error.code, 'USER_BUSY');
  const others = Array.from({ length: 6 }, (_, i) => f.request('/v1/chat/completions', chat('user ' + i), user('other-' + i, 'job')));
  for (const response of await Promise.all([first, ...others])) { assert.equal(response.status, 200); await response.text(); }
  assert.ok(f.state.peakTotal <= 2); assert.equal(f.service.protection.activeUsers.size, 0); assert.equal(f.service.scheduler.waiting.length, 0);
});

test('per-account spacing still holds when a cached worker has to restart before dispatch', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  await (await f.request('/v1/models')).text(); await f.workers.stop(f.store.state.accounts[0].id);
  Object.assign(f.store.state.settings, { accountMinIntervalMs: 120, maxConcurrent: 3 });
  const responses = await Promise.all(Array.from({ length: 3 }, (_, i) => f.request('/v1/chat/completions', chat('call ' + i), user('u' + i, 'job'))));
  for (const response of responses) { assert.equal(response.status, 200); await response.text(); }
  for (let i = 1; i < f.state.calls.length; i++) assert.ok(f.state.calls[i].at - f.state.calls[i - 1].at >= 110, JSON.stringify(f.state.calls.map((call) => call.at)));
});

test('6003 cools the selected account and the ledger retains the business code', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.mode = 'business-rate-limit';
  const response = await f.request('/v1/chat/completions', chat(), user('u', 'job-1')); assert.equal(response.status, 400); await response.text();
  const row = f.store.rows.at(-1); assert.equal(row.upstreamCode, '6003'); assert.equal(row.failureKind, 'rate_limit'); assert.ok(f.service.scheduler.state(row.accountId).cooldownUntil > Date.now());
  f.state.mode = 'normal'; const other = await f.request('/v1/chat/completions', chat(), user('u', 'job-2')); assert.equal(other.status, 200); await other.text(); assert.equal(f.state.calls.at(-1).uid, 'user-1');
});

test('account budgets select remaining accounts and global RPM rejects queued excess without leaking reservations', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.store.state.settings.accountDailyRequests = 1;
  for (let i = 0; i < 3; i++) { const response = await f.request('/v1/chat/completions', chat(), user('u', 'job-' + i)); assert.equal(response.status, 200); await response.text(); }
  const exhausted = await f.request('/v1/chat/completions', chat(), user('u', 'job-3')); assert.equal(exhausted.status, 429); assert.equal((await exhausted.json()).error.code, 'DAILY_BUDGET_EXCEEDED'); assert.equal(f.state.calls.length, 3);
  f.store.state.settings.accountDailyRequests = 0; f.store.state.settings.totalRpm = 1; f.store.state.settings.queueTimeoutMs = 100;
  const limited = await f.request('/v1/chat/completions', chat(), user('u', 'job-4')); assert.equal(limited.status, 429); assert.equal((await limited.json()).error.code, 'POOL_WAIT_TIMEOUT');
  assert.equal(f.state.calls.length, 3); assert.equal(f.service.protection.snapshot().total.requests, 3); assert.equal(f.service.protection.activeUsers.size, 0);
});

test('Messages and Responses streaming channel failures retain the original code and quarantine retries', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.mode = 'channel';
  const cases = [['/v1/messages', { model: 'mock-model', messages: [{ role: 'user', content: 'hello' }], max_tokens: 100, stream: true }], ['/v1/responses', { model: 'mock-model', input: 'hello', stream: true }]];
  for (const [i, [path, payload]] of cases.entries()) {
    const response = await f.request(path, payload, user('u' + i, 'one')); assert.match(await response.text(), /error|failed/);
    await until(() => f.store.rows.filter((row) => row.accountId).length === i + 1);
    const row = f.store.rows.at(-1); assert.equal(row.failureKind, 'channel'); assert.equal(row.upstreamCode, '11128'); assert.equal(row.retryable, false);
    const repeated = await f.request(path, payload, user('u' + i, 'two')); assert.equal(repeated.status, 403); assert.equal((await repeated.json()).error.code, 'REQUEST_QUARANTINED');
  }
  assert.equal(f.state.calls.length, 2);
});

test('channel failures quarantine identical requests and pause only the affected region after two accounts reject', { timeout: 30000 }, async (t) => {
  const f = await fixture({ regions: ['global', 'global', 'cn'] }); t.after(() => f.close()); f.state.mode = 'channel';
  const first = await f.request('/v1/chat/completions', chat('bad one'), user('u1', 'one')); assert.equal(first.status, 400); await first.text();
  assert.equal(f.store.rows.at(-1).failureKind, 'channel'); assert.equal(f.store.rows.at(-1).retryable, false);
  const repeated = await f.request('/v1/chat/completions', chat('bad one'), user('u2', 'two')); assert.equal(repeated.status, 403); assert.equal((await repeated.json()).error.code, 'REQUEST_QUARANTINED'); assert.equal(f.state.calls.length, 1);
  const second = await f.request('/v1/chat/completions', chat('bad two'), user('u2', 'three')); assert.equal(second.status, 400); await second.text();
  assert.equal(f.service.protection.state.circuits['global:mock-model'].blocked, true);
  f.state.mode = 'normal'; const domestic = await f.request('/v1/chat/completions', chat('new clean request'), user('u3', 'four')); assert.equal(domestic.status, 200); await domestic.text(); assert.equal(f.state.calls.at(-1).uid, 'user-2');
  f.service.updateAccount(f.store.state.accounts[2].id, { enabled: false });
  const paused = await f.request('/v1/chat/completions', chat('another clean request'), user('u3', 'five')); assert.equal(paused.status, 503); assert.equal((await paused.json()).error.code, 'CIRCUIT_OPEN');
  assert.equal((await f.request('/api/protection/resume', { key: 'global:mock-model' })).status, 401);
  const resume = await f.request('/api/protection/resume', { key: 'global:mock-model' }, { admin: true }); assert.equal(resume.status, 200); await resume.text(); assert.equal(f.service.protection.state.circuits['global:mock-model'], undefined);
});

test('an explicit upstream retry:false reaches the caller and prevents a fresh automatic retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.state.mode = 'no-retry';
  const response = await f.request('/v1/chat/completions', chat(), user('u', 'one')); assert.equal(response.status, 400); assert.equal(response.headers.get('x-pool-retryable'), 'false'); assert.equal((await response.json()).error.retryable, false);
  assert.equal(f.store.rows.at(-1).upstreamCode, '11133'); assert.equal(f.state.calls.length, 1);
  const again = await f.request('/v1/chat/completions', chat(), user('u', 'two')); assert.equal(again.status, 403); await again.text(); assert.equal(f.state.calls.length, 1);
});

test('missing usage and cancelled streams retain reserves and operation state through reload', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); f.state.mode = 'missing-usage';
  const response = await f.request('/v1/chat/completions', chat('no usage'), user('u', 'one')); assert.equal(response.status, 200); await response.text();
  assert.ok(f.service.protection.snapshot().total.tokens > 1000); assert.ok(f.service.protection.snapshot().total.credits > 1);
  f.state.mode = 'normal'; f.state.delayMs = 500;
  const controller = new AbortController(); const streaming = await f.request('/v1/chat/completions', chat('cancel', { stream: true }), { ...user('u', 'two'), signal: controller.signal });
  await streaming.body.getReader().read(); controller.abort(); await until(() => f.store.rows.length === 2);
  assert.equal(f.store.rows.at(-1).failureKind, 'cancelled'); assert.equal(f.service.protection.activeUsers.size, 0);
  const reloaded = new Protection(f.store); assert.ok(reloaded.snapshot().total.tokens > 2000);
  const repeated = await f.request('/v1/chat/completions', chat('cancel', { stream: true }), user('u', 'two')); assert.equal(repeated.status, 409); assert.equal((await repeated.json()).error.operation.state, 'unknown'); assert.equal(f.state.calls.length, 2);
});

test('a proven worker-side validation failure refunds reserves and releases the unused operation ID', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const tool = { type: 'function', function: { name: 'duplicate', parameters: { type: 'object', properties: {} } } };
  const invalid = await f.request('/v1/chat/completions', chat('hello', { tools: [tool, tool] }), user('u', 'same-job')); assert.equal(invalid.status, 400); await invalid.text();
  assert.equal(f.state.calls.length, 0); assert.equal(f.service.protection.snapshot().total.tokens, 0); assert.equal(f.service.protection.snapshot().total.credits, 0);
  const fixed = await f.request('/v1/chat/completions', chat('hello'), user('u', 'same-job')); assert.equal(fixed.status, 200); await fixed.text(); assert.equal(f.state.calls.length, 1);
});

test('metadata queries share a server cache and a claim invalidates its balance', { timeout: 30000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); const id = f.store.state.accounts[0].id;
  for (const kind of ['quota', 'checkin']) {
    const responses = await Promise.all(Array.from({ length: 4 }, () => f.request(`/api/accounts/${id}/${kind}`, undefined, { admin: true })));
    for (const response of responses) { assert.equal(response.status, 200); await response.text(); }
  }
  assert.equal(f.state.quotaCalls.length, 1); assert.equal(f.state.checkinStatusCalls.length, 1); assert.equal(f.state.checkinCalls.length, 0);
  await (await f.request(`/api/accounts/${id}/checkin`, {}, { admin: true })).text();
  const balance = await f.request(`/api/accounts/${id}/quota`, undefined, { admin: true }); assert.equal((await balance.json()).quota.total, 1000); assert.equal(f.state.quotaCalls.length, 2);
});

test('the backend helper supplies stable user/task IDs and a task loop stops without blocking another task', { timeout: 30000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); Object.assign(f.store.state.settings, { requireUserId: true, requireIdempotencyKey: true, taskMaxRequests: 2 });
  const call = (taskId, requestId) => callPool({ userId: 'authenticated-user', requestId, taskId, payload: chat(), baseUrl: f.base + '/v1', apiKey: f.store.keys.apiToken });
  for (let i = 0; i < 2; i++) { const response = await call('task-a', 'step-' + i); assert.equal(response.status, 200); await response.text(); }
  const loop = await call('task-a', 'step-2'); assert.equal(loop.status, 429); assert.equal((await loop.json()).error.code, 'TASK_STEP_LIMIT');
  const other = await call('task-b', 'step-3'); assert.equal(other.status, 200); await other.text(); assert.equal(f.state.calls.length, 3);
  assert.equal(f.state.calls[0].body.conversation_id, f.state.calls[1].body.conversation_id); assert.notEqual(f.state.calls[0].body.conversation_id, f.state.calls[2].body.conversation_id);
});

test('the API-only listener cannot expose management even with an admin token or rewritten Host', { timeout: 30000 }, async (t) => {
  const f = await fixture(); const server = createPoolServer(f.service, { apiOnly: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await f.close(); });
  for (const path of ['/', '/app.js', '/api/status', '/api/connection']) { const response = await fetch(base + path, { headers: { authorization: 'Bearer ' + f.store.keys.adminToken } }); assert.equal(response.status, 403); await response.text(); }
  const adminChat = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + f.store.keys.adminToken } }); assert.equal(adminChat.status, 401); await adminChat.text();
  const models = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + f.store.keys.apiToken } }); assert.equal(models.status, 200); await models.text();
  const forwarded = await f.request('/api/status', undefined, { admin: true, headers: { 'x-forwarded-for': '203.0.113.1' } }); assert.equal(forwarded.status, 403); await forwarded.text();
});
