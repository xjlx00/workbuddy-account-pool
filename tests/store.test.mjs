import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { lockDirectory, Store } from '../src/store.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workbuddy-pool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// A local HTTP server answering /health with `body`, standing in for whatever now holds a published port.
async function healthServer(t, body) {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('a lock left behind by a run that is gone does not block the next start', async (t) => {
  const dir = tempDir(t); const file = join(dir, 'process.lock');
  // Old plain-PID format holding our own PID: an earlier run that happened to have the same PID.
  writeFileSync(file, String(process.pid));
  const first = await lockDirectory(dir); first.release(); assert.equal(existsSync(file), false);
  // The PID now belongs to an unrelated live process, and its published port is not the pool.
  writeFileSync(file, JSON.stringify({ pid: process.ppid, port: await healthServer(t, { service: 'something-else' }) }));
  const second = await lockDirectory(dir); second.release();
  // The published port no longer accepts connections at all.
  const closed = createServer(); await new Promise((r) => closed.listen(0, '127.0.0.1', r)); const port = closed.address().port; await new Promise((r) => closed.close(r));
  writeFileSync(file, JSON.stringify({ pid: process.ppid, port }));
  const third = await lockDirectory(dir);
  third.publish(8890); assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: process.pid, port: 8890 });
  third.release(); assert.equal(existsSync(file), false);
});

test('a running pool keeps its lock', async (t) => {
  const dir = tempDir(t); const file = join(dir, 'process.lock');
  const port = await healthServer(t, { service: 'workbuddy-account-pool', pid: process.ppid });
  writeFileSync(file, JSON.stringify({ pid: process.ppid, port }));
  await assert.rejects(lockDirectory(dir), /数据目录已由进程/);
  // Before the holder published its port, a live PID is trusted; the message says how to recover.
  writeFileSync(file, JSON.stringify({ pid: process.ppid }));
  await assert.rejects(lockDirectory(dir), (error) => error.message.includes(file));
});

test('the account limit is a clear 409, not a masked server error', (t) => {
  const store = new Store(tempDir(t));
  for (let i = 0; i < 32; i++) store.addAccount('a' + i);
  assert.throws(() => store.addAccount('one too many'), (error) => error.status === 409 && error.code === 'ACCOUNT_LIMIT' && /删除/.test(error.message));
});

// Another process holds pool.json open (as antivirus or a sync client would) for `holdMs`, then lets go.
function holdOpen(path, holdMs) {
  const script = `$f = [IO.File]::Open('${path.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${holdMs}; $f.Close()`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const held = new Promise((resolve, reject) => { child.stdout.on('data', (c) => String(c).includes('held') && resolve()); child.once('exit', () => reject(new Error('powershell exited before holding the file'))); });
  return { held, done: new Promise((resolve) => child.once('exit', resolve)) };
}
test('saving pool.json rides out a brief lock by another program and reports a long one', { skip: process.platform !== 'win32', timeout: 30000 }, async (t) => {
  const store = new Store(tempDir(t)); store.save();
  const brief = holdOpen(store.file, 120); await brief.held;
  store.addAccount('saved despite the brief lock'); assert.equal(store.saveError, '');
  await brief.done;
  const long = holdOpen(store.file, 2000); await long.held;
  assert.throws(() => store.addAccount('blocked'), { code: 'EPERM' }); assert.equal(store.saveError, 'EPERM');
  await long.done;
  store.addAccount('saved again'); assert.equal(store.saveError, '');
  assert.deepEqual(store.state.accounts.map((a) => a.name), ['saved despite the brief lock', 'saved again']);
});
