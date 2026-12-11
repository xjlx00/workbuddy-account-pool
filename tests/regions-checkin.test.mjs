import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.mjs';
import { Store } from '../src/store.mjs';
import { workerEnvironment } from '../src/workers.mjs';

const chat = (model = 'mock-model') => ({ model, messages: [{ role: 'user', content: 'test' }] });
const admin = { admin: true };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(10); }
  assert.fail('operation did not start');
}

test('CN and global workers share rotation, retain their own catalogs and ignore the default login region', { timeout: 60000 }, async (t) => {
  const catalogs = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ['user-' + i, [{ id: 'mock-model' }, { id: i % 2 ? 'global-only' : 'cn-only' }]]));
  const f = await fixture({ accountCount: 4, regions: ['cn', 'global', 'cn', 'global'], catalogs }); t.after(() => f.close());
  const models = await (await f.request('/v1/models')).json();
  assert.deepEqual(models.data.map((m) => m.id).sort(), ['cn-only', 'global-only', 'mock-model']);
  for (let i = 0; i < 24; i++) {
    if (i === 12) {
      const settings = await f.request('/api/settings', { region: 'global' }, { ...admin, method: 'PUT' }); assert.equal(settings.status, 200); await settings.text();
    }
    // Each request is a new conversation, so the four accounts share them evenly.
    const response = await f.request('/v1/chat/completions', { ...chat(), messages: [{ role: 'user', content: 'conversation ' + i }] }); assert.equal(response.status, 200, await response.clone().text()); await response.text();
  }
  assert.deepEqual(f.store.state.accounts.map((a) => f.state.calls.filter((c) => c.uid === a.uid).length), [6, 6, 6, 6]);
  assert.ok(f.service.snapshot().accounts.every((a) => a.status === 'ready'));
  for (const model of ['cn-only', 'global-only']) for (let i = 0; i < 4; i++) {
    const response = await f.request('/v1/chat/completions', chat(model)); assert.equal(response.status, 200); await response.text();
  }
  assert.ok(f.state.calls.filter((c) => c.body.model === 'cn-only').every((c) => ['user-0', 'user-2'].includes(c.uid)));
  assert.ok(f.state.calls.filter((c) => c.body.model === 'global-only').every((c) => ['user-1', 'user-3'].includes(c.uid)));
  for (const [path, payload] of [['/v1/messages', { model: 'global-only', max_tokens: 100, messages: [{ role: 'user', content: 'test' }] }], ['/v1/responses', { model: 'global-only', input: 'test', stream: true }]]) {
    const response = await f.request(path, payload); assert.equal(response.status, 200); assert.match(await response.text(), /hello user-[13]/);
  }
  for (const account of f.store.state.accounts) assert.equal(workerEnvironment(account, 'test-dir', 9999, 'test', f.store.state.settings, {}).WORKBUDDY_LOGIN_REGION, account.region);
});

test('new accounts choose their login region, old saved settings survive and cross-region identities stay separate', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  await (await f.request('/api/settings', { region: 'global' }, { ...admin, method: 'PUT' })).text();
  const global = (await (await f.request('/api/accounts', { name: 'International' }, admin)).json()).account;
  const cn = (await (await f.request('/api/accounts', { name: 'Domestic', region: 'cn' }, admin)).json()).account;
  assert.equal(global.region, 'global'); assert.equal(cn.region, 'cn');
  const invalid = await f.request('/api/accounts', { name: 'Invalid', region: 'all' }, admin); assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error.code, 'INVALID_REGION');
  assert.equal(f.store.state.accounts.length, 2);
  for (const account of [global, cn]) {
    f.state.loginDomain = account.region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn';
    const started = await f.request(`/api/accounts/${account.id}/login`, {}, admin); assert.equal(started.status, 200); await started.text();
    const loggedIn = await (await f.request(`/api/accounts/${account.id}/login`, undefined, admin)).json();
    assert.equal(loggedIn.account.region, account.region); assert.equal(loggedIn.account.enabled, true); assert.equal(loggedIn.account.attention, '');
  }
  assert.equal(f.service.eligible().length, 2, 'same UID on different regions is not a duplicate');
  const reopened = new Store(f.dir);
  assert.equal(reopened.state.settings.region, 'global'); assert.deepEqual(reopened.state.accounts.map((a) => a.region), ['global', 'cn']);
});

test('check-in reads never claim; concurrent claims coalesce and repeated check-in is an idempotent success', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const id = f.store.state.accounts[0].id; const path = `/api/accounts/${id}/checkin`;
  let response = await f.request(path, undefined, admin); assert.equal(response.status, 200); assert.equal((await response.json()).checkin.state, 'available');
  assert.equal(f.state.checkinCalls.length, 0); assert.equal(f.store.rows.length, 0);
  f.state.checkinDelayMs = 100;
  const responses = await Promise.all([f.request(path, {}, admin), f.request(path, {}, admin)]);
  for (const result of responses) { assert.equal(result.status, 200); const value = await result.json(); assert.equal(value.checkin.state, 'checked_in'); assert.equal(value.checkin.credit, 100); }
  assert.deepEqual(f.state.checkinCalls, ['user-0']);
  response = await f.request(path, {}, admin); const repeated = await response.json(); assert.equal(response.status, 200); assert.equal(repeated.checkin.already, true); assert.equal(repeated.checkin.credit, 0);
  assert.equal(f.service.scheduler.state(id).assigned, 0); assert.equal(f.store.rows.length, 0);
  assert.equal(f.service.snapshot().accounts[0].checkin.state, 'checked_in');
});

test('batch check-in includes paused accounts, skips duplicate entries and reports each result independently', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 4, regions: ['cn', 'global', 'cn', 'global'] }); t.after(() => f.close());
  const accounts = f.store.state.accounts;
  f.service.updateAccount(accounts[0].id, { enabled: false });
  f.state.checkinModes.set('user-1', 'no-activity'); f.state.checkinModes.set('user-2', 'error'); f.state.checkedIn.add('user-3');
  const duplicate = f.store.addAccount('Duplicate', 'cn'); f.store.patchAccount(duplicate.id, { uid: 'user-0', attention: 'duplicate' });
  const response = await f.request('/api/checkin/all', {}, admin); assert.equal(response.status, 200);
  const value = await response.json(); assert.equal(value.results.length, 4);
  assert.deepEqual(value.summary, { checkedIn: 1, already: 1, noActivity: 1, failed: 1 });
  assert.deepEqual(f.state.checkinCalls.slice().sort(), ['user-0', 'user-1', 'user-2', 'user-3']);
  assert.equal(f.service.account(accounts[0].id).enabled, false); assert.equal(f.store.rows.length, 0);
  f.service.updateAccount(accounts[0].id, { enabled: true });
  const chatResponse = await f.request('/v1/chat/completions', chat()); assert.equal(chatResponse.status, 200); await chatResponse.text();
  assert.equal(f.state.calls[0].uid, 'user-0', 'billing queries do not advance chat rotation');
});

test('no activity is a normal read result, while expired credentials remain an error', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1, regions: ['global'] }); t.after(() => f.close());
  const path = `/api/accounts/${f.store.state.accounts[0].id}/checkin`;
  for (const mode of ['no-activity', 'inactive']) {
    f.service.checkins.clear();
    f.state.checkinModes.set('user-0', mode);
    const response = await f.request(path, undefined, admin); assert.equal(response.status, 200); assert.equal((await response.json()).checkin.state, 'no_activity');
  }
  const claimed = await f.request(path, {}, admin); assert.equal(claimed.status, 200); assert.equal((await claimed.json()).checkin.state, 'checked_in', 'a successful claim remains successful if the following status says inactive');
  f.state.checkinModes.set('user-0', 'expired');
  f.service.checkins.clear();
  const response = await f.request(path, undefined, admin); assert.equal(response.status, 502); await response.text();
  assert.equal(f.service.snapshot().accounts[0].checkin.state, 'error'); assert.equal(f.state.checkinCalls.length, 1);
});

test('check-in requires admin access and an authenticated slot, and never exposes credentials', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const path = `/api/accounts/${f.store.state.accounts[0].id}/checkin`;
  for (const [url, payload] of [[path, undefined], [path, {}], ['/api/checkin/all', {}]]) {
    const response = await f.request(url, payload); assert.equal(response.status, 401); await response.text();
  }
  const empty = f.store.addAccount('Not logged in', 'global');
  const response = await f.request(`/api/accounts/${empty.id}/checkin`, {}, admin); assert.equal(response.status, 409); await response.text();
  assert.equal(f.state.checkinCalls.length, 0);
  const status = await (await f.request(path, undefined, admin)).text(); assert.ok(!/access-user|refresh-user|Bearer/.test(status));
});

test('a claim waits for a running status read; login and deletion cannot interrupt it, and batch clicks coalesce', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close());
  const id = f.store.state.accounts[0].id; const path = `/api/accounts/${id}/checkin`;
  f.state.checkinDelayMs = 120;
  const reading = f.request(path, undefined, admin);
  await waitFor(() => f.state.checkinStatusCalls.length > 0);
  const claiming = f.request(path, {}, admin);
  const removed = await f.request(`/api/accounts/${id}`, undefined, { ...admin, method: 'DELETE' }); assert.equal(removed.status, 409); await removed.text();
  const login = await f.request(`/api/accounts/${id}/login`, {}, admin); assert.equal(login.status, 409); await login.text();
  await (await reading).text(); const claimed = await claiming; assert.equal((await claimed.json()).checkin.state, 'checked_in');
  assert.equal(f.state.checkinCalls.length, 1);
  const batches = await Promise.all([f.request('/api/checkin/all', {}, admin), f.request('/api/checkin/all', {}, admin)]);
  for (const response of batches) { assert.equal(response.status, 200); assert.equal((await response.json()).summary.already, 1); }
  assert.equal(f.state.checkinCalls.length, 2); assert.equal(f.store.state.accounts.length, 1);
});
