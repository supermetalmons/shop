import assert from 'node:assert/strict';
import test from 'node:test';
import { DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE, type DmxStripeAllocation } from '../../shared/ethereum/dmxStripe.ts';
import { fulfillmentOrderFromRecord } from '../../shared/fulfillmentReadModel.ts';
import { fulfillmentProductForDrop } from '../../shared/fulfillmentProducts.ts';
import { FULFILLMENT_ADMIN_WALLET_ADDRESSES, STAFF_WALLET_ADDRESSES, isSupportedFulfillmentDrop } from '../../shared/fulfillmentAccess.ts';
import { listAllowedFulfillmentDropIds } from '../../src/lib/fulfillmentAccess.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { buildFulfillmentCardClaimSecretCodeExportEntry, buildFulfillmentOrdersExport, buildFulfillmentSecretCodeExportEntries,
  buildFulfillmentSecretCodeExportEntry, countFulfillmentSecretCodeExportEntries } from '../../src/lib/fulfillmentExports.ts';
import { fulfillmentOrderSummaryFromDocument } from '../../cloud/workers/api/src/deliveryOrderProfileViews.ts';
import { createReadyToShipNotificationJobs, planReadyToShipNotifications } from '../../cloud/workers/api/src/readyToShipNotifications.ts';
import { createBuyerOrderShippedNotificationJob, decideBuyerOrderShippedNotification } from '../../cloud/workers/api/src/buyerOrderShipped.ts';

const allocation: DmxStripeAllocation = {chainId: 11155111, collectionAddress: `0x${'11'.repeat(20)}`,
  controllerAddress: `0x${'22'.repeat(20)}`, orderId: `0x${'33'.repeat(32)}`, transactionHash: `0x${'44'.repeat(32)}`,
  blockHash: `0x${'55'.repeat(32)}`, blockNumber: 99, cardIds: [777, 2]};
const fields = {dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, source: 'stripe_offchain',
  fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, dmx: allocation, owner: 'anonymous:buyer', status: 'ready_to_ship',
  addressSnapshot: {encrypted: 'ciphertext', email: 'buyer@example.com', countryCode: 'AM'},
  items: allocation.cardIds.map(refId => ({kind: 'dude', refId})), receiptsMinted: 0,
  stripeReceiptClaim: {code: 'DO-NOT-EXPOSE'}};
const options = {dropId: DMX_STRIPE_DROP_ID, canViewSensitiveAddress: false, decryptAddress: () => 'Full address'};
const JOB = '123e4567-e89b-42d3-a456-426614174000';

test('DMX physical fulfillment has a native descriptor and stays limited to the testnet admin', () => {
  assert.deepEqual(fulfillmentProductForDrop(DMX_STRIPE_DROP_ID), {dropId: DMX_STRIPE_DROP_ID,
    displayName: 'Divination Machina X', kind: 'dmx', testnet: true, buyerNotifications: true,
    includeInAllDrops: true, shipStation: null, claimCodes: 'none'});
  assert.equal(isSupportedFulfillmentDrop(DMX_STRIPE_DROP_ID), true);
  for (const wallet of STAFF_WALLET_ADDRESSES) assert.equal(listAllowedFulfillmentDropIds(wallet, [DMX_STRIPE_DROP_ID]).includes(DMX_STRIPE_DROP_ID),
    FULFILLMENT_ADMIN_WALLET_ADDRESSES.includes(wallet));
});

test('fulfillment accepts configured drops and rejects inherited object names', () => {
  assert.equal(fulfillmentProductForDrop('card_nft_2')?.dropId, 'card_nft_2');
  assert.equal(isSupportedFulfillmentDrop('card_nft_2'), true);
  for (const dropId of ['constructor', '__proto__', 'toString', 'not-a-drop']) {
    assert.equal(fulfillmentProductForDrop(dropId), undefined);
    assert.equal(isSupportedFulfillmentDrop(dropId), false);
  }
});

test('DMX allocation and original IDs survive staff projections with no receipt credentials', async () => {
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  assert.ok(order);
  assert.deepEqual(order.dmx, allocation);
  assert.deepEqual(order.looseDudes, [2, 777]);
  assert.deepEqual(order.boxes, []);
  assert.deepEqual(order.cardClaims, []);
  assert.equal(order.address.full, '***');
  assert.equal(order.address.email, undefined);
  assert.doesNotMatch(JSON.stringify(order), /DO-NOT-EXPOSE|receiptOwner/);
  const projected = fulfillmentOrderSummaryFromDocument({createTime: '', updateTime: '', processedAt: null, version: 1,
    key: {kind: 'delivery_order', dropId: DMX_STRIPE_DROP_ID, documentId: '42', path: `drops/${DMX_STRIPE_DROP_ID}/deliveryOrders/42`}, data: fields},
  {...options, chargebackSessionIds: new Set(), shippedOutbox: undefined});
  assert.deepEqual(projected, order);
  const api = createFulfillmentApiClient(async () => ({orders: [order]}));
  assert.deepEqual((await api.listFulfillmentOrders({dropId: DMX_STRIPE_DROP_ID})).orders[0].dmx, allocation);
});

test('DMX staff adapters reject missing allocation, cross-chain data and mismatched physical IDs', async () => {
  for (const patch of [{dmx: undefined}, {dmx: {...allocation, chainId: 1}}, {items: [{kind: 'dude', refId: 3}]},
    {items: [{kind: 'dude', refId: 2}, {kind: 'dude', refId: 2}]}, {source: 'ethereum'}, {fulfillmentMode: 'wrong'}]) {
    assert.equal(fulfillmentOrderFromRecord('42', {...fields, ...patch}, options), null);
  }
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  for (const patch of [{dmx: undefined}, {looseDudes: [2, 3]}, {looseDudes: ['2', 777]}, {looseDudes: [2, 2]},
    {cardClaims: [{figureId: 2, receiptClaimCode: 'DO-NOT-EXPOSE'}]}, {boxes: [{boxId: 2, dudeIds: []}]}]) {
    const api = createFulfillmentApiClient(async () => ({orders: [{...order, ...patch}]}));
    await assert.rejects(api.listFulfillmentOrders({dropId: DMX_STRIPE_DROP_ID}), /Invalid fulfillment orders response/);
  }
});

test('DMX exports contain original physical IDs and never export legacy or receipt claim secrets', () => {
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  const polluted = {...order, boxes: [{boxId: 2, dudeIds: [2], claimCode: 'DO-NOT-EXPOSE'}],
    cardClaims: [{figureId: 777, receiptClaimCode: 'DO-NOT-EXPOSE'}]};
  assert.deepEqual(buildFulfillmentOrdersExport([polluted], {dropById: new Map()}), [
    {orderId: `${DMX_STRIPE_DROP_ID}:42`, country: 'Armenia', looseFigures: [2, 777]},
  ]);
  assert.equal(countFulfillmentSecretCodeExportEntries([polluted]), 0);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([polluted]), []);
  assert.equal(buildFulfillmentSecretCodeExportEntry({order: polluted, boxIndex: 0}), null);
  assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({order: polluted, cardClaimIndex: 0}), null);
});

test('DMX reuses buyer order emails with exact card previews and no production shipper notification', async () => {
  const pending = planReadyToShipNotifications({before: {status: 'processing'}, after: fields,
    dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, createJobId: () => JOB});
  assert.deepEqual(pending.map(row => row.kind), ['buyer_order_received']);
  const jobs = await createReadyToShipNotificationJobs({order: fields, dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, pending});
  assert.equal(jobs[0].subject, 'Order received - Divination Machina X');
  assert.deepEqual(jobs[0].recipients, ['buyer@example.com']);
  for (const id of allocation.cardIds) {
    assert.match(jobs[0].text, new RegExp(`Card #${id}`));
    assert.ok(jobs[0].html.includes(`https://cdn.lil.org/nft/dmx/cards/${id}.webp`));
  }
  assert.doesNotMatch(JSON.stringify(jobs), /DO-NOT-EXPOSE|fulfillment@mons\.shop/);
  const after = {...fields, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://carrier.example/tracking/42'};
  const decision = decideBuyerOrderShippedNotification({before: fields, after,
    deliveryDocId: 42, dropId: DMX_STRIPE_DROP_ID, createJobId: () => JOB});
  assert.equal(decision.kind, 'send');
  if (decision.kind !== 'send') return;
  const { payload: shipped } = await createBuyerOrderShippedNotificationJob({...decision, dropId: DMX_STRIPE_DROP_ID, order: after});
  assert.equal(shipped.subject, 'Order shipped - Divination Machina X');
  assert.ok(shipped.html.includes('https://cdn.lil.org/nft/dmx/cards/777.webp'));
  assert.doesNotMatch(JSON.stringify(shipped), /DO-NOT-EXPOSE/);
});
