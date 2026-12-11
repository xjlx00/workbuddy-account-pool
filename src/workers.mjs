import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { PoolError } from './scheduler.mjs';

const script = fileURLToPath(new URL('../vendor/bridge/workbuddy-bridge.mjs', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
// Non-secret knobs the bridge documents for upstream client-fingerprint drift and slow first bytes. They pass
// through from the pool's own environment; every other WORKBUDDY_/CODEBUDDY_/POOL_ variable stays out.
const PASSTHROUGH = new Set(['WORKBUDDY_PLUGIN_IDENTITY', 'WORKBUDDY_PLUGIN_APP_VERSION', 'WORKBUDDY_PLUGIN_APP_VERSION_CN', 'WORKBUDDY_PLUGIN_APP_VERSION_GLOBAL', 'WORKBUDDY_APP_VERSION', 'WORKBUDDY_LOGIN_UA', 'WORKBUDDY_IDE_NAME', 'WORKBUDDY_IDE_VERSION', 'WORKBUDDY_FIRST_BYTE_TIMEOUT_MS']);
export function workerEnvironment(account, dir, port, token, settings, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => PASSTHROUGH.has(key.toUpperCase()) || !/^(WORKBUDDY_|CODEBUDDY_|POOL_)/i.test(key)));
  return {
    ...env, POOL_MANAGED: '1', POOL_EXPECTED_UID: account.uid || '',
    WORKBUDDY_HOST: '127.0.0.1', WORKBUDDY_PORT: String(port), WORKBUDDY_LOCAL_TOKEN: token,
    WORKBUDDY_DATA_DIR: dir, WORKBUDDY_AUTH_DIR: join(dir, 'desktop-disabled'), WORKBUDDY_AUTH_FILE: join(dir, 'desktop-disabled', 'never.info'),
    WORKBUDDY_CREDENTIAL_DIR: join(dir, 'credentials'), WORKBUDDY_CREDENTIAL_SOURCE: 'plugin', WORKBUDDY_CREDENTIAL_FAILOVER: 'off',
    WORKBUDDY_CREDENTIAL_STORE: process.platform === 'win32' ? 'dpapi' : 'file',
    WORKBUDDY_USAGE_FILE: join(dir, 'usage.jsonl'), WORKBUDDY_QUOTA_HISTORY_FILE: join(dir, 'quota-history.jsonl'),
    WORKBUDDY_MODELS_DEFAULT_FILE: join(dir, 'models-default.json'), WORKBUDDY_MEDIA_STORE: '0',
    WORKBUDDY_AUTO_CHECKIN: '0', WORKBUDDY_LOG: '0', WORKBUDDY_LOGIN_REGION: account.region,
    WORKBUDDY_429_WAITS: '', WORKBUDDY_5XX_RETRY: '0', WORKBUDDY_TRANSIENT_400_RETRY: '0', WORKBUDDY_11128_FALLBACK: '0',
    // No worker-side deadline: env is read once at spawn, so a copy of requestTimeoutMs would ignore
    // later settings changes. The gateway enforces the live value and closing its connection makes
    // the worker abort the upstream call.
    WORKBUDDY_TIMEOUT_MS: '0',
    WORKBUDDY_ANTHROPIC_MODEL: settings.defaultModel, WORKBUDDY_ANTHROPIC_FAST_MODEL: settings.fastModel,
    WORKBUDDY_RESPONSES_MODEL: settings.defaultModel, WORKBUDDY_RESPONSES_FAST_MODEL: settings.fastModel,
  };
}
export class Workers {
  constructor(dir, settings, { environment = workerEnvironment } = {}) { this.dir = dir; this.settings = settings; this.environment = environment; this.running = new Map(); this.pending = new Map(); this.closed = false; }
  ensure(account) {
    if (this.closed) return Promise.reject(new Error('服务正在停止'));
    // A starting worker is already in `running` (so stop() can reach it) but not listening yet:
    // concurrent callers must wait for the readiness check instead of getting it straight away.
    if (this.pending.has(account.id)) return this.pending.get(account.id);
    const current = this.running.get(account.id);
    if (current && current.child.exitCode === null && !current.child.killed) return Promise.resolve(current);
    const pending = this.start(account).finally(() => this.pending.delete(account.id));
    this.pending.set(account.id, pending);
    return pending;
  }
  async start(account) {
    if (!/^[0-9a-f-]{36}$/i.test(account.id)) throw new Error('无效的内部账号编号');
    const dir = join(this.dir, 'accounts', account.id);
    mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.closed) throw new Error('服务正在停止');
      const port = await freePort();
      const token = randomBytes(32).toString('hex');
      const child = spawn(process.execPath, [script], { cwd: dirname(script), env: this.environment(account, dir, port, token, this.settings()), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const worker = { child, url: `http://127.0.0.1:${port}`, token, dir };
      let bindError = false;
      let spawnError = false;
      // Never relay worker stdout: upstream errors can contain account/session data.
      child.stdout.on('data', () => {});
      child.stderr.on('data', (chunk) => { if (String(chunk).includes('EADDRINUSE')) bindError = true; });
      child.on('error', () => { spawnError = true; });
      child.stdin.on('error', () => {});
      this.running.set(account.id, worker);
      child.once('exit', () => { if (this.running.get(account.id) === worker) this.running.delete(account.id); });
      for (let i = 0; i < 80 && child.exitCode === null && !spawnError && !this.closed; i++) {
        try {
          const response = await fetch(worker.url + '/v1/auth/credentials', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(500) });
          if (response.ok) return worker;
          await response.body?.cancel();
        } catch {}
        await delay(100);
      }
      child.kill();
      if (!bindError) throw new Error('账号处理进程启动失败');
    }
    throw new Error('无法为账号处理进程分配端口');
  }
  async json(account, path, { method = 'GET', body, signal, timeoutMs = 20000 } = {}) {
    const worker = await this.ensure(account);
    const response = await fetch(worker.url + path, { method, headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    const value = await response.json();
    if (!response.ok || value.ok === false) {
      // Pass the worker's own reason on (bridge messages never carry tokens). Its 401/403 concern the worker, not the caller.
      const reason = String((typeof value.error === 'string' ? value.error : value.error?.message) || '').slice(0, 300);
      const status = response.status >= 500 || [401, 403].includes(response.status) || response.ok ? 502 : response.status;
      throw new PoolError('WORKER_ERROR', reason ? `账号进程返回错误：${reason}` : '账号接口请求失败', status, 0);
    }
    return value;
  }
  async stop(id) {
    const worker = this.running.get(id);
    if (!worker) return;
    this.running.delete(id);
    const stopped = new Promise((resolve) => { if (worker.child.exitCode !== null) return resolve(); worker.child.once('exit', resolve); setTimeout(resolve, 3000).unref(); });
    worker.child.stdin.end();
    worker.child.kill();
    await stopped;
  }
  async remove(id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('无效的内部账号编号');
    await this.pending.get(id)?.catch(() => {});
    await this.stop(id);
    rmSync(join(this.dir, 'accounts', id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.pending.values()]);
    await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
  }
}
