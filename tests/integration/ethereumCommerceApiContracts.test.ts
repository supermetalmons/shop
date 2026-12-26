import assert from 'node:assert/strict';
import test from 'node:test';
import { findEthereumCheckoutRequest, insertEthereumCheckout } from '../../cloud/workers/api/src/ethereumCheckoutStore.ts';
import { ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { ethereumCommerceRoutes as routes } from '../../shared/api/ethereumCommerce.ts';
import { parseCheckoutEntry } from '../../shared/ethereum/checkout.ts';
import { checkoutApi } from '../../src/checkout/api.ts';
import { setupFrontendDom } from '../helpers/frontendDom.ts';
import { ethereumApiWorker, testCollection } from '../helpers/ethereumApiWorker.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

const checkoutId = '11111111-1111-4111-8111-111111111111';
const { chainId, contractAddress } = testCollection;
const wallet = '0x' + '2'.repeat(40);

for (const [original, caller] of [
  ['https://www.mons.shop', 'https://mons.shop'],
  ['https://mons.shop', 'https://www.mons.shop'],
]) {
  test(`checkout created on ${original} keeps its saved return URL on ${caller}`, async t => {
    const { dom } = setupFrontendDom();
    t.after(() => dom.window.close());
    dom.reconfigure({ url: caller });
    const { commerce } = ethereumApiWorker(t, caller);
    const row = {
      checkout_id: checkoutId, request_id: crypto.randomUUID(), origin: original, drop_id: '111k_devnet' as const,
      chain_id: chainId, contract_address: contractAddress, token_ids_json: '["1"]', items_json: '[]',
      callback_url: original + '/111k_devnet', callback_state: 'state+with/%', created_block: 1, created_at_ms: 1, expires_at_ms: 2,
    };
    await insertEthereumCheckout(commerce.db, row);
    const status = await checkoutApi.status(checkoutId);
    const destination = new URL(status.returnUrl!);
    assert.equal(destination.searchParams.get('checkout_id'), checkoutId);
    assert.equal(destination.searchParams.get('state'), row.callback_state);
    destination.search = '';
    assert.equal(destination.href, row.callback_url);
    assert.deepEqual(await checkoutApi.refresh(checkoutId), status);
    const { returnUrl, ...publicStatus } = status;
    for (const origin of ['https://vvv.so', 'https://www.vvv.so']) {
      const response = await fetch(`${caller}${routes.status.path}?checkoutId=${checkoutId}`, { headers: { Origin: origin } });
      assert.deepEqual(await response.json(), publicStatus);
    }
  });
}

test('checkout create replay, status and refresh share the Worker contract while partner reads omit the callback', async t => {
  const { dom } = setupFrontendDom();
  t.after(() => dom.window.close());
  const origin = window.location.origin;
  const { commerce } = ethereumApiWorker(t, origin);
  const body = { requestId: crypto.randomUUID(), dropId: '111k_devnet' as const, tokenIds: ['2', '1'],
    callbackUrl: 'https://vvv.so/return', state: 'opaque' };
  const row = {
    checkout_id: checkoutId, request_id: body.requestId, origin, drop_id: body.dropId, chain_id: chainId,
    contract_address: contractAddress, token_ids_json: '["1","2"]', items_json: '[]', callback_url: body.callbackUrl,
    callback_state: body.state, created_block: 1, created_at_ms: 1, expires_at_ms: 2,
  };
  await insertEthereumCheckout(commerce.db, row);
  const checkout = await checkoutApi.create(body);
  assert.equal(checkout.status, 'failed');
  assert.equal(new URL(checkout.returnUrl!).searchParams.get('state'), body.state);
  assert.deepEqual(checkout.unavailableTokenIds, ['1', '2']);
  assert.deepEqual(await checkoutApi.status(checkoutId), checkout);
  assert.deepEqual(await checkoutApi.refresh(checkoutId), checkout);
  const { returnUrl, ...publicCheckout } = checkout;
  for (const partner of ['https://vvv.so', 'https://www.vvv.so']) {
    const response = await fetch(`${origin}${routes.status.path}?checkoutId=${checkoutId}`, { headers: { Origin: partner } });
    assert.deepEqual(await response.json(), publicCheckout);
    assert.equal(routes.status.decode(checkout, { checkoutId, origin: partner }), null);
  }
  t.mock.method(console, 'error', () => undefined);
  const invalidId = crypto.randomUUID();
  await insertEthereumCheckout(commerce.db, { ...row, checkout_id: invalidId, request_id: crypto.randomUUID(), items_json: '[{}]' });
  await assert.rejects(checkoutApi.status(invalidId), { status: 503, code: 'unavailable' });
});

test('new checkouts limit the encoded callback while existing Unicode callbacks survive reads and retries', async t => {
  const { dom } = setupFrontendDom();
  t.after(() => dom.window.close());
  const origin = window.location.origin;
  const { commerce } = ethereumApiWorker(t, origin);
  const entry = (callback_url: string) => parseCheckoutEntry(
    new URLSearchParams({ drop: '111k_devnet', ids: '1', callback_url }).toString(), origin);
  const boundary = 'https://vvv.so/' + '漢'.repeat(225) + 'a'.repeat(8);
  assert.equal(entry(boundary).callbackUrl!.length, 2048);
  assert.throws(() => entry(boundary + 'a'), /Invalid checkout return URL/);
  for (const callbackUrl of [
    boundary + 'a', 'https://vvv.so/' + '漢'.repeat(2033),
    'https://vvv.so/50%off/' + '漢'.repeat(226), 'https://vvv.so/%FF' + '漢'.repeat(226),
  ]) {
    const body = { requestId: crypto.randomUUID(), dropId: '111k_devnet' as const, tokenIds: ['1'], callbackUrl, state: '漢'.repeat(512) };
    await assert.rejects(checkoutApi.create(body), { status: 400, code: 'invalid-argument', message: 'Invalid checkout return URL.' });
    assert.equal(await findEthereumCheckoutRequest(commerce.db, body.requestId), null);
    const id = crypto.randomUUID();
    await insertEthereumCheckout(commerce.db, {
      checkout_id: id, request_id: body.requestId, origin, drop_id: body.dropId, chain_id: chainId,
      contract_address: contractAddress, token_ids_json: '["1"]', items_json: '[]', callback_url: new URL(callbackUrl).href,
      callback_state: body.state, created_block: 1, created_at_ms: 1, expires_at_ms: 2,
    });
    const existing = await checkoutApi.create(body);
    const returned = new URL(existing.returnUrl!);
    assert.equal(returned.searchParams.get('state'), body.state);
    returned.search = '';
    assert.equal(returned.href, new URL(callbackUrl).href);
    assert.deepEqual(await checkoutApi.status(id), existing);
    assert.deepEqual(await checkoutApi.refresh(id), existing);
  }
});

test('delivery and claim contracts validate order, quote, receipt and transaction identities', async t => {
  const scope = { chainId, contractAddress, wallet };
  const session = { chainId, address: wallet, token: 'opaque', dropId: '111k_devnet' as const, expiresAtMs: 123456000 };
  const transactionHash = '0x' + 'ab'.repeat(32);
  const request = { ...scope, requestId: checkoutId, addressId: 'a'.repeat(20), tokenIds: ['1'] };
  const quote = { orderId: 1, wallet, fee: '15', deadline: 123456, receiptIdsHash: transactionHash, configId: 1 };
  const transaction = { chainId, to: contractAddress, data: '0x12345678', value: '0xf' };
  const signature = '0x' + 'ab'.repeat(65);
  const prepared = { orderId: 1, quote, transaction, signature, expiresAtMs: quote.deadline * 1000 };
  assert.deepEqual(validatedResult(routes.deliveryPrepare, request, prepared), prepared);
  assert.throws(() => validatedResult(routes.deliveryPrepare, request, { ...prepared, orderId: 2 }), ApiResponseError);
  assert.throws(() => validatedResult(routes.deliveryPrepare, { ...request, wallet: contractAddress }, prepared), ApiResponseError);
  const payload = { ...prepared, transaction: { ...transaction } };
  mockMethod(t, globalThis, 'fetch', async () => Response.json(payload));
  assert.deepEqual(await checkoutApi.prepare({ checkoutId }, session), prepared);
  payload.transaction.value = '0x1';
  await assert.rejects(checkoutApi.prepare({ checkoutId }, session), /invalid response/);
  const claim = { claimId: transactionHash, receiptId: '2000001', deadline: quote.deadline, expiresAtMs: prepared.expiresAtMs,
    signature, transaction: { ...transaction, value: '0x0' } };
  const claimRequest = { ...scope, receiptId: claim.receiptId, code: 'test' };
  assert.deepEqual(validatedResult(routes.claimPrepare, claimRequest, claim), claim);
  assert.equal(routes.claimPrepare.decode({ ...claim, receiptId: '2000002' }, claimRequest), null);
  assert.equal(routes.claimPrepare.decode({ ...claim, transaction }, claimRequest), null);
  const result = { status: 'confirmed' as const, confirmations: 3 };
  assert.equal(routes.deliveryConfirm.decode({ ...result, orderId: 2 }, { orderId: 1, transactionHash }), null);
  assert.equal(routes.claimConfirm.decode({ ...result, confirmations: -1 }, { claimId: claim.claimId, transactionHash }), null);
});
