import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsageObserver, summarize, classifyFailure } from '../src/usage.mjs';
test('SSE handles fragmented UTF-8 and cumulative usage without double counting', () => {
  const observer = new UsageObserver(true);
  const bytes = Buffer.from('data: {"type":"message_start","message":{"content":[{"text":"你好"}],"usage":{"input_tokens":25}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":8}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\ndata: {"type":"message_stop"}\n\n');
  for (let i = 0; i < bytes.length; i += 3) observer.chunk(bytes.subarray(i, i + 3));
  assert.deepEqual(observer.finish(), { inputTokens: 25, outputTokens: 12, usageMissing: false, incomplete: false }); assert.equal(observer.error, null);
});
test('missing usage remains unknown and truncated streams count as errors', () => {
  const observer = new UsageObserver(true); observer.chunk(Buffer.from('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
  assert.equal(observer.finish().usageMissing, true); assert.equal(observer.error.code, 'STREAM_INTERRUPTED');
  const stats = summarize([{ accountId: 'a', ok: true, usageMissing: true }]); assert.equal(stats.a.credit, null); assert.equal(stats.a.knownUsage, 0);
});
test('Responses usage and failures are observed', () => {
  const o = new UsageObserver(true); o.chunk(Buffer.from('data: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":9,"input_tokens_details":{"cached_tokens":4}}}}\n\n'));
  assert.equal(o.finish().cachedTokens, 4);
  const e = new UsageObserver(true); e.chunk(Buffer.from('data: {"type":"error","error":{"code":"rate_limit_error"}}\n\n')); e.finish(); assert.equal(classifyFailure(200, e.error), 'rate_limit');
});
test('403 alone is not treated as expired credentials', () => {
  assert.equal(classifyFailure(403, {}), 'forbidden'); assert.equal(classifyFailure(403, { error: { message: 'model access denied' } }), 'model');
});
test('classification reads only the error fields and never blames an account for a local rejection', () => {
  // The worker's own 400s echo client tool names; with no upstream response they are request errors.
  assert.equal(classifyFailure(400, { error: { message: 'workbuddy-bridge: tool name "auth_expired" is duplicated', type: 'invalid_request' } }, false), 'request');
  assert.equal(classifyFailure(400, { error: { message: 'tool name "insufficient_credit" is invalid' } }, false), 'request');
  assert.equal(classifyFailure(503, { error: { message: 'insufficient healthy backends behind load balancer' } }), 'upstream');
  assert.equal(classifyFailure(403, { error: { message: 'forbidden' }, model: 'glm-5.3' }), 'forbidden');
  // Account bans are benched; quota and auth signals come from the error's code, type or message.
  assert.equal(classifyFailure(403, { error: { message: 'workbuddy-bridge: upstream 403: 账号被禁用', code: 11140 } }), 'account');
  assert.equal(classifyFailure(402, { error: { message: 'Your credit balance is too low' } }), 'quota');
  assert.equal(classifyFailure(429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }), 'quota');
  assert.equal(classifyFailure(200, { type: 'authentication_error', message: 'expired' }), 'auth');
  assert.equal(classifyFailure(502, { error: { code: 15001, message: 'search busy' } }), 'rate_limit');
});
