import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures.mjs';
import { workerEnvironment } from '../src/workers.mjs';
import { defaults } from '../src/store.mjs';

const chat = (extra = {}) => ({ model: 'mock-model', messages: [{ role: 'user', content: 'test' }], ...extra });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(check, timeout = 5000) { const deadline = Date.now() + timeout; while (!check()) { if (Date.now() > deadline) assert.fail('condition timed out'); await delay(30); } }

test('three real workers: 300 new conversations evenly distributed; management does not advance the rotation', { timeout: 120000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  const catalog = await f.request('/v1/models'); assert.equal(catalog.status, 200); assert.ok((await catalog.json()).data.some((m) => m.id === 'mock-model'));
  for (let i = 0; i < 300; i++) {
    if (i % 30 === 0) assert.equal((await f.request('/api/status', undefined, { admin: true })).status, 200);
    // A distinct first message makes each request a new conversation; repeats of one would stay on one account.
    const response = await f.request('/v1/chat/completions', chat({ messages: [{ role: 'user', content: 'conversation ' + i }] }));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    assert.match((await response.json()).choices[0].message.content, /hello user-/);
  }
  const count = Object.fromEntries(['user-0', 'user-1', 'user-2'].map((uid) => [uid, f.state.calls.filter((c) => c.uid === uid).length]));
  assert.deepEqual(count, { 'user-0': 100, 'user-1': 100, 'user-2': 100 });
  assert.equal(f.store.rows.length, 300);
  assert.ok(f.store.rows.every((r) => r.upstreamAttempts === 1 && r.inputTokens === 10 && r.outputTokens === 5));
  assert.equal(JSON.stringify(f.store.rows).includes('hello user-'), false);
});
test('all three chat protocols, streaming, alias mapping and isolated model selection', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  for (const [path, payload] of [
    ['/v1/chat/completions', chat({ stream: true })],
    ['/v1/messages', { model: 'claude-sonnet-4', max_tokens: 100, messages: [{ role: 'user', content: 'test' }] }],
    ['/v1/messages', { model: 'claude-haiku-4', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'test' }] }],
    ['/v1/responses', { model: 'gpt-5', input: 'test' }],
    ['/v1/responses', { model: 'gpt-5-mini', input: 'test', stream: true }],
  ]) {
    const res = await f.request(path, payload); const text = await res.text(); assert.equal(res.status, 200, text); assert.match(text, /hello/);
  }
  assert.deepEqual(f.state.calls.map((c) => c.body.model), ['mock-model', 'mock-model', 'mock-fast', 'mock-model', 'mock-fast']);
  for (let i = 0; i < 4; i++) { const res = await f.request('/v1/chat/completions', chat({ model: 'only-first' })); assert.equal(res.status, 200); await res.text(); }
  assert.ok(f.state.calls.slice(-4).every((c) => c.uid === 'user-0'));
  const before = f.state.calls.length;
  const count = await f.request('/v1/messages/count_tokens', { model: 'mock-model', messages: [{ role: 'user', content: 'test' }] }); assert.equal(count.status, 200); await count.text();
  assert.equal(f.state.calls.length, before);
  // A catalog id shaped like a client alias is used as-is, not swapped for the default model.
  const exact = await f.request('/v1/responses', { model: 'gpt-5.4', input: 'test' }); assert.equal(exact.status, 200, await exact.clone().text()); await exact.text();
  assert.equal(f.state.calls.at(-1).body.model, 'gpt-5.4');
  // An image earlier in the history must not make a model without a vision flag unroutable.
  const image = await f.request('/v1/chat/completions', chat({ messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and now?' }] }));
  assert.equal(image.status, 200, await image.clone().text()); await image.text();
});
test('429 cools the rejected account and fails over; no retries on 503 or connection uncertainty', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  f.state.accountModes.set('user-0', 'rate-limit'); const limited = await f.request('/v1/chat/completions', chat()); assert.equal(limited.status, 200); await limited.text();
  assert.equal(f.state.calls.length, 2); assert.ok(f.service.scheduler.state(f.store.state.accounts[0].id).cooldownUntil > Date.now());
  assert.ok(f.store.state.accounts.slice(1).every((a) => !(f.service.scheduler.state(a.id).cooldownUntil > Date.now())), 'only the limited account cools');
  // A new conversation continues the rotation past the cooling account (the first one moved to user-1).
  f.state.mode = 'normal'; const next = await f.request('/v1/chat/completions', chat({ messages: [{ role: 'user', content: 'another conversation' }] })); assert.equal(next.status, 200); await next.text(); assert.equal(f.state.calls[2].uid, 'user-2');
  for (const mode of ['server-error', 'disconnect']) {
    f.state.mode = mode; const before = f.state.calls.length;
    const result = await f.request('/v1/chat/completions', chat()); assert.ok(result.status >= 500); await result.text();
    assert.equal(f.state.calls.length, before + 1, 'ambiguous failures must not be replayed');
  }
});
test('stream holds its slot until completion; cancellation frees it and pause excludes future work', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  f.store.state.settings.maxConcurrent = 1; f.state.delayMs = 1200;
  const controller = new AbortController();
  const first = await f.request('/v1/chat/completions', chat({ stream: true }), { signal: controller.signal });
  await first.body.getReader().read();
  assert.equal(f.service.scheduler.state(f.store.state.accounts[0].id).inFlight, 1);
  const pending = f.request('/v1/chat/completions', chat());
  await eventually(() => f.service.scheduler.waiting.length === 1);
  controller.abort(); f.state.delayMs = 0;
  await eventually(() => f.state.disconnected === 1); // the cancellation reached the upstream, not just the client side
  const second = await pending; assert.equal(second.status, 200); await second.text();
  await eventually(() => f.service.scheduler.state(f.store.state.accounts[0].id).inFlight === 0);
  f.service.updateAccount(f.store.state.accounts[0].id, { enabled: false });
  const paused = await f.request('/v1/chat/completions', chat()); assert.equal(paused.status, 503); await paused.text();
  assert.equal(f.state.calls.length, 2);
  // Requests no account could take are still logged, without an account.
  assert.deepEqual([f.store.rows.at(-1).accountId, f.store.rows.at(-1).failureKind, f.store.rows.at(-1).status], [null, 'no_account', 503]);
});
test('credential refresh stays inside its worker; management auth and origin boundaries hold', { timeout: 60000 }, async (t) => {
  const f = await fixture({ expireFirst: true }); t.after(() => f.close());
  const secondId = f.store.state.accounts[1].id; const previous = f.readActive(secondId);
  const res = await f.request('/v1/chat/completions', chat()); assert.equal(res.status, 200); await res.text();
  assert.ok(f.state.refreshes.includes('user-0')); assert.equal(f.readActive(secondId), previous);
  assert.equal((await f.request('/api/status')).status, 401);
  assert.equal((await f.request('/api/settings', { maxConcurrent: 3 }, { admin: true, method: 'PUT', headers: { origin: 'https://evil.example' } })).status, 403);
  f.store.state.settings.region = 'global';
  const other = await f.request('/v1/chat/completions', chat()); assert.equal(other.status, 200); await other.text();
});
test('device login, persistent independent credentials and duplicate detection', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  const account = f.store.addAccount('new');
  const started = await f.request(`/api/accounts/${account.id}/login`, {}, { admin: true }); assert.equal(started.status, 200); assert.match((await started.json()).url, /^https:/);
  const poll = await f.request(`/api/accounts/${account.id}/login`, undefined, { admin: true }); assert.equal(poll.status, 200); const value = await poll.json(); assert.equal(value.status, 'ready'); assert.equal(value.account.uid, 'new-user'); assert.equal(value.account.enabled, true);
  const duplicate = f.store.addAccount('duplicate'); await (await f.request(`/api/accounts/${duplicate.id}/login`, {}, { admin: true })).text();
  const dupResult = await (await f.request(`/api/accounts/${duplicate.id}/login`, undefined, { admin: true })).json(); assert.equal(dupResult.account.enabled, false); assert.equal(dupResult.account.attention, 'duplicate');
  await assert.rejects(async () => f.service.updateAccount(duplicate.id, { enabled: true }), { code: 'DUPLICATE_ACCOUNT' });
  // The duplicate never takes the identity over: the original can be paused, re-enabled and logged in again.
  f.service.updateAccount(account.id, { enabled: false }); assert.equal(f.service.updateAccount(account.id, { enabled: true }).enabled, true);
  await eventually(() => !f.service.catalogPending.has(account.id));
  await (await f.request(`/api/accounts/${account.id}/login`, {}, { admin: true })).text();
  const relogin = await (await f.request(`/api/accounts/${account.id}/login`, undefined, { admin: true })).json(); assert.equal(relogin.account.attention, ''); assert.equal(relogin.account.enabled, true);
  // Deleting the duplicate removes the entry and its credential directory.
  const removed = await f.request(`/api/accounts/${duplicate.id}`, undefined, { admin: true, method: 'DELETE' }); assert.equal(removed.status, 200); assert.equal((await removed.json()).warning, '');
  assert.deepEqual(f.store.state.accounts.map((a) => a.id), [account.id]); assert.equal(existsSync(join(f.dir, 'accounts', duplicate.id)), false);
});
test('search uses one reserved account and truncated streams release capacity', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  const search = await f.request('/v1/web_search', { query: 'local fixture' }); const output = await search.text(); assert.equal(search.status, 200, output);
  assert.equal(f.state.calls.length, 1); assert.equal(f.state.calls[0].kind, 'search');
  const native = await f.request('/v1/messages', { model: 'search-service-placeholder', messages: [{ role: 'user', content: 'search example' }], tools: [{ type: 'web_search_20250305', name: 'web_search' }] }); const nativeOutput = await native.text(); assert.equal(native.status, 200, nativeOutput);
  assert.equal(f.state.calls[1].kind, 'search'); assert.equal(f.state.calls[1].uid, 'user-1');
  f.state.mode = 'truncated'; const res = await f.request('/v1/chat/completions', chat({ stream: true })); await res.text();
  await eventually(() => f.store.rows.length >= 3);
  assert.equal(f.store.rows.at(-1).ok, false); assert.equal(f.service.scheduler.state(f.store.rows.at(-1).accountId).inFlight, 0);
});
test('401 refresh retries same account once and pauses it; model 403 only denies that model', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  f.state.mode = 'auth'; const unauthorized = await f.request('/v1/chat/completions', chat()); assert.equal(unauthorized.status, 502); await unauthorized.text();
  assert.deepEqual(f.state.calls.map((c) => c.uid), ['user-0', 'user-0']); assert.equal(f.store.state.accounts[0].attention, 'auth'); assert.equal(f.store.rows[0].upstreamAttempts, 2);
  f.state.mode = 'model-denied'; const denied = await f.request('/v1/chat/completions', chat()); assert.equal(denied.status, 403); await denied.text();
  assert.equal(f.store.state.accounts[1].attention || '', '');
  assert.equal(f.service.scheduler.state(f.store.state.accounts[1].id).deniedModels.has('mock-model'), true);
  f.state.mode = 'normal'; const another = await f.request('/v1/chat/completions', chat({ model: 'mock-fast' })); assert.equal(another.status, 200); await another.text();
  // The denial is shown on the dashboard, and 刷新模型 lets the account try the model again.
  const deniedId = f.store.state.accounts[1].id;
  const status = await (await f.request('/api/status', undefined, { admin: true })).json();
  assert.deepEqual(status.accounts.find((a) => a.id === deniedId).deniedModels, ['mock-model']);
  const refreshed = await f.request(`/api/accounts/${deniedId}/refresh`, {}, { admin: true }); assert.equal(refreshed.status, 200); await refreshed.text();
  assert.equal(f.service.scheduler.state(deniedId).deniedModels.size, 0);
});
test('a banned account leaves rotation, an unexplained 403 only cools, local rejections never bench', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  f.state.mode = 'banned'; const banned = await f.request('/v1/chat/completions', chat()); assert.equal(banned.status, 403); await banned.text();
  assert.equal(f.store.state.accounts[0].attention, 'account'); assert.equal(f.store.rows.at(-1).failureKind, 'account');
  f.state.mode = 'forbidden'; const forbidden = await f.request('/v1/chat/completions', chat({ messages: [{ role: 'user', content: 'a different request' }] })); assert.equal(forbidden.status, 403); await forbidden.text();
  assert.equal(f.store.state.accounts[1].attention || '', ''); assert.ok(f.service.scheduler.state(f.store.state.accounts[1].id).cooldownUntil > Date.now());
  // The worker rejects duplicated tool names itself and echoes them; no upstream answered, so nobody is benched.
  f.state.mode = 'normal'; const before = f.state.calls.length;
  const tool = { type: 'function', function: { name: 'auth_expired', parameters: { type: 'object', properties: {} } } };
  const local = await f.request('/v1/chat/completions', chat({ tools: [tool, tool] })); assert.equal(local.status, 400); await local.text();
  assert.equal(f.state.calls.length, before); assert.equal(f.store.rows.at(-1).failureKind, 'request'); assert.equal(f.store.state.accounts[2].attention || '', '');
  const repeated = await f.request('/v1/chat/completions', chat()); assert.equal(repeated.status, 403); assert.equal((await repeated.json()).error.code, 'REQUEST_QUARANTINED');
  const ok = await f.request('/v1/chat/completions', chat({ messages: [{ role: 'user', content: 'fixed new request' }] })); assert.equal(ok.status, 200); await ok.text(); assert.equal(f.state.calls.at(-1).uid, 'user-2');
});
test('callers arriving while a worker restarts wait until it listens', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const account = f.store.state.accounts[0];
  await f.workers.ensure(account); await f.workers.stop(account.id);
  const first = f.workers.ensure(account);
  for (let i = 0; i < 5000 && !f.workers.running.has(account.id); i++) await delay(2);
  assert.ok(f.workers.pending.has(account.id), 'the second caller must arrive while the worker is still starting');
  const second = await f.workers.ensure(account);
  const res = await fetch(second.url + '/v1/auth/credentials', { headers: { authorization: 'Bearer ' + second.token } });
  assert.equal(res.status, 200); await res.text(); assert.equal(second, await first);
});
test('Responses streaming errors preserve rate-limit status and respect cooldown', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  f.state.mode = 'rate-limit'; const response = await f.request('/v1/responses', { model: 'mock-model', input: 'test', stream: true }); const raw = await response.text();
  assert.match(raw, /rate_limit|429/); await eventually(() => f.store.rows.length === 1);
  assert.equal(f.store.rows[0].ok, false); assert.equal(f.store.rows[0].failureKind, 'rate_limit'); assert.equal(f.store.rows[0].upstreamStatus, 429);
  const left = f.service.scheduler.state(f.store.rows[0].accountId).cooldownUntil - Date.now();
  assert.ok(left > 0 && left <= 2000, `cooldown follows the upstream's 2 s hint, got ${left} ms`);
});
test('rate limits cool by kind with the configured default; a retry that got no response blames nobody', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  // The search gateway signals its limit as HTTP 200 with code 15001 and names no wait time.
  f.state.mode = 'search-limited'; const limited = await f.request('/v1/web_search', { query: 'local fixture' }); assert.equal(limited.status, 429); await limited.text();
  const searched = f.store.rows.at(-1); assert.equal(searched.failureKind, 'rate_limit');
  // The worker's own default Retry-After (5 s) must not replace the configured cooldown (60 s).
  assert.ok(f.service.scheduler.state(searched.accountId).cooldownUntil - Date.now() > 30000);
  // 401, a successful token refresh, then a dropped connection: the earlier 401 must not mark the account logged out.
  f.state.mode = 'auth-then-drop'; const dropped = await f.request('/v1/chat/completions', chat()); assert.ok(dropped.status >= 500); await dropped.text();
  const row = f.store.rows.at(-1); assert.equal(row.upstreamAttempts, 2); assert.notEqual(row.failureKind, 'auth');
  assert.equal(f.store.state.accounts.find((a) => a.id === row.accountId).attention || '', '');
});
test('failures that prove nothing was sent are retried once on the same account', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  // The upstream rejects the conversation_id body field: a 400 means nothing ran, so the worker resends without it.
  f.state.mode = 'reject-conversation-id';
  const healed = await f.request('/v1/chat/completions', chat()); assert.equal(healed.status, 200, await healed.clone().text()); await healed.text();
  assert.equal(f.store.rows.at(-1).upstreamAttempts, 2); assert.ok(f.state.calls.at(-2).body.conversation_id); assert.equal(f.state.calls.at(-1).body.conversation_id, undefined);
  // The upstream stops accepting connections: a refused connection is retried once, then reported.
  f.state.mode = 'normal'; f.mock.closeAllConnections(); await new Promise((r) => f.mock.close(r)); await delay(200);
  const refused = await f.request('/v1/chat/completions', chat()); assert.ok(refused.status >= 500); await refused.text();
  assert.equal(f.store.rows.at(-1).upstreamAttempts, 2);
});
test('real workers enforce concurrent caps; malformed requests never dispatch', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close()); f.store.state.settings.maxConcurrent = 1; f.state.delayMs = 30;
  await Promise.all(Array.from({ length: 18 }, async () => { const res = await f.request('/v1/chat/completions', chat()); assert.equal(res.status, 200); await res.text(); }));
  assert.ok([...f.state.peak.values()].every((count) => count === 1)); assert.equal(f.service.scheduler.waiting.length, 0);
  assert.ok(f.store.state.accounts.every((a) => f.service.scheduler.state(a.id).inFlight === 0));
  // Empty/non-object request and previous_response_id must be rejected before dispatch.
  const before = f.state.calls.length;
  assert.equal((await f.request('/v1/chat/completions', { model: 23 })).status, 400);
  assert.equal((await f.request('/v1/responses', { previous_response_id: 'resp-old', input: 'test' })).status, 400);
  // A model no catalog lists is a client error (404), not a retryable outage.
  const unknown = await f.request('/v1/chat/completions', chat({ model: 'no-such-model' })); assert.equal(unknown.status, 404); assert.equal((await unknown.json()).error.code, 'MODEL_NOT_FOUND');
  assert.equal(f.state.calls.length, before);
  assert.deepEqual([f.store.rows.at(-1).accountId, f.store.rows.at(-1).failureKind, f.store.rows.at(-1).model], [null, 'model_not_found', 'no-such-model']);
});
test('a logged-in worker refuses replacement with a different account', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const id = f.store.state.accounts[0].id; const previous = f.readActive(id);
  f.state.loginUid = 'a-different-user';
  const started = await f.request(`/api/accounts/${id}/login`, {}, { admin: true }); assert.equal(started.status, 200); await started.text();
  const poll = await f.request(`/api/accounts/${id}/login`, undefined, { admin: true }); assert.equal(poll.status, 409);
  const refused = (await poll.json()).error; assert.equal(refused.code, 'IDENTITY_MISMATCH'); assert.match(refused.message, /新建账号条目/);
  assert.equal(f.readActive(id), previous); assert.equal(f.store.state.accounts[0].uid, 'user-0');
  const credentials = await f.workers.json(f.store.state.accounts[0], '/v1/auth/credentials');
  assert.equal(credentials.credentials.length, 1); assert.equal(credentials.credentials[0].uid, 'user-0');
});
test('worker environment cannot inherit existing system credentials or runtime paths', () => {
  const env = workerEnvironment({ uid: 'a', region: 'cn' }, 'isolated-dir', 9000, 'local-key', defaults, { PATH: 'keep', CODEBUDDY_API_KEY: 'old-secret', WORKBUDDY_CREDENTIAL_KEY: 'old-key', WORKBUDDY_AUTH_FILE_FOLLOW: 'old-path', WORKBUDDY_DATA_DIR: 'old-data', POOL_PORT: '8790', WORKBUDDY_PLUGIN_IDENTITY: 'vscode' });
  assert.equal(env.WORKBUDDY_PLUGIN_IDENTITY, 'vscode'); // documented fingerprint override passes through
  assert.equal(env.CODEBUDDY_API_KEY, undefined); assert.equal(env.WORKBUDDY_CREDENTIAL_KEY, undefined); assert.equal(env.WORKBUDDY_AUTH_FILE_FOLLOW, undefined); assert.equal(env.WORKBUDDY_DATA_DIR, 'isolated-dir'); assert.equal(env.WORKBUDDY_CREDENTIAL_SOURCE, 'plugin'); assert.equal(env.PATH, 'keep');
  // The gateway owns the deadline; a spawn-time copy would ignore later settings changes.
  assert.equal(env.WORKBUDDY_TIMEOUT_MS, '0');
});

test('deadline covers slow model preparation and invalid settings return useful errors', { timeout: 10000 }, async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  f.store.state.settings.requestTimeoutMs = 1000;
  f.service.candidates = () => new Promise(() => {});
  const started = Date.now();
  const result = await f.request('/v1/chat/completions', chat());
  assert.equal(result.status, 504); assert.equal((await result.json()).error.code, 'REQUEST_TIMEOUT');
  assert.ok(Date.now() - started < 3000); assert.equal(f.service.admitted, 0); assert.equal(f.state.calls.length, 0);
  const invalid = await f.request('/api/settings', { maxConcurrent: 0 }, { admin: true, method: 'PUT' });
  assert.equal(invalid.status, 400); assert.match((await invalid.json()).error.message, /maxConcurrent/);
});
