import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function port() { const server = createServer(); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); const value = server.address().port; await new Promise((resolve) => server.close(resolve)); return value; }
async function start(t, mode = 'normal') {
  const dir = mkdtempSync(join(tmpdir(), 'workbuddy-pool-test-')); const mainPort = await port(); let apiPort = await port(); while (apiPort === mainPort) apiPort = await port();
  if (mode === 'same-port') apiPort = mainPort;
  if (mode === 'corrupt') writeFileSync(join(dir, 'protection.json'), '{bad');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WORKBUDDY_|CODEBUDDY_|POOL_)/i.test(key)));
  const child = spawn(process.execPath, ['src/main.mjs'], { cwd: root, env: { ...env, POOL_DATA_DIR: dir, POOL_PORT: String(mainPort), POOL_API_PORT: String(apiPort) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let logs = ''; child.stdout.on('data', (chunk) => { logs += chunk; }); child.stderr.on('data', (chunk) => { logs += chunk; });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => { if (child.exitCode === null) child.kill(); await exit; rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { dir, child, exit, main: 'http://127.0.0.1:' + mainPort, api: 'http://127.0.0.1:' + apiPort, logs: () => logs };
}

test('real startup publishes the API-only listener, correct copy address and protection defaults', { timeout: 15000 }, async (t) => {
  const f = await start(t); let ready = false;
  for (let i = 0; i < 100 && f.child.exitCode === null; i++) { try { ready = (await fetch(f.api + '/health')).ok; } catch {} if (ready) break; await delay(30); }
  assert.equal(ready, true, f.logs());
  const access = JSON.parse(readFileSync(join(f.dir, 'access.json'), 'utf8')); const headers = { authorization: 'Bearer ' + access.adminToken };
  const response = await fetch(f.main + '/api/status', { headers }); const status = await response.json();
  assert.equal(status.settings.maxConcurrent, 2); assert.equal(status.settings.totalRpm, 60); assert.equal(status.apiBaseUrl, f.api + '/v1'); assert.ok(status.protection);
  assert.equal(status.verificationLoaded, true); assert.equal(status.verifyingAll, false); assert.equal(status.accountDetailsLoaded, true);
  const connection = await (await fetch(f.main + '/api/connection', { headers })).json(); assert.equal(connection.baseUrl, f.api + '/v1');
  const denied = await fetch(f.api + '/api/status', { headers }); assert.equal(denied.status, 403); await denied.text();
});

test('invalid listener configuration and corrupt protection state fail startup without leaving a listener', { timeout: 15000 }, async (t) => {
  for (const mode of ['same-port', 'corrupt']) {
    const f = await start(t, mode); assert.equal(await f.exit, 1, f.logs());
    await assert.rejects(fetch(f.main + '/health'));
    if (mode === 'corrupt') assert.equal(readFileSync(join(f.dir, 'protection.json'), 'utf8'), '{bad');
  }
});
