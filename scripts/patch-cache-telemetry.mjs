import { readFileSync, writeFileSync } from 'node:fs';
const file = new URL('../vendor/bridge/workbuddy-bridge.mjs', import.meta.url);
let source = readFileSync(file, 'utf8');
if (!source.includes('// ACCOUNT-POOL CACHE TELEMETRY')) {
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  function replace(old, next) { old = old.replaceAll('\n', nl); next = next.replaceAll('\n', nl); if (!source.includes(old)) throw new Error('Cache patch anchor missing: ' + old.slice(0, 80)); source = source.replace(old, next); }
  const helper = `// ACCOUNT-POOL CACHE TELEMETRY: retain actual upstream fields separately from client compatibility zeros.
function poolCacheMetadata(usage) {
  if (process.env.POOL_MANAGED !== '1') return {};
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  const input = [usage?.prompt_tokens, usage?.input_tokens].find(valid);
  const cached = [usage?.prompt_tokens_details?.cached_tokens, usage?.input_tokens_details?.cached_tokens, usage?.prompt_cache_hit_tokens, usage?.cached_tokens, usage?.cache_read_tokens].filter(valid);
  return { pool_cache_usage: { input_tokens: input ?? null, cached_tokens: cached.length ? Math.max(...cached) : null } };
}
`;
  replace('function responsesUsage(u) {', helper + '\nfunction responsesUsage(u) {');
  replace('      input_tokens: Number(agg.usage?.prompt_tokens) || estInputTokens || 0,', '      ...poolCacheMetadata(agg.usage),\n      input_tokens: Number(agg.usage?.prompt_tokens) || estInputTokens || 0,');
  replace('usage: { input_tokens: estInputTokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },', 'usage: { ...poolCacheMetadata(null), input_tokens: estInputTokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },');
  replace('      input_tokens: Number(usage?.prompt_tokens) || estInputTokens,', '      ...poolCacheMetadata(usage),\n      input_tokens: Number(usage?.prompt_tokens) || estInputTokens,');
  replace('    input_tokens_details: { cached_tokens: cached },', '    input_tokens_details: { cached_tokens: cached },\n    ...poolCacheMetadata(u),');
  writeFileSync(file, source);
}
