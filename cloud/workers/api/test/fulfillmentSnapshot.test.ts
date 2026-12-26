import assert from 'node:assert/strict';
import test from 'node:test';
import { staffOrderTracking } from '../../../../shared/fulfillmentOrderTracking.ts';
import { CommerceUnitOfWork } from '../src/commerceUnitOfWork.ts';
import { commerceFieldValue } from '../src/commerceRepository.ts';
import { setDeliveryOrderFulfillment } from '../src/deliveryOrderCommerce.ts';
import { finishShipmentEmailReview, mutateDeliveryOrder, type ShipmentEmailReview } from '../src/fulfillmentStorePersistence.ts';
import { recordInactiveLabel, persistFulfillmentShipStationLabel } from '../src/shipstation/labelStore.ts';
import { shipStationExpectation } from '../src/shipstation/state.ts';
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
  assert.equal(staffOrderTracking(before.data).fulfillmentTrackingCode, code);
  const orderTracking = {};
  await mutateDeliveryOrder({
    ...delivery, common: { repository, nowMs: NOW_MS, orderTracking, signal: new AbortController().signal },
  }, 'tracking-observed', { labels: [label] });
  const after = (await repository.get(key))!;
  assert.equal(staffOrderTracking(after.data).fulfillmentTrackingCode, undefined);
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
    await recordInactiveLabel(
      { ...delivery, common, wallet: 'staff', emailReview }, shipStationExpectation(shipped.order, label.shipmentId),
      { ...label, status: 'voided' },
    );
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
    await persistFulfillmentShipStationLabel({
      ...delivery, common, wallet: 'staff', expected: shipStationExpectation(held.data, label.shipmentId),
      operation: 'observation', result: { label: replacement, source: 'lookup', emailReviewId: emailReview.id },
    });
    const after = (await repository.get(key))!;
    assert.equal(after.version, held.version + 1);
    assert.equal(Object.hasOwn(after.data, 'fulfillmentShippedLabel'), false);
    assert.equal(staffOrderTracking(after.data).fulfillmentTrackingCode, code);
    assert.deepEqual(orderTracking, { snapshot: { fulfillmentTrackingCode: code, fulfillmentTrackingVersion: after.version } });
    assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, sameUrl ? 'pending' : 'cancelled');
  });
}

test('a second review cannot take the hold or prevent a confirmed void from retiring the label', async t => {
  const { repository, key } = orderFixture(t, {
    addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: label.shipmentId, label },
  });
  const common = { repository, nowMs: NOW_MS, signal: new AbortController().signal };
  const shipped = await setDeliveryOrderFulfillment({
    ...delivery, common, wallet: 'staff', status: 'Shipped', useCarrierTracking: true,
    createNotificationJobId: () => crypto.randomUUID(),
  });
  const expected = shipStationExpectation(shipped.order, label.shipmentId);
  const start = (review: ShipmentEmailReview) => mutateDeliveryOrder({ ...delivery, common }, 'review-requested', { expected, review });
  const first: ShipmentEmailReview = {};
  const other: ShipmentEmailReview = {};
  await start(first);
  assert.ok(first.id);
  const held = (await repository.get(key))!;
  await assert.rejects(start(other), /checking the shipment/);
  assert.equal(other.id, undefined);
  assert.deepEqual(await repository.get(key), held);

  const previews = t.mock.method(CommerceUnitOfWork.prototype, 'previewUpdate');
  await recordInactiveLabel(
    { ...delivery, common, wallet: 'staff', emailReview: other }, shipStationExpectation(shipped.order, label.shipmentId),
    { ...label, status: 'voided' },
  );
  assert.equal(previews.mock.callCount(), 0);
  const retired = (await repository.get(key))!;
  assert.equal(retired.version, held.version + 1);
  assert.equal(staffOrderTracking(retired.data).fulfillmentTrackingCode, undefined);
  assert.deepEqual(retired.data.fulfillmentShippedLabel, held.data.fulfillmentShippedLabel);
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'pending');
  await finishShipmentEmailReview({ ...delivery, common }, { id: 'stale' });
  assert.deepEqual(await repository.get(key), retired);
  await finishShipmentEmailReview({ ...delivery, common }, first);
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
  const finished = (await repository.get(key))!;
  assert.equal(finished.version, retired.version + 1);
  assert.equal(finished.data.fulfillmentShippedLabel, undefined);
  await finishShipmentEmailReview({ ...delivery, common }, first);
  assert.deepEqual(await repository.get(key), finished);
});

test('voiding a label with manual tracking and no pending mail skips the order preview', async t => {
  const { repository, key } = orderFixture(t, {
    fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'manual', shipstation: { shipmentId: label.shipmentId, label },
  });
  const common = { repository, nowMs: NOW_MS, signal: new AbortController().signal };
  const before = (await repository.get(key))!;
  const previews = t.mock.method(CommerceUnitOfWork.prototype, 'previewUpdate');
  await recordInactiveLabel(
    { ...delivery, common, wallet: 'staff', emailReview: {} }, shipStationExpectation(before.data, label.shipmentId),
    { ...label, status: 'voided' },
  );
  const after = (await repository.get(key))!;
  assert.equal(previews.mock.callCount(), 0);
  assert.equal(after.version, before.version + 1);
  assert.equal(staffOrderTracking(after.data).fulfillmentTrackingCode, 'manual');
  assert.partialDeepStrictEqual(after.data.shipstation, { label: { status: 'voided' } });
});
