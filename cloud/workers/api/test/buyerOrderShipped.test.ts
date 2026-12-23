import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUYER_ORDER_SHIPPED_EMAIL_QUEUED,
  createBuyerOrderShippedNotificationJob,
  decideBuyerOrderShippedNotification,
  isBuyerOrderShippedNotificationEligible,
} from '../src/buyerOrderShipped.ts';
import { ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE } from '../../../../shared/fulfillmentSources.ts';

const JOB_ID = '123e4567-e89b-42d3-a456-426614174000';
const DELIVERY_ID = 456;
const DROP_ID = 'little_swag_hoodies';
const TRACKING_URL = 'https://carrier.example/track?id=AB123';
const LABEL = {
  labelId: 'label-1', shipmentId: 'shipment-1', carrierCode: 'stamps_com', trackingNumber: 'TRACK1', status: 'completed',
};
const LABEL_URL = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK1';

function order(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deliveryId: DELIVERY_ID,
    addressSnapshot: { email: ' buyer@example.com ' },
    items: [{ kind: 'box', refId: 7 }],
    fulfillmentStatus: 'Shipped',
    fulfillmentTrackingCode: TRACKING_URL,
    ...overrides,
  };
}

test('planner creates the first shipped notification and exact Queue job', async () => {
  const after = order();
  const decision = decideBuyerOrderShippedNotification({
    before: order({ fulfillmentStatus: 'Preparing', fulfillmentTrackingCode: undefined }),
    after,
    deliveryDocId: DELIVERY_ID,
    dropId: DROP_ID,
    createJobId: () => JOB_ID,
  });
  assert.deepEqual(decision, {
    kind: 'send',
    deliveryId: DELIVERY_ID,
    idempotencyKey: `${DROP_ID}:${DELIVERY_ID}:order_shipped`,
    jobId: JOB_ID,
  });
  if (decision.kind !== 'send') return;

  const { payload: job, trackingUrl } = await createBuyerOrderShippedNotificationJob({
    deliveryId: decision.deliveryId,
    dropId: DROP_ID,
    idempotencyKey: decision.idempotencyKey,
    jobId: decision.jobId,
    order: after,
  });
  assert.equal(job.jobId, JOB_ID);
  assert.equal(job.kind, 'buyer_order_shipped');
  assert.equal(job.idempotencyKey, `${DROP_ID}:${DELIVERY_ID}:order_shipped`);
  assert.deepEqual(job.recipients, ['buyer@example.com']);
  assert.deepEqual(job.context, { dropId: DROP_ID, deliveryId: DELIVERY_ID });
  assert.equal(trackingUrl, TRACKING_URL);
  assert.equal(Object.hasOwn(job, 'trackingUrl'), false);
  assert.equal(job.subject, 'Order shipped - Little Swag Hoodies');
  assert.match(job.text, /Your order shipped\./);
  assert.match(job.text, new RegExp(`Tracking: ${TRACKING_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(job.html, /Track package/);
});

test('legacy shipment emails require their original tracking line even after staff change the link', async () => {
  const { payload: legacy } = await createBuyerOrderShippedNotificationJob({
    order: order({ fulfillmentTrackingCode: LABEL_URL }), deliveryId: DELIVERY_ID, dropId: DROP_ID,
    jobId: JOB_ID, idempotencyKey: `${DROP_ID}:${DELIVERY_ID}:order_shipped`,
  });
  const entry = { jobId: JOB_ID, payload: { ...legacy, text: `Your order shipped.\nTracking: ${LABEL_URL}\n` } };
  assert.equal(isBuyerOrderShippedNotificationEligible(order(), entry), true);
  const voided = order({ shipstation: { shipmentId: LABEL.shipmentId, label: { ...LABEL, status: 'voided' } } });
  assert.equal(isBuyerOrderShippedNotificationEligible(voided, entry), false);
  assert.equal(isBuyerOrderShippedNotificationEligible(order(), {
    jobId: JOB_ID, payload: { ...legacy, text: 'Your order shipped.' },
  }), false);
});

test('same-status edits leave pending delivery to the existing job', () => {
  const decision = decideBuyerOrderShippedNotification({
    before: order(), after: order(), deliveryDocId: DELIVERY_ID, dropId: DROP_ID,
    emailState: 'pending',
  });
  assert.deepEqual(decision, { kind: 'skip', clearPending: false, reason: 'already-pending' });
});

test('a conflicting label cannot supply tracking to a new or pending email', async () => {
  for (const patch of [{}, { status: 'voided' }, { status: 'error' }, { trackable: false }]) {
    const after = order({
      fulfillmentTrackingCode: `  ${LABEL_URL}  `,
      shipstation: { shipmentId: 'shipment-2', label: { ...LABEL, ...patch } },
    });
    const args = { before: {}, after, deliveryDocId: DELIVERY_ID, dropId: DROP_ID };
    assert.equal(isBuyerOrderShippedNotificationEligible(after), false);
    assert.equal(decideBuyerOrderShippedNotification(args).kind, 'skip');
    assert.deepEqual(decideBuyerOrderShippedNotification({ ...args, emailState: 'pending' }),
      { kind: 'skip', clearPending: true, reason: 'pending-no-longer-shipped' });
    await assert.rejects(createBuyerOrderShippedNotificationJob({
      order: after, deliveryId: DELIVERY_ID, dropId: DROP_ID, jobId: JOB_ID,
      idempotencyKey: `${DROP_ID}:${DELIVERY_ID}:order_shipped`,
    }), /requires a valid tracking URL/);
  }
});

test('a void blocks new mail but leaves a saved independent tracking link eligible', async () => {
  const job = { deliveryId: DELIVERY_ID, dropId: DROP_ID, jobId: JOB_ID, idempotencyKey: `${DROP_ID}:${DELIVERY_ID}:order_shipped` };
  const snapshot = await createBuyerOrderShippedNotificationJob({ ...job, order: order() });
  const after = order({
    fulfillmentTrackingCode: LABEL_URL,
    shipstation: { shipmentId: LABEL.shipmentId, label: { ...LABEL, status: 'voided' } },
  });
  assert.equal(decideBuyerOrderShippedNotification({ ...job, after, before: {}, deliveryDocId: DELIVERY_ID }).kind, 'skip');
  assert.equal(isBuyerOrderShippedNotificationEligible(after), false);
  await assert.rejects(createBuyerOrderShippedNotificationJob({ ...job, order: after }), /requires a valid tracking URL/);
  assert.equal(isBuyerOrderShippedNotificationEligible(after, { jobId: JOB_ID, ...snapshot }), true);
});

test('shipment emails retain matching, legacy and independent manual tracking links', async () => {
  for (const [shipmentId, tracking] of [
    [LABEL.shipmentId, LABEL_URL], [undefined, LABEL_URL], ['shipment-2', TRACKING_URL],
  ] as const) {
    const after = order({ fulfillmentTrackingCode: tracking, shipstation: { shipmentId, label: LABEL } });
    assert.equal(isBuyerOrderShippedNotificationEligible(after), true);
    const snapshot = await createBuyerOrderShippedNotificationJob({
      order: after, deliveryId: DELIVERY_ID, dropId: DROP_ID, jobId: JOB_ID,
      idempotencyKey: `${DROP_ID}:${DELIVERY_ID}:order_shipped`,
    });
    assert.equal(snapshot.trackingUrl, tracking);
    assert.ok(snapshot.payload.text.includes(`Tracking: ${tracking}`));
    assert.equal(isBuyerOrderShippedNotificationEligible(after, { jobId: JOB_ID, ...snapshot }), true);
  }
});

test('planner skips non-qualifying and already queued orders', () => {
  const shipped = order();
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before: shipped,
      after: shipped,
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
    }),
    { kind: 'skip', clearPending: false, reason: 'not-first-shipped-with-tracking' },
  );
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before: order({ fulfillmentStatus: 'Preparing' }),
      after: shipped,
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
      emailState: BUYER_ORDER_SHIPPED_EMAIL_QUEUED,
    }),
    { kind: 'skip', clearPending: false, reason: 'already-queued' },
  );
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before: shipped,
      after: order({ fulfillmentTrackingCode: 'http://carrier.example/track' }),
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
      emailState: 'pending',
    }),
    { kind: 'skip', clearPending: true, reason: 'pending-no-longer-shipped' },
  );
});

test('planner skips ignored sources, invalid recipients, and delivery ID mismatches', () => {
  const before = order({ fulfillmentStatus: 'Preparing', fulfillmentTrackingCode: undefined });
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before,
      after: order({ source: ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE }),
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
    }),
    { kind: 'skip', clearPending: false, reason: 'ignored-source' },
  );
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before,
      after: order({ addressSnapshot: { email: 'not-an-email' } }),
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
    }),
    { kind: 'skip', clearPending: false, reason: 'missing-or-invalid-recipient' },
  );
  assert.deepEqual(
    decideBuyerOrderShippedNotification({
      before,
      after: order({ deliveryId: DELIVERY_ID + 1 }),
      deliveryDocId: DELIVERY_ID,
      dropId: DROP_ID,
    }),
    { kind: 'skip', clearPending: false, reason: 'invalid-delivery-id' },
  );
});

test('adding a link to an already shipped order does not start a notification', () => {
  const decision = decideBuyerOrderShippedNotification({
    before: order({ fulfillmentTrackingCode: undefined }),
    after: order(),
    deliveryDocId: DELIVERY_ID,
    dropId: DROP_ID,
  });
  assert.equal(decision.kind, 'skip');
});
