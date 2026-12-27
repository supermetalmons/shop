import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { ACCESS_CODE, HASH, NOW, WALLET, pre111kWorker } from '../../cloud/workers/api/test/pre111kWorker.ts';
import { pre111kRoutes as routes } from '../../shared/api/pre111k.ts';
import { checkedPre111kReservation, pre111kApi, Pre111kPriceChanged } from '../../src/ethereum/pre111kApi.ts';
import { EthereumApiError } from '../../src/ethereum/request.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

for (const network of ['devnet', 'mainnet'] as const) {
  test(`pre111k ${network} browser reads and confirms reservations through the Worker`, async t => {
    const worker = pre111kWorker(network);
    t.mock.method(Date, 'now', () => NOW);
    mockMethod(t, globalThis, 'fetch', (input, options) => {
      const request = new Request(input, options);
      request.headers.set('Origin', 'https://mons.shop');
      request.headers.set('CF-Connecting-IP', '192.0.2.1');
      return worker.dispatch(request);
    });
    assert.deepEqual(await pre111kApi.verifyAccess(ACCESS_CODE), { ok: true });
    assert.equal((await pre111kApi.status(network, null)).reservedRelics, null);
    const status = await pre111kApi.status(network, WALLET);
    assert.equal(status.config.enabled, network === 'devnet');
    assert.equal(status.reservedRelics, worker.state.reserved);
    const prepare = () => pre111kApi.prepare(network, WALLET, ACCESS_CODE);
    const confirm = () => pre111kApi.confirm(network, WALLET, HASH);
    assert.deepEqual(await confirm(), { status: 'pending', transactionHash: HASH, confirmations: 0, reservationNonce: null });
    if (network === 'mainnet') {
      await assert.rejects(prepare(), error => error instanceof EthereumApiError && error.code === 'failed-precondition');
      await worker.mined('0x1', worker.historicalQuote());
    } else {
      const quote = await prepare();
      assert.deepEqual(checkedPre111kReservation(quote, status.config, WALLET, status.reservedRelics), quote.transaction);
      assert.throws(() => checkedPre111kReservation(quote, { ...status.config, priceWei: '0' }, WALLET, quote.nonce), Pre111kPriceChanged);
      await worker.mined('0x1', quote);
    }
    worker.state.blockNumber = 99;
    assert.deepEqual(await confirm(), { status: 'pending', transactionHash: HASH, confirmations: 2, reservationNonce: status.reservedRelics });
    worker.state.blockNumber = 100;
    assert.deepEqual(await confirm(), { status: 'confirmed', transactionHash: HASH, confirmations: 3, reservationNonce: status.reservedRelics });
  });

  test(`pre111k ${network} confirmation requires three blocks and a nonce for terminal outcomes`, async t => {
    const request = { network, wallet: WALLET, transactionHash: HASH };
    const confirm = () => pre111kApi.confirm(network, WALLET, HASH);
    let response: unknown;
    t.mock.method(globalThis, 'fetch', async () => Response.json(response));
    const result = { transactionHash: HASH, confirmations: 3, reservationNonce: 0 };
    for (const status of ['confirmed', 'failed'] as const) {
      response = { ...result, status, confirmations: 4 };
      assert.deepEqual(await confirm(), response);
    }
    for (const invalid of [
      { ...result, status: 'pending' },
      { ...result, status: 'confirmed', confirmations: 2 },
      { ...result, status: 'failed', confirmations: 2 },
      { ...result, status: 'confirmed', reservationNonce: null },
      { ...result, status: 'failed', reservationNonce: null },
    ] as const) {
      assert.throws(() => validatedResult(routes.confirm, request, invalid), ApiResponseError);
      response = invalid;
      await assert.rejects(confirm(), /invalid response/i);
    }
  });
}

test('pre111k Worker validation rejects expired reservations and mismatched transaction data', async () => {
  const worker = pre111kWorker();
  const quote = await worker.prepared();
  const scope = { network: worker.config.network, wallet: WALLET, nowMs: NOW, config: worker.config };
  assert.throws(() => validatedResult(routes.prepare, { ...scope, nowMs: quote.expiresAtMs }, quote), ApiResponseError);
  for (const change of [{ chainId: 1 }, { to: WALLET }, { data: '0x' }]) {
    const invalid = { ...quote, transaction: { ...quote.transaction, ...change } };
    assert.throws(() => validatedResult(routes.prepare, scope, invalid), ApiResponseError);
  }
});
