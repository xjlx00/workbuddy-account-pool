import { randomUUID } from 'node:crypto';
import { Scheduler, PoolError } from './scheduler.mjs';
import { summarize } from './usage.mjs';
import { Protection } from './protection.mjs';
import { AccountVerifier } from './verification.mjs';
import { accountDetails } from './store.mjs';
import { cacheSample } from './cache-stats.mjs';

// Client alias tables mirror the bridge's resolver (classifyClientAlias in vendor/bridge/workbuddy-bridge.mjs).
const ANTHROPIC_ALIAS = /^(?:claude|opus|sonnet|haiku|fable|opusplan|default)(?:[-_. ].*)?$/i;
const RESPONSES_ALIAS = /^(?:gpt|chatgpt|o[0-9]|codex)(?:[-_. ].*)?$/i;
export function requestedModel(body) {
  const raw = typeof body.model === 'string' ? body.model.trim() : '';
  return raw.replace(/\[1m\]$/i, '').trim();
}
// Same order as the bridge: an id listed in an account catalog is used as-is (gpt-5.4 is a real
// WorkBuddy model, not a client alias); only names no catalog knows go through the alias rules.
export function resolveModel(path, body, settings, isKnown = () => false) {
  if (path === '/v1/web_search') return 'web-search';
  const model = requestedModel(body);
  if (!model) return settings.defaultModel;
  if (isKnown(model)) return model;
  if (path.startsWith('/v1/messages') && ANTHROPIC_ALIAS.test(model)) return /haiku/i.test(model) ? settings.fastModel : settings.defaultModel;
  if (path === '/v1/responses' && RESPONSES_ALIAS.test(model)) return /mini|nano|small|fast/i.test(model) ? settings.fastModel : settings.defaultModel;
  return model;
}
const identityKey = (a) => `${a.region}:${a.uid}:${a.enterpriseId || ''}`;
function hasImages(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 32) return false;
  if (['image', 'image_url', 'input_image'].includes(value.type)) return true;
  return Object.values(value).some((part) => hasImages(part, depth + 1));
}
export class PoolService {
  constructor(store, workers) {
    this.store = store; this.workers = workers;
    this.protection = new Protection(store);
    this.scheduler = new Scheduler(() => this.store.state.settings, { saved: this.protection.state.scheduler, onChange: (scheduler) => this.protection.change((next) => { next.scheduler = structuredClone(scheduler); }) });
    this.catalogs = new Map(); this.catalogPending = new Map(); this.loginStates = new Map(); this.loginBusy = new Set();
    this.checkins = new Map(); this.checkinPending = new Map(); this.checkinAllPending = null;
    this.quotaCache = new Map(); this.quotaPending = new Map();
    this.verifier = new AccountVerifier(this);
    this.nicknames = new Map();
    this.startedAt = Date.now();
  }
  account(id) {
    const account = this.store.state.accounts.find((a) => a.id === id);
    if (!account) throw new PoolError('ACCOUNT_NOT_FOUND', '账号不存在', 404);
    return account;
  }
  // The other entry that owns this login, if any. Entries flagged as duplicates never own an
  // identity, so the original entry can always be re-enabled or logged in again.
  identityOwner(id, account) {
    return this.store.state.accounts.find((a) => a.id !== id && a.uid && a.attention !== 'duplicate' && identityKey(a) === identityKey(account));
  }
  // Expired device logins no longer hold their account; every reader of loginStates prunes first.
  pruneLogins() { for (const [id, login] of this.loginStates) if (Date.parse(login.expiresAt) < Date.now()) this.loginStates.delete(id); }
  eligible() {
    this.pruneLogins();
    const seen = new Set();
    return this.store.state.accounts.filter((a) => {
      if (!a.enabled || !a.uid || a.attention || this.scheduler.state(a.id).blocked || this.loginStates.has(a.id) || this.loginBusy.has(a.id)) return false;
      const key = identityKey(a);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  async verifyIdentity(account, signal) {
    const credentials = await this.workers.json(account, '/v1/auth/credentials', { signal });
    const rows = credentials.credentials || [];
    if (rows.length !== 1 || rows[0].uid !== account.uid || rows[0].region !== account.region || (rows[0].enterpriseId || '') !== (account.enterpriseId || '')) throw new PoolError('IDENTITY_MISMATCH', '账号身份不一致，请重新登录', 409, 0);
    const nickname = typeof rows[0].nickname === 'string' ? rows[0].nickname.trim().slice(0, 120) : '';
    // Only a verified identity can supply the upstream name. Reading old credentials does not rewrite the pool.
    if (nickname && this.account(account.id).uid === account.uid) this.nicknames.set(account.id, nickname);
  }
  async catalog(account, force = false) {
    const cached = this.catalogs.get(account.id);
    if (!force && cached && Date.now() - cached.at < (cached.error ? 10000 : 60000)) return cached;
    // A forced refresh must reach the upstream, so it waits out a background refresh instead of reusing it.
    while (force && this.catalogPending.has(account.id)) await this.catalogPending.get(account.id);
    if (this.catalogPending.has(account.id)) return this.catalogPending.get(account.id);
    const pending = (async () => {
      try {
        await this.verifyIdentity(account);
        const list = await this.workers.json(account, '/v1/models?all=1' + (force ? '&refresh=1' : ''));
        if (list.poolCatalogVerified !== true) throw new Error('尚未取得此账号的模型目录');
        const value = { at: Date.now(), models: (list.data || []).filter((m) => !m.supplemented), error: '' };
        this.catalogs.set(account.id, value); return value;
      } catch {
        const value = { at: Date.now(), models: [], error: '无法确认账号身份或模型目录，请刷新或重新登录' };
        this.catalogs.set(account.id, value); return value;
      }
    })().finally(() => this.catalogPending.delete(account.id));
    this.catalogPending.set(account.id, pending); return pending;
  }
  // A cached catalog serves requests even when stale and refreshes in the background, so one slow or
  // broken account never holds up requests the others can serve. Only never-checked accounts are awaited.
  async loadCatalogs(accounts) {
    const unchecked = [];
    for (const a of accounts) {
      const refresh = this.catalog(a); // resolves at once when fresh; otherwise starts or joins a refresh
      if (!this.catalogs.has(a.id)) unchecked.push(refresh);
    }
    await Promise.all(unchecked);
  }
  async route(path, payload) {
    const accounts = this.eligible();
    await this.loadCatalogs(accounts);
    return resolveModel(path, payload, this.store.state.settings, (id) => accounts.some((a) => this.catalogs.get(a.id)?.models.some((m) => m.id === id)));
  }
  async candidates(model, payload = {}) {
    const accounts = this.eligible();
    await this.loadCatalogs(accounts);
    const needsVision = hasImages(payload.messages) || hasImages(payload.input);
    const serves = (a, vision) => {
      const cache = this.catalogs.get(a.id);
      // An account that refused this model is no candidate, so a model refused everywhere fails fast.
      if (!cache || cache.error || this.scheduler.state(a.id).deniedModels.has(model)) return false;
      return model === 'web-search' || cache.models.some((m) => m.id === model && (!vision || m.supports_images === true || m.capabilities?.vision === true));
    };
    return () => {
      const ready = this.eligible();
      // Prefer accounts whose catalog says the model accepts images. Without one, still route the
      // request: catalogs rarely flag vision, and the worker strips images for non-vision models.
      if (needsVision) { const visual = ready.filter((a) => serves(a, true)); if (visual.length) return visual; }
      return ready.filter((a) => serves(a, false));
    };
  }
  // Why no account can take a request for `model`: no catalog lists it (404), every account that lists it
  // refused it (403), or no account is available right now (503, worth retrying later).
  unroutable(model) {
    const healthy = this.eligible().filter((a) => { const cache = this.catalogs.get(a.id); return cache && !cache.error; });
    const listing = model === 'web-search' ? healthy : healthy.filter((a) => this.catalogs.get(a.id).models.some((m) => m.id === model));
    if (healthy.length && !listing.length) return new PoolError('MODEL_NOT_FOUND', `没有账号的模型目录包含 ${model}`, 404, 0);
    if (listing.length && listing.every((a) => this.scheduler.state(a.id).deniedModels.has(model))) return new PoolError('MODEL_DENIED', `所有账号都拒绝了 ${model}；在账号上点「刷新模型」后可重试`, 403, 0);
    return new PoolError('NO_ELIGIBLE_ACCOUNT', '没有已启用且支持此模型的账号');
  }
  // Re-reading the catalog is the user's way to say "try this account's models again".
  refreshCatalog(account) { this.scheduler.allowModels(account.id); return this.catalog(account, true); }
  async quota(account, force = false) {
    this.account(account.id); this.pruneLogins();
    if (this.loginBusy.has(account.id) || this.loginStates.has(account.id)) throw new PoolError('ACCOUNT_BUSY', '请等待登录操作结束后再查询积分', 409, 0);
    const cached = this.quotaCache.get(account.id);
    if (!force && cached && Date.now() - cached.at < (cached.error ? 10000 : 60000)) { if (cached.error) throw cached.error; return cached.value; }
    if (this.quotaPending.has(account.id)) return this.quotaPending.get(account.id);
    const pending = this.workers.json(account, '/v1/quota').then((value) => { this.quotaCache.set(account.id, { at: Date.now(), value }); return value; }).catch((error) => { this.quotaCache.set(account.id, { at: Date.now(), error }); throw error; }).finally(() => this.quotaPending.delete(account.id));
    this.quotaPending.set(account.id, pending); return pending;
  }
  async checkin(id, claim = false, force = false) {
    this.pruneLogins();
    const account = this.account(id);
    if (!account.uid || ['duplicate', 'credential_storage'].includes(account.attention)) throw new PoolError('LOGIN_REQUIRED', '请先在有效账号条目中完成登录', 409, 0);
    if (this.loginStates.has(id) || this.loginBusy.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待账号登录操作结束后再签到', 409, 0);
    const current = this.checkinPending.get(id);
    if (current) {
      // A read may join a claim, but a click to claim must not be consumed by a read in progress.
      if (!claim || current.claim) return current.promise;
      await current.promise.catch(() => {});
      return this.checkin(id, true);
    }
    const cached = this.checkins.get(id);
    if (!force && !claim && cached?.state === 'error' && Date.now() - Date.parse(cached.at) < 10000) throw new PoolError('CHECKIN_STATUS_UNAVAILABLE', cached.message, 502, 0);
    if (!force && !claim && cached && cached.state !== 'error' && Date.now() - Date.parse(cached.at) < 60000) return { ok: true, checkin: cached };
    const entry = { claim };
    entry.promise = (async () => {
      try {
        await this.verifyIdentity(account);
        const result = await this.workers.json(account, '/v1/checkin', { method: claim ? 'POST' : 'GET', ...(claim ? { body: {} } : {}), timeoutMs: 35000 });
        const status = result.status;
        const state = result.noActivity ? 'no_activity' : claim ? 'checked_in' : status?.active === false ? 'no_activity' : status?.todayCheckedIn ? 'checked_in' : status?.active === true ? 'available' : 'unknown';
        const checkin = { state, at: new Date().toISOString(), ...(claim && state === 'checked_in' ? { already: result.already === true, credit: typeof result.credit === 'number' && Number.isFinite(result.credit) ? result.credit : null } : {}), ...(typeof status?.streakDays === 'number' ? { streakDays: status.streakDays } : {}) };
        this.checkins.set(id, checkin);
        if (claim) this.quotaCache.delete(id);
        return { ok: true, checkin };
      } catch (error) {
        this.checkins.set(id, { state: 'error', at: new Date().toISOString(), message: error.message });
        throw error;
      } finally { if (this.checkinPending.get(id) === entry) this.checkinPending.delete(id); }
    })();
    this.checkinPending.set(id, entry);
    return entry.promise;
  }
  checkinAll() {
    if (this.checkinAllPending) return this.checkinAllPending;
    this.pruneLogins();
    const seen = new Set();
    const accounts = this.store.state.accounts.filter((a) => {
      if (!a.uid || ['duplicate', 'credential_storage'].includes(a.attention)) return false;
      const key = identityKey(a); if (seen.has(key)) return false; seen.add(key); return true;
    });
    // Limit parallel billing requests. Paused chat accounts can still collect their own reward.
    const results = new Array(accounts.length); let cursor = 0;
    const pending = Promise.all(Array.from({ length: Math.min(4, accounts.length) }, async () => {
      while (cursor < accounts.length) {
        const i = cursor++; const account = accounts[i];
        try { results[i] = { accountId: account.id, ...(await this.checkin(account.id, true)) }; }
        catch (error) { results[i] = { accountId: account.id, ok: false, error: error.message }; }
      }
    })).then(() => ({ ok: true, results, summary: { checkedIn: results.filter((r) => r.checkin?.state === 'checked_in' && !r.checkin.already).length, already: results.filter((r) => r.checkin?.state === 'checked_in' && r.checkin.already).length, noActivity: results.filter((r) => r.checkin?.state === 'no_activity').length, failed: results.filter((r) => !r.ok).length } })).finally(() => { this.checkinAllPending = null; });
    this.checkinAllPending = pending;
    return pending;
  }
  async models() {
    const accounts = this.eligible();
    await this.loadCatalogs(accounts);
    const models = new Map();
    for (const a of accounts) for (const m of this.catalogs.get(a.id)?.models || []) {
      // Advertise the conservative capabilities shared by accounts serving this model.
      const old = models.get(m.id);
      if (!old) models.set(m.id, structuredClone(m));
      else {
        for (const key of ['context_length', 'context_window', 'context_window_max', 'context_window_default', 'max_tokens', 'max_output_tokens', 'max_input_tokens']) if (typeof m[key] === 'number' && typeof old[key] === 'number') old[key] = Math.min(old[key], m[key]);
        for (const key of ['supports_images', 'supports_1m_beta']) if (old[key] !== m[key]) old[key] = false;
        for (const key of ['vision', 'tools', 'reasoning']) if (old.capabilities) old.capabilities[key] = old.capabilities[key] === true && m.capabilities?.[key] === true;
        if (old.architecture && !old.capabilities?.vision) old.architecture.input_modalities = ['text'];
        if (Array.isArray(old.reasoning_efforts)) old.reasoning_efforts = old.reasoning_efforts.filter((effort) => m.reasoning_efforts?.includes(effort));
        if (Array.isArray(old.context_window_options)) old.context_window_options = old.context_window_options.filter((length) => m.context_window_options?.includes(length));
      }
    }
    return { object: 'list', data: [...models.values()] };
  }
  snapshot() {
    this.pruneLogins();
    const stats = summarize(this.store.rows);
    return {
      ok: true, settings: this.store.state.settings, queued: this.scheduler.waiting.length, protection: this.protection.snapshot(), apiBaseUrl: this.apiBaseUrl || null,
      startedAt: this.startedAt, ledgerError: this.store.ledgerError, saveError: this.store.saveError,
      verificationLoaded: true, accountDetailsLoaded: true, limitsSettingsLoaded: true, rateLimitFailoverLoaded: true, sessionAffinityLoaded: true, verifyingAll: Boolean(this.verifier.batch),
      accounts: this.store.state.accounts.map((a) => {
        const s = this.scheduler.state(a.id); const catalog = this.catalogs.get(a.id);
        return { ...a, nickname: this.nicknames.get(a.id) || a.nickname || '', loginMethod: a.loginMethod || 'unknown', loginAccount: a.loginAccount || '', status: this.loginStates.has(a.id) ? 'logging_in' : !a.uid ? 'not_logged_in' : a.attention || s.blocked ? 'attention' : !a.enabled ? 'paused' : s.cooldownUntil > Date.now() ? 'cooldown' : !catalog ? 'unchecked' : catalog.error ? 'unavailable' : 'ready', inFlight: s.inFlight, cooldownUntil: s.cooldownUntil, blocked: s.blocked, deniedModels: [...s.deniedModels], modelCount: catalog?.models.length ?? null, catalogError: catalog?.error || '', checkin: this.checkins.get(a.id) || null, checkinBusy: this.checkinPending.has(a.id), verification: this.verifier.results.get(a.id) || null, verificationBusy: this.verifier.pending.has(a.id), stats: stats[a.id] || null };
      }), requests: this.store.rows.slice(-100).reverse().map((row) => ({ ...row, cache: cacheSample(row) })), cacheStats: this.store.cacheStats.snapshot(),
    };
  }
  async startLogin(id) {
    this.account(id);
    if (this.verifier.pending.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待账号验证结束后再登录', 409, 0);
    // A background catalog refresh talks to the worker this login may restart: let it finish first.
    await this.catalogPending.get(id);
    const account = this.account(id);
    if (this.scheduler.state(id).inFlight || this.loginBusy.has(id) || this.checkinPending.has(id) || this.quotaPending.has(id) || this.verifier.pending.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待此账号的请求、验证、查询或签到结束后再登录', 409);
    this.loginBusy.add(id);
    try {
      // The login state alone keeps the account out of rotation (see eligible()). Nothing is persisted,
      // so a cancelled, failed or expired login leaves the account exactly as it was.
      this.scheduler.wake();
      const old = this.loginStates.get(id);
      if (old) await this.workers.json(account, '/v1/auth/device?state=' + encodeURIComponent(old.state), { method: 'DELETE' }).catch(() => {});
      // A worker whose credential store fell back to memory stays in that mode; retry the save in a fresh process.
      if (account.attention === 'credential_storage') await this.workers.stop(id);
      const result = await this.workers.json(account, '/v1/auth/device', { method: 'POST', body: { region: account.region, open: false }, timeoutMs: 35000 });
      const login = { state: result.state, expiresAt: result.expiresAt };
      this.loginStates.set(id, login);
      return { ok: true, url: result.url, expiresAt: result.expiresAt };
    } finally { this.loginBusy.delete(id); }
  }
  async pollLogin(id) {
    const account = this.account(id);
    const login = this.loginStates.get(id);
    if (!login) throw new PoolError('NO_LOGIN', '没有正在进行的登录，请重新开始', 409);
    if (Date.parse(login.expiresAt) < Date.now()) { this.loginStates.delete(id); throw new PoolError('LOGIN_EXPIRED', '登录已过期，请重新开始', 410); }
    if (this.loginBusy.has(id)) return { ok: true, status: 'pending' };
    this.loginBusy.add(id);
    try {
      const result = await this.workers.json(account, '/v1/auth/device?state=' + encodeURIComponent(login.state), { timeoutMs: 35000 }).catch((error) => {
        // The worker stays pinned to the account first logged in here; say so in the pool's own words.
        if (/pinned to a different account/i.test(error.message)) throw new PoolError('IDENTITY_MISMATCH', '此条目已绑定另一个 WorkBuddy 账号；要登录其他账号，请新建账号条目', 409, 0);
        throw error;
      });
      if (result.status !== 'ready') return { ok: true, status: 'pending' };
      const credentials = await this.workers.json(account, '/v1/auth/credentials');
      const cred = credentials.credentials.find((c) => c.uid === result.account?.uid);
      if (!cred || credentials.credentials.length !== 1 || cred.region !== account.region) throw new PoolError('IDENTITY_MISMATCH', '账号身份或区域不一致，请新建账号条目', 409);
      const candidate = { ...account, uid: cred.uid, region: cred.region, enterpriseId: cred.enterpriseId || '' };
      const duplicate = Boolean(this.identityOwner(id, candidate));
      // Memory-only credentials never survive a worker restart. The bridge flags only the save that first
      // falls back to memory; later saves in that process merely report stored: 'memory'.
      const degraded = Boolean(result.stored?.degraded) || result.stored?.stored === 'memory';
      const nickname = typeof cred.nickname === 'string' ? cred.nickname.trim().slice(0, 120) : '';
      const updated = this.store.patchAccount(id, { uid: cred.uid, nickname: nickname || account.nickname || '', enterpriseId: cred.enterpriseId || '', region: cred.region, enabled: !duplicate && !degraded, attention: duplicate ? 'duplicate' : degraded ? 'credential_storage' : '' });
      if (updated.nickname) this.nicknames.set(id, updated.nickname);
      this.loginStates.delete(id); this.catalogs.delete(id); this.checkins.delete(id); this.quotaCache.delete(id); this.verifier.results.delete(id); this.scheduler.reset(id);
      // Restart the idle worker so its immutable expected UID is pinned after first login.
      if (!degraded) await this.workers.stop(id);
      if (!duplicate && !degraded) void this.catalog(updated);
      return { ok: true, status: 'ready', account: updated, warning: duplicate ? '此账号已经在池中，重复条目已暂停' : degraded ? '凭据未能加密保存，请检查存储后重新登录' : '' };
    } finally { this.loginBusy.delete(id); }
  }
  async cancelLogin(id) {
    const account = this.account(id); const login = this.loginStates.get(id);
    if (this.loginBusy.has(id)) throw new PoolError('LOGIN_BUSY', '登录操作正在处理，请稍后重试', 409);
    this.loginStates.delete(id);
    if (login) await this.workers.json(account, '/v1/auth/device?state=' + encodeURIComponent(login.state), { method: 'DELETE' }).catch(() => {});
    return { ok: true };
  }
  updateAccount(id, patch) {
    this.pruneLogins();
    const account = this.account(id); const update = accountDetails(patch);
    if (patch.name !== undefined) { if (typeof patch.name !== 'string' || !patch.name.trim()) throw new PoolError('INVALID_NAME', '请输入账号名称', 400); update.name = patch.name.trim().slice(0, 60); }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new PoolError('INVALID_ENABLED', 'enabled 必须是布尔值', 400);
      if (this.verifier.pending.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待账号验证结束后再修改启用状态', 409, 0);
      if (patch.enabled) {
        if (!account.uid || this.loginStates.has(id) || this.loginBusy.has(id)) throw new PoolError('LOGIN_REQUIRED', '请先完成登录', 409);
        if (this.identityOwner(id, account)) throw new PoolError('DUPLICATE_ACCOUNT', '此账号已有其他条目，请使用原条目', 409);
        if (account.attention === 'credential_storage') throw new PoolError('LOGIN_REQUIRED', '凭据未保存，请重新登录', 409);
        update.attention = ''; this.scheduler.reset(id);
      }
      update.enabled = patch.enabled;
    }
    const result = this.store.patchAccount(id, update); this.scheduler.wake(); return result;
  }
  async deleteAccount(id) {
    this.account(id);
    if (this.verifier.pending.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待账号验证结束后再删除', 409, 0);
    await this.catalogPending.get(id);
    await this.quotaPending.get(id)?.catch(() => {});
    await this.quotaPending.get(id)?.catch(() => {});
    this.account(id);
    if (this.scheduler.state(id).inFlight || this.loginBusy.has(id) || this.checkinPending.has(id) || this.quotaPending.has(id) || this.verifier.pending.has(id)) throw new PoolError('ACCOUNT_BUSY', '请等待此账号的请求、验证、查询或签到结束后再删除', 409);
    this.loginBusy.add(id);
    try {
      this.store.removeAccount(id);
      this.loginStates.delete(id); this.catalogs.delete(id); this.checkins.delete(id); this.quotaCache.delete(id); this.verifier.results.delete(id); this.nicknames.delete(id); this.scheduler.forget(id);
      try { await this.workers.remove(id); }
      catch { return { ok: true, warning: `账号已删除，但凭据目录 accounts/${id} 未能删除，请稍后手动删除` }; }
      return { ok: true, warning: '' };
    } finally { this.loginBusy.delete(id); }
  }
  record(row) { this.store.record({ id: randomUUID(), time: new Date().toISOString(), ...row }); }
  close() { this.scheduler.close(); return this.workers.close(); }
}
