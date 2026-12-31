import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import { ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { defaultDependencies } from '../../cloud/workers/api/src/publicRouteSupport.ts';
import { randomSessionSecret, sha256Hex } from '../../cloud/workers/api/src/sessionSecrets.ts';
import type { ExactWorkerRoute } from '../../cloud/workers/api/src/workerRoutes/support.ts';
import { d1Database } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/d1TestDatabase.ts';
import { passkeyWalletRoutes as routes } from '../../shared/api/passkeyWallet.ts';
import { tarotReceiptTokenId } from '../../shared/ethereum/tarot.ts';
import { PASSKEY_SAFE_PROFILE, passkeySafeTransfer } from '../../shared/passkeySafe.ts';
import { passkeyApi } from '../../src/passkeys/client.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

test('single-collection inventory retains numeric cursors and historical pages must advance', () => {
  const wallet = { address: '0x' + '11'.repeat(20), chainId: 11155111 } as const;
  const collection = '0x' + '22'.repeat(20);
  const page = { wallet, collection, assets: [{ kind: 'card' as const, tokenId: 7 }], nextCursor: 7 };
  assert.deepEqual(validatedResult(routes.inventory, { cursor: 6 }, page), page);
  assert.throws(() => validatedResult(routes.inventory, { allCollections: true }, page), ApiResponseError);
  const cursor = { collection, tokenId: 7 };
  assert.throws(() => validatedResult(routes.inventory, { allCollections: true, cursor },
    { ...page, assets: [], nextCursor: cursor }), ApiResponseError);
});

test('transfer recovery rejects another operation and contradictory settlement evidence', () => {
  const operationId = crypto.randomUUID();
  const status = routes['transfer/status'];
  const failed = { operationId, state: 'failed', transactionHash: null } as const;
  const closed = { ...failed, privateApprovalClosed: true, assertionRejected: true } as const;
  assert.deepEqual(validatedResult(status, { operationId }, closed), closed);
  assert.equal(validatedResult(status, { operationId }, failed).state, 'recovery-required');
  for (const result of [
    { ...closed, operationId: crypto.randomUUID() }, { ...closed, safeNonceConsumed: true },
    { ...closed, transactionHash: '0x' + '11'.repeat(32) }, { ...failed, assertionRejected: true },
    { ...failed, approvalOutstanding: true }, { ...failed, state: 'confirmed' },
  ] as const) assert.throws(() => validatedResult(status, { operationId }, result), ApiResponseError);
});

test('the passkey client follows a receipt from Worker inventory through transfer recovery and settlement', async t => {
  // The sponsor bindings are only declared in the Worker TypeScript project.
  const { passkeyRoutes }: { passkeyRoutes: ExactWorkerRoute[] } =
    await import(new URL('../../cloud/workers/api/src/passkeyRoutes.ts', import.meta.url).href);
  const db = createOpsTestDatabase();
  t.after(() => db.close());
  const wallet = { address: '0x' + '11'.repeat(20), chainId: 11155111 } as const;
  const collection = '0x' + '22'.repeat(20);
  const recipient = '0x' + '33'.repeat(20);
  const asset = { collection, tokenId: tarotReceiptTokenId(6), kind: 'receipt' };
  const transactionHash = '0x' + 'aa'.repeat(32);
  const secret = randomSessionSecret();
  db.exec("INSERT INTO passkey_accounts VALUES ('user', 0)");
  db.prepare("INSERT INTO passkey_credentials VALUES ('key', 'user', 'cose', ?, ?, 0, 0)").run(transactionHash, transactionHash);
  db.prepare("INSERT INTO passkey_wallets VALUES ('user', 'eip155:11155111', ?, ?, 'key')").run(wallet.address, PASSKEY_SAFE_PROFILE);
  db.prepare("INSERT INTO passkey_sessions VALUES (?, 'key', ?)").run(await sha256Hex(secret), Date.now() + 60_000);
  db.prepare(`INSERT INTO passkey_nfc_claims (network, collection, wallet, token_id, request_id, finalized)
    VALUES ('eip155:11155111', ?, ?, 6, ?, 1)`).run(collection, wallet.address, crypto.randomUUID());

  let settled = false;
  let held = [0];
  const sponsor = {
    ownership: async () => held,
    prepareSequencedTransfer: async ({ intentId }: { intentId: string }) =>
      passkeySafeTransfer(getAddress(wallet.address), getAddress(collection), asset.tokenId, recipient, '0', intentId).transfer,
    transferStatus: async ({ hash }: { hash: string }) => settled
      ? { hash, status: 'failed', transactionHash, safeNonceConsumed: true, error: 'Transfer failed.' }
      : { hash, status: 'recovery-required', transactionHash: null, approvalOutstanding: true },
  };
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    OPS_DB: d1Database(db), ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: collection, ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true',
    PASSKEY_SAFE_SPONSOR: { getByName: () => sponsor }, TAROT_ACCESS_IP_RATE_LIMITER: limiter, TAROT_CONFIRM_IP_RATE_LIMITER: limiter,
  } as unknown as Env;
  mockMethod(t, globalThis, 'fetch', async (path, options) => {
    const route = passkeyRoutes.find(route => '/api' + route.path === path);
    assert.ok(route, String(path));
    assert.equal(options?.credentials, 'same-origin');
    const request = new Request('https://mons.shop' + route.path, options);
    request.headers.set('Origin', 'https://mons.shop');
    request.headers.set('CF-Connecting-IP', '127.0.0.1');
    request.headers.set('Cookie', '__Host-mons_passkey=' + secret);
    const metrics = { upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0 };
    return (await route.dispatch({ request, env, dependencies: defaultDependencies, metrics, authContext: {}, defer: () => {} })).response;
  });

  const signal = new AbortController().signal;
  assert.deepEqual(await passkeyApi.session(signal), { wallet, credentialId: 'key' });
  assert.deepEqual(await passkeyApi.session(signal, 1), { wallet: null, credentialId: 'key', chainId: 1, needsProvisioning: true });
  await assert.rejects(passkeyApi.inventory(wallet, signal), { status: 503, code: 'unavailable' });
  held = [asset.tokenId];
  assert.deepEqual(await passkeyApi.inventory(wallet, signal), { collection, assets: [asset] });
  const { challengeId: operationId } = await passkeyApi.prepare(wallet, collection, asset.tokenId, recipient, signal);
  assert.deepEqual(await passkeyApi.status(operationId, wallet, signal), { operationId, state: 'prepared', transactionHash: null });
  const replay = await passkeyApi.submit(operationId, {
    id: 'key', rawId: 'key', type: 'public-key', clientExtensionResults: {},
    response: { authenticatorData: 'AQID', clientDataJSON: 'AQID', signature: 'AQID' },
  }, wallet, signal);
  assert.deepEqual(replay, { operationId, state: 'recovery-required', transactionHash: null, approvalOutstanding: true });
  assert.deepEqual(await passkeyApi.openTransfers(wallet, signal), { tickets: [{ operationId, asset, recipient }], nextCursor: null });
  settled = true;
  assert.deepEqual(await passkeyApi.status(operationId, wallet, signal),
    { operationId, state: 'failed', transactionHash, safeNonceConsumed: true, error: 'Transfer failed.' });
  assert.deepEqual(await passkeyApi.openTransfers(wallet, signal), { tickets: [], nextCursor: null });
  await passkeyApi.logout(signal, wallet);
  assert.equal(await passkeyApi.session(signal), null);
});
