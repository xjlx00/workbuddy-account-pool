import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler, AFFINITY_LIMIT } from '../src/scheduler.mjs';
import { sessionAffinity } from '../src/affinity.mjs';
import { defaults as productionDefaults, settingsWithProtection } from '../src/store.mjs';
import { fixture } from './fixtures.mjs';

const settings = { ...productionDefaults, accountRpm: 0, totalRpm: 0, accountMinIntervalMs: 0, maxTotalConcurrent: 1024 };
const accounts = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
const take = (scheduler, key, list = accounts) => scheduler.pick(() => list, 'm', { affinity: key });
const req = (headers = {}) => ({ headers });

test('client conversation IDs win, scoped by caller and model', () => {
  const key = (headers, extra = {}, caller = 'u', model = 'm') => sessionAffinity(req(headers), { messages: [{ role: 'user', content: 'hello' }], ...extra }, '/v1/chat/completions', caller, model);
  const base = key({ 'x-conversation-id': 'c1' });
  assert.equal(base.source, 'client'); assert.match(base.key, /^[0-9a-f]{64}$/);
  for (const [headers, extra] of [[{}, { conversation_id: 'c1' }], [{}, { prompt_cache_key: 'c1' }], [{}, { metadata: { user_id: 'c1' } }], [{ 'x-pool-task': 'c1' }, {}], [{ 'x-conversation-id': 'c1', 'x-pool-task': 'task' }, {}]]) assert.equal(key(headers, extra).key, base.key, JSON.stringify([headers, extra]));
  assert.notEqual(key({ 'x-conversation-id': 'c2' }).key, base.key);
  assert.notEqual(key({ 'x-conversation-id': 'c1' }, {}, 'another-user').key, base.key);
  assert.notEqual(key({ 'x-conversation-id': 'c1' }, {}, 'u', 'another-model').key, base.key);
  assert.equal(key({ 'x-conversation-id': '  ' }).source, 'content', 'a blank ID is no ID');
});

test('without an ID, the system prompt and first user turn identify a chat across turns and protocols', () => {
  const k = (path, body) => sessionAffinity(req(), body, path, 'u', 'm');
  const system = { role: 'system', content: 'You are terse.' };
  const turn1 = k('/v1/chat/completions', { messages: [system, { role: 'user', content: 'hi' }] });
  const turn3 = k('/v1/chat/completions', { messages: [system, { role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }] });
  assert.equal(turn1.source, 'content'); assert.equal(turn1.key, turn3.key);
  assert.notEqual(k('/v1/chat/completions', { messages: [system, { role: 'user', content: 'bye' }] }).key, turn1.key);
  assert.notEqual(k('/v1/chat/completions', { messages: [{ role: 'system', content: 'Other.' }, { role: 'user', content: 'hi' }] }).key, turn1.key);
  // Anthropic clients move cache_control to the newest turn; that must not change the identity.
  const a1 = k('/v1/messages', { system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] });
  const a2 = k('/v1/messages', { system: 'Be brief.', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: 'ok' }, { role: 'user', content: [{ type: 'text', text: 'next', cache_control: { type: 'ephemeral' } }] }] });
  assert.equal(a1.key, a2.key);
  // Responses: a string input and the item form of the same first turn.
  const r1 = k('/v1/responses', { instructions: 'Be brief.', input: 'hi' });
  const r2 = k('/v1/responses', { instructions: 'Be brief.', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }, { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }, { role: 'user', content: 'next' }] });
  assert.equal(r1.key, r2.key);
  assert.equal(k('/v1/chat/completions', {}), null); assert.equal(k('/v1/responses', { input: [] }), null);
  assert.equal(settingsWithProtection({ maxInputTokens: 131072, maxOutputTokens: 8192, region: 'global' }).sessionAffinityMinutes, 60, 'older saved settings get the default');
});

test('a conversation stays on its account while new conversations keep rotating', () => {
  const scheduler = new Scheduler(() => settings);
  const first = take(scheduler, 'chat'); first.release();
  assert.equal(first.account.id, 'A'); assert.equal(first.affinity, 'new');
  const fresh = [];
  for (let i = 0; i < 6; i++) {
    const again = take(scheduler, 'chat'); assert.equal(again.account.id, 'A'); assert.equal(again.affinity, 'bound'); again.release();
    const other = take(scheduler, 'other-' + i); assert.equal(other.affinity, 'new'); fresh.push(other.account.id); other.release();
  }
  // New conversations go to the least recently used accounts.
  assert.deepEqual(fresh, ['B', 'C', 'B', 'C', 'B', 'C']);
  assert.equal(take(scheduler, null).affinity, null, 'no key, no binding');
});

test('an account that is out hands the conversation over for good', () => {
  const scheduler = new Scheduler(() => settings);
  take(scheduler, 'chat').release();
  scheduler.report('A', { status: 429, retryAfterMs: 60000 });
  const moved = take(scheduler, 'chat'); assert.equal(moved.account.id, 'B'); assert.equal(moved.affinity, 'moved'); moved.release();
  scheduler.reset('A');
  const after = take(scheduler, 'chat'); assert.equal(after.account.id, 'B'); assert.equal(after.affinity, 'bound'); after.release();
  // Leaving the candidate list (paused, budget used up, catalog change) also moves it.
  const gone = take(scheduler, 'chat', [accounts[0], accounts[2]]); assert.equal(gone.affinity, 'moved'); gone.release();
  assert.equal(scheduler.affinity.get('chat').accountId, gone.account.id);
  // A full per-minute window would keep the account away for up to a minute, so it moves too.
  const limited = new Scheduler(() => ({ ...settings, accountRpm: 1 }));
  take(limited, 'chat').release();
  const next = take(limited, 'chat'); assert.equal(next.account.id, 'B'); assert.equal(next.affinity, 'moved');
});

test('a momentarily busy account lends one request out and keeps the conversation', () => {
  const scheduler = new Scheduler(() => ({ ...settings, maxConcurrent: 1 }));
  const home = take(scheduler, 'chat');
  const lent = take(scheduler, 'chat'); assert.equal(lent.account.id, 'B'); assert.equal(lent.affinity, 'lent');
  home.release(); lent.release();
  const back = take(scheduler, 'chat'); assert.equal(back.account.id, 'A'); assert.equal(back.affinity, 'bound'); back.release();
  const spaced = new Scheduler(() => ({ ...settings, accountMinIntervalMs: 60000 }));
  take(spaced, 'chat').release();
  assert.equal(take(spaced, 'chat').affinity, 'lent'); assert.equal(spaced.affinity.get('chat').accountId, 'A');
});

test('a queued conversation takes the first account that frees up without giving up its own', async () => {
  const scheduler = new Scheduler(() => ({ ...settings, maxConcurrent: 1 }));
  const list = accounts.slice(0, 2);
  const home = take(scheduler, 'chat', list); const other = take(scheduler, 'other', list);
  const waiting = scheduler.acquire(() => list, 'm', undefined, { affinity: 'chat' });
  other.release();
  const lease = await waiting; assert.equal(lease.account.id, 'B'); assert.equal(lease.affinity, 'lent');
  lease.release(); home.release();
  assert.equal(take(scheduler, 'chat', list).account.id, 'A'); scheduler.close();
});

test('bindings expire after the idle time, can be switched off and stay bounded', () => {
  const scheduler = new Scheduler(() => settings);
  take(scheduler, 'chat').release();
  scheduler.affinity.get('chat').at -= 61 * 60000;
  const expired = take(scheduler, 'chat'); assert.equal(expired.affinity, 'new'); assert.equal(expired.account.id, 'B'); expired.release();
  scheduler.forget('B'); assert.equal(scheduler.affinity.has('chat'), false, 'a deleted account takes its bindings along');
  const off = new Scheduler(() => ({ ...settings, sessionAffinityMinutes: 0 }));
  const ids = [];
  for (let i = 0; i < 3; i++) { const lease = take(off, 'chat'); assert.equal(lease.affinity, null); ids.push(lease.account.id); lease.release(); }
  assert.deepEqual(ids, ['A', 'B', 'C']); assert.equal(off.affinity.size, 0);
  const full = new Scheduler(() => settings); const now = Date.now();
  for (let i = 0; i < AFFINITY_LIMIT; i++) full.bind('k' + i, 'A', now);
  take(full, 'k0').release(); // a used binding becomes the most recent
  full.bind('extra', 'A', now);
  assert.equal(full.affinity.size, AFFINITY_LIMIT); assert.equal(full.affinity.has('k0'), true); assert.equal(full.affinity.has('k1'), false);
});

const chat = (messages) => ({ model: 'mock-model', messages });
async function ask(f, path, payload, headers = {}) {
  const response = await f.request(path, payload, { headers });
  assert.equal(response.status, 200, await response.clone().text()); await response.text();
  return f.state.calls.at(-1).uid;
}

test('real workers: turns of a conversation reach the same account, other conversations rotate', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  const window1 = { 'x-conversation-id': 'window-1' };
  let history = [{ role: 'user', content: 'first question' }]; const turns = [];
  for (let i = 0; i < 3; i++) {
    turns.push(await ask(f, '/v1/chat/completions', chat(history), window1));
    history = [...history, { role: 'assistant', content: 'answer ' + i }, { role: 'user', content: 'follow-up ' + i }];
  }
  assert.deepEqual(turns, ['user-0', 'user-0', 'user-0']);
  assert.equal(await ask(f, '/v1/chat/completions', chat([{ role: 'user', content: 'first question' }]), { 'x-conversation-id': 'window-2' }), 'user-1');
  assert.deepEqual(f.store.rows.map((r) => r.affinity), ['new', 'bound', 'bound', 'new']);
  assert.ok(f.store.rows.every((r) => r.sessionSource === 'client' && /^[0-9a-f]{12}$/.test(r.sessionKey)));
  assert.equal(new Set(f.store.rows.slice(0, 3).map((r) => r.sessionKey)).size, 1); assert.notEqual(f.store.rows[3].sessionKey, f.store.rows[0].sessionKey);
  // A client that sends no ID: the same system prompt and first turn keep it on one account.
  const plain = (messages) => ({ model: 'mock-model', max_tokens: 50, system: 'Be brief.', messages });
  const first = await ask(f, '/v1/messages', plain([{ role: 'user', content: 'plain client' }]));
  const second = await ask(f, '/v1/messages', plain([{ role: 'user', content: 'plain client' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and then?' }]));
  assert.equal(first, 'user-2'); assert.equal(second, first);
  assert.deepEqual([f.store.rows.at(-1).sessionSource, f.store.rows.at(-1).affinity], ['content', 'bound']);
  const status = await (await f.request('/api/status', undefined, { admin: true })).json();
  assert.equal(status.sessionAffinityLoaded, true); assert.equal(status.requests[0].affinity, 'bound');
  assert.equal(JSON.stringify(f.store.rows).includes('plain client'), false, 'the ledger holds digests, not the conversation');
});

test('real workers: a 429 failover moves the conversation to the account that answered', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  f.state.accountModes.set('user-0', 'rate-limit');
  const window = { 'x-conversation-id': 'window' };
  assert.equal(await ask(f, '/v1/chat/completions', chat([{ role: 'user', content: 'hi' }]), window), 'user-1');
  assert.deepEqual(f.store.rows.map((r) => [r.attempt, r.affinity]), [[1, 'new'], [2, 'moved']]);
  // user-0 recovers, but the conversation's cache now lives on user-1.
  f.state.accountModes.delete('user-0'); f.service.scheduler.reset(f.store.state.accounts[0].id);
  assert.equal(await ask(f, '/v1/chat/completions', chat([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }]), window), 'user-1');
  assert.equal(f.store.rows.at(-1).affinity, 'bound');
});

test('real workers: session affinity 0 restores per-request rotation; invalid values are refused', { timeout: 60000 }, async (t) => {
  const f = await fixture(); t.after(() => f.close());
  const put = (value) => f.request('/api/settings', { sessionAffinityMinutes: value }, { admin: true, method: 'PUT' });
  for (const bad of [-1, 1441, 1.5]) { const response = await put(bad); assert.equal(response.status, 400); await response.text(); }
  const saved = await put(0); assert.equal(saved.status, 200); assert.equal((await saved.json()).settings.sessionAffinityMinutes, 0);
  const uids = [];
  for (let i = 0; i < 3; i++) uids.push(await ask(f, '/v1/chat/completions', chat([{ role: 'user', content: 'same' }]), { 'x-conversation-id': 'window' }));
  assert.deepEqual(uids, ['user-0', 'user-1', 'user-2']);
  assert.ok(f.store.rows.every((r) => !('affinity' in r) && !('sessionKey' in r))); assert.equal(f.service.scheduler.affinity.size, 0);
});
