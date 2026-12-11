// Private gateway-to-worker headers. Caller headers are never forwarded into this set.
export function workerPolicyHeaders(settings) {
  return Object.fromEntries(['firstByteTimeoutMs', 'workerQueueTimeoutMs', 'searchTimeoutMs'].map((key) => [
    'x-pool-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()), String(settings[key]),
  ]));
}
