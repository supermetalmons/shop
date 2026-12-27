import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiResponseError, apiResponse, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { tarotPasskeyRoutes as passkeys, tarotRoutes as routes } from '../../shared/api/tarot.ts';
import { encodeTarotClaim, resolveTarotConfig, tarotReceiptTokenId, type TarotStatus } from '../../shared/ethereum/tarot.ts';
import { DMX_CLAIM_FENCE } from '../../shared/ethereum/tarotSaleFence.ts';
import { tarotApi } from '../../src/ethereum/tarotApi.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

const request = { tokenId: 1, testnet: true, code: crypto.randomUUID() };
const card = { tokenId: request.tokenId, receiptTokenId: tarotReceiptTokenId(request.tokenId) };
const wallet = '0x' + '11'.repeat(20);
const contractAddress = DMX_CLAIM_FENCE.collection;
const config = resolveTarotConfig({ testnet: true, contractAddress, enabled: true });
const transactionHash = '0x' + 'aa'.repeat(32);
const blockHash = '0x' + 'bb'.repeat(32);
const requestId = crypto.randomUUID();

test('Tarot status validates optional passkey and sale details against the selected network', async t => {
  const saleFence = { ...DMX_CLAIM_FENCE, sponsorshipEnabled: true, relayerAddress: wallet, signedReservedPending: 0,
    chainRecoveryRequired: 0, latestNonce: '1', pendingNonce: '1', pendingOccupancySha256: null,
    journalNextNonce: null, nonceStatus: 'retry' as const, paidAllocationVersion: 1 as const, paidAllocatedPending: 0 };
  const current: TarotStatus = { ...card, config, claimed: false, observedBlock: 5, observedTimestamp: 20, blockHash,
    backendClaim: null, passkeyEnabled: true, saleFence };
  const query = { ...request, includeSaleFence: true };
  let payload: unknown = current;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(payload));
  assert.deepEqual(await tarotApi.status(query), validatedResult(routes.status, query, current));
  for (const invalid of [
    { ...current, saleFence: { ...saleFence, chainRecoveryRequired: -1 } },
    { ...current, saleFence: { ...saleFence, pendingOccupancySha256: 'invalid' } },
    { ...current, config: { ...config, contractAddress: wallet } },
    { ...current, observedBlock: -1 },
  ]) {
    payload = invalid;
    assert.throws(() => validatedResult(routes.status, query, invalid), ApiResponseError);
    await assert.rejects(tarotApi.status(query), /verify/);
  }
  payload = { ...current, passkeyEnabled: 'false' };
  await assert.rejects(tarotApi.status(query), /verify/);
  assert.throws(() => validatedResult(routes.status, request, current), ApiResponseError);
});

test('Tarot prepares a scoped transaction without sending the verification context and rejects stale or mismatched proof', async t => {
  const input = { ...request, wallet };
  const scope = { ...input, contractAddress };
  const signature = '0x' + 'cc'.repeat(65);
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const transaction = { chainId: config.chainId, to: contractAddress, data: encodeTarotClaim(card.tokenId, deadline, signature), value: '0x0' };
  const prepared = { ...card, wallet, signature, deadline, expiresAtMs: deadline * 1000, transaction };
  let result = apiResponse(routes.prepare, scope, prepared);
  mockMethod(t, globalThis, 'fetch', async (path, init) => {
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'omit');
    if (String(path) === '/api' + routes.prepare.path) assert.deepEqual(JSON.parse(String(init.body)), input);
    return result;
  });
  assert.deepEqual(await tarotApi.prepare(input, config), prepared);
  assert.throws(() => validatedResult(routes.prepare, { ...scope, nowMs: prepared.expiresAtMs }, prepared), ApiResponseError);
  for (const invalid of [{ ...prepared, wallet: contractAddress }, { ...prepared, transaction: { ...transaction, data: '0x' } }]) {
    result = Response.json(invalid);
    assert.throws(() => validatedResult(routes.prepare, scope, invalid), ApiResponseError);
    await assert.rejects(tarotApi.prepare(input, config), /verify/);
  }
  const confirmation = { ...input, transactionHash, includeFinalized: true };
  const mismatch = { ...card, transactionHash, blockHash, blockNumber: 2, status: 'confirmed' as const, confirmations: 1,
    finalized: true, finalizedState: { blockNumber: 2, blockHash: transactionHash, timestamp: 20, claimed: true } };
  result = Response.json(mismatch);
  assert.throws(() => validatedResult(routes.confirm, confirmation, mismatch), ApiResponseError);
  await assert.rejects(tarotApi.confirm(confirmation), /verify/);
});

test('passkey responses bind the operation while legacy and sponsored claims may return the existing request', async t => {
  const pinned = { expectedWallet: wallet, expectedCollection: contractAddress };
  const submission = { ...request, ...pinned, requestId };
  const scope = { ...pinned, tokenId: card.tokenId, operationId: requestId };
  const operation = { ...card, wallet, collection: contractAddress, operationId: requestId };
  const queued = { ...operation, state: 'queued' as const };
  let result = apiResponse(passkeys.submit, submission, queued, 202);
  mockMethod(t, globalThis, 'fetch', async (path, init) => {
    assert.equal(init?.credentials, 'same-origin');
    const submit = String(path) === '/api' + passkeys.submit.path;
    assert.equal(new Headers(init.headers).get('X-Mons-Claim-Intake'), submit ? '1' : null);
    assert.deepEqual(JSON.parse(String(init.body)), submit ? submission : scope);
    return result;
  });
  assert.deepEqual(await tarotApi.passkeyClaim(submission), queued);
  const backendClaim = { requestId: crypto.randomUUID(), state: 'pending' as const, transactionHash, recipient: wallet };
  const mismatch = { ...operation, state: 'admitted' as const, backendClaim };
  result = Response.json(mismatch);
  assert.throws(() => validatedResult(passkeys.status, scope, mismatch), ApiResponseError);
  await assert.rejects(tarotApi.passkeyClaimStatus(scope), /verify/);
  const existing = { ...card, backendClaim };
  assert.deepEqual(validatedResult(routes.claim, { ...request, requestId, recipient: 'holder.eth' }, existing), existing);
  assert.deepEqual(validatedResult(passkeys.claim, submission, existing), existing);
  assert.throws(() => validatedResult(passkeys.claim, { ...submission, expectedWallet: contractAddress }, existing), ApiResponseError);
});
