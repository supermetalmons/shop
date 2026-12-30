import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import { handlePreorderRequest } from '../../cloud/workers/api/src/preorders.ts';
import { PreorderStore, publicPreorder } from '../../cloud/workers/api/src/preorderStore.ts';
import { createCommerceD1Harness } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import type { ApiRequest } from '../../shared/api/contracts.ts';
import { preorderRoutes } from '../../shared/api/preorders.ts';
import { getPreorderConfig, PREORDER_RESERVATION_TTL_MS } from '../../shared/preorders.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

const { preorderId, cluster, collection } = getPreorderConfig('mi_note_cards_devnet')!;
const buyer = bs58.encode(new Uint8Array(32).fill(42));

function fixture(t: TestContext) {
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const store = new PreorderStore(commerce.db);
  const env = { COMMERCE_DB: commerce.db, OPS_DB: commerce.db, HELIUS_API_KEY: 'fixture' } as Env;
  const authenticatedCall = workerApiCall({ authSubject: buyer, token: 'test-token' }, (path, request) => {
    assert.ok(path === preorderRoutes.status.path || path === preorderRoutes.cancel.path);
    assert.equal(request.headers.has('X-Mi-Note-Session'), false);
    return handlePreorderRequest(request, env, {}, {
      nowMs: () => 2000,
      verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: buyer }),
      blockhashValid: async () => true,
      providerFetch: async () => assert.fail('Unexpected provider call'),
    });
  });
  const reserve = (id: number) => store.reserve({
    orderId: crypto.randomUUID(), requestId: crypto.randomUUID(), preorderId, cluster, collection, buyer,
    ethereumAddress: '0x0000000000000000000000000000000000000001',
    cardIds: [id], assets: [{ id, address: bs58.encode(new Uint8Array(32).fill(id)) }],
    status: 'prepared', createdAtMs: 1000 + id, expiresAtMs: 1000 + id + PREORDER_RESERVATION_TTL_MS,
    preparedTransaction: 'fixture', signedTransaction: null, signature: null, revision: 1,
    blockhash: 'fixture', blockhashContextSlot: 1, lastValidBlockHeight: 100,
  });
  const status = async (request: ApiRequest<'/preorders/status'>) =>
    preorderRoutes.status.decode(await authenticatedCall(preorderRoutes.status, request), request);
  return { status, authenticatedCall, store, reserve };
}

test('the Worker reports an existing reservation before and after cancellation', async t => {
  const { status, authenticatedCall, reserve } = fixture(t);
  assert.deepEqual(await status({ preorderId }), { order: null });
  const order = publicPreorder(await reserve(1));
  const request = { preorderId, orderId: order.orderId };
  assert.deepEqual(await status(request), { order });
  const cancelled = { order: { ...order, status: 'cancelled' } };
  const response = await authenticatedCall(preorderRoutes.cancel, request);
  assert.deepEqual(preorderRoutes.cancel.decode(response, request), cancelled);
  assert.deepEqual(await status(request), cancelled);
  assert.deepEqual(await status({ preorderId, includeRecoveries: true }), { order: null, recoveries: [], nextRecoveryCursor: null });
});

test('the Worker retains the active reservation across recovery pages', async t => {
  const { status, store, reserve } = fixture(t);
  const recoveries = [];
  for (let id = 1; id <= 21; id++) {
    const submitted = await store.submit(await reserve(id), {
      transactionBase64: 'fixture', signature: bs58.encode(new Uint8Array(64).fill(id)),
    }, 1100);
    recoveries.push(publicPreorder(await store.confirm(submitted, 500 + id, 1200)));
  }
  const order = publicPreorder(await reserve(22));
  const first = await status({ preorderId, includeRecoveries: true });
  assert.ok(first && 'recoveries' in first);
  assert.deepEqual(first.order, order);
  assert.deepEqual(first.recoveries, recoveries.slice(0, 20));
  assert.ok(first.nextRecoveryCursor);
  assert.deepEqual(await status({ preorderId, includeRecoveries: true, recoveryCursor: first.nextRecoveryCursor }), {
    order, recoveries: recoveries.slice(20), nextRecoveryCursor: null,
  });
});
