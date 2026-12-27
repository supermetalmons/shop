import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { dmxRedemptionWorker, receiptFor, transactionHash } from '../../cloud/workers/api/test/dmxRedemptionWorker.ts';
import { dmxRedemptionRoutes as routes } from '../../shared/api/dmxRedemption.ts';
import { dmxRedemptionApi } from '../../src/ethereum/dmxRedemption.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} browser prepares, confirms and reads a published redemption through the Worker`, async t => {
    const worker = await dmxRedemptionWorker(t, chainId);
    const { request, session, state } = worker;
    mockMethod(t, globalThis, 'fetch', (input, options) => {
      const incoming = new Request(input, options);
      incoming.headers.set('Origin', 'https://mons.shop');
      incoming.headers.set('CF-Connecting-IP', '198.51.100.2');
      return worker.dispatch(incoming);
    });
    const prepared = await dmxRedemptionApi.prepare(request, session);
    const { orderId, expiresAtMs } = prepared;
    assert.equal(prepared.transaction.to, worker.network.collectionAddress);
    assert.equal(prepared.quote.wallet, session.address);
    const expected = { chainId, requestId: request.requestId, tokenIds: ['3', '7'] };
    const confirmation = { chainId, orderId, transactionHash };
    const initial = { ...expected, orderId, expiresAtMs, state: 'prepared', transactionHash: null, finalized: false, orderPublished: false };
    assert.deepEqual(await dmxRedemptionApi.status(expected, session), initial);
    assert.deepEqual(await dmxRedemptionApi.confirm(confirmation, expected, session), initial);
    state.receipt = receiptFor(await worker.load());
    state.head = 101;
    const pending = await dmxRedemptionApi.confirm(confirmation, expected, session);
    assert.deepEqual(pending, { ...initial, state: 'pending', transactionHash });
    state.final = 101;
    state.finalTime += 60;
    const published = await dmxRedemptionApi.status(expected, session);
    assert.deepEqual(published, { ...pending, state: 'confirmed', finalized: true, orderPublished: true });
    assert.deepEqual(await dmxRedemptionApi.confirm(confirmation, expected, session), published);
  });
}

test('DMX decoders reject mismatched preparations, confirmations and contradictory status on both sides', async t => {
  const worker = await dmxRedemptionWorker(t);
  const { request, session, network } = worker;
  const prepared = await worker.prepare(request);
  const scope = { ...request, wallet: session.address, collectionAddress: network.collectionAddress };
  let payload: unknown;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(payload));
  for (const invalid of [
    { ...prepared, requestId: crypto.randomUUID() },
    { ...prepared, signature: '0xab' },
    { ...prepared, expiresAtMs: prepared.expiresAtMs + 1 },
    { ...prepared, quote: { ...prepared.quote, wallet: network.collectionAddress } },
    { ...prepared, transaction: { ...prepared.transaction, to: session.address } },
    { ...prepared, transaction: { ...prepared.transaction, data: '0x12345678' } },
  ]) {
    payload = invalid;
    assert.throws(() => validatedResult(routes.prepare, scope, invalid), ApiResponseError);
    await assert.rejects(dmxRedemptionApi.prepare(request, session), /DMX service returned an invalid response/);
  }
  const { orderId, expiresAtMs } = prepared;
  const expected = { chainId: request.chainId, requestId: request.requestId, tokenIds: ['3', '7'] };
  const confirmation = { chainId: request.chainId, orderId, transactionHash };
  const pending = { ...expected, orderId, expiresAtMs, state: 'pending' as const, transactionHash, finalized: false, orderPublished: false };
  for (const invalid of [
    { ...pending, orderId: orderId === 1 ? 2 : 1 },
    { ...pending, tokenIds: ['3', '3'] },
    { ...pending, transactionHash: null },
    { ...pending, finalized: true },
    { ...pending, orderPublished: true },
  ]) {
    payload = invalid;
    assert.throws(() => validatedResult(routes.confirm, { ...expected, ...confirmation }, invalid), ApiResponseError);
    await assert.rejects(dmxRedemptionApi.confirm(confirmation, expected, session), /DMX service returned an invalid response/);
  }
});
