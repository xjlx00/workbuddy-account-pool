// Manual entry point: double-click 重启账号池.cmd. This targets this project's default 8890 service only.
import { readFileSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { settingsWithProtection } from '../src/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = join(root, '.data');
const base = 'http://127.0.0.1:8890';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readJson = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8').replace(/^\uFEFF/, ''));
const hash = (name) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
async function get(path, token) {
  const response = await fetch(base + path, { headers: token ? { authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`接口检查失败：${path}（HTTP ${response.status}）`);
  return response.json();
}

async function restart() {
  const access = readJson('access.json');
  const lock = readJson('process.lock');
  const health = await get('/health');
  if (health.service !== 'workbuddy-account-pool' || !Number.isInteger(health.pid) || health.pid < 1 || health.pid !== lock.pid || lock.port !== 8890 || health.pid === process.pid) throw new Error('8890 服务与本项目的数据目录锁不一致，未停止任何进程。');
  const status = await get('/api/status', access.adminToken);
  if (!Array.isArray(status.accounts) || status.queued !== 0 || status.verifyingAll || status.accounts.some((account) => account.inFlight > 0 || account.status === 'logging_in' || account.checkinBusy || account.verificationBusy)) throw new Error('账号池正在处理请求、验证、登录或签到，请空闲后重试。');
  const pool = readJson('pool.json');
  const before = { pool: pool.settings.protectionVersion === 1 ? pool : { ...pool, settings: settingsWithProtection(pool.settings) }, access: hash('access.json') };
  const out = openSync(join(dir, 'server-restart.stdout.log'), 'a');
  let err;
  try {
    err = openSync(join(dir, 'server-restart.stderr.log'), 'a');
    console.log(`正在重启本项目的 8890 账号池（进程 ${health.pid}）…`);
    process.kill(health.pid, 'SIGTERM');
    let stopped = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { process.kill(health.pid, 0); } catch (error) { if (error.code === 'ESRCH') { stopped = true; break; } throw error; }
      await delay(100);
    }
    if (!stopped) throw new Error('原进程尚未退出，未启动第二个实例。请等待退出后双击「启动.cmd」。');
    const child = spawn(process.execPath, [join(root, 'src', 'main.mjs')], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, err],
      env: { ...process.env, POOL_PORT: '8890', POOL_DATA_DIR: dir },
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(300);
      try { const current = await get('/health'); ready = current.service === 'workbuddy-account-pool' && current.pid === child.pid; } catch {}
      if (ready) break;
      if (child.exitCode !== null) break;
    }
    if (!ready) throw new Error('启动检查未通过。请查看 .data/server-restart.stderr.log；也可双击「启动.cmd」查看错误。');
    const after = await get('/api/status', access.adminToken);
    if (!isDeepStrictEqual(readJson('pool.json'), before.pool) || hash('access.json') !== before.access) throw new Error('服务已启动，但账号、原设置或令牌发生了预期升级以外的变化，请检查。');
    if (!after.protection || !after.verificationLoaded || !after.accountDetailsLoaded || !after.limitsSettingsLoaded || !after.sessionAffinityLoaded || after.accounts.some((account) => !Object.hasOwn(account, 'checkinBusy') || !Object.hasOwn(account, 'verificationBusy'))) throw new Error('服务已启动，但未检测到新版调用保护、签到、账号验证、账号资料、限制设置或会话粘性功能。');
    console.log(`重启完成，已保留 ${after.accounts.length} 个账号、原设置与令牌，并加载调用限制设置。`);
    console.log('控制台：http://127.0.0.1:8890（刷新后进入「调用限制与设置」即可修改全部运行限制）');
  } finally {
    closeSync(out);
    if (err !== undefined) closeSync(err);
  }
}

restart().catch((error) => {
  console.error(error.cause?.code === 'ECONNREFUSED' ? '8890 账号池没有运行，请直接双击「启动.cmd」。' : error.message);
  process.exitCode = 1;
});
