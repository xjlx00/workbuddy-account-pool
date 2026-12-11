import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, defaults } from '../src/store.mjs';
import { PoolService, resolveModel } from '../src/service.mjs';

// A real Store in a temp dir plus an in-memory stand-in for the worker processes.
function setup(t, catalogs) {
  const dir = mkdtempSync(join(tmpdir(), 'workbuddy-pool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const stored = new Map(); const removed = []; const delays = new Map(); const calls = []; let loginUid = ''; let saveResult = { stored: 'file' }; let stops = 0;
  const workers = {
    async json(account, path, { method = 'GET' } = {}) {
      calls.push(path);
      if (path === '/v1/auth/credentials') { const uid = stored.get(account.id) ?? account.uid; return { ok: true, credentials: uid ? [{ uid, region: account.region, enterpriseId: '' }] : [] }; }
      if (path.startsWith('/v1/models')) { if (delays.get(account.uid)) await new Promise((r) => setTimeout(r, delays.get(account.uid))); return { ok: true, poolCatalogVerified: true, data: catalogs[account.uid] || [] }; }
      if (method === 'DELETE') return { ok: true };
      if (path === '/v1/auth/device') return { ok: true, state: 'state', url: 'https://example.invalid/', expiresAt: new Date(Date.now() + 60000).toISOString() };
      if (path.startsWith('/v1/auth/device?')) { stored.set(account.id, loginUid); return { ok: true, status: 'ready', account: { uid: loginUid }, stored: saveResult }; }
      throw new Error('unexpected worker call ' + path);
    },
    async stop() { stops++; }, async remove(id) { removed.push(id); },
  };
  const service = new PoolService(store, workers);
  t.after(() => service.scheduler.close());
  const add = (uid) => store.patchAccount(store.addAccount(uid).id, { uid, enabled: true });
  const login = async (id, uid) => { loginUid = uid; await service.startLogin(id); return service.pollLogin(id); };
  return { store, service, add, login, removed, calls, saves: (result) => { saveResult = result; }, stops: () => stops, slowCatalog: (uid, ms) => delays.set(uid, ms) };
}

test('catalog ids are used as-is; only names no catalog lists are client aliases', async (t) => {
  const known = (id) => ['gpt-5.4', 'claude-haiku-4.5'].includes(id);
  assert.equal(resolveModel('/v1/responses', { model: 'gpt-5.4' }, defaults, known), 'gpt-5.4');
  assert.equal(resolveModel('/v1/messages', { model: 'claude-haiku-4.5[1m]' }, defaults, known), 'claude-haiku-4.5');
  assert.equal(resolveModel('/v1/responses', { model: 'gpt-5' }, defaults, known), defaults.defaultModel);
  assert.equal(resolveModel('/v1/responses', { model: 'gpt-5-mini' }, defaults, known), defaults.fastModel);
  assert.equal(resolveModel('/v1/messages', { model: 'claude-haiku-4-5-20251001' }, defaults, known), defaults.fastModel);
  const { service, add } = setup(t, { u1: [{ id: 'glm-5.3' }, { id: 'gpt-5.4' }] });
  add('u1');
  assert.equal(await service.route('/v1/responses', { model: 'gpt-5.4' }), 'gpt-5.4');
  assert.equal(await service.route('/v1/responses', { model: 'gpt-5' }), 'glm-5.3');
});

test('image requests prefer vision-flagged accounts but never become unroutable', async (t) => {
  const { service, add } = setup(t, { u1: [{ id: 'm' }], u2: [{ id: 'm', supports_images: true }], u3: [{ id: 'text-only' }] });
  add('u1'); add('u2'); add('u3');
  const withImage = { messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64' } }] }] }, { role: 'user', content: 'next turn' }] };
  const uids = async (model, payload) => (await service.candidates(model, payload))().map((a) => a.uid);
  assert.deepEqual(await uids('m', withImage), ['u2']);
  assert.deepEqual(await uids('m', {}), ['u1', 'u2']);
  // No account flags vision for this model: the worker strips or forwards the image instead of the pool returning 503.
  assert.deepEqual(await uids('text-only', withImage), ['u3']);
});

test('a duplicate entry never locks out the original and can be deleted', async (t) => {
  const { store, service, add, login, removed } = setup(t, { X: [{ id: 'glm-5.3' }] });
  const original = add('X'); const copy = store.addAccount('copy');
  const duplicate = await login(copy.id, 'X');
  assert.equal(duplicate.account.attention, 'duplicate'); assert.equal(duplicate.account.enabled, false);
  service.updateAccount(original.id, { enabled: false });
  assert.equal(service.updateAccount(original.id, { enabled: true }).enabled, true);
  assert.throws(() => service.updateAccount(copy.id, { enabled: true }), { code: 'DUPLICATE_ACCOUNT' });
  const again = await login(original.id, 'X');
  assert.equal(again.account.attention, ''); assert.equal(again.account.enabled, true);
  assert.deepEqual(await service.deleteAccount(copy.id), { ok: true, warning: '' });
  assert.deepEqual(store.state.accounts.map((a) => a.id), [original.id]); assert.deepEqual(removed, [copy.id]);
  await assert.rejects(service.deleteAccount(copy.id), { code: 'ACCOUNT_NOT_FOUND' });
});

test('a stale catalog keeps serving while it refreshes in the background', async (t) => {
  const { service, add, slowCatalog } = setup(t, { u1: [{ id: 'm' }], u2: [{ id: 'm' }] });
  add('u1'); const a2 = add('u2');
  await service.candidates('m', {}); // first use waits for both catalogs
  slowCatalog('u2', 1000); service.catalogs.get(a2.id).at -= 120000; // u2 is now stale and slow to answer
  const started = Date.now();
  const pick = await service.candidates('m', {});
  assert.ok(Date.now() - started < 200, 'a stale catalog must not hold up the request');
  assert.deepEqual(pick().map((a) => a.uid), ['u1', 'u2']);
  assert.ok(service.catalogPending.has(a2.id)); await service.catalogPending.get(a2.id);
  assert.ok(Date.now() - service.catalogs.get(a2.id).at < 2000);
});

test('刷新模型 reaches the upstream even while a background refresh is running', async (t) => {
  const { service, add, slowCatalog, calls } = setup(t, { u1: [{ id: 'm' }] });
  const a1 = add('u1');
  await service.candidates('m', {});
  slowCatalog('u1', 200); service.catalogs.get(a1.id).at -= 120000;
  await service.candidates('m', {}); assert.ok(service.catalogPending.has(a1.id)); // background refresh in flight
  await service.refreshCatalog(a1);
  assert.ok(calls.includes('/v1/models?all=1&refresh=1'), 'the forced refresh must not reuse the background one');
});

test('a model no account can take fails fast and says why', async (t) => {
  const { service, add } = setup(t, { u1: [{ id: 'm' }], u2: [{ id: 'm' }] });
  const accounts = [add('u1'), add('u2')];
  await service.candidates('m', {});
  assert.equal(service.unroutable('nope').code, 'MODEL_NOT_FOUND'); assert.equal(service.unroutable('nope').status, 404);
  for (const a of accounts) service.scheduler.report(a.id, { status: 403, kind: 'model', model: 'm' });
  assert.deepEqual((await service.candidates('m', {}))(), []);
  assert.equal(service.unroutable('m').code, 'MODEL_DENIED'); assert.equal(service.unroutable('m').status, 403);
  assert.deepEqual(service.snapshot().accounts.map((a) => a.deniedModels), [['m'], ['m']]);
  await service.refreshCatalog(accounts[0]);
  assert.deepEqual((await service.candidates('m', {}))().map((a) => a.uid), ['u1']);
  for (const a of accounts) service.updateAccount(a.id, { enabled: false });
  assert.equal(service.unroutable('m').code, 'NO_ELIGIBLE_ACCOUNT');
});

test('a cancelled or expired re-login leaves the account as it was', async (t) => {
  const { service, add } = setup(t, { X: [{ id: 'm' }] });
  const entry = add('X');
  await service.startLogin(entry.id);
  assert.deepEqual(service.eligible(), []); // out of rotation while the login is open
  await service.cancelLogin(entry.id);
  assert.equal(service.account(entry.id).enabled, true); assert.equal(service.eligible().length, 1);
  await service.startLogin(entry.id);
  service.loginStates.get(entry.id).expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.notEqual(service.snapshot().accounts[0].status, 'logging_in');
  assert.equal(service.updateAccount(entry.id, { enabled: true }).enabled, true);
});

test('memory-only credentials are never treated as saved, and a re-login retries in a fresh worker', async (t) => {
  const { store, login, saves, stops } = setup(t, { X: [{ id: 'glm-5.3' }] });
  const entry = store.addAccount('X');
  saves({ stored: 'memory', degraded: true });
  const first = await login(entry.id, 'X');
  assert.equal(first.account.attention, 'credential_storage'); assert.equal(first.account.enabled, false); assert.equal(stops(), 0);
  // That process stays in memory mode and stops saying "degraded": the re-login restarts it first.
  saves({ stored: 'memory' });
  const second = await login(entry.id, 'X');
  assert.equal(second.account.attention, 'credential_storage'); assert.equal(second.account.enabled, false); assert.equal(stops(), 1);
  saves({ stored: 'file' });
  const third = await login(entry.id, 'X');
  assert.equal(third.account.attention, ''); assert.equal(third.account.enabled, true);
});
