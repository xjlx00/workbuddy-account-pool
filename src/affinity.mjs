import { createHash } from 'node:crypto';

const digest = (value) => createHash('sha256').update(value).digest('hex');
// Text only: images, tool blocks and cache_control markers (which clients move to the newest turn) are left
// out, so the first turn reads the same in every later request of the chat.
function text(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('\n');
}
// The system prompt and the first user turn: every later request of the same chat repeats both verbatim.
// The bridge derives the upstream conversation_id (the upstream's prefix-cache slot) from the same parts.
function conversationRoot(payload, path) {
  let system; let user;
  if (path === '/v1/responses') {
    const input = typeof payload.input === 'string' ? [{ role: 'user', content: payload.input }] : Array.isArray(payload.input) ? payload.input : [];
    system = typeof payload.instructions === 'string' && payload.instructions ? payload.instructions : text(input.find((item) => item?.role === 'system' || item?.role === 'developer')?.content);
    user = input.find((item) => item?.role === 'user');
  } else {
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    system = path.startsWith('/v1/messages') ? text(payload.system) : text(messages.find((m) => m?.role === 'system' || m?.role === 'developer')?.content);
    user = messages.find((m) => m?.role === 'user');
  }
  const first = text(user?.content);
  return system || first ? JSON.stringify([system, first]) : null;
}
// Which conversation a request continues, for keeping it on one account. The client's own ID wins: the
// conversation IDs the bridge forwards as the upstream cache slot, then OpenAI prompt_cache_key, Anthropic
// metadata.user_id (Claude Code puts its session there) and the pool's task ID. Without one, the first
// turn identifies the chat. Scoped by caller (two users' same-named chats never share a binding) and by
// model (each model keeps its own cache).
export function sessionAffinity(req, payload, path, caller, model) {
  const explicit = [req.headers['x-conversation-id'], payload.conversation_id, payload.prompt_cache_key, payload.metadata?.user_id, req.headers['x-pool-task']]
    .find((value) => typeof value === 'string' && value.trim());
  const value = explicit ? explicit.trim() : conversationRoot(payload, path);
  if (!value) return null;
  const source = explicit ? 'client' : 'content';
  return { key: digest([caller, model, source, value].join('\0')), source };
}
