import assert from 'node:assert/strict';
import test from 'node:test';
import { D1CommerceRepository, commerceFieldValue, commerceKeys } from '../src/commerceRepository.ts';
import { setDeliveryOrderFulfillment } from '../src/deliveryOrderCommerce.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import {
  FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH, LABEL_VOID_BODY,
  OWNER, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';
import { shipStationExpectation } from '../src/shipstation/state.ts';
import { persistFulfillmentShipStationLabel, recordInactiveLabel } from '../src/shipstation/labelStore.ts';
import { persistFulfillmentShipStationShipment, retireObsoleteShipStationLabel } from '../src/shipstation/shipmentStore.ts';
import { createBuyerOrderShippedNotificationJob } from '../src/buyerOrderShipped.ts';
import { publishBuyerOrderShippedNotification, publishBuyerOrderShippedNotificationDetailed, reconcilePendingShippedNotifications } from '../src/buyerOrderShippedOutbox.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import type { NotificationEmailJobV1 } from '../../../../shared/notificationEmailJob.ts';
import { claimNotificationOutbox, markClaimedNotificationQueued, persistClaimedNotificationJobs } from '../src/notificationOutboxStore.ts';
import type { ReconciliationResult } from '../src/reconciliationResult.ts';

const DROP_ID = 'card_nft_2';
const NOW_MS = 1_800_000_000_000;
const JOB_ID = '123e4567-e89b-42d3-a456-426614174000';
const NEXT_JOB_ID = '123e4567-e89b-42d3-a456-426614174001';
const TRACKING_URL = 'https://carrier.example/track?id=AB123';
const key = commerceKeys.deliveryOrder(DROP_ID, '7');

function reconciliationResult(attempted: number, changes: Partial<ReconciliationResult> = {}): ReconciliationResult {
  return {
    attempted, completed: attempted, deferred: 0, skipped: 0, failed: 0,
    inspected: attempted, pages: 1, stopReason: 'drained', hasMore: false, oldestDueAgeMs: null,
    ...changes,
  };
}

function fixture(context: { after: (run: () => void) => void }) {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocument(harness, { key, data: {
    deliveryId: 7, status: 'ready_to_ship', fulfillmentStatus: 'Preparing',
    addressSnapshot: { email: 'buyer@example.com' }, futureField: { preserved: true },
  } });
  const update = (args: { status?: 'Preparing' | 'Shipped'; jobId?: string; trackingCode?: string; nowMs?: number } = {}) =>
    setDeliveryOrderFulfillment({
      common: { repository, nowMs: args.nowMs ?? NOW_MS },
      createNotificationJobId: () => args.jobId ?? JOB_ID, deliveryId: 7, dropId: DROP_ID,
      status: args.status ?? 'Shipped', trackingCode: args.trackingCode ?? TRACKING_URL,
      wallet: 'staff',
    });
  return { harness, repository, update };
}

function queue(send: (jobs: NotificationEmailJobV1[]) => Promise<void>) {
  return { sendBatch: async (messages: { body: NotificationEmailJobV1 }[]) => {
    await send(messages.map((message) => message.body));
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  } } as Pick<Queue<NotificationEmailJobV1>, 'sendBatch'>;
}

async function reconciliationFixture(context: { after: (run: () => void) => void }, ids: number[]) {
  const state = fixture(context);
  await state.repository.run(NOW_MS, async (unit) => {
    for (const id of ids) {
      const orderKey = commerceKeys.deliveryOrder(DROP_ID, String(id));
      await unit.create(orderKey, {
        deliveryId: id, status: 'ready_to_ship', fulfillmentStatus: 'Shipped',
        fulfillmentTrackingCode: TRACKING_URL, addressSnapshot: { email: 'buyer@example.com' },
      });
      await unit.enqueueNotificationOutbox({
        parentPath: orderKey.path, family: 'shipped', dropId: DROP_ID,
        generation: crypto.randomUUID(), outcome: null, retryUntilMs: NOW_MS + 6 * 60 * 60_000,
        entries: [{ kind: 'buyer_order_shipped', jobId: crypto.randomUUID(),
          idempotencyKey: `${DROP_ID}:${id}:order_shipped`, state: 'pending' }],
      });
    }
  });
  return {
    ...state,
    run: (send: (jobs: NotificationEmailJobV1[]) => Promise<void>, signal = new AbortController().signal) =>
      reconcilePendingShippedNotifications({
        COMMERCE_DB: state.harness.db, NOTIFICATION_EMAIL_QUEUE: queue(send) as Queue<NotificationEmailJobV1>,
      }, signal, { nowMs: () => NOW_MS }),
    load: (id: number) => state.repository.notificationOutbox.get(commerceKeys.deliveryOrder(DROP_ID, String(id)).path, 'shipped'),
  };
}

test('shipment transition stores an atomic outbox intent and repeated saves preserve its identity', async (context) => {
  const { repository, update } = fixture(context);
  const first = await update();
  assert.equal(first.response.buyerOrderShippedEmailState, 'pending');
  const group = await repository.notificationOutbox.get(key.path, 'shipped');
  assert.equal(group?.entries[0].idempotencyKey, 'card_nft_2:7:order_shipped');
  await update({ jobId: NEXT_JOB_ID });
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.generation, group?.generation);
  const order = await repository.get(key);
  assert.equal(order?.data.fulfillmentStatus, 'Shipped');
  assert.deepEqual(order?.data.futureField, { preserved: true });
  assert.equal(Object.hasOwn(order!.data, 'buyerOrderShippedEmailState'), false);
});

test('a failed email decision discards the staged status and tracking snapshot', async t => {
  const { repository } = fixture(t);
  const before = await repository.get(key);
  const orderTracking = {};
  await assert.rejects(setDeliveryOrderFulfillment({
    common: { repository, nowMs: NOW_MS, orderTracking },
    createNotificationJobId: () => 'invalid', deliveryId: 7, dropId: DROP_ID,
    status: 'Shipped', trackingCode: TRACKING_URL, wallet: 'staff',
  }), /Invalid buyer order shipped notification job ID/);
  assert.deepEqual(await repository.get(key), before);
  assert.deepEqual(orderTracking, {});
  assert.equal(await repository.notificationOutbox.get(key.path, 'shipped'), null);
});

test('status edits return the committed order as staff clear tracking and then the status', async t => {
  const label = { labelId: 'label', shipmentId: 'shipment', status: 'completed', carrierCode: 'usps', trackingNumber: 'TRACK1' };
  const { repository } = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: label.shipmentId, label },
  });
  const edit = async (nowMs: number, status: 'Shipped' | null, trackingCode?: string) => {
    const result = await setDeliveryOrderFulfillment({
      common: { repository, nowMs }, createNotificationJobId: () => JOB_ID, deliveryId: 7, dropId: DROP_ID,
      status, trackingCode, wallet: 'staff',
    });
    const stored = await repository.get(key);
    assert.equal(result.order.fulfillmentUpdatedAt, nowMs);
    assert.deepEqual(result.order, stored?.data);
    assert.equal(result.version, stored?.version);
    return result;
  };

  const shipped = await edit(NOW_MS, 'Shipped', TRACKING_URL);
  assert.equal(shipped.decision.kind, 'send');
  assert.deepEqual(shipped.order.fulfillmentTrackingOwnership, {
    mode: 'manual', code: TRACKING_URL, status: 'Shipped', numberedLabelId: label.labelId,
  });
  const cleared = await edit(NOW_MS + 1, 'Shipped', '');
  assert.deepEqual(cleared.decision, { kind: 'skip', clearPending: true, reason: 'pending-no-longer-shipped' });
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
  assert.equal(Object.hasOwn(cleared.order, 'fulfillmentTrackingCode'), false);
  assert.deepEqual(cleared.order.fulfillmentTrackingOwnership, {
    mode: 'cleared', code: null, status: 'Shipped', numberedLabelId: label.labelId,
  });
  const unset = await edit(NOW_MS + 2, null);
  assert.equal(unset.decision.kind, 'skip');
  assert.equal(Object.hasOwn(unset.order, 'fulfillmentStatus'), false);
  assert.deepEqual(unset.order.fulfillmentTrackingOwnership, {
    mode: 'automatic', code: null, status: null, numberedLabelId: label.labelId,
  });
});

test('shipment publication updates only the outbox and completed jobs are not sent twice', async (context) => {
  const { repository, update } = fixture(context);
  await update();
  const before = await repository.get(key);
  const jobs: NotificationEmailJobV1[] = [];
  const args = { repository, parentPath: key.path, signal: new AbortController().signal,
    nowMs: () => NOW_MS, queue: queue(async (batch) => { jobs.push(...batch); }) };
  const outboxReads = context.mock.method(repository.notificationOutbox, 'get');
  assert.equal(await publishBuyerOrderShippedNotification(args), true);
  assert.equal(outboxReads.mock.callCount(), 1);
  assert.equal(await publishBuyerOrderShippedNotification(args), true);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].text, /Tracking: https:\/\/carrier.example/);
  assert.deepEqual(await repository.get(key), before);
  const group = await repository.notificationOutbox.get(key.path, 'shipped');
  assert.equal(group?.state, 'queued');
  assert.equal(group?.entries[0].payload, undefined);
  assert.equal((await update()).response.buyerOrderShippedEmailState, 'queued');
});

test('shipment publication cancels a pending email if the stored delivery ID no longer matches', async context => {
  const { repository, update } = fixture(context);
  await update();
  await repository.run(NOW_MS, unit => unit.update(key, { deliveryId: '999' }));
  assert.equal(await publishBuyerOrderShippedNotification({
    repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
    queue: queue(async () => assert.fail('a mismatched order must not publish')),
  }), false);
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
});

function emailForAnotherDelivery(idempotencyKey: string) {
  return createBuyerOrderShippedNotificationJob({
    order: { deliveryId: 8, fulfillmentTrackingCode: TRACKING_URL, addressSnapshot: { email: 'other@example.com' } },
    deliveryId: 8, dropId: DROP_ID, jobId: JOB_ID, idempotencyKey,
  });
}

for (const mismatch of ['idempotency key', 'saved email']) {
  test(`shipment publication fails a mismatched ${mismatch} without sending`, async context => {
    const { repository } = fixture(context);
    const idempotencyKey = `${DROP_ID}:${mismatch === 'idempotency key' ? 8 : 7}:order_shipped`;
    const saved = mismatch === 'saved email' ? await emailForAnotherDelivery(idempotencyKey) : {};
    await repository.run(NOW_MS, async unit => {
      await unit.update(key, { fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: TRACKING_URL });
      await unit.enqueueNotificationOutbox({
        parentPath: key.path, family: 'shipped', dropId: DROP_ID, generation: JOB_ID,
        retryUntilMs: NOW_MS + 6 * 60 * 60_000,
        entries: [{ kind: 'buyer_order_shipped', jobId: JOB_ID, idempotencyKey, state: 'pending', ...saved }],
      });
    });
    const result = await publishBuyerOrderShippedNotificationDetailed({
      repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
      queue: queue(async () => assert.fail('a mismatched shipment must not publish')),
    });
    assert.deepEqual(result, { outcome: 'failed', published: false, errorCode: 'invalid-notification-data' });
    const failed = await repository.notificationOutbox.get(key.path, 'shipped');
    assert.equal(failed?.state, 'failed');
    assert.equal(failed.lastErrorCode, 'invalid-notification-data');
    assert.equal(failed.nextAttemptAtMs, null);
    assert.equal(failed.claimId, null);
    assert.equal(failed.entries[0].state, 'failed');
    assert.equal(failed.entries[0].errorCode, 'invalid-notification-data');
    assert.equal(failed.entries[0].payload, undefined);
    assert.equal(failed.entries[0].trackingUrl, undefined);
  });
}

test('shipment publication checks a concurrently saved email and defers a stale failure', async context => {
  const { repository, update } = fixture(context);
  await update();
  const outbox = repository.notificationOutbox;
  const save = outbox.compareAndSet.bind(outbox);
  context.mock.method(outbox, 'compareAndSet', async (args: Parameters<typeof save>[0]) => {
    const entry = args.expected.entries[0];
    if (args.changes.claimId && !entry.payload) {
      const saved = await emailForAnotherDelivery(entry.idempotencyKey);
      assert.ok(await save({ ...args, changes: { entries: [{ ...entry, ...saved }] } }));
    } else if (args.changes.state === 'failed') {
      await update({ trackingCode: 'https://carrier.example/updated' });
    }
    return save(args);
  });
  const result = await publishBuyerOrderShippedNotificationDetailed({
    repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
    queue: queue(async () => assert.fail('a concurrently saved mismatched shipment must not publish')),
  });
  assert.deepEqual(result, { outcome: 'deferred', published: false });
  assert.partialDeepStrictEqual(await outbox.get(key.path, 'shipped'), {
    state: 'pending', claimId: null, nextAttemptAtMs: NOW_MS, attemptCount: 0, lastErrorCode: null,
  });
});

test('a lost shipment cancellation claim reports deferred without another read or an enqueue', async (context) => {
  const { repository, update } = fixture(context);
  await update();
  await repository.run(NOW_MS, (unit) => unit.update(key, { fulfillmentStatus: 'Preparing' }));
  context.mock.method(repository.notificationOutbox, 'compareAndSet', async () => null);
  const reads = context.mock.method(repository.notificationOutbox, 'get');
  const result = await publishBuyerOrderShippedNotificationDetailed({
    repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
    queue: queue(async () => assert.fail('a lost cancellation must not publish')),
  });
  assert.deepEqual(result, { outcome: 'deferred', published: false });
  assert.equal(reads.mock.callCount(), 1);
});

for (const afterSnapshot of [false, true]) {
  test(`shipment cancellation after ${afterSnapshot ? 'snapshot' : 'claim'} reuses the latest record for cleanup`, async (context) => {
    const { repository, update } = fixture(context);
    await update();
    const controller = new AbortController();
    const original = repository.notificationOutbox.compareAndSet.bind(repository.notificationOutbox);
    let cancelled = false;
    context.mock.method(repository.notificationOutbox, 'compareAndSet', async (args: Parameters<typeof original>[0]) => {
      const result = await original(args);
      if (!cancelled && result?.claimId && (!afterSnapshot || result.entries.some((entry) => entry.payload))) {
        cancelled = true;
        controller.abort(new Error('cancelled'));
      }
      return result;
    });
    const outboxReads = context.mock.method(repository.notificationOutbox, 'get');
    const jobs: NotificationEmailJobV1[] = [];
    await assert.rejects(publishBuyerOrderShippedNotification({
      repository, parentPath: key.path, signal: controller.signal, nowMs: () => NOW_MS,
      queue: queue(async (batch) => { jobs.push(...batch); }),
    }), /cancelled/);
    assert.equal(outboxReads.mock.callCount(), 1);
    const record = await repository.notificationOutbox.get(key.path, 'shipped');
    assert.ok(record);
    assert.equal(record.attemptCount, 0);
    assert.equal(record.claimId, null);
    assert.equal(record.nextAttemptAtMs, NOW_MS);
    assert.equal(record.entries.some((entry) => entry.payload), afterSnapshot);
    assert.equal(jobs.length, 0);
  });
}

test('scheduled shipment recovery reuses the exact saved email after an uncertain queue send', async (context) => {
  const { harness, repository, update } = fixture(context);
  await update();
  const jobs: NotificationEmailJobV1[] = [];
  await assert.rejects(publishBuyerOrderShippedNotification({
    repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
    queue: queue(async (batch) => { jobs.push(...batch); throw new Error('uncertain queue result'); }),
  }));
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.entries[0].trackingUrl, TRACKING_URL);
  await update({ trackingCode: 'https://carrier.example/updated' });
  const retried = await reconcilePendingShippedNotifications({
    COMMERCE_DB: harness.db,
    NOTIFICATION_EMAIL_QUEUE: queue(async (batch) => { jobs.push(...batch); }) as Queue,
  }, new AbortController().signal, { nowMs: () => NOW_MS + 10 * 60_000 });
  assert.deepEqual(retried, reconciliationResult(1));
  assert.deepEqual(jobs[1], jobs[0]);
});

for (const frozen of [false, true]) {
  test(`shipment recovery cancels a conflicting ${frozen ? 'saved' : 'current'} tracking link`, async context => {
    const { harness, repository, update } = fixture(context);
    const trackingCode = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK1';
    await update({ trackingCode });
    if (frozen) {
      await assert.rejects(publishBuyerOrderShippedNotification({
        repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
        queue: queue(async () => { throw new Error('uncertain queue result'); }),
      }), /uncertain queue result/);
      const saved = await repository.notificationOutbox.get(key.path, 'shipped');
      assert.ok(saved?.entries[0].payload?.text.includes(trackingCode));
      await update({ trackingCode: TRACKING_URL });
    }
    await repository.run(NOW_MS, unit => unit.update(key, {
      shipstation: {
        shipmentId: 'shipment-2',
        label: { shipmentId: 'shipment-1', labelId: 'label-1', status: 'completed', carrierCode: 'stamps_com', trackingNumber: 'TRACK1' },
      },
    }));
    const result = await reconcilePendingShippedNotifications({
      COMMERCE_DB: harness.db,
      NOTIFICATION_EMAIL_QUEUE: queue(async () => assert.fail('conflicting link must not be sent')) as Queue,
    }, new AbortController().signal, { nowMs: () => NOW_MS + 10 * 60_000 });
    assert.deepEqual(result, reconciliationResult(1, { completed: 0, skipped: 1 }));
    const record = await repository.notificationOutbox.get(key.path, 'shipped');
    assert.equal(record?.state, 'cancelled');
    assert.equal(record?.entries[0].payload, undefined);
  });
}

for (const mode of ['existing shipment', 'new shipment', 'replacement label', 'manual link', 'queued email']) {
  test(`retiring a conflicting label cancels only its saved pending email (${mode})`, async context => {
    const { harness, repository, update } = fixture(context);
    const trackingCode = mode === 'manual link' ? 'https://tracking.example/manual'
      : 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK1';
    await update({ trackingCode });
    const signal = new AbortController().signal;
    const publication = publishBuyerOrderShippedNotification({
      repository, parentPath: key.path, signal, nowMs: () => NOW_MS,
      queue: queue(async () => {
        if (mode !== 'queued email') throw new Error('uncertain queue result');
      }),
    });
    if (mode === 'queued email') await publication;
    else await assert.rejects(publication, /uncertain queue result/);
    const outbox = () => repository.notificationOutbox.get(key.path, 'shipped');
    const saved = await outbox();
    assert.equal(saved?.state, mode === 'queued email' ? 'queued' : 'pending');
    if (mode !== 'queued email') assert.ok(saved.entries[0].payload?.text.includes(trackingCode));
    await update({ trackingCode: TRACKING_URL });
    const label = { shipmentId: 'previous', labelId: 'old', status: 'voided', carrierCode: 'stamps_com', trackingNumber: 'TRACK1' } as const;
    const shipmentId = 'current';
    const claim = { claimId: 'claim', claimedBy: 'staff' };
    await repository.run(NOW_MS, unit => unit.update(key, {
      shipstation: { label, ...(mode === 'new shipment' ? claim : { shipmentId }) },
    }));
    const args = { common: { repository, nowMs: NOW_MS, signal }, dropId: DROP_ID, deliveryId: 7, wallet: 'staff', shipmentId };
    if (mode === 'new shipment') {
      await persistFulfillmentShipStationShipment({ ...args, claimId: claim.claimId, externalShipmentId: 'external', packageCount: 1 });
    } else if (mode === 'replacement label') {
      const expected = shipStationExpectation((await repository.get(key))!.data, shipmentId);
      await persistFulfillmentShipStationLabel({ ...args, expected, operation: 'observation', result: { source: 'lookup', label: { labelId: 'new', shipmentId, status: 'completed' } } });
    } else {
      await retireObsoleteShipStationLabel({ ...args, expectedLabel: label });
    }
    assert.equal((await repository.get(key))?.data.fulfillmentTrackingCode, TRACKING_URL);
    if (mode === 'manual link' || mode === 'queued email') {
      assert.deepEqual(await outbox(), saved);
    } else {
      const cancelled = await outbox();
      assert.equal(cancelled?.state, 'cancelled');
      assert.equal(cancelled.entries[0].payload, undefined);
    }
    const jobs: NotificationEmailJobV1[] = [];
    await reconcilePendingShippedNotifications({
      COMMERCE_DB: harness.db,
      NOTIFICATION_EMAIL_QUEUE: queue(async batch => { jobs.push(...batch); }) as Queue,
    }, signal, { nowMs: () => NOW_MS + 10 * 60_000 });
    assert.deepEqual(jobs, mode === 'manual link' ? [saved.entries[0].payload] : []);
  });
}

test('correcting a label shipment preserves tracking cleared by staff during the provider lookup', async t => {
  const label = { labelId: 'same', shipmentId: 'previous', status: 'processing', carrierCode: 'usps', trackingNumber: 'OLD' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: 'current', label },
  });
  const update = (trackingCode: string) => setDeliveryOrderFulfillment({
    common: { repository: order.repository, nowMs: NOW_MS }, createNotificationJobId: () => JOB_ID,
    deliveryId: 7, dropId: DROP_ID, status: 'Shipped', trackingCode, wallet: 'staff',
  });
  assert.equal((await update(TRACKING_URL)).response.buyerOrderShippedEmailState, 'pending');
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const req = request(path, { dropId: DROP_ID, deliveryId: 7 });
  req.headers.set('X-Mons-Order-Tracking', '2');
  const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels/same');
    await update('');
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    return Response.json({
      label_id: label.labelId, shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW',
    });
  }, { nowMs: () => NOW_MS }));
  assert.equal(response.status, 200);
  const corrected = { labelId: label.labelId, shipmentId: 'current', status: 'completed', trackingNumber: 'NEW' };
  assert.partialDeepStrictEqual(await response.json(), { label: corrected, fulfillmentTrackingCode: null });
  assert.partialDeepStrictEqual(order.station().label, corrected);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((await order.repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
});

function shipmentEmail(order: ReturnType<typeof orderFixture>) {
  const { repository } = order;
  const signal = new AbortController().signal;
  const update = (trackingCode: string) => setDeliveryOrderFulfillment({
    common: { repository, nowMs: NOW_MS }, createNotificationJobId: () => JOB_ID,
    deliveryId: 7, dropId: DROP_ID, status: 'Shipped', trackingCode, wallet: 'staff',
  });
  const outbox = () => repository.notificationOutbox.get(key.path, 'shipped');
  const freeze = async (url: string) => {
    await update(url);
    await assert.rejects(publishBuyerOrderShippedNotification({
      repository, parentPath: key.path, signal, nowMs: () => NOW_MS,
      queue: queue(async () => { throw new Error('uncertain queue result'); }),
    }), /uncertain queue result/);
    const saved = await outbox();
    assert.equal(saved?.state, 'pending');
    assert.ok(saved.entries[0].payload?.text.includes(url));
    return saved;
  };
  const retry = async () => {
    const jobs: NotificationEmailJobV1[] = [];
    await reconcilePendingShippedNotifications({
      COMMERCE_DB: order.env.COMMERCE_DB, NOTIFICATION_EMAIL_QUEUE: queue(async batch => { jobs.push(...batch); }) as Queue,
    }, signal, { nowMs: () => NOW_MS + 10 * 60_000 });
    return jobs;
  };
  return { update, outbox, freeze, retry };
}

test('a shipment snapshot keeps the original link until its retry window expires', async t => {
  const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
  const { freeze, outbox } = shipmentEmail(order);
  const claim = await freeze(TRACKING_URL);
  const { payload } = claim.entries[0];
  assert.ok(payload);
  for (const trackingUrl of [undefined, 'https://carrier.example/replacement']) {
    await assert.rejects(persistClaimedNotificationJobs({
      repository: order.repository, claim, jobs: [payload], trackingUrl, nowMs: () => NOW_MS,
    }), /notification_publication_payload_changed/);
  }
  assert.deepEqual(await outbox(), claim);
  const result = await claimNotificationOutbox({
    repository: order.repository, family: 'shipped', parentPath: key.path, nowMs: () => claim.retryUntilMs,
  });
  assert.equal(result.outcome, 'failed');
  const final = await outbox();
  assert.equal(final?.state, 'failed');
  assert.equal(final.entries[0].trackingUrl, undefined);
  assert.equal(final.entries[0].payload, undefined);
});

for (const mode of ['rewritten email', 'voided link', 'legacy job']) {
  test(`shipment retry respects the original tracking link (${mode})`, async t => {
    const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
    const { update, outbox, retry } = shipmentEmail(order);
    const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
    await update(url);
    const pending = await outbox();
    assert.ok(pending);
    const entry = pending.entries[0];
    const snapshot = await createBuyerOrderShippedNotificationJob({
      ...entry, order: order.read(), deliveryId: 7, dropId: DROP_ID,
    });
    const voided = mode === 'voided link';
    const text = mode === 'rewritten email' ? `Track your order: ${url}` : `Tracking: ${voided ? TRACKING_URL : url}`;
    const payload = { ...snapshot.payload, text };
    const saved = mode === 'legacy job' ? { ...entry, payload } : { ...entry, ...snapshot, payload };
    assert.ok(await order.repository.notificationOutbox.compareAndSet({
      expected: pending, changes: { entries: [saved] }, nowMs: NOW_MS,
    }));
    await update(TRACKING_URL);
    if (voided) {
      await order.patch({ shipstation: {
        shipmentId: 'shipment',
        label: { shipmentId: 'shipment', labelId: 'label', status: 'voided', carrierCode: 'usps', trackingNumber: 'OLD' },
      } });
    }
    assert.deepEqual(await retry(), voided ? [] : [payload]);
    const final = await outbox();
    assert.equal(final?.state, voided ? 'cancelled' : 'queued');
    assert.equal(final.entries[0].payload, undefined);
    assert.equal(final.entries[0].trackingUrl, undefined);
  });
}

test('a failed confirmation keeps the version retryable and a rejected adoption retains only verified tracking', async t => {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const purchase = { status: 'unknown', requestId: 'unresolved' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: 'current', labelPurchase: purchase },
  });
  const { update, outbox, retry } = shipmentEmail(order);
  const version = async () => (await order.repository.get(key))!.version;
  const confirm = async (fetch: typeof globalThis.fetch) => {
    const req = request(path, { deliveryId: 7, dropId: DROP_ID, confirmLabel: {
      labelId: 'paid', shipmentId: 'current', orderVersion: await version(),
    } });
    req.headers.set('X-Mons-Order-Tracking', '2');
    return (await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(fetch))).response.status;
  };
  const before = await version();
  assert.equal(await confirm(async () => Response.json({}, { status: 503 })), 502);
  assert.equal(await version(), before);
  const label = { label_id: 'paid', shipment_id: 'current' };
  assert.equal(await confirm(async () => {
    await update('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    return Response.json({ ...label, status: 'completed', tracking_number: 'OLD', carrier_code: 'usps' });
  }), 409);
  assert.deepEqual(order.station(), { shipmentId: 'current', labelPurchase: purchase });
  assert.equal((await outbox())?.state, 'pending');
  assert.equal(await confirm(async () => Response.json({ ...label, status: 'voided' })), 409);
  assert.deepEqual(order.station().voidedLabelIds, ['paid']);
  assert.equal((await outbox())?.state, 'cancelled');
  assert.deepEqual(await retry(), []);
});

test('renewing an interrupted job review keeps the original retired link through replacement', async t => {
  const label = { labelId: 'old', shipmentId: 'current', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current', label },
  });
  const { update, outbox, retry } = shipmentEmail(order);
  await update('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
  await recordInactiveLabel({
    common: { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal },
    deliveryId: 7, dropId: DROP_ID, wallet: OWNER, emailReview: {},
  }, shipStationExpectation(order.read(), 'current'), { ...label, status: 'voided' });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((await outbox())?.state, 'pending');
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const replacement = { label_id: 'new', shipment_id: 'current', status: 'completed', tracking_number: 'NEW', carrier_code: 'usps' };
  const { response } = await handleProfileWriteRequest(request(path, { deliveryId: 7, dropId: DROP_ID }),
    order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/old') return Response.json({ label_id: 'old', shipment_id: 'current', status: 'voided' });
      return Response.json(pathname === '/v2/labels' ? { labels: [replacement] } : replacement);
    }, { nowMs: () => NOW_MS + 130_000 }));
  assert.equal(response.status, 200);
  assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
  assert.equal((await outbox())?.state, 'cancelled');
  assert.deepEqual(await retry(), []);
});

test('a change of service without a fresh number clears automatic tracking but preserves manual tracking', async t => {
  const label = { labelId: 'same', shipmentId: 'current', status: 'completed', carrierCode: 'usps',
    serviceCode: 'usps_priority_mail', trackingNumber: 'OLD' };
  for (const manual of [false, true]) {
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current', label },
    });
    const { update, outbox, retry } = shipmentEmail(order);
    await update(manual ? TRACKING_URL : 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async () => Response.json({
        label_id: label.labelId, shipment_id: label.shipmentId, status: 'completed', carrier_code: 'usps', service_code: 'gp_plus',
      })));
    assert.equal(response.status, 200);
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(orders[0].fulfillmentTrackingCode, manual ? TRACKING_URL : undefined);
    assert.equal((await outbox())?.state, manual ? 'pending' : 'cancelled');
    const jobs = await retry();
    assert.equal(jobs.length, manual ? 1 : 0);
    if (manual) assert.ok(jobs[0].text.includes(TRACKING_URL));
  }
});

test('an active shipment correction cancels only the saved email for the old carrier link', async t => {
  const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
  for (const [number, nextNumber, nextCarrier, obsolete] of [
    ['OLD', 'NEW', 'usps', true],
    ['NEW', 'NEW', 'usps', false],
    ['OLD', 'OLD', 'dhl_express', true],
  ] as const) {
    const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
    const { freeze, update, outbox } = shipmentEmail(order);
    const saved = await freeze(url(number));
    const label = {
      labelId: 'same', shipmentId: 'previous', status: 'processing', trackingNumber: 'OLD',
      ...(nextCarrier === 'dhl_express' ? { carrierCode: 'usps' } : {}),
    };
    await order.patch({ shipstation: { shipmentId: 'current', label } });
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async () => {
        await update(TRACKING_URL);
        return Response.json({
          label_id: label.labelId, shipment_id: 'current', status: 'completed', carrier_code: nextCarrier, tracking_number: nextNumber,
        });
      }, { nowMs: () => NOW_MS }));
    assert.equal(response.status, 200);
    assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
    if (obsolete) assert.equal((await outbox())?.state, 'cancelled');
    else assert.deepEqual(await outbox(), saved);
  }
});

test('shipment correction keeps verified manual tracking and its pending email when the number is unchanged', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=SAME';
  for (const carrierCode of [undefined, 'usps']) {
    const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
    const { freeze, outbox, retry } = shipmentEmail(order);
    const saved = await freeze(url);
    const label = {
      labelId: 'same', shipmentId: 'previous', status: 'processing', trackingNumber: 'SAME',
      ...(carrierCode ? { carrierCode } : {}),
    };
    await order.patch({ shipstation: { shipmentId: 'current', label } });
    for (const number of ['SAME', 'NEXT']) {
      const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
      const req = request(path, { dropId: DROP_ID, deliveryId: 7 });
      req.headers.set('X-Mons-Order-Tracking', '2');
      const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async () =>
        Response.json({ label_id: 'same', shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: number }),
      ));
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), {
        label: { shipmentId: 'current', trackingNumber: number },
        fulfillmentTrackingCode: url, fulfillmentTrackingVersion: (await order.repository.get(key))!.version,
      });
      assert.deepEqual(order.read().fulfillmentTrackingOwnership, { mode: 'manual', code: url, status: 'Shipped', numberedLabelId: 'same' });
      assert.deepEqual(await outbox(), saved);
    }
    assert.deepEqual(await retry(), [saved.entries[0].payload]);
  }
});

for (const mode of ['approved void', 'previously stored void', 'replacement after stored void', 'independent link']) {
  test(`shipment recovery after a manual edit checks saved tracking against a void (${mode})`, async t => {
    const label = { shipmentId: 'shipment-1', labelId: 'label-1', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId: label.shipmentId, label },
    });
    const { freeze, update, outbox, retry } = shipmentEmail(order);
    const independent = mode === 'independent link';
    const saved = await freeze(independent ? 'https://tracking.example/manual' : 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    await update(TRACKING_URL);
    if (mode === 'previously stored void' || mode === 'replacement after stored void') {
      await order.patch({ 'shipstation.label.status': 'voided' });
      if (mode === 'replacement after stored void') {
        await persistFulfillmentShipStationLabel({
          common: { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal },
          deliveryId: 7, dropId: DROP_ID, wallet: 'staff', operation: 'observation',
          expected: shipStationExpectation(order.read(), label.shipmentId),
          result: { source: 'lookup', label: { ...label, status: 'completed', labelId: 'replacement', trackingNumber: 'NEW' } },
        });
      }
    } else {
      const path = FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH;
      const req = request(path, LABEL_VOID_BODY);
      req.headers.set('X-Mons-Order-Tracking', '2');
      const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async () =>
        Response.json({ approved: true })));
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), {
        label: { status: 'voided' }, fulfillmentTrackingCode: TRACKING_URL,
        fulfillmentTrackingVersion: (await order.repository.get(key))!.version,
      });
    }
    assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
    if (mode !== 'previously stored void' && !independent) assert.equal((await outbox())?.state, 'cancelled');
    if (independent) assert.deepEqual(await outbox(), saved);
    assert.deepEqual(await retry(), independent ? [saved.entries[0].payload] : []);
    const final = await outbox();
    assert.equal(final?.state, independent ? 'queued' : 'cancelled');
    assert.equal(final?.entries[0].payload, undefined);
  });
}

test('a saved shipment email follows its verified label through a numberless error and void', async t => {
  const old = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const label = { labelId: 'original', shipmentId: 'current', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
  for (const mode of ['void', 'replaced', 'scheduler', 'unrelated', 'same active link']) {
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId: label.shipmentId, label },
    });
    const { freeze, update, outbox, retry } = shipmentEmail(order);
    const unrelated = mode === 'unrelated';
    const saved = await freeze(unrelated ? 'https://other.example/independent' : old);
    await update(TRACKING_URL);
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const check = async (status: 'error' | 'voided') => {
      const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
        order.env, path, {}, d1Dependencies(async input => new URL(String(input)).pathname === '/v2/labels'
          ? Response.json({ labels: [] })
          : Response.json({ label_id: label.labelId, shipment_id: label.shipmentId, status })));
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /OLD|fulfillmentShippedLabel/);
    };
    await check('error');
    assert.deepEqual(await outbox(), saved);
    if (mode === 'replaced' || mode === 'same active link') {
      const args = {
        common: { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal },
        dropId: DROP_ID, deliveryId: 7, wallet: 'staff',
      };
      const expected = () => shipStationExpectation(order.read(), label.shipmentId);
      await persistFulfillmentShipStationLabel({
        ...args, expected: expected(), operation: 'observation',
        result: { source: 'lookup', label: { ...label, labelId: 'replacement', status: 'completed',
          trackingNumber: mode === 'same active link' ? 'OLD' : 'NEW' } },
      });
      await recordInactiveLabel(args, expected(), { labelId: label.labelId, shipmentId: label.shipmentId, status: 'voided' });
    } else if (mode === 'scheduler') {
      await order.patch({ 'shipstation.label.status': 'voided' });
    } else await check('voided');
    const keep = unrelated || mode === 'same active link';
    if (mode !== 'scheduler') assert.equal((await outbox())?.state, keep ? 'pending' : 'cancelled', mode);
    assert.deepEqual(await retry(), keep ? [saved.entries[0].payload] : [], mode);
    assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
  }
});

test('an email saved during the label error write is checked against the subsequent void', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const label = { labelId: 'old', shipmentId: 'current', status: 'completed', carrierCode: 'usps' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: label.shipmentId, label },
  });
  const { update, outbox, retry } = shipmentEmail(order);
  await update(url);
  await order.patch({ 'shipstation.label.trackingNumber': 'OLD' });
  order.beforeWrite = async () => {
    order.beforeWrite = undefined;
    await assert.rejects(publishBuyerOrderShippedNotification({
      repository: order.repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
      queue: queue(async () => { throw new Error('queue offline'); }),
    }), /queue offline/);
  };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  for (const status of ['error', 'voided']) {
    const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async input => new URL(String(input)).pathname === '/v2/labels'
        ? Response.json({ labels: [] })
        : Response.json({ label_id: label.labelId, shipment_id: label.shipmentId, status })));
    assert.equal(response.status, 200);
    if (status === 'error') {
      assert.ok((await outbox())?.entries[0].payload?.text.includes(url));
      await update(TRACKING_URL);
    }
  }
  assert.equal((await outbox())?.state, 'cancelled');
  assert.deepEqual(await retry(), []);
  assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
});

test('a shipment email prepared after a label error retains only its matching tracking association', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const editBeforeFreeze of [true, false]) {
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId: 'current', label: { labelId: 'old', shipmentId: 'current', status: 'processing', carrierCode: 'usps' } },
    });
    const { update, outbox, retry } = shipmentEmail(order);
    await update(url);
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const check = async (status: string, tracking_number?: string) => {
      const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
        order.env, path, {}, d1Dependencies(async input => new URL(String(input)).pathname === '/v2/labels'
          ? Response.json({ labels: [] })
          : Response.json({ label_id: 'old', shipment_id: 'current', carrier_code: 'usps', status, tracking_number })));
      assert.equal(response.status, 200);
    };
    await check('completed', 'OLD');
    await check('error');
    assert.equal((await outbox())?.entries[0].payload, undefined);
    if (editBeforeFreeze) await update(TRACKING_URL);
    await assert.rejects(publishBuyerOrderShippedNotification({
      repository: order.repository, parentPath: key.path, signal: new AbortController().signal, nowMs: () => NOW_MS,
      queue: queue(async () => { throw new Error('queue offline'); }),
    }), /queue offline/);
    const saved = (await outbox())?.entries[0].payload;
    assert.ok(saved?.text.includes(editBeforeFreeze ? TRACKING_URL : url));
    if (!editBeforeFreeze) await update(TRACKING_URL);
    await check('voided');
    assert.equal((await outbox())?.state, editBeforeFreeze ? 'pending' : 'cancelled');
    assert.deepEqual(await retry(), editBeforeFreeze ? [saved] : []);
    assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
  }
});

test('discovery checks pending and saved emails for a void even without a stored label', async t => {
  for (const [matching, frozen] of [[true, true], [false, true], [true, false], [false, false]]) {
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current' },
    });
    const { freeze, update, outbox, retry } = shipmentEmail(order);
    const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
    if (frozen) {
      await freeze(url);
      await update(TRACKING_URL);
    } else await update(url);
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const listed = { label_id: 'discovered', shipment_id: 'current', status: 'completed' };
    const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async input => new URL(String(input)).pathname === '/v2/labels'
        ? Response.json({ labels: [listed] })
        : Response.json({ ...listed, status: 'voided', carrier_code: 'usps', tracking_number: matching ? 'OLD' : 'OTHER' })));
    assert.equal(response.status, 200);
    assert.equal((await outbox())?.state, matching ? 'cancelled' : 'pending');
    const sent = await retry();
    assert.equal(sent.length, matching ? 0 : 1);
    if (!matching) assert.ok(sent[0].text.includes(url));
    assert.equal(order.read().fulfillmentTrackingCode, frozen ? TRACKING_URL : url);
  }
});

for (const stored of [false, true]) {
  const source = stored ? 'a stored carrier before a label error' : 'an unselected active label';
  test(`a later void cancels saved mail using tracking from ${source}`, async t => {
    const label = { labelId: 'old', shipmentId: 'current', status: 'completed', carrierCode: 'usps' };
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId: 'current', ...(stored && { label }) },
    });
    const { freeze, update, outbox, retry } = shipmentEmail(order);
    const saved = await freeze('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    await update(TRACKING_URL);
    const old = { label_id: 'old', shipment_id: 'current', status: 'completed' };
    const replacement = { ...old, label_id: 'new', carrier_code: 'usps', tracking_number: 'NEW', created_at: '2026-01-02T00:00:00Z' };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const check = async (voided: boolean) => {
      const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
        order.env, path, {}, d1Dependencies(async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels') {
            if (voided) return Response.json({ labels: [{ ...old, status: 'voided' }] });
            return Response.json({ labels: stored ? [replacement] : [replacement, old] });
          }
          if (pathname === '/v2/labels/new') return Response.json({ ...replacement, voided });
          assert.equal(pathname, '/v2/labels/old');
          if (voided) return Response.json({ ...old, status: 'voided', ...(stored && { tracking_number: 'OLD' }) });
          return Response.json(stored ? { ...old, status: 'error' }
            : { ...old, carrier_code: 'usps', tracking_number: 'OLD', created_at: '2026-01-01T00:00:00Z' });
        }));
      assert.equal(response.status, 200);
    };
    await check(false);
    assert.partialDeepStrictEqual(order.station().label, { labelId: 'new', status: 'completed' });
    assert.deepEqual(await outbox(), saved);
    await check(true);
    assert.deepEqual(order.station().voidedLabelIds, ['old']);
    assert.equal((await outbox())?.state, 'cancelled');
    assert.deepEqual(await retry(), []);
    assert.equal(order.read().fulfillmentTrackingCode, TRACKING_URL);
  });
}

test('shipment mail follows the usable replacement link in either listing order', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const active = { label_id: 'new', shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: 'OLD' };
  const stale = { ...active, label_id: 'retired' };
  for (const frozen of [true, false]) {
    for (const activeFirst of [true, false]) {
      for (const mode of ['same-link', 'different-link', 'listed-void', 'untrackable', 'lookup-failed', 'wrong-shipment']) {
        const detail = JSON.stringify({ mode, activeFirst, frozen });
        const order = orderFixture(t, {
          fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current' },
        });
        const { update, outbox, freeze } = shipmentEmail(order);
        if (frozen) {
          await freeze(url);
          await update(TRACKING_URL);
        } else await update(url);
        const now = NOW_MS + 600_000;
        const jobs: NotificationEmailJobV1[] = [];
        const publish = () => publishBuyerOrderShippedNotificationDetailed({
          repository: order.repository, parentPath: key.path, nowMs: () => now, signal: new AbortController().signal,
          queue: queue(async batch => { jobs.push(...batch); }),
        });
        const lookedUp: string[] = [];
        const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
        const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
          order.env, path, {}, d1Dependencies(async input => {
            const { pathname } = new URL(String(input));
            if (pathname === '/v2/labels') {
              const old = mode === 'listed-void' ? { ...stale, status: 'voided' } : stale;
              const rows = activeFirst ? [active, old, active] : [old, active, old];
              return Response.json({ labels: rows });
            }
            assert.equal((await publish()).outcome, 'deferred', detail);
            assert.equal((await outbox())?.state, 'pending', detail);
            assert.equal(jobs.length, 0);
            if (lookedUp.includes('/v2/labels/retired')) assert.deepEqual(order.station().voidedLabelIds, ['retired']);
            lookedUp.push(pathname);
            if (pathname === '/v2/labels/retired') return Response.json({ ...stale, voided: true });
            assert.equal(pathname, '/v2/labels/new');
            if (mode === 'lookup-failed') return Response.json({}, { status: 503 });
            if (mode === 'wrong-shipment') return Response.json({ ...active, shipment_id: 'elsewhere' });
            return Response.json({ ...active, trackable: mode !== 'untrackable',
              tracking_number: mode === 'different-link' || mode === 'listed-void' ? 'NEW' : 'OLD' });
          }, { nowMs: () => now, timeoutMs: 3000 }));
        assert.equal(response.status, mode === 'lookup-failed' ? 502 : mode === 'wrong-shipment' ? 409 : 200, detail);
        assert.deepEqual(lookedUp.sort(), ['/v2/labels/new', '/v2/labels/retired'], detail);
        assert.deepEqual(order.station().voidedLabelIds, ['retired']);
        const send = mode === 'same-link';
        assert.equal((await outbox())?.state, send ? 'pending' : 'cancelled', detail);
        assert.equal((await publish()).published, send, detail);
        assert.equal(jobs.length, send ? 1 : 0);
        if (send) assert.ok(jobs[0].text.includes(url));
      }
    }
  }
});

test('all stored label retirements defer pending and saved mail until the replacement is verified', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const mode of ['verified', 'stale-active', 'retired', 'previous', 'replacement-only', 'retired-active', 'error']) {
    for (const frozen of [false, true]) {
      const label = { labelId: 'old', shipmentId: 'current', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
      const order = orderFixture(t, {
        fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
        shipstation: { shipmentId: 'current', label },
      });
      const { update, outbox, freeze, retry } = shipmentEmail(order);
      if (frozen) await freeze(url);
      else await update(url);
      if (mode === 'previous' || mode === 'replacement-only') await order.patch({ 'shipstation.label.shipmentId': 'previous' });
      if (mode === 'retired' || mode === 'retired-active') await order.patch({ 'shipstation.voidedLabelIds': ['old'] });
      if (mode === 'stale-active' || mode === 'retired') await order.patch({ 'shipstation.label.status': 'voided' });
      const active = { label_id: 'new', shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: 'OLD' };
      const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
      const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
        order.env, path, {}, d1Dependencies(async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels/old') return Response.json({ ...active, label_id: 'old',
            shipment_id: mode === 'previous' ? 'previous' : 'current',
            status: mode === 'error' ? 'error' : mode === 'stale-active' ? 'completed' : 'voided' });
          const publication = await publishBuyerOrderShippedNotificationDetailed({
            repository: order.repository, parentPath: key.path, nowMs: () => NOW_MS + 600_000, signal: new AbortController().signal,
            queue: queue(async () => assert.fail('The old link must wait for discovery')),
          });
          assert.equal(publication.outcome, 'deferred', mode);
          assert.equal((await outbox())?.state, 'pending');
          return Response.json(pathname === '/v2/labels' ? { labels: [active] } : active);
        }, { nowMs: () => NOW_MS + 600_000, timeoutMs: 3000 }));
      assert.equal(response.status, 200, mode);
      assert.equal((await outbox())?.state, 'pending', mode);
      const sent = await retry();
      assert.equal(sent.length, 1, mode);
      assert.ok(sent[0].text.includes(url));
    }
  }
});

test('another scan cannot release the pending email while the first is still checking a competing label', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current' },
  });
  const { freeze, update, outbox, retry } = shipmentEmail(order);
  await freeze(url);
  await update(TRACKING_URL);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const active = { label_id: 'new', shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW' };
  const old = { ...active, label_id: 'old', tracking_number: 'OLD' };
  const lookup = (competing: boolean): ReturnType<typeof handleProfileWriteRequest> => handleProfileWriteRequest(
    request(path, { dropId: DROP_ID, deliveryId: 7 }),
    order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: competing ? [active] : [active, old] });
      if (pathname === '/v2/labels/old') return Response.json({ ...old, voided: true });
      if (!competing) {
        assert.equal((await lookup(true)).response.status, 409);
        assert.deepEqual(await retry(), []);
        assert.equal((await outbox())?.state, 'pending');
      }
      return Response.json(active);
    }, { nowMs: () => NOW_MS + 600_000, timeoutMs: 3000 }));
  assert.equal((await lookup(false)).response.status, 200);
  assert.equal((await outbox())?.state, 'cancelled');
  assert.deepEqual(await retry(), []);
});

test('temporarily clearing carrier tracking during discovery preserves a different saved manual email', async t => {
  const label = { shipmentId: 'current', labelId: 'old', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: 'current', label },
  });
  const { freeze, update, outbox, retry } = shipmentEmail(order);
  const saved = await freeze(TRACKING_URL);
  await update('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const active = { label_id: 'new', shipment_id: 'current', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW' };
  const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
    order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/old') return Response.json({ ...active, label_id: 'old', tracking_number: 'OLD', voided: true });
      if (pathname === '/v2/labels') {
        assert.equal(order.read().fulfillmentTrackingCode, undefined);
        assert.deepEqual(await outbox(), saved);
        return Response.json({ labels: [active] });
      }
      return Response.json(active);
    }, { nowMs: () => NOW_MS }));
  assert.equal(response.status, 200);
  assert.deepEqual(await retry(), [saved.entries[0].payload]);
});

test('a stale lookup reporting the same void cannot cancel the email held for a replacement', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const label = { shipmentId: 'current', labelId: 'old', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: 'current', label },
  });
  const { freeze, update, outbox, retry } = shipmentEmail(order);
  const saved = await freeze(url);
  await update(TRACKING_URL);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const old = { label_id: 'old', shipment_id: 'current', status: 'voided', carrier_code: 'usps', tracking_number: 'OLD' };
  const replacement = { ...old, label_id: 'new', status: 'completed' };
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const lookup = (fetch: typeof globalThis.fetch) => handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
    order.env, path, {}, d1Dependencies(fetch, { nowMs: () => NOW_MS, timeoutMs: 3000 }));
  const stale = lookup(async () => {
    waiting.resolve();
    await resume.promise;
    return Response.json(old);
  }).finally(waiting.resolve);
  await waiting.promise;
  const current = await lookup(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels/old') return Response.json(old);
    if (pathname === '/v2/labels') {
      resume.resolve();
      assert.equal((await stale).response.status, 409);
      assert.deepEqual(await outbox(), saved);
      return Response.json({ labels: [replacement] });
    }
    assert.equal(pathname, '/v2/labels/new');
    return Response.json(replacement);
  }).finally(resume.resolve);
  assert.equal(current.response.status, 200);
  assert.deepEqual(await retry(), [saved.entries[0].payload]);
});

test('a discovery hold defers an in-flight publisher without consuming a retry and expires safely after interruption', async t => {
  for (const when of ['claimed', 'saving', 'saved', 'checking']) {
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'current' },
    });
    const { update, outbox, retry } = shipmentEmail(order);
    await update('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    const { repository } = order;
    const signal = new AbortController().signal;
    const original = repository.notificationOutbox.compareAndSet.bind(repository.notificationOutbox);
    let paused = false;
    t.mock.method(repository.notificationOutbox, 'compareAndSet', async (args: Parameters<typeof original>[0]) => {
      const atWrite = when === 'saving' ? args.changes.entries !== undefined :
        when === 'checking' && Object.keys(args.changes).length === 0;
      const record = atWrite ? null : await original(args);
      if (!paused && (atWrite || (record?.claimId && (when === 'claimed' || (when === 'saved' && record.entries[0].payload))))) {
        paused = true;
        await recordInactiveLabel({
          common: { repository, nowMs: NOW_MS, signal }, deliveryId: 7, dropId: DROP_ID, wallet: OWNER, emailReview: {},
        }, shipStationExpectation(order.read(), 'current'), {
          shipmentId: 'current', labelId: 'retired', status: 'voided', carrierCode: 'usps', trackingNumber: 'OLD',
        });
      }
      return atWrite ? original(args) : record;
    });
    const result = await publishBuyerOrderShippedNotificationDetailed({
      repository, parentPath: key.path, signal, nowMs: () => NOW_MS,
      queue: queue(async () => assert.fail('A publisher must wait for label discovery')),
    });
    assert.equal(paused, true);
    assert.deepEqual(result, { outcome: 'deferred', published: false });
    assert.partialDeepStrictEqual(await outbox(), { state: 'pending', claimId: null, attemptCount: 0 });
    assert.deepEqual(await retry(), []);
    assert.equal((await outbox())?.state, 'cancelled');
  }
});

test('a confirmed void retires newly identified tracking despite a concurrent rate claim', async t => {
  const label = { labelId: 'label-1', shipmentId: 'previous', status: 'processing', carrierCode: 'usps' };
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
    shipstation: { shipmentId: 'current', label },
  });
  const { freeze, outbox, retry } = shipmentEmail(order);
  await freeze('https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
  const claim = { ratesClaimId: 'new', ratesClaimedBy: OWNER, ratesClaimedAt: NOW_MS };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
    order.env, path, {}, d1Dependencies(async () => {
      await order.patch({ shipstation: { ...order.station(), ...claim } });
      return Response.json({ label_id: label.labelId, shipment_id: 'current', status: 'voided', tracking_number: 'OLD' });
    }));
  assert.equal(response.status, 409);
  assert.partialDeepStrictEqual(order.station(), { ...claim, label, voidedLabelIds: [label.labelId] });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((await outbox())?.state, 'cancelled');
  assert.deepEqual(await retry(), []);
});

test('a label refresh honors tracking edited by an older Worker without ownership metadata', async t => {
  const label = { labelId: 'same', shipmentId: 'current', status: 'processing', carrierCode: 'usps', trackingNumber: 'OLD' } as const;
  const oldUrl = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const newUrl = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW';
  for (const [original, legacyEdit, expected] of [
    [oldUrl, TRACKING_URL, TRACKING_URL],
    [oldUrl, commerceFieldValue.delete(), undefined],
    [TRACKING_URL, oldUrl, newUrl],
    ['', TRACKING_URL, TRACKING_URL],
  ] as const) {
    const order = orderFixture(t, { fulfillmentStatus: 'Shipped', shipstation: { shipmentId: label.shipmentId, label } });
    const common = { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal };
    const args = { common, deliveryId: 7, dropId: DROP_ID, wallet: 'staff' };
    await setDeliveryOrderFulfillment({ ...args, createNotificationJobId: () => JOB_ID, status: 'Shipped', trackingCode: original });
    await order.repository.run(NOW_MS, unit => unit.update(key, { fulfillmentTrackingCode: legacyEdit }));
    await persistFulfillmentShipStationLabel({ ...args, expected: shipStationExpectation(order.read(), label.shipmentId), operation: 'observation', result: { source: 'lookup', label: { ...label, status: 'completed', trackingNumber: 'NEW' } } });
    assert.equal(order.read().fulfillmentTrackingCode, expected);
  }
});

test('a matching number from an older Worker does not take ownership of manual tracking', async t => {
  const pending = { labelId: 'first', shipmentId: 'current', status: 'processing', carrierCode: 'usps' } as const;
  const matched = { ...pending, status: 'completed', trackingNumber: 'MATCH' } as const;
  for (const [initial, label, status, trackingCode] of [
    [pending, matched, 'Shipped', 'https://tools.usps.com/go/TrackConfirmAction?tLabels=MATCH'],
    [{ ...pending, trackingNumber: 'OLD' }, { ...matched, labelId: 'replacement' }, 'Shipped', 'MATCH'],
    [pending, matched, 'Preparing', 'MATCH'],
  ] as const) {
    const order = orderFixture(t, { fulfillmentStatus: 'Shipped', shipstation: { shipmentId: initial.shipmentId, label: initial } });
    const common = { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal };
    const args = { common, deliveryId: 7, dropId: DROP_ID, wallet: 'staff' };
    await setDeliveryOrderFulfillment({ ...args, createNotificationJobId: () => JOB_ID, status: 'Shipped', trackingCode });
    await order.patch({ fulfillmentStatus: status, 'shipstation.label': label });
    const expected = { mode: 'manual', status, code: trackingCode, numberedLabelId: label.labelId };
    if (status === 'Shipped') {
      const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
      assert.equal(orders[0].fulfillmentTrackingCode, trackingCode);
    } else {
      await setDeliveryOrderFulfillment({ ...args, createNotificationJobId: () => JOB_ID, status });
      assert.deepEqual(order.read().fulfillmentTrackingOwnership, expected);
    }
    await persistFulfillmentShipStationLabel({
      ...args, expected: shipStationExpectation(order.read(), label.shipmentId),
      operation: 'observation', result: { source: 'lookup', label: { ...label, trackingNumber: 'NEXT' } },
    });
    assert.equal(order.read().fulfillmentTrackingCode, trackingCode);
    assert.deepEqual(order.read().fulfillmentTrackingOwnership, expected);
  }
});

for (const manual of ['MATCH', 'https://tools.usps.com/go/TrackConfirmAction?tLabels=MATCH']) {
  test(`resubmitting an unchanged manual ${manual === 'MATCH' ? 'number' : 'URL'} preserves ownership until staff select the carrier`, async t => {
    const label = { labelId: 'first', shipmentId: 'current', status: 'processing', carrierCode: 'usps' } as const;
    const order = orderFixture(t, {
      fulfillmentStatus: 'Shipped', addressSnapshot: { email: 'buyer@example.com' },
      shipstation: { shipmentId: label.shipmentId, label },
    });
    const common = { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal };
    const args = { common, deliveryId: 7, dropId: DROP_ID, wallet: 'staff' };
    const status = (status: 'Preparing' | 'Shipped', trackingCode?: string, useCarrierTracking = false) =>
      setDeliveryOrderFulfillment({ ...args, createNotificationJobId: () => JOB_ID, status, trackingCode, useCarrierTracking });
    const refresh = (trackingNumber: string, labelId = 'first') => persistFulfillmentShipStationLabel({
      ...args, expected: shipStationExpectation(order.read(), label.shipmentId),
      operation: 'observation', result: { source: 'lookup', label: { ...label, labelId, status: 'completed', trackingNumber } },
    });
    const check = (mode: string, code: string | null, numberedLabelId = 'first') => {
      const data = order.read();
      assert.equal(data.fulfillmentTrackingCode, code ?? undefined);
      assert.deepEqual(data.fulfillmentTrackingOwnership, { mode, code, status: 'Shipped', numberedLabelId });
    };
    const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;

    await status('Shipped', manual);
    await status('Preparing');
    await refresh('MATCH');
    const saved = await status('Shipped', ` ${manual} `);
    check('manual', manual);
    assert.equal(saved.response.fulfillmentTrackingCode, manual);
    assert.equal(saved.decision.kind, manual === 'MATCH' ? 'skip' : 'send');
    await refresh('OTHER');
    check('manual', manual);
    await refresh('MATCH');
    await status('Shipped', manual, true);
    check('automatic', url('MATCH'));
    await refresh('NEXT');
    check('automatic', url('NEXT'));
    await status('Shipped', '');
    await refresh('CHANGED');
    check('cleared', null);
    await refresh('REPLACED', 'replacement');
    check('automatic', url('REPLACED'), 'replacement');
  });
}

test('an older Worker can clear the prefilled link without changing an already empty code', async t => {
  const label = { labelId: 'same', shipmentId: 'current', status: 'processing', carrierCode: 'usps', trackingNumber: 'OLD' } as const;
  const order = orderFixture(t, { fulfillmentStatus: 'Shipped', shipstation: { shipmentId: label.shipmentId, label } });
  const args = {
    common: { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal },
    deliveryId: 7, dropId: DROP_ID, wallet: 'staff',
  };
  await setDeliveryOrderFulfillment({ ...args, createNotificationJobId: () => JOB_ID, status: 'Preparing' });
  await order.repository.run(NOW_MS, unit => unit.update(key, {
    fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: commerceFieldValue.delete(),
  }));
  await persistFulfillmentShipStationLabel({
    ...args, expected: shipStationExpectation(order.read(), label.shipmentId),
    operation: 'observation', result: { source: 'lookup', label: { ...label, status: 'completed', trackingNumber: 'NEW' } },
  });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('a numberless legacy label hands off its tracking history to the order exactly once', async t => {
  for (const trackingHistory of ['assigned', 'cleared']) {
    const label = { labelId: 'same', shipmentId: 'current', status: 'processing', carrierCode: 'usps' } as const;
    const order = orderFixture(t, {
      fulfillmentStatus: 'Shipped',
      shipstation: { shipmentId: label.shipmentId, label: { ...label, trackingHistory } },
    });
    const common = { repository: order.repository, nowMs: NOW_MS, signal: new AbortController().signal };
    const args = { common, deliveryId: 7, dropId: DROP_ID, wallet: 'staff' };
    await persistFulfillmentShipStationLabel({ ...args, expected: shipStationExpectation(order.read(), label.shipmentId), operation: 'observation', result: { source: 'lookup', label } });
    assert.equal(Object.hasOwn(order.station().label as object, 'trackingHistory'), false);
    assert.deepEqual(order.read().fulfillmentTrackingOwnership, {
      mode: trackingHistory === 'cleared' ? 'cleared' : 'automatic', status: 'Shipped', code: null, numberedLabelId: label.labelId,
    });
    await persistFulfillmentShipStationLabel({ ...args, expected: shipStationExpectation(order.read(), label.shipmentId), operation: 'observation', result: { source: 'lookup', label: { ...label, status: 'completed', trackingNumber: 'NEW' } } });
    const expected = trackingHistory === 'cleared' ? undefined : 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW';
    assert.equal(order.read().fulfillmentTrackingCode, expected);
  }
});

for (const failure of ['write failure', 'disconnect', 'lost acknowledgement', 'concurrent replacement']) {
  test(`retiring a void on the original shipment handles a ${failure}`, async t => {
    const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
    const label = { shipmentId: 'previous', labelId: 'old', status: 'processing', carrierCode: 'usps', trackingNumber: 'OLD' };
    const labelPurchase = { status: 'unknown', requestId: 'unresolved' };
    const trackingCode = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
    await setDeliveryOrderFulfillment({
      common: { repository: order.repository, nowMs: NOW_MS }, createNotificationJobId: () => JOB_ID,
      deliveryId: 7, dropId: DROP_ID, status: 'Shipped', trackingCode, wallet: 'staff',
    });
    const outbox = () => order.repository.notificationOutbox.get(key.path, 'shipped');
    assert.equal((await outbox())?.state, 'pending');
    await order.patch({ shipstation: { shipmentId: 'current', label, labelPurchase } });
    const client = new AbortController();
    const reason = new DOMException('Client disconnected', 'AbortError');
    const replacement = { ...label, shipmentId: 'current', labelId: 'new' };
    let writes = 0;
    order.beforeWrite = async () => {
      if (++writes !== 1 || failure === 'lost acknowledgement') return;
      if (failure === 'disconnect') client.abort(reason);
      if (failure === 'concurrent replacement') await order.patch({ 'shipstation.label': replacement });
      throw new Error('D1 temporarily unavailable');
    };
    if (failure === 'lost acknowledgement') order.afterWrite = () => { throw new Error('D1 acknowledgement lost'); };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const stale = {
      shipment_id: 'current', label_id: 'old', status: 'completed', tracking_number: 'OLD',
      label_download: { pdf: 'https://labels.example/stale.pdf' },
    };
    let lookups = 0;
    const check = (signal?: AbortSignal) => {
      const req = request(path, { dropId: DROP_ID, deliveryId: 7 });
      req.headers.set('X-Mons-Order-Tracking', '2');
      return handleProfileWriteRequest(new Request(req, { signal }), order.env, path, {}, d1Dependencies(async (input, init) => {
        init?.signal?.throwIfAborted();
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: [stale] });
        assert.equal(pathname, '/v2/labels/old');
        return Response.json(++lookups === 1 ? { ...stale, shipment_id: 'previous', voided: true } : stale);
      }));
    };
    if (failure === 'concurrent replacement') {
      assert.equal((await check()).response.status, 409);
      assert.equal(writes, 1);
      assert.deepEqual(order.station(), { shipmentId: 'current', label: replacement, labelPurchase });
      return;
    }
    if (failure === 'disconnect') await assert.rejects(check(client.signal), error => error === reason);
    else assert.equal((await check()).response.status, 200);
    assert.equal(writes, failure === 'lost acknowledgement' ? 1 : 2);
    assert.deepEqual(order.station(), { shipmentId: 'current', voidedLabelIds: ['old'], labelPurchase });
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal((await outbox())?.state, 'cancelled');
    const { response } = await check();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      deliveryId: 7, shipmentId: 'current', purchaseUnknown: true, canConfirmLabel: true, fulfillmentTrackingCode: null,
      fulfillmentTrackingVersion: (await order.repository.get(key))!.version,
    });
    assert.equal(lookups, 1);
  });
}

test('a verified external void clears tracking from both label records and cancels stale email retries', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const old = { shipmentId: 'previous', labelId: 'old', status: 'processing' };
  const observed = { shipment_id: old.shipmentId, label_id: old.labelId, status: 'voided' };
  const replacement = { shipment_id: 'current', label_id: 'new', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW' };
  for (const [name, stored, provider] of [
    ['corrected shipment with missing number', { carrierCode: 'usps' }, { shipment_id: 'current', tracking_number: 'OLD' }],
    ['corrected shipment with missing carrier', { trackingNumber: 'OLD' }, { shipment_id: 'current', carrier_code: 'usps' }],
    ['missing local number', { carrierCode: 'usps' }, { tracking_number: 'OLD', carrier_code: 'usps' }],
    ['missing local carrier', { trackingNumber: 'OLD' }, { tracking_number: 'OLD', carrier_code: 'usps' }],
    ['complementary details', { trackingNumber: 'OLD' }, { carrier_code: 'usps' }],
    ['updated provider number', { trackingNumber: 'OLDER', carrierCode: 'usps' }, { tracking_number: 'OLD' }],
    ['original number', { trackingNumber: 'OLD', carrierCode: 'usps' }, { tracking_number: 'OTHER', carrier_code: 'usps' }],
  ] as const) {
    for (const frozen of [false, true]) await t.test(`${name}, ${frozen ? 'saved email' : 'current tracking'}`, async t => {
      const order = orderFixture(t, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
      const { repository } = order;
      const signal = new AbortController().signal;
      const update = (trackingCode: string) => setDeliveryOrderFulfillment({
        common: { repository, nowMs: NOW_MS }, createNotificationJobId: () => JOB_ID, deliveryId: 7, dropId: DROP_ID,
        status: 'Shipped', trackingCode, wallet: 'staff',
      });
      await update(url);
      if (frozen) {
        await assert.rejects(publishBuyerOrderShippedNotification({
          repository, parentPath: key.path, signal, nowMs: () => NOW_MS,
          queue: queue(async () => { throw new Error('uncertain queue result'); }),
        }), /uncertain queue result/);
        await update(TRACKING_URL);
      }
      await order.patch({ shipstation: { shipmentId: 'current', label: { ...old, ...stored } } });
      const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
      let outboxBeforeDiscovery: string | undefined;
      const { response } = await handleProfileWriteRequest(request(path, { dropId: DROP_ID, deliveryId: 7 }),
        order.env, path, {}, d1Dependencies(async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels/old') return Response.json({ ...observed, ...provider });
          if (pathname === '/v2/labels/new') return Response.json(replacement);
          assert.equal(pathname, '/v2/labels');
          outboxBeforeDiscovery = (await repository.notificationOutbox.get(key.path, 'shipped'))?.state;
          return Response.json({ labels: [replacement] });
        }));
      assert.equal(response.status, 200);
      assert.equal(outboxBeforeDiscovery, 'pending');
      assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
      assert.equal(order.read().fulfillmentTrackingCode, frozen ? TRACKING_URL : 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
      const jobs: NotificationEmailJobV1[] = [];
      await reconcilePendingShippedNotifications({
        COMMERCE_DB: order.env.COMMERCE_DB, NOTIFICATION_EMAIL_QUEUE: queue(async batch => { jobs.push(...batch); }) as Queue,
      }, signal, { nowMs: () => NOW_MS + 10 * 60_000 });
      assert.deepEqual(jobs, []);
    });
  }
});

test('shipment recovery pages through thirty-two candidates including ineligible orders', async (context) => {
  const ids = Array.from({ length: 36 }, (_, index) => 100 + index);
  const state = await reconciliationFixture(context, ids);
  await state.repository.run(NOW_MS, (unit) => unit.update(commerceKeys.deliveryOrder(DROP_ID, '100'), {
    fulfillmentStatus: 'Preparing',
  }));
  const jobs: NotificationEmailJobV1[] = [];
  const send = async (batch: NotificationEmailJobV1[]) => { jobs.push(...batch); };
  assert.deepEqual(await state.run(send), reconciliationResult(32, {
    completed: 31, skipped: 1, pages: 4, stopReason: 'item-limit', hasMore: true, oldestDueAgeMs: 0,
  }));
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), ids.slice(1, 32));
  assert.equal((await state.load(100))?.state, 'cancelled');
  for (const id of ids.slice(32)) assert.equal((await state.load(id))?.attemptCount, 0);
  assert.deepEqual(await state.run(send), reconciliationResult(4));
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), ids.slice(1));
});

test('shipment recovery continues after failure and retains its error log', async (context) => {
  const state = await reconciliationFixture(context, [100, 101, 102, 103, 104]);
  const logs = context.mock.method(console, 'error', () => undefined);
  const failure = new Error('queue unavailable');
  const jobs: NotificationEmailJobV1[] = [];
  await assert.rejects(state.run(async (batch) => {
    jobs.push(...batch);
    if (batch[0].context.deliveryId === 100) throw failure;
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'Shipped notification reconciliation failed');
    assert.deepEqual(error.errors, [failure]);
    return true;
  });
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), [100, 101, 102, 103, 104]);
  assert.deepEqual(logs.mock.calls.map((call) => call.arguments[0]).filter((entry) => entry.event !== 'scheduled_reconciliation_item_failed'), [{
    event: 'buyer_order_shipped_notification_enqueue_failed',
    parentPath: commerceKeys.deliveryOrder(DROP_ID, '100').path,
    error: { name: 'Error' },
  }]);
  assert.equal((await state.load(100))?.state, 'pending');
  assert.equal((await state.load(100))?.attemptCount, 1);
  for (const id of [101, 102, 103, 104]) assert.equal((await state.load(id))?.state, 'queued');
  assert.deepEqual(await state.run(async (batch) => { jobs.push(...batch); }), reconciliationResult(0));
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), [100, 101, 102, 103, 104]);
});

test('shipment recovery finalizes an accepted enqueue before cancellation stops later candidates', async (context) => {
  const state = await reconciliationFixture(context, [100, 101, 102]);
  const controller = new AbortController();
  const cancellation = new Error('scheduled reconciliation cancelled');
  const jobs: NotificationEmailJobV1[] = [];
  await assert.rejects(state.run(async (batch) => {
    jobs.push(...batch);
    controller.abort(cancellation);
  }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [cancellation]);
    return true;
  });
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), [100]);
  assert.equal((await state.load(100))?.state, 'queued');
  for (const id of [101, 102]) {
    assert.equal((await state.load(id))?.attemptCount, 0);
    assert.equal((await state.load(id))?.state, 'pending');
  }
});

test('shipment backlog probing finds skipped due rows behind the final page cursor', async (context) => {
  const ids = Array.from({ length: 9 }, (_, index) => 100 + index);
  const state = await reconciliationFixture(context, ids);
  const skippedPath = commerceKeys.deliveryOrder(DROP_ID, '100').path;
  const get = D1CommerceRepository.prototype.get;
  context.mock.method(D1CommerceRepository.prototype, 'get', async function (
    this: D1CommerceRepository,
    orderKey: Parameters<typeof get>[0],
  ) {
    if (orderKey.path === skippedPath) return null;
    return get.call(this, orderKey);
  });
  const jobs: NotificationEmailJobV1[] = [];
  assert.deepEqual(await state.run(async (batch) => { jobs.push(...batch); }), reconciliationResult(9, {
    completed: 8, skipped: 1, pages: 2, hasMore: true, oldestDueAgeMs: 0,
  }));
  assert.deepEqual(jobs.map((job) => job.context.deliveryId), ids.slice(1));
  assert.equal((await state.load(100))?.state, 'pending');
});

test('editing tracking leaves an existing publication claim intact', async (context) => {
  const { repository, update } = fixture(context);
  await update();
  const claimed = await claimNotificationOutbox({ repository, parentPath: key.path, family: 'shipped', nowMs: () => NOW_MS });
  assert.equal(claimed.outcome, 'claimed');
  if (claimed.outcome !== 'claimed') return;
  const { decision } = await update({ trackingCode: 'https://carrier.example/replacement', jobId: NEXT_JOB_ID });
  assert.equal(decision.kind, 'skip');
  assert.deepEqual(await repository.notificationOutbox.get(key.path, 'shipped'), claimed.claim);
});

test('a cancelled, never-attempted email needs a new manual transition to Shipped', async context => {
  const { repository, update } = fixture(context);
  await update();
  await update({ trackingCode: '' });
  assert.equal((await update({ trackingCode: TRACKING_URL })).decision.kind, 'skip');
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'cancelled');
  await update({ status: 'Preparing' });
  const next = await update({ jobId: NEXT_JOB_ID });
  assert.equal(next.decision.kind, 'send');
  const pending = await repository.notificationOutbox.get(key.path, 'shipped');
  assert.equal(pending?.state, 'pending');
  assert.equal(pending?.generation, NEXT_JOB_ID);
  assert.equal(pending?.entries[0].idempotencyKey, `${DROP_ID}:7:order_shipped`);
});

test('unshipping cancels pending work and prevents a held publisher from finalizing', async (context) => {
  const { repository, update } = fixture(context);
  await update();
  const claimed = await claimNotificationOutbox({ repository, parentPath: key.path, family: 'shipped', nowMs: () => NOW_MS });
  assert.equal(claimed.outcome, 'claimed');
  const response = (await update({ status: 'Preparing' })).response;
  assert.equal(response.buyerOrderShippedEmailState, undefined);
  const group = await repository.notificationOutbox.get(key.path, 'shipped');
  assert.equal(group?.state, 'cancelled');
  assert.equal(group?.claimId, null);
  if (claimed.outcome === 'claimed') {
    assert.equal(await markClaimedNotificationQueued({ repository, claim: claimed.claim, nowMs: () => NOW_MS, jobs: [] }), null);
  }
  assert.equal((await update()).response.buyerOrderShippedEmailState, undefined);
});

test('uncertain historical shipment state cannot be resent by toggling the status', async (context) => {
  const { repository, update } = fixture(context);
  await update();
  const group = (await repository.notificationOutbox.get(key.path, 'shipped'))!;
  await repository.notificationOutbox.compareAndSet({ expected: group, nowMs: NOW_MS, changes: {
    state: 'failed', nextAttemptAtMs: null, lastErrorCode: 'legacy_shipped_delivery_unknown',
    entries: group.entries.map((entry) => ({ ...entry, state: 'failed', errorCode: 'legacy_shipped_delivery_unknown' })),
  } });
  assert.equal((await update()).response.buyerOrderShippedEmailState, 'pending');
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.state, 'failed');
  await update({ status: 'Preparing' });
  assert.equal((await update({ jobId: NEXT_JOB_ID })).decision.kind, 'skip');
  assert.equal((await repository.notificationOutbox.get(key.path, 'shipped'))?.generation, group.generation);
});
