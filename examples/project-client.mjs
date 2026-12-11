// Run in your project's trusted backend. Never send POOL_API_KEY to a browser.
export async function callPool({ userId, requestId, taskId, payload, signal, baseUrl = process.env.POOL_BASE_URL || 'http://127.0.0.1:8890/v1', apiKey = process.env.POOL_API_KEY }) {
  if (!apiKey || !userId || !requestId) throw new Error('需要服务端调用密钥、已认证用户标识及稳定的业务请求 ID');
  const response = await fetch(baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST', signal,
    headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'x-pool-user': userId, 'idempotency-key': requestId, ...(taskId ? { 'x-pool-task': taskId, 'x-conversation-id': taskId } : {}) },
    body: JSON.stringify(payload),
  });
  // Return streaming bodies directly. The caller owns disconnect handling; do not retry automatically.
  return response;
}
