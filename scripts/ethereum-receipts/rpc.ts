import assert from 'node:assert/strict';
import { readBoundedResponseBytes } from '../../cloud/workers/api/src/boundedResponse.ts';

export type ReceiptRpc = (method: string, params?: unknown[]) => Promise<any>;
const methods = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call', 'eth_getTransactionCount',
  'eth_getBalance', 'eth_estimateGas', 'eth_maxPriorityFeePerGas', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_sendRawTransaction']);
export function createReceiptRpc(options: { url?: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): ReceiptRpc {
  const endpoint = new URL(options.url ?? process.env.ETHEREUM_RECEIPTS_RPC_URL ?? 'https://ethereum-rpc.publicnode.com');
  assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password, 'Use an HTTPS Ethereum RPC endpoint');
  const fetcher = options.fetch ?? fetch;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  return async (method, params = []) => {
    assert.ok(methods.has(method), 'Unsupported receipt RPC method');
    const attempts = method === 'eth_sendRawTransaction' ? 1 : 3;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let response: Response;
      const signal = AbortSignal.timeout(20_000);
      try {
        response = await fetcher(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal });
      } catch {
        if (attempt + 1 === attempts) throw new Error(`Ethereum RPC transport failure: ${method}; reconcile saved transactions before retrying`);
        await sleep(500 * (attempt + 1)); continue;
      }
      if ([429, 500, 502, 503, 504].includes(response.status) && attempt + 1 < attempts) {
        await response.body?.cancel(); await sleep(500 * (attempt + 1)); continue;
      }
      assert.ok(response.ok, `Ethereum RPC HTTP failure: ${method}`);
      const bytes = await readBoundedResponseBytes(response, { maxBytes: 2 * 1024 * 1024, signal,
        createError: failure => new Error(`Invalid Ethereum RPC response: ${failure}`) });
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      let body;
      try { body = JSON.parse(raw); } catch { throw new Error(`Ethereum RPC returned invalid JSON: ${method}`); }
      const transient = body.error && /header not found|block (?:hash )?not found|unknown block|rate limit|too many requests|temporarily unavailable/i.test(String(body.error.message ?? ''));
      if (transient && attempt + 1 < attempts) { await sleep(500 * (attempt + 1)); continue; }
      assert.ok(!body.error && Object.hasOwn(body, 'result'), `Ethereum RPC failure: ${method}`);
      return body.result;
    }
    throw new Error(`Ethereum RPC retry limit: ${method}`);
  };
}
export function receiptInteger(value: unknown): number {
  assert.ok(typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value), 'Invalid RPC integer');
  const result = Number(BigInt(value));
  assert.ok(Number.isSafeInteger(result) && result >= 0, 'Unsafe RPC integer');
  return result;
}
