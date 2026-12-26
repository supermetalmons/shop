import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcilePendingShippedNotifications } from '../src/buyerOrderShippedOutbox.ts';
import { commerceKeys, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { shipStationExpectation, SHIPSTATION_CLAIM_TTL_MS } from '../src/shipstation/state.ts';
import type { TransitionContext } from '../src/shipstation/transitionTypes.ts';
import { transitionShipStation } from '../src/shipstation/orderTransitions.ts';
import { planShipmentEmail } from '../src/shipstation/shipmentEmail.ts';
import { handleProfileWriteRequest, type ProfileWritePath } from '../src/profileWrites.ts';
import { notificationQueue } from './deliveryStoreTestSupport.ts';
import {
  FULFILLMENT_ORDER_STATUS_PATH as status, FULFILLMENT_SHIPSTATION_LABEL_PATH as lookup,
  FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH as purchase,
  LABEL_PURCHASE_BODY, NOW_MS, SHIPSTATION_RATE, SHIP_TO, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';

const { deliveryId, dropId, rateId, expectedTotal } = LABEL_PURCHASE_BODY;
const shipmentId = SHIPSTATION_RATE.shipment_id;
const tracking = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;

const wallet = 'staff';
const attemptId = '123e4567-e89b-42d3-a456-426614174000';
const body = LABEL_PURCHASE_BODY;
const quote = { shipmentId, rateId, totalAmount: expectedTotal };
const claimed = {
  status: 'purchasing', phase: 'preparing', requestId: body.requestId, rateId, claimedAt: NOW_MS, attemptId, claimedBy: wallet,
};
const reviewed = { reviewId: 'active', jobId: 'job', reviewUntilMs: NOW_MS + 1000 };

function context(station: CommerceDocumentData = {}, nowMs = NOW_MS): TransitionContext {
  const time = new Date(NOW_MS).toISOString();
  return {
    nowMs, dropId, deliveryId,
    record: {
      key: commerceKeys.deliveryOrder(dropId, String(deliveryId)), createTime: time, updateTime: time, processedAt: null, version: 2,
      data: { fulfillmentShippedLabel: reviewed, shipstation: { shipmentId, rateQuotes: [quote], ...station } },
    },
  };
}

test('postage submission requires the live matching preparation and the reviewed quote', () => {
  const base = context();
  const input = { body, expected: shipStationExpectation(base.record.data, shipmentId), attemptId, wallet, onWriteAttempt() {} };
  const { email, value: expected } = transitionShipStation(base, 'purchase-claimed', input);
  assert.ok(email);
  assert.deepEqual(planShipmentEmail({}, email), { kind: 'skip' });
  assert.partialDeepStrictEqual(planShipmentEmail(base.record.data, email), {
    kind: 'check', readOutbox: true, reviewId: 'active',
  });
  const submission = { body, expected, nowMs: () => NOW_MS, evidence: {} };
  const live = context({ labelPurchase: claimed });
  const result = transitionShipStation(live, 'purchase-submitting', submission);
  assert.equal(result.value.expected.purchase.phase, 'submitting');
  assert.equal(result.email, undefined);
  for (const ctx of [
    base, context({ labelPurchase: { ...claimed, attemptId: 'other' } }),
    context({ labelPurchase: { ...claimed, phase: 'submitting' } }),
    context({ labelPurchase: claimed, rateQuotes: [] }),
    context({ labelPurchase: claimed, shipmentId: 'other' }),
  ]) {
    assert.throws(() => transitionShipStation(ctx, 'purchase-submitting', submission), { status: 409 });
  }
  assert.throws(() => transitionShipStation(live, 'purchase-submitting', {
    ...submission, nowMs: () => NOW_MS + SHIPSTATION_CLAIM_TTL_MS,
  }), { status: 409 });
});

test('only expired preparations may be released and stale cleanup cannot clear a newer purchase', () => {
  const after = NOW_MS + SHIPSTATION_CLAIM_TTL_MS;
  const preparing = context({ labelPurchase: claimed }, after);
  const submitting = context({ labelPurchase: { ...claimed, phase: 'submitting' } }, after);
  const version = preparing.record.version;
  const release = { version, attemptId };
  assert.equal(transitionShipStation(preparing, 'preparation-released', release).email, undefined);
  assert.throws(() => transitionShipStation(submitting, 'preparation-released', release), { status: 409 });
  assert.throws(() => transitionShipStation(preparing, 'preparation-released', { version: version - 1, attemptId }), { status: 409 });
  const expired = transitionShipStation(submitting, 'purchase-expired', { version, wallet });
  assert.equal(expired.updates?.['shipstation.labelPurchase.status'], 'unknown');
  assert.equal(expired.email, undefined);
  const stale = { body, attemptId: 'other', shipmentId, message: 'timeout', wallet };
  assert.deepEqual(transitionShipStation(submitting, 'purchase-unknown', stale), { value: { kind: 'unknown' } });
  assert.deepEqual(transitionShipStation(submitting, 'purchase-failed', { ...stale, nowMs: () => after, evidence: {} }),
    { value: { kind: 'unknown' } });
});

test('direct commands reject missing claims, stale labels, mismatched shipments and edits after linking', () => {
  const ctx = context();
  const expected = shipStationExpectation(ctx.record.data, shipmentId);
  assert.throws(() => transitionShipStation(ctx, 'shipment-linked', {
    shipmentId, claimId: 'missing', wallet, externalShipmentId: 'ext', packageCount: 1,
  }), { status: 409 });
  assert.throws(() => transitionShipStation(ctx, 'package-changed', {
    expected, package: { length: 12, width: 9, height: 2, weight: 4 },
  }), { status: 409 });
  assert.throws(() => transitionShipStation(ctx, 'address-changed', {
    wallet, full: 'address', encrypted: 'encrypted', hint: 'hint',
  }), { status: 409 });
  const label = { labelId: 'active', shipmentId, status: 'completed' } as const;
  assert.throws(() => transitionShipStation(ctx, 'label-recorded', {
    wallet, expected, operation: 'rate-recheck', result: { source: 'lookup', label },
  }), { status: 409 });
  const changed = context({ label });
  assert.throws(() => transitionShipStation(changed, 'review-requested', { expected, review: {} }), { status: 409 });
  assert.throws(() => transitionShipStation(changed, 'label-recorded', {
    wallet, expected, operation: 'observation', result: { source: 'lookup', label },
  }), { status: 409 });
  assert.throws(() => transitionShipStation(ctx, 'inactive-observed', {
    wallet, expected, observed: { ...label, shipmentId: 'other', status: 'voided' },
  }), { status: 409 });
  assert.throws(() => transitionShipStation(changed, 'void-rechecked', {
    expected: shipStationExpectation(changed.record.data, shipmentId),
  }), { status: 409 });
});

for (const [replacementNumber, action] of [['ORIGINAL', 'preserves'], ['UPDATED', 'cancels']] as const) {
  test(`after purchase recovery, a replacement using the ${replacementNumber} number ${action} frozen mail`, async t => {
    t.mock.method(console, 'error', () => {});
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId, rateQuotes: [{ shipmentId, rateId, totalAmount: expectedTotal }] },
    });
    const outbox = () => order.repository.notificationOutbox.get(order.key.path, 'shipped');
    const paid = {
      label_id: 'paid', shipment_id: shipmentId, status: 'completed', carrier_code: 'usps', tracking_number: 'ORIGINAL',
    };
    const replacement = { ...paid, label_id: 'replacement', tracking_number: replacementNumber };
    let charges = 0;
    let now = NOW_MS;
    let phase: 'purchase' | 'refresh' | 'replace' = 'purchase';
    const dependencies = d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: phase === 'replace' ? [replacement] : [] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') {
        return Response.json({ shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}] });
      }
      if (pathname === '/v2/labels/rates/rate-1') {
        charges++;
        order.beforeWrite = () => {
          order.beforeWrite = undefined;
          throw new Error('Lost the local purchase write');
        };
        return Response.json(paid);
      }
      if (pathname === '/v2/labels/paid') {
        if (phase === 'purchase') return Response.json({}, { status: 503 });
        if (phase === 'replace') return Response.json({ label_id: 'paid', shipment_id: shipmentId, status: 'voided' });
        return Response.json({ ...paid, tracking_number: 'UPDATED' });
      }
      assert.equal(pathname, '/v2/labels/replacement');
      assert.equal((await outbox())?.state, 'pending');
      assert.partialDeepStrictEqual(order.read().fulfillmentShippedLabel, { trackingUrl: tracking('ORIGINAL') });
      return Response.json(replacement);
    }, { nowMs: () => ++now, timeoutMs: 3_000 });
    const queue = notificationQueue({ sendBatch: async () => { throw new Error('Queue unavailable'); } });
    const env = { ...order.env, NOTIFICATION_EMAIL_QUEUE: queue };
    const invoke = async (path: ProfileWritePath, body: unknown, headers: Record<string, string> = {}) => {
      const req = request(path, body);
      req.headers.set('X-Mons-Order-Tracking', '2');
      for (const [name, value] of Object.entries(headers)) req.headers.set(name, value);
      return (await handleProfileWriteRequest(req, env, path, {}, dependencies)).response;
    };
    assert.equal((await invoke(purchase, LABEL_PURCHASE_BODY)).status, 409);
    assert.partialDeepStrictEqual(order.station().labelPurchase, {
      status: 'unknown', acceptedLabel: { labelId: 'paid', trackingNumber: 'ORIGINAL' },
    });

    const shipped = await invoke(status, { deliveryId, dropId, status: 'Shipped', trackingCode: tracking('ORIGINAL') },
      { 'X-Mons-Expected-Status': 'Preparing' });
    assert.equal(shipped.status, 200);
    const saved = await outbox();
    assert.equal(saved?.entries[0].trackingUrl, tracking('ORIGINAL'));

    phase = 'refresh';
    const recovered = await invoke(purchase, LABEL_PURCHASE_BODY);
    assert.equal(recovered.status, 200);
    assert.partialDeepStrictEqual(await recovered.json(), {
      alreadyPurchased: true, label: { labelId: 'paid', trackingNumber: 'UPDATED' },
      fulfillmentTrackingCode: tracking('ORIGINAL'),
    });
    assert.equal(order.station().labelPurchase, undefined);
    const carrier = await invoke(status, { deliveryId, dropId, status: 'Shipped' },
      { 'X-Mons-Expected-Status': 'Shipped', 'X-Mons-Tracking': 'carrier' });
    assert.partialDeepStrictEqual(await carrier.json(), { fulfillmentTrackingCode: tracking('UPDATED') });
    assert.deepEqual(await outbox(), saved);

    phase = 'replace';
    const result = await invoke(lookup, { deliveryId, dropId });
    assert.equal(result.status, 200);
    assert.partialDeepStrictEqual(await result.json(), {
      label: { labelId: 'replacement' }, fulfillmentTrackingCode: tracking(replacementNumber),
      fulfillmentTrackingVersion: (await order.repository.get(order.key))!.version,
    });
    assert.deepEqual(order.station().voidedLabelIds, ['paid']);
    assert.equal(order.read().fulfillmentShippedLabel, undefined);
    if (replacementNumber === 'ORIGINAL') assert.deepEqual(await outbox(), saved);
    else assert.equal((await outbox())?.state, 'cancelled');
    assert.equal(charges, 1);

    const sent: unknown[] = [];
    queue.sendBatch = async messages => {
      for (const { body } of messages) sent.push(body);
      return { metadata: { metrics: await queue.metrics() } };
    };
    await reconcilePendingShippedNotifications(env, new AbortController().signal, { nowMs: () => now + 600_000 });
    assert.deepEqual(sent, replacementNumber === 'ORIGINAL' ? [saved.entries[0].payload] : []);
  });
}
