import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures.mjs';
import { Store } from '../src/store.mjs';

const admin = { admin: true };

test('new and edited login notes survive restart while upstream nickname and identity stay separate', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 0 }); t.after(() => f.close());
  const created = await f.request('/api/accounts', { name: '工作账号', region: 'global', loginMethod: 'google', loginAccount: '  sample@example.invalid  ', uid: 'forged', nickname: 'forged' }, admin);
  assert.equal(created.status, 201); const account = (await created.json()).account;
  assert.equal(account.loginMethod, 'google'); assert.equal(account.loginAccount, 'sample@example.invalid');
  assert.equal(account.uid, ''); assert.equal(account.nickname, undefined);
  await (await f.request(`/api/accounts/${account.id}/login`, {}, admin)).text();
  const logged = await (await f.request(`/api/accounts/${account.id}/login`, undefined, admin)).json();
  assert.equal(logged.account.nickname, 'Mock login'); assert.equal(logged.account.name, '工作账号');
  assert.equal(logged.account.loginMethod, 'google'); assert.equal(logged.account.loginAccount, 'sample@example.invalid');
  const updated = await f.request(`/api/accounts/${account.id}`, { name: '新备注', loginMethod: 'email', loginAccount: 'new@example.invalid', nickname: 'forged', uid: 'forged', region: 'cn' }, { ...admin, method: 'PATCH' });
  assert.equal(updated.status, 200); const value = (await updated.json()).account;
  assert.equal(value.name, '新备注'); assert.equal(value.nickname, 'Mock login'); assert.equal(value.uid, 'new-user'); assert.equal(value.region, 'global');
  const reopened = new Store(f.dir).state.accounts[0];
  assert.equal(reopened.loginMethod, 'email'); assert.equal(reopened.loginAccount, 'new@example.invalid'); assert.equal(reopened.nickname, 'Mock login');
  assert.equal(f.state.calls.length, 0, 'display information never sends model prompts');
});

test('legacy slots show unknown login methods and obtain names from the matching local credential without rewriting notes', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 2, nicknames: { 'user-0': '真实昵称甲', 'user-1': '真实昵称乙' } }); t.after(() => f.close());
  const [a, b] = f.store.state.accounts;
  f.store.save({ ...f.store.state, accounts: f.store.state.accounts.map(({ loginMethod, loginAccount, ...old }) => old) });
  const before = readFileSync(join(f.dir, 'pool.json'), 'utf8');
  let snapshot = f.service.snapshot(); assert.equal(snapshot.accounts[0].loginMethod, 'unknown'); assert.equal(snapshot.accounts[0].loginAccount, '');
  await f.service.verifyIdentity(a); await f.service.verifyIdentity(b);
  snapshot = (await (await f.request('/api/status', undefined, admin)).json());
  assert.equal(snapshot.accounts[0].nickname, '真实昵称甲'); assert.equal(snapshot.accounts[1].nickname, '真实昵称乙');
  assert.equal(snapshot.accounts[0].name, a.name); assert.equal(snapshot.accountDetailsLoaded, true);
  assert.equal(readFileSync(join(f.dir, 'pool.json'), 'utf8'), before);
  assert.ok(!/access-user|refresh-user|Bearer/.test(JSON.stringify(snapshot))); assert.equal(f.state.calls.length, 0);
});

test('a credential from another identity cannot overwrite the displayed account name', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1, nicknames: { 'user-0': '正确昵称' } }); t.after(() => f.close());
  const account = f.store.state.accounts[0]; await f.service.verifyIdentity(account);
  const original = f.workers.json.bind(f.workers);
  f.workers.json = (a, path, options) => path === '/v1/auth/credentials' ? Promise.resolve({ credentials: [{ uid: 'another-user', region: a.region, nickname: '错误昵称' }] }) : original(a, path, options);
  await assert.rejects(f.service.verifyIdentity(account), { code: 'IDENTITY_MISMATCH' });
  assert.equal(f.service.snapshot().accounts[0].nickname, '正确昵称');
});

test('invalid login details are rejected atomically and only admins can save or read account notes', { timeout: 60000 }, async (t) => {
  const f = await fixture({ accountCount: 1 }); t.after(() => f.close()); const account = f.store.state.accounts[0];
  for (const details of [{ loginMethod: 'invented' }, { loginMethod: 5 }, { loginAccount: [] }, { loginAccount: 'a'.repeat(161) }, { loginAccount: 'line\nbreak' }]) {
    let response = await f.request('/api/accounts', { name: 'Invalid', ...details }, admin); assert.equal(response.status, 400); await response.text();
    response = await f.request(`/api/accounts/${account.id}`, { name: 'Do not save', ...details }, { ...admin, method: 'PATCH' }); assert.equal(response.status, 400); await response.text();
    assert.equal(f.service.account(account.id).name, account.name); assert.equal(f.store.state.accounts.length, 1);
  }
  for (const [path, payload, method] of [['/api/accounts', { name: 'No access', loginMethod: 'email' }, 'POST'], [`/api/accounts/${account.id}`, { loginAccount: 'private@example.invalid' }, 'PATCH'], ['/api/status', undefined, 'GET']]) {
    const response = await f.request(path, payload, { method }); assert.equal(response.status, 401); await response.text();
  }
  const saved = await f.request(`/api/accounts/${account.id}`, { loginMethod: 'unknown', loginAccount: '' }, { ...admin, method: 'PATCH' }); assert.equal(saved.status, 200); await saved.text();
  assert.equal(f.service.account(account.id).loginAccount, ''); assert.equal(f.state.calls.length, 0);
});
