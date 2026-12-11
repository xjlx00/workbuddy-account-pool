import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.mjs';

const admin = { admin: true };
const route = (account) => `/api/accounts/${account.id}/verify`;
const waitFor = async (check) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail('verification did not start');
};

test('manual verification pins the selected account, uses a tiny fast-model request and records actual usage', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2, regions: ['cn', 'global'] }); t.after(() => f.close());
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, requireUserId: true, requireIdempotencyKey: true } });
  const account = f.store.state.accounts[1];
  const response = await f.request(route(account), { model: 'ignored', messages: [{ role: 'user', content: 'ignored' }] }, admin);
  assert.equal(response.status, 200); const value = await response.json();
  assert.equal(value.ok, true); assert.equal(value.verification.state, 'callable');
  assert.equal(value.verification.model, 'mock-fast'); assert.equal(value.verification.upstreamAttempts, 1);
  assert.equal(f.state.calls.length, 1); assert.equal(f.state.calls[0].uid, account.uid);
  assert.deepEqual(f.state.calls[0].body.messages.filter((m) => m.role === 'user'), [{ role: 'user', content: '只回复 OK' }]);
  assert.ok(f.state.calls[0].body.messages.length <= 2);
  assert.equal(f.state.calls[0].body.max_tokens, 8);
  const row = f.store.rows.at(-1); assert.equal(row.purpose, 'account_verification'); assert.equal(row.ok, true);
  assert.equal(row.inputTokens, 10); assert.equal(row.outputTokens, 5); assert.equal(row.credit, 0.01);
  assert.equal(f.service.protection.snapshot().total.requests, 1); assert.equal(f.service.protection.snapshot().total.tokens, 15);
  assert.ok(Math.abs(f.service.protection.snapshot().total.credits - 0.01) < 1e-9);
  const snapshot = await (await f.request('/api/status', undefined, admin)).json();
  assert.equal(snapshot.verificationLoaded, true); assert.equal(snapshot.accounts[1].verification.state, 'callable');
  assert.equal(snapshot.accounts[1].verificationBusy, false);
  assert.ok(!/access-user|refresh-user|Bearer|hello user/.test(JSON.stringify({ value, snapshot })));
});

test('batch verification visits CN/global and paused/rejected accounts sequentially, skips invalid slots and distinguishes bans from quota', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 3, regions: ['cn', 'global', 'cn'] }); t.after(() => f.close());
  const [a, b, c] = f.store.state.accounts;
  f.service.updateAccount(a.id, { enabled: false });
  f.store.patchAccount(b.id, { attention: 'account' }); f.service.scheduler.report(b.id, { kind: 'account', status: 403 });
  f.state.accountModes.set(b.uid, 'banned'); f.state.accountModes.set(c.uid, 'quota'); f.state.delayMs = 100;
  f.store.addAccount('Not logged in');
  const duplicate = f.store.addAccount('Duplicate'); f.store.patchAccount(duplicate.id, { uid: a.uid, attention: 'duplicate' });
  const response = await f.request('/api/verify/all', {}, admin); assert.equal(response.status, 200); const value = await response.json();
  assert.deepEqual(value.summary, { total: 3, callable: 1, restricted: 1, other: 1 });
  assert.deepEqual(value.results.map((r) => r.verification.state), ['callable', 'account', 'quota']);
  assert.deepEqual(f.state.calls.map((r) => r.uid), [a.uid, b.uid, c.uid]); assert.equal(f.state.peakTotal, 1);
  assert.equal(f.service.account(a.id).enabled, false, 'a successful check must not enable a paused account');
  assert.equal(f.service.account(b.id).attention, 'account'); assert.equal(f.service.scheduler.state(b.id).blocked, 'account');
  assert.equal(f.service.account(c.id).attention, 'quota');
});

test('concurrent single/batch clicks share one probe, and login/deletion/enable cannot interrupt it', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const account = f.store.state.accounts[0]; f.state.delayMs = 600;
  const started = f.request(route(account), {}, admin); await waitFor(() => f.state.calls.length === 1);
  const other = f.request(route(account), {}, admin); const batches = [f.request('/api/verify/all', {}, admin), f.request('/api/verify/all', {}, admin)];
  for (const [path, payload, options] of [[`/api/accounts/${account.id}/login`, {}, admin], [`/api/accounts/${account.id}`, undefined, { ...admin, method: 'DELETE' }], [`/api/accounts/${account.id}`, { enabled: true }, { ...admin, method: 'PATCH' }]]) {
    const response = await f.request(path, payload, options); assert.equal(response.status, 409); assert.equal((await response.json()).error.code, 'ACCOUNT_BUSY');
  }
  for (const response of await Promise.all([started, other, ...batches])) { assert.equal(response.status, 200); await response.text(); }
  assert.equal(f.state.calls.length, 1); assert.equal(f.service.scheduler.state(account.id).inFlight, 0);
  assert.equal(f.service.verifier.pending.size, 0); assert.equal(f.service.verifier.batch, null);
});

test('verification requires admin and a valid authenticated slot and refuses accounts currently logging in', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const account = f.store.state.accounts[0];
  for (const path of [route(account), '/api/verify/all']) { const response = await f.request(path, {}); assert.equal(response.status, 401); await response.text(); }
  const empty = f.store.addAccount('Empty'); let response = await f.request(route(empty), {}, admin); assert.equal(response.status, 409); await response.text();
  f.service.loginStates.set(account.id, { state: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() });
  response = await f.request(route(account), {}, admin); assert.equal(response.status, 409); await response.text();
  assert.equal(f.state.calls.length, 0);
});

test('upstream errors stay pinned and rate limits, forbidden access, model errors and outages do not report bans', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2 }); t.after(() => f.close()); const account = f.store.state.accounts[0];
  for (const [mode, expected] of [['rate-limit', 'rate_limit'], ['forbidden', 'forbidden'], ['model-denied', 'model'], ['server-error', 'upstream'], ['channel', 'channel'], ['disconnect', 'upstream']]) {
    f.state.mode = mode; f.service.scheduler.reset(account.id); f.service.protection.change((next) => { next.rejected = {}; next.circuits = {}; next.events = []; });
    const before = f.state.calls.length;
    const response = await f.request(route(account), {}, admin); assert.equal(response.status, 200); const value = await response.json();
    assert.equal(value.ok, false); assert.equal(value.verification.state, expected, mode);
    assert.equal(f.state.calls.length, before + 1, mode + ' must not retry another account');
    assert.equal(f.state.calls.at(-1).uid, account.uid); assert.notEqual(f.service.account(account.id).attention, 'account');
  }
});

test('an expired login refreshes only the selected account and remains an auth result', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2 }); t.after(() => f.close()); f.state.mode = 'auth';
  const account = f.store.state.accounts[1]; const response = await f.request(route(account), {}, admin); const value = await response.json();
  assert.equal(value.verification.state, 'auth'); assert.equal(f.service.account(account.id).attention, 'auth');
  assert.deepEqual(f.state.calls.map((c) => c.uid), [account.uid, account.uid]); assert.deepEqual(f.state.refreshes, [account.uid]);
});

test('local budgets and circuits stop probes without blaming the account or spending upstream quota', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); const account = f.store.state.accounts[0];
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, totalDailyTokens: 1 } });
  let value = await (await f.request(route(account), {}, admin)).json(); assert.equal(value.verification.state, 'not_tested'); assert.equal(value.verification.code, 'DAILY_BUDGET_EXCEEDED');
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, totalDailyTokens: 10000 } });
  f.service.protection.change((next) => { next.circuits['cn:mock-fast'] = { blocked: true, at: Date.now() }; });
  value = await (await f.request(route(account), {}, admin)).json(); assert.equal(value.verification.state, 'not_tested'); assert.equal(value.verification.code, 'CIRCUIT_OPEN');
  assert.equal(f.state.calls.length, 0); assert.ok(!f.service.account(account.id).attention);
  assert.equal(f.service.protection.snapshot().total.requests, 0);
});

test('a tiny request timeout cancels the probe and keeps unknown usage reserved without retrying or reporting a ban', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2 }); t.after(() => f.close()); const account = f.store.state.accounts[0];
  await f.service.catalog(account);
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, requestTimeoutMs: 1000 } }); f.state.delayMs = 3000;
  const response = await f.request(route(account), {}, admin); const value = await response.json();
  assert.equal(value.verification.state, 'timeout'); assert.equal(f.state.calls.length, 1);
  assert.equal(f.service.scheduler.state(account.id).inFlight, 0); assert.ok(!f.service.account(account.id).attention);
  assert.equal(f.service.protection.snapshot().total.requests, 1); assert.ok(f.service.protection.snapshot().total.tokens > 8);
  assert.equal(Object.values(f.service.protection.state.operations)[0].state, 'unknown');
});

test('configured output limits below eight tokens are respected and an unavailable fast model falls back to the account catalog', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1, catalogs: { 'user-0': [{ id: 'only-first' }] } }); t.after(() => f.close());
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, maxOutputTokens: 1 } });
  const value = await (await f.request(route(f.store.state.accounts[0]), {}, admin)).json();
  assert.equal(value.verification.model, 'only-first'); assert.equal(value.verification.state, 'callable'); assert.equal(f.state.calls[0].body.max_tokens, 1);
});

test('the minimal probe prefers a model that can disable thinking over a forced-thinking fast model', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1, catalogs: { 'user-0': [{ id: 'glm-5.3-flash' }, { id: 'glm-5.2' }] } }); t.after(() => f.close());
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, fastModel: 'glm-5.3-flash' } });
  const value = await (await f.request(route(f.store.state.accounts[0]), {}, admin)).json();
  assert.equal(value.verification.state, 'callable'); assert.equal(value.verification.model, 'glm-5.2');
  assert.equal(f.state.calls[0].body.reasoning_effort, 'none'); assert.equal(f.state.calls[0].body.max_tokens, 8);
});

test('a malformed HTTP 200 reply and a too-small model budget are not presented as a successful check or a ban', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); const account = f.store.state.accounts[0];
  for (const [mode, expected] of [['malformed', 'stream'], ['parameter', 'request']]) {
    f.state.accountModes.set(account.uid, mode);
    const value = await (await f.request(route(account), {}, admin)).json();
    assert.equal(value.ok, false); assert.equal(value.verification.state, expected); assert.ok(!f.service.account(account.id).attention);
  }
  assert.equal(f.state.calls.length, 2);
});

test('diagnostic probes respect total concurrency and account spacing while normal traffic continues', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2 }); t.after(() => f.close()); const [a, b] = f.store.state.accounts;
  await f.service.catalog(a); await f.service.catalog(b);
  f.store.save({ ...f.store.state, settings: { ...f.store.state.settings, maxTotalConcurrent: 1, accountMinIntervalMs: 250 } }); f.state.delayMs = 100;
  const chat = f.request('/v1/chat/completions', { model: 'mock-model', messages: [{ role: 'user', content: 'test' }] });
  await waitFor(() => f.state.calls.length === 1);
  const probe = f.request(route(b), {}, admin);
  const chatResponse = await chat; assert.equal(chatResponse.status, 200); await chatResponse.text();
  assert.equal((await (await probe).json()).verification.state, 'callable');
  assert.equal(f.state.peakTotal, 1);
  assert.equal((await (await f.request(route(b), {}, admin)).json()).verification.state, 'callable');
  assert.ok(f.state.calls[2].at - f.state.calls[1].at >= 240);
});
