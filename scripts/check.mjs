import { readdirSync, readFileSync } from 'node:fs';
import { policyNumbers, policyBooleans, policyGroups, policyHelp } from '../public/policy-fields.js';
import { loginMethods } from '../public/account-fields.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url));
const files = [];
function walk(dir) { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else if (/\.(mjs|js)$/.test(path)) files.push(path); } }
for (const dir of ['src', 'public', 'tests', 'scripts', 'examples', 'vendor/bridge']) walk(join(root, dir));
const html = readFileSync(join(root, 'public/index.html'), 'utf8');
const schema = html.match(/<script type="application\/json" id="policy-schema">([\s\S]*?)<\/script>/)?.[1];
if (schema !== JSON.stringify({ numbers: policyNumbers, booleans: policyBooleans, groups: policyGroups, help: policyHelp })) throw new Error('设置页面与服务器保护字段不一致，请执行 node scripts/sync-settings.mjs');
const keys = [...policyNumbers, ...policyBooleans].map(([key]) => key).sort();
const grouped = policyGroups.flatMap(([, , , fields]) => fields).sort();
if (JSON.stringify(keys) !== JSON.stringify(grouped) || new Set(keys).size !== keys.length) throw new Error('设置页分组必须不重不漏地展示全部限制');
const methods = html.match(/<script type="application\/json" id="login-method-schema">([\s\S]*?)<\/script>/)?.[1];
if (methods !== JSON.stringify(loginMethods)) throw new Error('登录方式选项与服务器不一致');
for (const file of files) { const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' }); if (result.status !== 0) { console.error(result.stderr); process.exit(1); } }
console.log(`Syntax checked: ${files.length} JavaScript files.`);
