import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, defaults, validateSettings, settingsWithProtection } from '../src/store.mjs';
import { Protection, requestIdentity, requestFingerprint, constrainPayload } from '../src/protection.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { classifyFailure, failureDetail } from '../src/usage.mjs';

const estimate = { reservedTokens: 100, reservedCredits: 1 };
const success = { ok: true, status: 200, inputTokens: 10, outputTokens: 5, credit: 0.1 };
function setup(t, settings = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'workbuddy-pool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir); store.state.settings = { ...store.state.settings, ...settings };
  return { dir, store, guard: new Protection(store, options) };
}

test('new protection settings validate types and migrate old pools without replacing account identities or keys', (t) => {
  const { dir, store } = setup(t);
  const keys = readFileSync(join(dir, 'access.json'), 'utf8');
  writeFileSync(store.file, JSON.stringify({ version: 1, settings: { region: 'global', maxConcurrent: 10 }, accounts: [{ id: 'existing', uid: 'fake', region: 'global', enabled: true }] }));
  const reopened = new Store(dir);
  const saved = JSON.parse(readFileSync(store.file, 'utf8'));
  assert.deepEqual(saved.settings, settingsWithProtection({ region: 'global', maxConcurrent: 10 }), 'restart preservation check must accept the exact persisted protection migration');
  assert.deepEqual(saved.accounts, [{ id: 'existing', uid: 'fake', region: 'global', enabled: true }]);
  assert.equal(settingsWithProtection({ ...saved.settings, maxConcurrent: 7 }).maxConcurrent, 7, 'a previously upgraded pool keeps manually saved concurrency');
  assert.equal(reopened.state.settings.maxConcurrent, 2); assert.equal(reopened.state.settings.protectionVersion, 1);
  assert.equal(reopened.state.accounts[0].id, 'existing'); assert.equal(readFileSync(join(dir, 'access.json'), 'utf8'), keys);
  for (const input of [{ totalRpm: -1 }, { requireUserId: 'true' }, { maxTotalConcurrent: 0 }, { defaultOutputTokens: defaults.maxOutputTokens + 1 }, { budgetTimezone: 'invalid/timezone' }]) assert.throws(() => validateSettings(input));
  assert.equal(validateSettings({ accountRpm: 0 }).accountRpm, 0);
});

test('caller IDs are validated and hashed; fingerprints are stable under key order and exclude caller metadata', () => {
  const req = { headers: { 'x-pool-user': 'person-1' } };
  const id = requestIdentity(req, {}, defaults); assert.match(id, /^[a-f0-9]{64}$/); assert.notEqual(id, 'person-1');
  assert.equal(requestIdentity({ headers: {} }, { user: 'person-1' }, defaults), id);
  assert.throws(() => requestIdentity({ headers: {} }, {}, { ...defaults, requireUserId: true }), { code: 'USER_ID_REQUIRED' });
  assert.throws(() => requestIdentity({ headers: { 'x-pool-user': '../../secret' } }, {}, defaults), { code: 'INVALID_USER_ID' });
  assert.equal(requestFingerprint('/v1/responses', { input: 'hello', model: 'm', user: 'a' }), requestFingerprint('/v1/responses', { user: 'b', model: 'm', input: 'hello' }));
  assert.notEqual(requestFingerprint('/v1/responses', { input: 'hello' }), requestFingerprint('/v1/responses', { input: 'different' }));
});

test('input and output budgets apply before dispatch and an image cannot hide a large text field', () => {
  for (const input of [{ messages: [{ role: 'user', content: 'hello' }] }, { input: 'hello' }]) {
    const value = constrainPayload(input, defaults); assert.equal(value.payload.max_tokens || value.payload.max_output_tokens, defaults.defaultOutputTokens); assert.ok(value.reservedTokens > defaults.defaultOutputTokens);
    assert.equal(input.max_tokens, undefined);
  }
  const overhead = Buffer.byteLength(JSON.stringify({ input: '' }));
  const boundary = { input: 'x'.repeat(defaults.maxInputTokens - overhead) };
  assert.equal(constrainPayload(boundary, defaults).inputTokens, 131072);
  assert.throws(() => constrainPayload({ input: boundary.input + 'x' }, defaults), { code: 'INPUT_BUDGET_EXCEEDED' });
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    for (const limit of [3000, 8192]) {
      const accepted = constrainPayload({ input: 'hello', [field]: limit }, defaults);
      assert.equal(accepted.payload.max_output_tokens, limit);
    }
    assert.throws(() => constrainPayload({ input: 'hello', [field]: 8193 }, defaults), { code: 'OUTPUT_BUDGET_EXCEEDED' });
  }
  assert.throws(() => constrainPayload({ input: 'hello', max_output_tokens: 100000 }, defaults), { code: 'OUTPUT_BUDGET_EXCEEDED' });
  assert.throws(() => constrainPayload({ input: [{ type: 'input_image', url: 'https://example.invalid/a', text: 'x'.repeat(defaults.maxInputTokens) }] }, defaults), { code: 'INPUT_BUDGET_EXCEEDED' });
  const image = constrainPayload({ input: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(20000) }] }, defaults);
  assert.ok(image.inputTokens >= 8192); assert.ok(image.inputTokens < 10000);
  let deep = {}; for (let i = 0; i < 100; i++) deep = { nested: deep };
  assert.throws(() => constrainPayload({ input: deep }, defaults), { code: 'INPUT_TOO_DEEP' });
});

test('daily user, account and project reservations are atomic and settle to actual usage', (t) => {
  const { guard } = setup(t, { userDailyTokens: 100, totalDailyTokens: 200, accountDailyTokens: 100, userMaxConcurrent: 2 });
  const first = guard.admit('u1', estimate); first.attach({ id: 'a' });
  assert.throws(() => guard.admit('u1', estimate), { code: 'DAILY_BUDGET_EXCEEDED' });
  assert.equal(guard.accountAvailable({ id: 'a' }, estimate), false);
  const second = guard.admit('u2', estimate); second.attach({ id: 'b' });
  assert.throws(() => guard.admit('u3', estimate), { code: 'DAILY_BUDGET_EXCEEDED' });
  first.finish(success, true); second.finish(success, true);
  assert.equal(guard.snapshot().total.tokens, 30); assert.equal(guard.snapshot().total.requests, 2);
  assert.equal(guard.activeUsers.size, 0); assert.equal(guard.accountAvailable({ id: 'a' }, estimate), false, '15 + a new 100-token reserve exceeds a 100-token account budget');
  assert.equal(guard.accountAvailable({ id: 'a' }, { reservedTokens: 50, reservedCredits: 0.5 }), true);
});

test('user concurrency and RPM limits isolate one user from other callers', (t) => {
  let now = Date.now(); const { guard } = setup(t, { userMaxConcurrent: 1, userRpm: 1 }, { now: () => now });
  const first = guard.admit('u1', estimate);
  assert.throws(() => guard.admit('u1', estimate), { code: 'USER_BUSY' });
  const other = guard.admit('u2', estimate); other.finish(null, false);
  first.finish(null, false);
  assert.throws(() => guard.admit('u1', estimate), { code: 'USER_RATE_LIMIT' });
  now += 60001; guard.admit('u1', estimate).finish(null, false);
  assert.equal(guard.snapshot().total.requests, 0);
});

test('ambiguous usage retains both token and credit reservations through restart; unsent calls refund', (t) => {
  const { guard, store } = setup(t);
  const first = guard.admit('u1', estimate); first.attach({ id: 'a' }); first.finish({ failureKind: 'transport' }, true);
  const unsent = guard.admit('u2', estimate); unsent.attach({ id: 'b' }); unsent.finish(null, false);
  const reopened = new Protection(store);
  assert.equal(reopened.snapshot().total.tokens, 100); assert.equal(reopened.snapshot().total.credits, 1); assert.equal(reopened.snapshot().total.requests, 1);
});

test('settlement after midnight changes the original day, not the new day budget', (t) => {
  let now = Date.UTC(2026, 10, 10, 23, 59, 59);
  const { guard } = setup(t, { budgetTimezone: 'UTC' }, { now: () => now });
  const day = guard.day(); const first = guard.admit('u1', estimate); first.attach({ id: 'a' });
  now += 2000; assert.notEqual(guard.day(), day); assert.equal(guard.snapshot().total.tokens, 0);
  first.finish(success, true); assert.equal(guard.state.days[day].total.tokens, 15); assert.equal(guard.snapshot().total.tokens, 0);
});

test('idempotency survives restart and is caller scoped; different content cannot reuse a key', (t) => {
  const { guard, store } = setup(t);
  const id = guard.beginOperation('u1', 'operation-1', 'hash-1', 'req-1'); guard.operationSent(id, 'a');
  assert.throws(() => guard.beginOperation('u1', 'operation-1', 'hash-1', 'req-2'), (error) => error.code === 'DUPLICATE_OPERATION' && error.operation.requestId === 'req-1');
  assert.throws(() => guard.beginOperation('u1', 'operation-1', 'hash-2', 'req-2'), { code: 'IDEMPOTENCY_CONFLICT' });
  const other = guard.beginOperation('u2', 'operation-1', 'hash-2', 'req-3'); guard.finishOperation(other);
  const reopened = new Protection(store);
  assert.throws(() => reopened.beginOperation('u1', 'operation-1', 'hash-1', 'req-4'), (error) => error.operation.state === 'unknown');
  assert.ok(reopened.beginOperation('u2', 'operation-1', 'hash-2', 'req-5'));
});

test('unsent operations can retry, completed operations cannot replay and expired keys can be reused', (t) => {
  let now = Date.now(); const { guard } = setup(t, {}, { now: () => now });
  const first = guard.beginOperation('u', 'key', 'hash', 'req-1'); guard.finishOperation(first);
  const second = guard.beginOperation('u', 'key', 'hash', 'req-2'); guard.operationSent(second, 'a'); guard.finishOperation(second, success);
  assert.throws(() => guard.beginOperation('u', 'key', 'hash', 'req-3'), (error) => error.operation.state === 'completed');
  now += 86400001; assert.ok(guard.beginOperation('u', 'key', 'hash', 'req-4'));
});

test('request quarantine and multi-account circuit breakers persist and require explicit resume', (t) => {
  let now = Date.now(); const { guard, store } = setup(t, {}, { now: () => now });
  guard.report({ id: 'a', region: 'global' }, 'm', 'hash-a', { kind: 'channel', retryable: false });
  assert.throws(() => guard.checkRejection('hash-a'), { code: 'REQUEST_QUARANTINED' });
  guard.report({ id: 'a', region: 'global' }, 'm', 'hash-b', { kind: 'channel' }); assert.equal(guard.checkCircuit({ region: 'global' }, 'm'), true);
  guard.report({ id: 'b', region: 'global' }, 'm', 'hash-c', { kind: 'account' });
  const reopened = new Protection(store, { now: () => now }); assert.equal(reopened.checkCircuit({ region: 'global' }, 'm'), false); assert.equal(reopened.checkCircuit({ region: 'cn' }, 'm'), true);
  now += 86400000; assert.equal(reopened.checkCircuit({ region: 'global' }, 'm'), false, 'hard circuits never auto-probe');
  reopened.resume('global:m'); assert.equal(reopened.checkCircuit({ region: 'global' }, 'm'), true);
});

test('storage errors fail closed and a corrupt protection record is never silently reset', (t) => {
  const { guard, store } = setup(t); mkdirSync(guard.file);
  assert.throws(() => guard.admit('u', estimate), { code: 'PROTECTION_SAVE_FAILED' }); assert.equal(guard.snapshot().total.tokens, 0);
  assert.throws(() => guard.beginOperation('u', undefined, 'hash', 'req'), { code: 'PROTECTION_SAVE_FAILED' });
  rmSync(guard.file, { recursive: true }); writeFileSync(guard.file, '{broken');
  assert.throws(() => new Protection(store), SyntaxError);
});

test('rate windows, total concurrency and per-account spacing hold across scheduler restart', (t) => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  let saved = {}; const settings = { ...defaults, maxConcurrent: 10, maxTotalConcurrent: 2, totalRpm: 3, accountRpm: 2, accountMinIntervalMs: 1000 };
  const accounts = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const scheduler = new Scheduler(() => settings, { onChange: (state) => { saved = structuredClone(state); } });
  const a = scheduler.pick(() => accounts, 'm'), b = scheduler.pick(() => accounts, 'm');
  assert.equal(scheduler.pick(() => accounts, 'm'), null); a.release(); const c = scheduler.pick(() => accounts, 'm'); assert.equal(c.account.id, 'c');
  b.release(); c.release(); assert.equal(scheduler.pick(() => accounts, 'm'), null);
  const reopened = new Scheduler(() => settings, { saved }); assert.equal(reopened.pick(() => accounts, 'm'), null);
  now += 60001; const fresh = reopened.pick(() => accounts, 'm'); assert.ok(fresh); fresh.release();
  assert.equal(reopened.pick(() => [fresh.account], 'm'), null);
  scheduler.close(); reopened.close();
});

test('consecutive rate limits extend cooldown, respect upstream hints and survive restart', (t) => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now); let saved;
  const scheduler = new Scheduler(() => defaults, { onChange: (value) => { saved = structuredClone(value); } });
  scheduler.report('a', { kind: 'rate_limit', status: 400, retryAfterMs: 2000 }); assert.equal(scheduler.state('a').cooldownUntil - now, 2000);
  scheduler.report('a', { kind: 'rate_limit', status: 400, retryAfterMs: 2000 }); assert.equal(scheduler.state('a').cooldownUntil - now, 4000);
  const reopened = new Scheduler(() => defaults, { saved }); assert.equal(reopened.state('a').strikes, 2); assert.equal(reopened.pick(() => [{ id: 'a' }], 'm'), null);
  now += 4001; reopened.success('a'); assert.equal(reopened.state('a').strikes, 0);
  scheduler.close(); reopened.close();
});

test('business codes and explicit no-retry decisions are recognized without examining prompt text', () => {
  assert.equal(classifyFailure(400, { error: { code: 6003, message: 'busy' } }), 'rate_limit');
  assert.equal(classifyFailure(400, { error: { code: 11128 } }), 'channel');
  assert.equal(classifyFailure(200, { error: { code: 11140 } }), 'account');
  assert.equal(classifyFailure(400, { error: { code: 6004 } }), 'quota');
  assert.equal(failureDetail(400, { error: { code: 42, retry_policy: { retry: false } } }).retryable, false);
  assert.equal(classifyFailure(400, { error: { code: 11128 } }, false), 'request');
  assert.equal(classifyFailure(400, { error: { message: 'bad input' }, prompt: '11140' }), 'request');
});

test('a hard account pause remains effective after scheduler restart until manually reset', () => {
  let saved; const settings = { ...defaults, accountRpm: 0, totalRpm: 0, accountMinIntervalMs: 0 };
  const scheduler = new Scheduler(() => settings, { onChange: (state) => { saved = structuredClone(state); } });
  scheduler.report('a', { kind: 'account', status: 403 });
  const reopened = new Scheduler(() => settings, { saved }); assert.equal(reopened.pick(() => [{ id: 'a' }], 'm'), null);
  reopened.reset('a'); const lease = reopened.pick(() => [{ id: 'a' }], 'm'); assert.ok(lease); lease.release(); scheduler.close(); reopened.close();
});
