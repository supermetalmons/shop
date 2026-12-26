import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { handleEthereumRequest } from '../../cloud/workers/api/src/ethereumHandler.ts';
import type { EthereumEnvironment } from '../../cloud/workers/api/src/ethereumRuntime.ts';
import { createCommerceD1Harness, d1Database } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/opsTestDatabase.ts';
import { mockMethod } from './mockMethod.ts';

export const testCollection = { chainId: 11155111, contractAddress: '0x' + '1'.repeat(40) } as const;

export function ethereumApiWorker(t: TestContext, origin = 'https://mons.shop') {
  const commerce = createCommerceD1Harness();
  const ops = createOpsTestDatabase();
  t.after(() => { commerce.database.close(); ops.close(); });
  const limiter = { limit: async () => ({ success: true }) };
  const { chainId, contractAddress } = testCollection;
  const env: EthereumEnvironment = {
    COMMERCE_DB: commerce.db, OPS_DB: d1Database(ops), ALCHEMY_MI_NOTE_API_KEY: 'test',
    ETHEREUM_111K_CHAIN_ID: String(chainId), ETHEREUM_111K_CONTRACT_ADDRESS: contractAddress,
    ETHEREUM_111K_DEPLOYMENT_BLOCK: '0', ETHEREUM_111K_METADATA_BASE_URI: 'https://cdn.mons.shop/111k-sepolia/',
    ETHEREUM_111K_RPC_URL: '', STAFF_AUTH_CHALLENGE_RATE_LIMITER: limiter, STAFF_AUTH_SESSION_RATE_LIMITER: limiter,
    PUBLIC_SHOP_RATE_LIMITER: limiter,
  };
  commerce.database.prepare(`UPDATE ethereum_111k_control SET paused = 0, revision = revision + 1,
    paused_at_ms = NULL, chain_id = ?, contract_address = ? WHERE singleton = 1`).run(chainId, contractAddress);
  mockMethod(t, globalThis, 'fetch', async (input, options) => {
    const request = new Request(input, options);
    if (!request.headers.has('Origin')) request.headers.set('Origin', origin);
    request.headers.set('CF-Connecting-IP', '127.0.0.1');
    return handleEthereumRequest(request, env, new URL(request.url).pathname, {
      fetch: async () => assert.fail('Unexpected provider request'),
    });
  });
  return { commerce, ops, env };
}
