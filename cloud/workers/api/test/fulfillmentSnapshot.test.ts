import assert from 'node:assert/strict';
import test from 'node:test';
import { commerceFieldValue } from '../src/commerceRepository.ts';
import { setDeliveryOrderFulfillment } from '../src/deliveryOrderCommerce.ts';
import { mutateDeliveryOrder, type ShipmentEmailReview } from '../src/fulfillmentStorePersistence.ts';
import { visibleShipStationTrackingCode } from '../src/shipstation/tracking.ts';
import { NOW_MS, orderFixture } from './profileWriteTestSupport.ts';

const delivery = { dropId: 'card_nft_2', deliveryId: 7 };
const label = {
  shipmentId: 'shipment', labelId: 'original', status: 'completed', trackingNumber: 'ORIGINAL', carrierCode: 'usps',
  recordedBy: 'staff', purchasedAt: NOW_MS,
} as const;
const trackingUrl = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;

test('order previews apply native transforms without staging a write or exposing the original to mutation', async t => {
  const { repository, key } = orderFixture(t, { shipstation: { label, shipmentId: label.shipmentId } });
  const updates = {
    'shipstation.label': commerceFieldValue.delete(),
    'shipstation.voidedLabelIds': [label.labelId],
    'shipstation.createdAt': commerceFieldValue.serverTimestamp(),
  };
  const staged = await repository.run(NOW_MS, async unit => {
    assert.throws(() => unit.previewUpdate(key, updates), /previously read/);
    const before = await unit.get(key);
    const preview = unit.previewUpdate(key, updates);
    assert.throws(() => unit.stagedDocument(key), /No pending write/);
    assert.deepEqual(preview.data.shipstation, { shipmentId: label.shipmentId, voidedLabelIds: [label.labelId], createdAt: NOW_MS });
    preview.data.shipstation = null;
    assert.deepEqual(await unit.get(key), before);
    const expected = unit.previewUpdate(key, updates);
    await unit.update(key, updates);
    assert.throws(() => unit.previewUpdate(key, updates), /no writes/);
    assert.deepEqual(unit.stagedDocument(key), expected);
    return expected;
  });
  assert.deepEqual(await repository.get(key), staged);
});

test('a tracking history write returns the same visibility and version as a staff reload', async t => {
  const code = trackingUrl(label.trackingNumber);
  const { repository, key } = orderFixture(t, {
    fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: code,
    fulfillmentTrackingOwnership: { mode: 'automatic', status: 'Shipped', code, numberedLabelId: null },
    shipstation: { shipmentId: label.shipmentId, voidedLabelIds: [label.labelId] },
  });
  const before = (await repository.get(key))!;
  assert.equal(visibleShipStationTrackingCode(before.data), code);
  const orderTracking = {};
  await mutateDeliveryOrder({
    ...delivery, common: { repository, nowMs: NOW_MS, orderTracking, signal: new AbortController().signal },
    build: () => ({ value: undefined, trackingEvidence: [label] }),
  });
  const after = (await repository.get(key))!;
  assert.equal(visibleShipStationTrackingCode(after.data), null);
  assert.equal(after.version, before.version + 1);
  assert.deepEqual(orderTracking, { snapshot: { fulfillmentTrackingCode: null, fulfillmentTrackingVersion: after.version } });
});

for (const sameUrl of [true, false]) {
  test(`a replacement with ${sameUrl ? 'the same' : 'a different'} tracking URL resolves the email hold in one order version`, async t => {
    const { repository, key } = orderFixture(t, {
      addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: label.shipmentId, label },
    });
    const orderTracking = {};
    const common = { repository, nowMs: NOW_MS, orderTracking, signal: new AbortController().signal };
    const shipped = await setDeliveryOrderFulfillment({
      ...delivery, common, wallet: 'staff', status: 'Shipped', useCarrierTracking: true, createNotificationJobId: crypto.randomUUID.bind(crypto),
    });
    assert.equal(shipped.decision.kind, 'send');
    const emailReview: ShipmentEmailReview = {};
    await mutateDeliveryOrder({
      ...delivery, common, build: () => ({
        value: undefined, emailReview, updates: { 'shipstation.voidedLabelIds': [label.labelId] },
      }),
    });
    const held = (await repository.get(key))!;
    assert.equal(held.version, shipped.version + 1);
    assert.ok(emailReview.id);
    assert.partialDeepStrictEqual(held.data.fulfillmentShippedLabel, {
      reviewId: emailReview.id, trackingUrl: trackingUrl(label.trackingNumber),
    });
    assert.deepEqual(orderTracking, { snapshot: { fulfillmentTrackingCode: null, fulfillmentTrackingVersion: held.version } });
    assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'pending');
    const replacement = { ...label, labelId: 'replacement', trackingNumber: sameUrl ? label.trackingNumber : 'NEXT' };
    const code = trackingUrl(replacement.trackingNumber);
    await mutateDeliveryOrder({
      ...delivery, common, build: () => ({
        value: undefined, completedReviewId: emailReview.id,
        updates: {
          'shipstation.label': replacement, fulfillmentTrackingCode: code,
          fulfillmentTrackingOwnership: { mode: 'automatic', status: 'Shipped', code, numberedLabelId: replacement.labelId },
        },
      }),
    });
    const after = (await repository.get(key))!;
    assert.equal(after.version, held.version + 1);
    assert.equal(Object.hasOwn(after.data, 'fulfillmentShippedLabel'), false);
    assert.equal(visibleShipStationTrackingCode(after.data), code);
    assert.deepEqual(orderTracking, { snapshot: { fulfillmentTrackingCode: code, fulfillmentTrackingVersion: after.version } });
    assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, sameUrl ? 'pending' : 'cancelled');
  });
}
