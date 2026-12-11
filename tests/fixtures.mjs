import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createCipheriv, randomBytes, createHash } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { Workers, workerEnvironment } from '../src/workers.mjs';
import { PoolService } from '../src/service.mjs';
import { createPoolServer } from '../src/server.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
export async function fixture({ accountCount = 3, expireFirst = false, regions = [], uids = [], catalogs = {}, nicknames = {} } = {}) {
  const tempRoot = resolve(tmpdir());
  const dir = mkdtempSync(join(tempRoot, 'workbuddy-pool-test-'));
  const state = { calls: [], refreshes: [], mode: 'normal', accountModes: new Map(), delayMs: 0, loginUid: 'new-user', loginDomain: 'www.codebuddy.cn', inFlight: new Map(), peak: new Map(), peakTotal: 0, disconnected: 0, quotaCalls: [], checkinCalls: [], checkinStatusCalls: [], checkedIn: new Set(), checkinModes: new Map(), checkinDelayMs: 0 };
  const mock = createServer(async (req, res) => {
    const uid = req.headers['x-user-id'] || 'unknown';
    const url = new URL(req.url, 'http://localhost');
    const reply = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/v3/config' || url.pathname === '/v2/enterprises/personal/models') return reply({ code: 0, data: { models: catalogs[uid] || [{ id: 'mock-model', name: 'Mock', supportsToolCall: true, maxInputTokens: 32000, maxOutputTokens: 4096 }, { id: 'mock-fast', name: 'Fast', supportsToolCall: true, maxInputTokens: 32000, maxOutputTokens: 4096 }, { id: 'gpt-5.4', name: 'Alias-shaped id', supportsToolCall: true, maxInputTokens: 32000, maxOutputTokens: 4096 }, ...(uid === 'user-0' ? [{ id: 'only-first', name: 'First only', supportsToolCall: true, maxInputTokens: 32000 }] : [])] } });
    if (url.pathname === '/v2/plugin/auth/state') return reply({ code: 0, data: { state: 'mock-state', authUrl: 'https://example.invalid/authorize' } });
    if (url.pathname === '/v2/plugin/auth/token') return reply({ code: 0, data: { accessToken: 'access-' + state.loginUid, refreshToken: 'refresh-' + state.loginUid, expiresIn: 3600, domain: state.loginDomain } });
    if (url.pathname === '/v2/plugin/login/account') return reply({ code: 0, data: { uid: state.loginUid, nickname: 'Mock login' } });
    if (url.pathname === '/v2/plugin/auth/token/refresh') { state.refreshes.push(uid); return reply({ code: 0, data: { accessToken: 'renewed-' + uid, refreshToken: 'refreshed-' + uid, expiresIn: 3600 } }); }
    if (url.pathname === '/v2/billing/meter/checkin-activity-status' || url.pathname === '/v2/billing/meter/daily-checkin') {
      const claim = url.pathname.endsWith('/daily-checkin');
      (claim ? state.checkinCalls : state.checkinStatusCalls).push(uid);
      if (state.checkinDelayMs) await delay(state.checkinDelayMs);
      const mode = state.checkinModes.get(uid);
      if (mode === 'no-activity') return reply({ code: 101, msg: '签到活动未开启或已过期' });
      if (mode === 'expired') return reply({ code: 401, msg: '登录令牌已过期' }, 401);
      if (mode === 'error') return reply({ code: 503, msg: '模拟签到服务故障' }, 503);
      if (claim) {
        if (state.checkedIn.has(uid)) return reply({ code: 102, msg: '今日已签到' });
        state.checkedIn.add(uid); return reply({ code: 0, data: { credit: 100, streak_days: 2 } });
      }
      return reply({ code: 0, data: { active: mode !== 'inactive', today_checked_in: state.checkedIn.has(uid), streak_days: state.checkedIn.has(uid) ? 2 : 1, daily_credit: 100 } });
    }
    if (url.pathname === '/v2/billing/meter/get-user-resource') { state.quotaCalls.push(uid); return reply({ code: 0, data: { Response: { Data: { Accounts: [{ PackageName: 'Mock credits', CapacitySize: 1000, CapacityRemain: state.checkedIn.has(uid) ? 1000 : 900 }] } } } }); }
    if (/search/.test(url.pathname)) {
      let raw = ''; for await (const chunk of req) raw += chunk;
      state.calls.push({ uid, kind: 'search', body: JSON.parse(raw) });
      if (state.searchDelayMs) await delay(state.searchDelayMs);
      if (state.mode === 'search-limited') return reply({ code: 15001, msg: 'search busy' });
      return reply({ code: 0, data: { results: [{ title: 'Mock result', url: 'https://example.com/', snippet: 'Mock search' }], provider: 'mock' } });
    }
    if (url.pathname !== '/v2/chat/completions') return reply({ code: 404 }, 404);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); state.calls.push({ uid, kind: 'chat', body, token: req.headers.authorization, at: Date.now() });
    const accountMode = state.accountModes.get(uid);
    if (accountMode === 'rate-limit' || accountMode === 'rate-limit-no-retry') {
      res.setHeader('retry-after', '2');
      return reply({ code: 14003, message: 'rate limited', ...(accountMode === 'rate-limit-no-retry' ? { retry_policy: { retry: false } } : {}) }, 429);
    }
    if (accountMode === 'banned') return reply({ code: 11140, msg: '账号被禁用' }, 403);
    if (accountMode === 'quota') return reply({ code: 6004, msg: '积分不足' }, 400);
    if (accountMode === 'malformed') return reply({ code: 0, data: {} });
    if (accountMode === 'parameter') return reply({ code: 11133, msg: 'max_tokens too small', extError: { code: 'model_param_invalid' } }, 400);
    if (accountMode === 'server-error') return reply({ message: 'upstream unavailable' }, 503);
    if (state.mode === 'business-rate-limit') return reply({ code: 6003, msg: 'busy' }, 400);
    if (state.mode === 'channel') return reply({ code: 11128, msg: 'request illegal', retry_policy: { retry: false } }, 400);
    if (state.mode === 'no-retry') return reply({ code: 11133, msg: 'request refused', retry_policy: { retry: false } }, 400);
    if (state.mode === 'rate-limit') { res.setHeader('retry-after', '2'); return reply({ code: 14003, message: 'rate limited' }, 429); }
    if (state.mode === 'server-error') return reply({ message: 'upstream unavailable' }, 503);
    if (state.mode === 'auth') return reply({ message: 'expired' }, 401);
    if (state.mode === 'auth-then-drop') { state.mode = 'disconnect'; return reply({ message: 'expired' }, 401); }
    if (state.mode === 'disconnect') { req.socket.destroy(); return; }
    if (state.mode === 'model-denied') return reply({ message: 'model access denied' }, 403);
    if (state.mode === 'reject-conversation-id' && body.conversation_id) return reply({ code: 40001, msg: 'unknown field: conversation_id' }, 400);
    if (state.mode === 'banned') return reply({ code: 11140, msg: '账号被禁用' }, 403);
    if (state.mode === 'forbidden') return reply({ message: 'access denied' }, 403);
    state.inFlight.set(uid, (state.inFlight.get(uid) || 0) + 1); state.peak.set(uid, Math.max(state.peak.get(uid) || 0, state.inFlight.get(uid)));
    state.peakTotal = Math.max(state.peakTotal, [...state.inFlight.values()].reduce((n, value) => n + value, 0));
    let done = false;
    res.on('close', () => { state.inFlight.set(uid, state.inFlight.get(uid) - 1); if (!done) state.disconnected++; });
    if (state.headerDelayMs) await delay(state.headerDelayMs);
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'chat-mock', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: `hello ${uid}` }, finish_reason: null }] }) + '\n\n');
    if (state.delayMs) await delay(state.delayMs);
    if (res.destroyed) return;
    if (state.mode === 'truncated') { res.end(); return; }
    res.write('data: ' + JSON.stringify({ id: 'chat-mock', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(state.mode === 'missing-usage' ? {} : { usage: state.usage || { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credit: 0.01, prompt_tokens_details: { cached_tokens: 3 } } }) }) + '\n\n');
    done = true; res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const upstream = `http://127.0.0.1:${mock.address().port}`;
  const store = new Store(dir);
  store.save({ ...store.state, settings: { ...store.state.settings, defaultModel: 'mock-model', fastModel: 'mock-fast', requestTimeoutMs: 10000, totalRpm: 0, accountRpm: 0, accountMinIntervalMs: 0, userRpm: 0, userMaxConcurrent: 128, maxTotalConcurrent: 128, userDailyRequests: 10000, accountDailyRequests: 10000, totalDailyRequests: 10000, userDailyTokens: 10000000, accountDailyTokens: 10000000, totalDailyTokens: 10000000, userDailyCredits: 100000, accountDailyCredits: 100000, totalDailyCredits: 100000 } });
  for (let i = 0; i < accountCount; i++) {
    const region = regions[i] || 'cn';
    const a = store.addAccount('Account ' + i, region); store.patchAccount(a.id, { uid: uids[i] || 'user-' + i, enabled: true });
    const creds = join(dir, 'accounts', a.id, 'credentials'); mkdirSync(creds, { recursive: true });
    const key = randomBytes(32); writeFileSync(join(creds, 'store.key'), key.toString('hex'));
    const uid = uids[i] || 'user-' + i;
    const record = { uid, nickname: nicknames[uid] || '', accessToken: 'access-' + uid, refreshToken: 'refresh-' + uid, expiresAtMs: expireFirst && i === 0 ? Date.now() - 1000 : Date.now() + 3600000, region, endpoint: upstream, domain: region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn', updatedAt: new Date().toISOString() };
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from(`workbuddy-credential\0${uid}\0v1`));
    const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
    writeFileSync(join(creds, createHash('sha256').update(uid).digest('hex').slice(0, 24) + '.cred'), JSON.stringify({ v: 1, alg: 'aes-256-gcm', uid, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }));
    writeFileSync(join(creds, 'active.json'), JSON.stringify({ uid }));
  }
  const workers = new Workers(dir, () => store.state.settings, { environment: (...args) => ({ ...workerEnvironment(...args), WORKBUDDY_CREDENTIAL_STORE: 'file', CODEBUDDY_ENDPOINT: upstream, WORKBUDDY_LOGIN_BASE: upstream, WORKBUDDY_LOGIN_ORIGIN: upstream, WORKBUDDY_SEARCH_BASE: upstream, WORKBUDDY_BILLING_BASE: upstream, WORKBUDDY_LOGIN_POLL_MIN_MS: '0' }) });
  const service = new PoolService(store, workers); const server = createPoolServer(service);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, payload, options = {}) {
    const { admin = false, ...rest } = options;
    return fetch(base + path, { method: payload === undefined ? 'GET' : 'POST', ...rest, headers: { authorization: 'Bearer ' + (admin ? store.keys.adminToken : store.keys.apiToken), 'content-type': 'application/json', ...rest.headers }, body: payload === undefined ? undefined : JSON.stringify(payload), signal: rest.signal || AbortSignal.timeout(20000) });
  }
  return { dir, store, workers, service, server, state, base, request, mock, readActive: (id) => readFileSync(join(dir, 'accounts', id, 'credentials', 'active.json'), 'utf8'), async close() {
    await server.shutdown(); mock.closeAllConnections(); await new Promise((r) => mock.close(r));
    const rel = relative(tempRoot, resolve(dir));
    if (rel.startsWith('workbuddy-pool-test-') && !rel.startsWith('..') && !isAbsolute(rel)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}
