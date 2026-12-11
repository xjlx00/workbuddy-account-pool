import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { policyDefaults, policyNumbers, policyBooleans } from '../public/policy-fields.js';
import { loginMethods } from '../public/account-fields.js';
import { CacheStats } from './cache-stats.mjs';

export const defaults = Object.freeze({ ...policyDefaults, region: 'cn', defaultModel: 'glm-5.3', fastModel: 'glm-5.3-flash' });
export function accountDetails(input) {
  const details = {};
  if (input.loginMethod !== undefined) {
    if (typeof input.loginMethod !== 'string' || !loginMethods.some(([id]) => id === input.loginMethod)) throw Object.assign(new Error('请选择有效的登录方式'), { status: 400, code: 'INVALID_LOGIN_METHOD' });
    details.loginMethod = input.loginMethod;
  }
  if (input.loginAccount !== undefined) {
    if (typeof input.loginAccount !== 'string' || input.loginAccount.trim().length > 160 || /[\u0000-\u001f\u007f]/.test(input.loginAccount)) throw Object.assign(new Error('登录账号需为不超过 160 字的文本'), { status: 400, code: 'INVALID_LOGIN_ACCOUNT' });
    details.loginAccount = input.loginAccount.trim();
  }
  return details;
}
// Windows refuses the rename (EPERM/EBUSY/EACCES) while another program (antivirus, indexer, sync client)
// briefly holds the target open. Retry with a short backoff, about 0.3 s in all, before giving up.
const pause = new Int32Array(new SharedArrayBuffer(4));
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); }
    catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(pause, 0, 0, 10 * 2 ** attempt);
    }
  }
}
export function atomicJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  try { renameWithRetry(temp, file); } catch (error) { try { unlinkSync(temp); } catch {} throw error; }
}
const notFound = () => Object.assign(new Error('账号不存在'), { status: 404, code: 'ACCOUNT_NOT_FOUND' });
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  // Corrupt state must be reported, never silently replaced with an empty pool.
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
export function validateSettings(input, previous = defaults) {
  const next = { ...previous };
  for (const [key, , , min, max] of policyNumbers) {
    if (input[key] === undefined) continue;
    if (!Number.isFinite(input[key]) || input[key] < min || input[key] > max || (key !== 'creditPer1kTokens' && key.endsWith('Credits') === false && !Number.isInteger(input[key]))) throw new Error(`${key} 必须在 ${min}–${max} 之间`);
    next[key] = input[key];
  }
  for (const [key] of policyBooleans) if (input[key] !== undefined) { if (typeof input[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`); next[key] = input[key]; }
  if (input.budgetTimezone !== undefined) { if (typeof input.budgetTimezone !== 'string' || input.budgetTimezone.length > 80) throw new Error('预算时区无效'); try { new Intl.DateTimeFormat('en', { timeZone: input.budgetTimezone }); } catch { throw new Error('预算时区无效'); } next.budgetTimezone = input.budgetTimezone; }
  if (input.region !== undefined) {
    if (!['cn', 'global'].includes(input.region)) throw new Error('region 必须为 cn 或 global');
    next.region = input.region;
  }
  for (const key of ['defaultModel', 'fastModel']) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(input[key])) throw new Error(`${key} 不是有效模型名称`);
    next[key] = input[key];
  }
  if (next.defaultOutputTokens > next.maxOutputTokens) throw new Error('默认输出不能超过最大输出');
  if (next.cooldownMaxMs < next.cooldownMs) throw new Error('最长冷却不能小于默认冷却');
  return next;
}
export function settingsWithProtection(settings) {
  return validateSettings({ ...settings, ...(settings.protectionVersion !== 1 ? { maxConcurrent: Math.min(settings.maxConcurrent || 2, 2) } : {}) });
}
export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'pool.json');
    this.state = readJson(this.file, { version: 1, settings: { ...defaults }, accounts: [] });
    if (this.state.version !== 1 || !Array.isArray(this.state.accounts)) throw new Error('pool.json 格式不受支持');
    const legacyProtection = this.state.settings.protectionVersion !== 1;
    this.state.settings = settingsWithProtection(this.state.settings);
    if (legacyProtection) atomicJson(this.file, this.state);
    this.keys = readJson(join(dir, 'access.json'), null);
    if (!this.keys) {
      this.keys = { adminToken: randomBytes(32).toString('hex'), apiToken: 'pool_' + randomBytes(32).toString('hex') };
      atomicJson(join(dir, 'access.json'), this.keys);
    }
    if (!this.keys.adminToken || !this.keys.apiToken || this.keys.adminToken === this.keys.apiToken) throw new Error('access.json 无效');
    this.ledgerFile = join(dir, 'requests.jsonl');
    this.rows = existsSync(this.ledgerFile) ? readFileSync(this.ledgerFile, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean).slice(-10000) : [];
    this.ledgerError = ''; this.saveError = '';
    this.cacheStats = new CacheStats(join(dir, 'cache-stats.json'), this.rows, atomicJson);
  }
  save(next = this.state) {
    try { atomicJson(this.file, next); } catch (error) { this.saveError = error.code || 'SAVE_FAILED'; throw error; }
    this.saveError = ''; this.state = next;
  }
  patchAccount(id, patch) {
    const account = this.state.accounts.find((a) => a.id === id);
    if (!account) throw notFound();
    const updated = { ...account, ...patch };
    this.save({ ...this.state, accounts: this.state.accounts.map((a) => a.id === id ? updated : a) });
    return updated;
  }
  addAccount(name, region = this.state.settings.region, details = {}) {
    if (!['cn', 'global'].includes(region)) throw Object.assign(new Error('账号区域必须为 cn 或 global'), { status: 400, code: 'INVALID_REGION' });
    if (this.state.accounts.length >= 32) throw Object.assign(new Error('第一版最多保存 32 个账号，请先删除不再使用的账号'), { status: 409, code: 'ACCOUNT_LIMIT' });
    const account = { id: randomUUID(), name: String(name || '新账号').trim().slice(0, 60), region, uid: '', enabled: false, loginMethod: 'unknown', loginAccount: '', ...accountDetails(details), createdAt: new Date().toISOString() };
    this.save({ ...this.state, accounts: [...this.state.accounts, account] });
    return account;
  }
  removeAccount(id) {
    if (!this.state.accounts.some((a) => a.id === id)) throw notFound();
    this.save({ ...this.state, accounts: this.state.accounts.filter((a) => a.id !== id) });
  }
  record(row) {
    row = { id: randomUUID(), time: new Date().toISOString(), ...row };
    this.rows.push(row);
    this.cacheStats.record(row);
    try {
      if (this.rows.length > 10000) {
        this.rows = this.rows.slice(-5000);
        const temp = this.ledgerFile + '.tmp';
        writeFileSync(temp, this.rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
        renameWithRetry(temp, this.ledgerFile);
      } else appendFileSync(this.ledgerFile, JSON.stringify(row) + '\n', { mode: 0o600 });
      this.ledgerError = '';
    } catch (error) { this.ledgerError = error.code || 'LEDGER_WRITE_FAILED'; }
  }
}
// Data-directory lock. A live PID alone proves nothing on Windows, where PIDs come back quickly, so the
// holder also publishes its port and a later start asks that port's /health who is really there.
export async function lockDirectory(dir, probeTimeoutMs = 3000) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'process.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid })); closeSync(fd);
      const owned = () => { try { return readLock(file).pid === process.pid; } catch { return false; } };
      return {
        publish(port) { if (owned()) writeFileSync(file, JSON.stringify({ pid: process.pid, port })); },
        release() { try { if (owned()) unlinkSync(file); } catch {} },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = readLock(file);
      if (await holderRunning(holder, probeTimeoutMs)) throw new Error(`数据目录已由进程 ${holder.pid} 使用。若账号池并未运行，请删除 ${file} 后重试。`);
      unlinkSync(file);
    }
  }
  throw new Error('无法获得数据目录锁');
}
function readLock(file) {
  let value; try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { value = null; }
  const lock = typeof value === 'number' ? { pid: value } : value && typeof value === 'object' ? value : {}; // older locks hold a bare PID
  if (!Number.isInteger(lock.pid) || lock.pid < 1) throw new Error(`数据目录锁无效，请检查 ${file}`);
  return lock;
}
async function holderRunning({ pid, port }, probeTimeoutMs) {
  if (pid === process.pid) return false; // left by an earlier run that had this same PID
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
  if (!Number.isInteger(port)) return true; // the holder had not published a port yet: trust the PID
  let response;
  try { response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(probeTimeoutMs) }); }
  catch (error) { return error.cause?.code !== 'ECONNREFUSED'; } // nothing listening: the holder is gone; a timeout is ambiguous
  const health = await response.json().catch(() => ({}));
  return health.service === 'workbuddy-account-pool' && health.pid === pid;
}
