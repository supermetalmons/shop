import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import { getPreorderConfig, type PreorderOrder } from '../../shared/preorders.ts';
import { preorderRoutes } from '../../shared/api/preorders.ts';

const config = getPreorderConfig('mi_note_cards_devnet')!;
const buyer = config.authority;
const ethereumAddress = '0x0000000000000000000000000000000000000001';
const order: PreorderOrder = {
  orderId: 'order-1', preorderId: config.preorderId, buyer, ethereumAddress, cardIds: [1],
  assets: [{ id: 1, address: config.collection }], status: 'prepared',
  expiresAtMs: 123_456, signature: null,
};

test('status validates confirmed orders and includes recovery pages only when requested', () => {
  const confirmed = { ...order, status: 'submitted', signature: bs58.encode(new Uint8Array(64).fill(1)), confirmedSlot: 500 };
  const payload = { order: null, recoveries: [confirmed], nextRecoveryCursor: 'next-page' };
  const request = { preorderId: config.preorderId, includeRecoveries: true, recoveryCursor: 'previous-page' } as const;
  const { decode } = preorderRoutes.status;
  assert.deepEqual(decode(payload, { preorderId: config.preorderId }), { order: null });
  assert.deepEqual(decode(payload, request), payload);
  assert.throws(() => decode(payload, { ...request, recoveryCursor: payload.nextRecoveryCursor }), /invalid response/);
  assert.throws(() => decode({ order: null }, request), /invalid response/);
  for (const confirmedSlot of [-1, 1.5, '500']) {
    assert.throws(() => decode({ order: { ...confirmed, confirmedSlot } }, { preorderId: config.preorderId }), /invalid response/);
  }
  for (const recoveries of [[{ ...confirmed, confirmedSlot: null }], [confirmed, confirmed], [{ ...confirmed, status: 'succeeded' }]]) {
    assert.throws(() => decode({ ...payload, recoveries }, request), /invalid response/);
  }
});

test('status accepts completed orders, legacy orders and empty results', () => {
  const { decode } = preorderRoutes.status;
  const request = { preorderId: config.preorderId, orderId: order.orderId };
  const completed = { order: { ...order, status: 'succeeded', signature: bs58.encode(new Uint8Array(64).fill(1)) } };
  const legacy = { order: { ...order, ethereumAddress: null } };
  assert.deepEqual(decode(completed, request), completed);
  assert.deepEqual(decode(legacy, request), legacy);
  assert.deepEqual(decode({ order: null }, request), { order: null });
  assert.throws(() => decode({ ok: true }, request), /invalid response/);
});

test('the cancellation contract requires the original reservation', () => {
  const request = { preorderId: config.preorderId, orderId: order.orderId };
  const cancelled = { order: { ...order, status: 'cancelled' } };
  assert.deepEqual(preorderRoutes.cancel.decode(cancelled, request), cancelled);
  assert.throws(() => preorderRoutes.cancel.decode({ order: null }, request), /invalid response/);
  assert.throws(() => preorderRoutes.cancel.decode(cancelled, { ...request, orderId: 'another' }), /invalid response/);
});

test('status rejects malformed order identities and card mappings', () => {
  const request = { preorderId: config.preorderId, orderId: order.orderId };
  for (const changed of [
    { ...order, preorderId: 'mi_note_cards' },
    { ...order, orderId: 'another-order' },
    { ...order, assets: [{ id: 2, address: config.collection }] },
    { ...order, assets: [] },
    { ...order, expiresAtMs: -1 },
    { ...order, signature: 'invalid' },
    { ...order, status: 'maybe' },
    { ...order, ethereumAddress: 'invalid' },
    { ...order, buyer: 'invalid' },
  ]) assert.throws(() => preorderRoutes.status.decode({ order: changed }, request), /invalid response/);
});

test('preorder contracts bind availability, preparation and submission to their requests', () => {
  const { preorderId } = config;
  const available = {
    preorderId, ethereumAddress, ownershipStatus: 'success', requiresAdminSignIn: false,
    items: [{ id: 1, status: 'available' }],
  };
  assert.deepEqual(preorderRoutes.availability.decode(available, { preorderId }), available);
  assert.throws(() => preorderRoutes.availability.decode(available, { preorderId: 'mi_note_cards' }), /invalid response/);
  assert.throws(() => preorderRoutes.availability.decode({ ...available, items: [...available.items, ...available.items] },
    { preorderId }), /invalid response/);

  const request = { preorderId, buyer, requestId: 'request', cardIds: [1] };
  const prepared = { order, transactionBase64: 'AQ==' };
  assert.deepEqual(preorderRoutes.prepare.decode(prepared, request), prepared);
  assert.throws(() => preorderRoutes.prepare.decode(prepared, { ...request, buyer: config.collection }), /invalid response/);
  assert.throws(() => preorderRoutes.prepare.decode(prepared, { ...request, cardIds: [2] }), /invalid response/);
  assert.throws(() => preorderRoutes.prepare.decode({ ...prepared, transactionBase64: null }, request), /invalid response/);

  const submit = { preorderId, orderId: order.orderId, transactionBase64: 'AQ==' };
  assert.throws(() => preorderRoutes.submit.decode({ order: null }, submit), /invalid response/);
  assert.throws(() => preorderRoutes.submit.decode({ order }, { ...submit, orderId: 'another' }), /invalid response/);
  assert.deepEqual(preorderRoutes.submit.decode({ order: { ...order, signedTransaction: 'private' } }, submit), { order });
});
