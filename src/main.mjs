import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { Store, lockDirectory } from './store.mjs';
import { Workers } from './workers.mjs';
import { PoolService } from './service.mjs';
import { createPoolServer } from './server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = resolve(process.env.POOL_DATA_DIR || join(root, '.data'));
const port = Number(process.env.POOL_PORT || 8890);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('POOL_PORT 必须是有效端口');
const lock = await lockDirectory(dir);
let server;
let apiServer;
try {
  const store = new Store(dir);
  const workers = new Workers(dir, () => store.state.settings);
  const service = new PoolService(store, workers);
  server = createPoolServer(service);
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolveListen(); }); // later server errors must not vanish into this one-shot handler
  });
  lock.publish(port); // lets a later start ask /health whether this process is still the pool
  if (process.env.POOL_API_PORT) {
    const apiPort = Number(process.env.POOL_API_PORT);
    if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535 || apiPort === port) throw new Error('POOL_API_PORT 必须是与管理端口不同的有效端口');
    apiServer = createPoolServer(service, { apiOnly: true });
    await new Promise((resolveListen, reject) => { apiServer.once('error', reject); apiServer.listen(apiPort, '127.0.0.1', () => { apiServer.off('error', reject); resolveListen(); }); });
    service.apiBaseUrl = `http://127.0.0.1:${apiPort}/v1`;
    console.log(`仅供项目调用的入口：http://127.0.0.1:${apiPort}/v1（无管理功能）`);
  }
  console.log(`账号池控制台：http://127.0.0.1:${port}`);
  console.log(`API 地址：http://127.0.0.1:${port}/v1`);
  console.log(`首次登录管理令牌：请打开 ${join(dir, 'access.json')}，复制 adminToken。`);
  console.log('账号请在本控制台单独登录。现有 WorkBuddy 桥的配置和账号不参与此服务。');
} catch (error) { await apiServer?.shutdown(); await server?.shutdown(); lock.release(); throw error; }
let closing = false;
async function close() { if (closing) return; closing = true; try { await Promise.all([server.shutdown(), apiServer?.shutdown()]); } finally { lock.release(); } }
// Closing the console window raises SIGHUP on Windows (which ends the process about 10 s later) and
// Ctrl+Break raises SIGBREAK; both get the same clean shutdown as Ctrl+C, so the lock never outlives us.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.once(signal, close);
process.once('exit', lock.release);
