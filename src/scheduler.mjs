import { BENCHING_KINDS } from './usage.mjs';
export class PoolError extends Error {
  constructor(code, message, status = 503, retryAfter = 1) { super(message); Object.assign(this, { code, status, retryAfter }); }
}
// Conversation → account bindings kept in memory (digests only, never persisted); least recently used go first.
export const AFFINITY_LIMIT = 10000;
export class Scheduler {
  constructor(settings, { saved = {}, onChange = () => {} } = {}) { this.settings = settings; this.states = new Map(); this.sequence = 0; this.waiting = []; this.closed = false; this.saved = structuredClone(saved); this.onChange = onChange; this.starts = [...(saved.starts || [])]; this.dispatched = [...(saved.dispatched || [])]; this.affinity = new Map(); }
  state(id) {
    if (!this.states.has(id)) this.states.set(id, { ...this.saved.accounts?.[id], inFlight: 0, assigned: 0, lastPicked: 0, cooldownUntil: this.saved.accounts?.[id]?.cooldownUntil || 0, strikes: this.saved.accounts?.[id]?.strikes || 0, starts: this.saved.accounts?.[id]?.starts || [], dispatched: [...(this.saved.accounts?.[id]?.dispatched || [])], blocked: this.saved.accounts?.[id]?.blocked || '', deniedModels: new Set() });
    return this.states.get(id);
  }
  persist() { this.onChange({ starts: [...this.starts], dispatched: [...this.dispatched], accounts: { ...this.saved.accounts, ...Object.fromEntries([...this.states].map(([id, s]) => [id, { cooldownUntil: s.cooldownUntil, strikes: s.strikes, blocked: s.blocked, starts: [...s.starts], dispatched: [...s.dispatched] }])) } }); }
  reset(id) { const s = this.state(id); s.blocked = ''; s.cooldownUntil = 0; s.strikes = 0; s.deniedModels.clear(); this.persist(); this.wake(); }
  forget(id) { this.states.delete(id); if (this.saved.accounts) delete this.saved.accounts[id]; for (const [key, entry] of this.affinity) if (entry.accountId === id) this.affinity.delete(key); this.persist(); this.wake(); }
  allowModels(id) { this.state(id).deniedModels.clear(); this.wake(); }
  report(id, { status, model, retryAfterMs, kind }) {
    const s = this.state(id);
    // Rate limits cool by kind, not status: a search limit arrives as HTTP 200 with code 15001. An
    // unexplained 403 may be a restricted account; cooling it keeps it from taking 1/N of the traffic.
    if (status === 429 || ['rate_limit', 'forbidden', 'channel'].includes(kind)) {
      const base = retryAfterMs ?? this.settings().cooldownMs;
      const wait = Math.max(retryAfterMs || 0, Math.min(this.settings().cooldownMaxMs || 3600000, base * 2 ** Math.min(s.strikes++, 10)));
      s.cooldownUntil = Math.max(s.cooldownUntil, Date.now() + wait);
    }
    if (BENCHING_KINDS.has(kind)) s.blocked = kind;
    if (kind === 'model') s.deniedModels.add(model);
    this.persist(); this.wake();
  }
  success(id) { const s = this.state(id); if (s.strikes && s.cooldownUntil <= Date.now()) { s.strikes = 0; this.persist(); } }
  async dispatch(id, model, signal, { diagnostic = false } = {}) {
    // Recheck at the actual worker hop: a slow worker restart must never compress reserved starts into a burst.
    while (true) {
      if (this.closed || signal?.aborted) throw new PoolError('CLIENT_ABORTED', '请求已取消或服务正在停止', 499, 0);
      const now = Date.now(), settings = this.settings(), s = this.state(id);
      if (!diagnostic && (s.blocked || s.deniedModels.has(model))) throw new PoolError('ACCOUNT_BLOCKED', '等待期间账号或模型已暂停', 503, 0);
      this.dispatched = this.dispatched.filter((at) => at > now - 60000); s.dispatched = s.dispatched.filter((at) => at > now - 60000);
      const limited = s.cooldownUntil > now || settings.totalRpm > 0 && this.dispatched.length >= settings.totalRpm || settings.accountRpm > 0 && s.dispatched.length >= settings.accountRpm || settings.accountMinIntervalMs > 0 && (s.dispatched.at(-1) || 0) + settings.accountMinIntervalMs > now;
      if (!limited) { this.dispatched.push(now); s.dispatched.push(now); try { this.persist(); } catch (error) { this.dispatched.pop(); s.dispatched.pop(); throw error; } return; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  // Why an account cannot start a request for `model` right now: '' when it can; 'busy' while its slots or
  // request spacing are momentarily taken; 'out' when it is benched, refused the model, cooling down or has
  // used up its per-minute starts — states that outlast the next turn of a conversation.
  limit(state, model, settings, now, diagnostic) {
    if ((!diagnostic && (state.blocked || state.deniedModels.has(model))) || state.cooldownUntil > now) return 'out';
    if (settings.accountRpm > 0 && state.starts.length >= settings.accountRpm) return 'out';
    if (state.inFlight >= settings.maxConcurrent || settings.accountMinIntervalMs > 0 && (state.starts.at(-1) || 0) + settings.accountMinIntervalMs > now) return 'busy';
    return '';
  }
  binding(key, now, settings) {
    const entry = this.affinity.get(key);
    if (entry && now - entry.at <= settings.sessionAffinityMinutes * 60000) return entry.accountId;
    if (entry) this.affinity.delete(key);
    return null;
  }
  bind(key, accountId, now) {
    this.affinity.delete(key); // re-inserting keeps the Map in least-recently-used order
    this.affinity.set(key, { accountId, at: now });
    if (this.affinity.size > AFFINITY_LIMIT) this.affinity.delete(this.affinity.keys().next().value);
  }
  pick(candidates, model, { diagnostic = false, affinity = null } = {}) {
    const settings = this.settings(), now = Date.now();
    if ([...this.states.values()].reduce((n, s) => n + s.inFlight, 0) >= (settings.maxTotalConcurrent || 1024)) return null;
    this.starts = this.starts.filter((at) => at > now - 60000);
    if (settings.totalRpm > 0 && this.starts.length >= settings.totalRpm) return null;
    // A conversation goes back to the account that served it, where the upstream keeps its prompt cache.
    // Otherwise the least recently assigned candidate wins (ties keep list order). With a fixed list this
    // is plain round-robin; unlike one shared cursor it stays fair when consecutive requests have
    // different candidates (per-account catalogs, image requests), and a skipped account gets no
    // catch-up burst afterwards.
    const sticky = Boolean(affinity) && settings.sessionAffinityMinutes > 0;
    const bound = sticky ? this.binding(affinity, now, settings) : null;
    let account = null; let s = null; let boundLimit = 'out'; // a bound account missing from the list is out
    for (const candidate of candidates()) {
      const state = this.state(candidate.id);
      state.starts = state.starts.filter((at) => at > now - 60000);
      const limit = this.limit(state, model, settings, now, diagnostic);
      if (candidate.id === bound) boundLimit = limit;
      if (limit) continue;
      if (candidate.id === bound) { account = candidate; s = state; break; }
      if (!s || state.lastPicked < s.lastPicked) { account = candidate; s = state; }
    }
    if (!account) return null;
    // No await between choosing an account and reserving its slot.
    this.starts.push(now); s.starts.push(now);
    try { this.persist(); } catch (error) { this.starts.pop(); s.starts.pop(); throw error; }
    s.inFlight++; s.assigned++; s.lastPicked = ++this.sequence;
    // A momentarily busy home account lends this one request out and keeps the conversation; an account
    // that is out hands the conversation to whichever account took the request.
    const affinityOutcome = !sticky ? null : !bound ? 'new' : account.id === bound ? 'bound' : boundLimit === 'busy' ? 'lent' : 'moved';
    if (affinityOutcome) this.bind(affinity, affinityOutcome === 'lent' ? bound : account.id, now);
    let released = false;
    return { account, affinity: affinityOutcome, release: () => { if (released) return; released = true; s.inFlight--; this.wake(); } };
  }
  acquire(candidates, model, signal, options = {}) {
    if (this.closed) return Promise.reject(new PoolError('POOL_STOPPED', '账号池正在停止'));
    if (signal?.aborted) return Promise.reject(new PoolError('CLIENT_ABORTED', '请求已取消', 499));
    // Earlier arrivals claim whatever is free first; an account none of them can use may still serve this
    // request at once, even when the queue is full of requests for busier models.
    if (this.waiting.length) this.wake();
    const lease = this.pick(candidates, model, options);
    if (lease) return Promise.resolve(lease);
    if (!candidates().length) return Promise.reject(new PoolError('NO_ELIGIBLE_ACCOUNT', '没有已启用且支持此模型的账号'));
    if (this.waiting.length >= this.settings().queueLimit) return Promise.reject(new PoolError('POOL_QUEUE_FULL', '账号池繁忙，等待队列已满', 429));
    return new Promise((resolve, reject) => {
      const entry = { candidates, model, resolve, reject, signal, options, deadline: Date.now() + this.settings().queueTimeoutMs };
      entry.abort = () => this.finish(entry, null, new PoolError('CLIENT_ABORTED', '请求已取消', 499));
      signal?.addEventListener('abort', entry.abort, { once: true });
      this.waiting.push(entry); this.wake();
    });
  }
  finish(entry, lease, error) {
    const i = this.waiting.indexOf(entry);
    if (i < 0) { lease?.release(); return; }
    this.waiting.splice(i, 1);
    entry.signal?.removeEventListener('abort', entry.abort);
    if (error) entry.reject(error); else entry.resolve(lease);
  }
  wake() {
    clearTimeout(this.timer);
    for (const entry of [...this.waiting]) {
      if (entry.signal?.aborted) { entry.abort(); continue; }
      if (Date.now() >= entry.deadline) { this.finish(entry, null, new PoolError('POOL_WAIT_TIMEOUT', '等待账号超时', 429)); continue; }
      if (!entry.candidates().length) { this.finish(entry, null, new PoolError('NO_ELIGIBLE_ACCOUNT', '可用账号已暂停或退出')); continue; }
      try { const lease = this.pick(entry.candidates, entry.model, entry.options); if (lease) this.finish(entry, lease); }
      catch (error) { this.finish(entry, null, error); }
    }
    if (this.waiting.length) this.timer = setTimeout(() => this.wake(), 100);
  }
  close() { this.closed = true; clearTimeout(this.timer); for (const e of [...this.waiting]) this.finish(e, null, new PoolError('POOL_STOPPED', '账号池已停止')); }
}
