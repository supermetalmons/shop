import assert from 'node:assert/strict';
import test from 'node:test';
import { dmxRedemptionReceiptTokenId } from '../../shared/ethereum/dmx.ts';
import { dmxStripeNetwork, DMX_STRIPE_FULFILLMENT_MODE } from '../../shared/ethereum/dmxStripe.ts';
import type { DmxRedemptionProof } from '../../shared/ethereum/dmxRedemption.ts';
import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE } from '../../shared/fulfillmentSources.ts';
import { fulfillmentOrderFromRecord } from '../../shared/fulfillmentReadModel.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { buildFulfillmentOrdersExport, buildFulfillmentSecretCodeExportEntries } from '../../src/lib/fulfillmentExports.ts';
import { fulfillmentOrderSummaryFromDocument } from '../../cloud/workers/api/src/deliveryOrderProfileViews.ts';
import { deliveryOrderSummaryFromDocument } from '../../cloud/workers/api/src/deliveryOrderSummaries.ts';
import { createReadyToShipNotificationJobs, planReadyToShipNotifications } from '../../cloud/workers/api/src/readyToShipNotifications.ts';
import { createBuyerOrderShippedNotificationJob, decideBuyerOrderShippedNotification } from '../../cloud/workers/api/src/buyerOrderShipped.ts';

const JOB = '123e4567-e89b-42d3-a456-426614174000';

function fixture(chainId: 1 | 11155111) {
  const { collectionAddress, dropId } = dmxStripeNetwork(chainId);
  const proof: DmxRedemptionProof = { chainId, collectionAddress, orderId: 42, cardIds: [777, 2],
    receiptTokenIds: [777, 2].map(id => String(dmxRedemptionReceiptTokenId(id))),
    transactionHash: `0x${'44'.repeat(32)}`, blockHash: `0x${'55'.repeat(32)}`, blockNumber: 99 };
  const fields = { dropId, deliveryId: 42, source: DMX_REDEMPTION_DELIVERY_ORDER_SOURCE,
    fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, dmxRedemption: proof, owner: `0x${'11'.repeat(20)}`,
    status: 'ready_to_ship', addressSnapshot: { encrypted: 'ciphertext', email: 'buyer@example.com', countryCode: 'AM' },
    items: proof.cardIds.map(refId => ({ kind: 'dude', refId })), receiptsMinted: proof.cardIds.length,
    receiptTxs: [proof.transactionHash], receiptTokenIds: proof.receiptTokenIds };
  const options = { dropId, canViewSensitiveAddress: false, decryptAddress: () => 'Full address' };
  return { dropId, proof, fields, options };
}

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} redemption reaches shipments and fulfillment with physical card IDs and no claim codes`, async () => {
    const { dropId, proof, fields, options } = fixture(chainId);
    const order = fulfillmentOrderFromRecord('42', fields, options);
    assert.ok(order);
    assert.deepEqual(order.dmxRedemption, proof);
    assert.equal(order.dmx, undefined);
    assert.deepEqual(order.ethereumTransaction, { chainId, hash: proof.transactionHash });
    assert.deepEqual(order.looseDudes, [2, 777]);
    assert.deepEqual(order.boxes, []);
    assert.deepEqual(order.cardClaims, []);
    const document = { createTime: '', updateTime: '', processedAt: null, version: 1,
      key: { kind: 'delivery_order' as const, dropId, documentId: '42', path: `drops/${dropId}/deliveryOrders/42` }, data: fields };
    assert.deepEqual(fulfillmentOrderSummaryFromDocument(document, { ...options,
      chargebackSessionIds: new Set(), shippedOutbox: undefined }), order);
    assert.deepEqual(deliveryOrderSummaryFromDocument(document)?.items, fields.items);
    const api = createFulfillmentApiClient(async () => ({ orders: [order] }));
    assert.deepEqual((await api.listFulfillmentOrders({ dropId })).orders, [order]);
    assert.deepEqual(buildFulfillmentOrdersExport([order], { dropById: new Map() }), [
      { orderId: `${dropId}:42`, country: 'Armenia', looseFigures: [2, 777] },
    ]);
    assert.deepEqual(buildFulfillmentSecretCodeExportEntries([order]), []);
  });

  test(`DMX ${chainId} redemption sends standard buyer emails and production-only shipper notification`, async () => {
    const { dropId, proof, fields } = fixture(chainId);
    const pending = planReadyToShipNotifications({ before: {}, after: fields, dropId, deliveryId: 42, createJobId: () => JOB });
    assert.deepEqual(pending.map(row => row.kind), chainId === 1
      ? ['buyer_order_received', 'shipper_ready_to_ship'] : ['buyer_order_received']);
    assert.deepEqual(planReadyToShipNotifications({ before: fields, after: fields, dropId, deliveryId: 42 }), []);
    const jobs = await createReadyToShipNotificationJobs({ order: fields, dropId, deliveryId: 42, pending });
    assert.equal(jobs[0].subject, 'Order received - Divination Machina X');
    assert.deepEqual(jobs[0].recipients, ['buyer@example.com']);
    for (const id of proof.cardIds) assert.ok(jobs[0].html.includes(`https://cdn.lil.org/nft/dmx/cards/${id}.webp`));
    for (const id of proof.receiptTokenIds) assert.ok(!jobs[0].html.includes(`Card #${id}`));
    if (chainId === 1) assert.deepEqual(jobs[1].recipients, ['fulfillment@mons.shop']);
    const shipped = { ...fields, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://carrier.example/42' };
    const decision = decideBuyerOrderShippedNotification({ before: fields, after: shipped,
      deliveryDocId: 42, dropId, createJobId: () => JOB });
    assert.equal(decision.kind, 'send');
    if (decision.kind !== 'send') return;
    const { payload: job } = await createBuyerOrderShippedNotificationJob({ ...decision, dropId, order: shipped });
    assert.equal(job.subject, 'Order shipped - Divination Machina X');
    assert.ok(job.html.includes('https://cdn.lil.org/nft/dmx/cards/777.webp'));
  });
}

test('DMX redemption adapters reject mismatched proof, duplicate cards, mixed sources and receipt IDs as physical cards', async () => {
  const { dropId, proof, fields, options } = fixture(1);
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  assert.equal(fulfillmentOrderFromRecord('42', fields, { ...options, dropId: 'card_nft_2' }), null);
  for (const patch of [{ dmxRedemption: undefined }, { dmxRedemption: { ...proof, chainId: 11155111 } },
    { dmxRedemption: { ...proof, orderId: 43 } }, { dmxRedemption: { ...proof, receiptTokenIds: ['1000778', '1000779'] } },
    { dmxRedemption: { ...proof, cardIds: [2, 2] } }, { source: 'stripe_offchain' }, { dmx: {} },
    { items: proof.receiptTokenIds.map(id => ({ kind: 'dude', refId: Number(id) })) }]) {
    assert.equal(fulfillmentOrderFromRecord('42', { ...fields, ...patch }, options), null);
  }
  for (const patch of [{ dmxRedemption: undefined }, { dmxRedemption: { ...proof, orderId: 43 } },
    { ethereumTransaction: { chainId: 11155111, hash: proof.transactionHash } },
    { ethereumTransaction: { chainId: 1, hash: `0x${'66'.repeat(32)}` } }, { dmx: {} },
    { looseDudes: [2, 2] }, { cardClaims: [{ figureId: 2, receiptClaimCode: 'NO-CLAIMS' }] }]) {
    const api = createFulfillmentApiClient(async () => ({ orders: [{ ...order, ...patch }] }));
    await assert.rejects(api.listFulfillmentOrders({ dropId }), /Invalid fulfillment orders response/);
  }
});
