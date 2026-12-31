import assert from 'node:assert/strict';

const allowedReads = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash',
  'eth_getBalance', 'eth_getCode', 'eth_getStorageAt', 'eth_getTransactionCount', 'eth_getTransactionByHash',
  'eth_getTransactionReceipt', 'eth_getProof', 'eth_getAccountInfo', 'eth_gasPrice', 'eth_feeHistory', 'net_version']);

export function forkReadsOnly(payload) {
  const calls = Array.isArray(payload) ? payload : [payload];
  return calls.length > 0 && calls.length <= 100 && calls.every(call => call && typeof call === 'object' &&
    call.jsonrpc === '2.0' && allowedReads.has(call.method) && (call.params === undefined || Array.isArray(call.params)));
}

export async function dispatchForkRead(payload, forward) {
  if (forkReadsOnly(payload)) return forward(payload);
  const denied = call => ({jsonrpc: '2.0', id: call?.id ?? null,
    error: {code: -32601, message: 'Unsupported method on read-only fork proxy'}});
  return Array.isArray(payload) ? payload.map(denied) : denied(payload);
}

export function requireLocalForkEndpoint(value) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) > 0 &&
    url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password,
  'Local rehearsal transactions require loopback Anvil');
}

export function localForkRpc(anvil) {
  requireLocalForkEndpoint(anvil.rpcUrl);
  return (method, params = []) => {
    requireLocalForkEndpoint(anvil.rpcUrl);
    return anvil.rpc(method, params);
  };
}
