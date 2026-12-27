import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DELIVERY_RECOVERY_CURSOR_MAX_LENGTH,
  DELIVERY_RECOVERY_CURSOR_MAX_PATH_LENGTH,
  decodeDeliveryRecoveryCursor,
  encodeDeliveryRecoveryCursor,
  type DeliveryRecoveryCursor,
} from '../../../shared/deliveryRecoveryPagination.ts';
import { parseRecoverDeliveryOrdersResult } from '../../../shared/commerceResponses.ts';
import { createCommerceApiClient } from '../../../src/api/commerce.ts';

const cursor: DeliveryRecoveryCursor = {
  version: 1,
  owner: '11111111111111111111111111111111',
  dropId: 'card_nft_2',
  force: false,
  phase: 'processing',
  path: 'drops/card_nft_2/deliveryOrders/42',
};

const result = {
  attempted: 0,
  recovered: 0,
  remainingProcessing: 0,
  walletRecovery: { remainingProcessing: 0, nextCheckAt: null },
  results: [],
};

test('recovery cursors round trip strict wallet, drop, force and immutable phase/path scopes', () => {
  assert.deepEqual(decodeDeliveryRecoveryCursor(encodeDeliveryRecoveryCursor(cursor)), cursor);
  for (const value of [
    undefined, null, '', 'invalid', '=', 'a'.repeat(1025),
    btoa(JSON.stringify({ ...cursor, extra: true })),
    btoa(JSON.stringify({ ...cursor, version: 2 })),
    btoa(JSON.stringify({ ...cursor, force: 'false' })),
    btoa(JSON.stringify({ ...cursor, phase: 'all' })),
    btoa(JSON.stringify({ ...cursor, owner: 'not-a-wallet' })),
    btoa(JSON.stringify({ ...cursor, path: 'drops/other/deliveryOrders/42' })),
  ]) assert.equal(decodeDeliveryRecoveryCursor(value), null);
});

test('recovery cursor path bounds cover valid delivery ids and worst-case ASCII escaping', () => {
  const owner = '1'.repeat(44);
  const dropId = 'd'.repeat(64);
  const valid = { ...cursor, owner, dropId, path: `drops/${dropId}/deliveryOrders/${Number.MAX_SAFE_INTEGER}` };
  assert.deepEqual(decodeDeliveryRecoveryCursor(encodeDeliveryRecoveryCursor(valid)), valid);
  for (const scope of [null, dropId]) {
    const prefix = `drops/${scope ?? 'd'}/deliveryOrders/`;
    for (const escaped of ['"', '\\']) {
      const path = prefix + escaped.repeat(DELIVERY_RECOVERY_CURSOR_MAX_PATH_LENGTH - prefix.length);
      const boundary = { ...cursor, owner, dropId: scope, path };
      const encoded = encodeDeliveryRecoveryCursor(boundary);
      assert.ok(encoded.length <= DELIVERY_RECOVERY_CURSOR_MAX_LENGTH);
      assert.deepEqual(decodeDeliveryRecoveryCursor(encoded), boundary);
      assert.throws(() => encodeDeliveryRecoveryCursor({ ...boundary, path: `${path}x` }), /Invalid delivery recovery cursor/);
      assert.equal(decodeDeliveryRecoveryCursor(btoa(JSON.stringify({ ...boundary, path: `${path}x` }))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')), null);
    }
  }
});

test('recovery response decoding preserves legacy shape and validates optional continuation', () => {
  assert.deepEqual(parseRecoverDeliveryOrdersResult(result), result);
  assert.deepEqual(parseRecoverDeliveryOrdersResult({ ...result, nextCursor: null }), { ...result, nextCursor: null });
  const nextCursor = encodeDeliveryRecoveryCursor(cursor);
  assert.deepEqual(parseRecoverDeliveryOrdersResult({ ...result, nextCursor }), { ...result, nextCursor });
  for (const nextCursor of ['invalid', 1, {}, true]) {
    assert.equal(parseRecoverDeliveryOrdersResult({ ...result, nextCursor }), null);
  }
  assert.equal(parseRecoverDeliveryOrdersResult({ ...result, extra: true }), null);
});

test('recovery client always paginates broad requests and rejects missing or mismatched page responses', async () => {
  const requests: unknown[] = [];
  let response: unknown = { ...result, nextCursor: encodeDeliveryRecoveryCursor(cursor) };
  const api = createCommerceApiClient(async (_path, body) => { requests.push(body); return response; });
  await api.recoverMyDeliveryOrders({ dropId: 'card_nft_2', cursor: null });
  assert.deepEqual(requests, [{ dropId: 'card_nft_2', cursor: null }]);
  await api.recoverMyDeliveryOrders({ dropId: 'card_nft_2', cursor: encodeDeliveryRecoveryCursor(cursor) });
  assert.deepEqual(requests[1], { dropId: 'card_nft_2', cursor: encodeDeliveryRecoveryCursor(cursor) });
  await assert.rejects(api.recoverMyDeliveryOrders({ dropId: 'card_nft_2', force: true, cursor: null }), /Invalid delivery recovery response/);
  await assert.rejects(api.recoverMyDeliveryOrders({ cursor: null }), /Invalid delivery recovery response/);
  response = result;
  await assert.rejects(api.recoverMyDeliveryOrders({ cursor: null }), /Invalid delivery recovery response/);
  await assert.rejects(api.recoverMyDeliveryOrders(), /Invalid delivery recovery response/);
  assert.deepEqual(requests.at(-1), { cursor: null });
  response = { ...result, nextCursor: null };
  assert.deepEqual(await api.recoverMyDeliveryOrders(), response);
  assert.deepEqual(requests.at(-1), { cursor: null });
  response = result;
  assert.deepEqual(await api.recoverMyDeliveryOrders({ dropId: 'card_nft_2', deliveryId: 7 }), result);
  assert.deepEqual(requests.at(-1), { dropId: 'card_nft_2', deliveryId: 7 });
});

test('delivery recovery rejects results outside the requested drop, delivery or pagination mode', async () => {
  const target = { dropId: 'card_nft_2', deliveryId: 7 };
  const item = { ...target, statusBefore: 'missing', outcome: 'not_found', verification: 'delivery_pda' };
  const otherDrop = { ...item, dropId: 'clear_cards_devnet_v2' };
  const single = { ...result, results: [item] };
  const page = { ...result, results: [item, otherDrop], nextCursor: null };
  const client = (response: unknown) => createCommerceApiClient(async () => response);
  assert.deepEqual(await client(single).recoverMyDeliveryOrders(target), single);
  assert.deepEqual(await client(page).recoverMyDeliveryOrders(), page);
  await assert.rejects(client(page).recoverMyDeliveryOrders({ dropId: target.dropId }), /Invalid delivery recovery response/);
  for (const response of [
    { ...result, results: [otherDrop] },
    { ...result, results: [{ ...item, deliveryId: 8 }] },
    { ...result, results: [item, item] },
    { ...single, nextCursor: null },
    { ...single, nextCursor: encodeDeliveryRecoveryCursor(cursor) },
  ]) {
    assert.ok(parseRecoverDeliveryOrdersResult(response));
    await assert.rejects(client(response).recoverMyDeliveryOrders(target), /Invalid delivery recovery response/);
  }
});

test('invalid targeted recovery never falls back to a broad request', async () => {
  const api = createCommerceApiClient(async () => assert.fail('Unexpected recovery request'));
  for (const request of [
    { deliveryId: 7 },
    { deliveryId: 7, dropId: '   ' },
    { deliveryId: 7, dropId: 'card_nft_2', cursor: null },
    { deliveryId: Number.NaN, dropId: 'card_nft_2' },
  ]) {
    await assert.rejects(Reflect.apply(api.recoverMyDeliveryOrders, api, [request]), /Invalid targeted delivery recovery request/);
  }
});

test('forced recovery sends only exact positive uint32 delivery IDs', async () => {
  const requests: unknown[] = [];
  const api = createCommerceApiClient(async (_route, body) => { requests.push(body); return result; });
  const target = { dropId: 'card_nft_2', force: true };
  for (const deliveryId of [7.9, 0, -1, 0x1_0000_0000, Infinity]) {
    await assert.rejects(api.recoverMyDeliveryOrders({ ...target, deliveryId }), /Invalid targeted delivery recovery request/);
  }
  assert.deepEqual(requests, []);
  for (const deliveryId of [1, 0xffff_ffff]) {
    await api.recoverMyDeliveryOrders({ ...target, deliveryId });
    assert.deepEqual(requests.at(-1), { ...target, deliveryId });
  }
});
