import { readFileSync, writeFileSync } from 'node:fs';
const path = new URL('../vendor/bridge/workbuddy-bridge.mjs', import.meta.url);
let source = readFileSync(path, 'utf8');
if (!source.includes('// ACCOUNT-POOL LIVE TIMEOUTS')) {
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  for (const [constant, field] of [['SEARCH_TIMEOUT_MS', 'searchTimeoutMs'], ['UPSTREAM_FIRST_BYTE_TIMEOUT_MS', 'firstByteTimeoutMs'], ['UPSTREAM_QUEUE_TIMEOUT_MS', 'workerQueueTimeoutMs']]) {
    source = source.split(nl).map((line) => line.startsWith(`const ${constant} =`) ? line : line.replaceAll(constant, `poolTimeout('${field}', ${constant})`)).join(nl);
  }
  const helper = `// ACCOUNT-POOL LIVE TIMEOUTS: only authenticated local pool requests reach the upstream.
function poolTimeout(key, fallback) { return requestScope.getStore()?.poolTimeouts?.[key] ?? fallback; }
function poolRequestTimeouts(req) {
  if (process.env.POOL_MANAGED !== '1') return {};
  return Object.fromEntries(['firstByteTimeoutMs', 'workerQueueTimeoutMs', 'searchTimeoutMs'].flatMap((key) => {
    const header = req.headers['x-pool-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())];
    if (header === undefined) return [];
    const value = Number(header);
    return Number.isInteger(value) && value >= (key === 'searchTimeoutMs' ? 1000 : 0) && value <= 1800000 ? [[key, value]] : [];
  }));
}
`;
  const anchor = 'const server = createServer((req, res) => {';
  if (!source.includes(anchor) || !source.includes('    client: identifyClientId(req),')) throw new Error('Worker policy anchors missing');
  source = source.replace(anchor, helper.replaceAll('\n', nl) + nl + anchor);
  source = source.replace('    client: identifyClientId(req),', '    client: identifyClientId(req),' + nl + '    poolTimeouts: poolRequestTimeouts(req),');
  writeFileSync(path, source);
}
