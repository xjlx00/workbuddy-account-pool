import { readFileSync, writeFileSync } from 'node:fs';
import { policyNumbers, policyBooleans, policyGroups, policyHelp } from '../public/policy-fields.js';
const file = new URL('../public/index.html', import.meta.url);
const source = readFileSync(file, 'utf8');
const schema = JSON.stringify({ numbers: policyNumbers, booleans: policyBooleans, groups: policyGroups, help: policyHelp });
const updated = source.replace(/(<script type="application\/json" id="policy-schema">)[\s\S]*?(<\/script>)/, (_, open, close) => open + schema + close);
if (!source.includes('id="policy-schema"')) throw new Error('Settings schema missing');
if (updated !== source) writeFileSync(file, updated);
