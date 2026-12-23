import assert from 'node:assert/strict';
import test from 'node:test';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';
import { setDeliveryOrderFulfillment } from '../src/deliveryOrderCommerce.ts';
import { persistFulfillmentShipStationLabel } from '../src/shipstation/labelStore.ts';
import { persistFulfillmentShipStationShipment, retireObsoleteShipStationLabel } from '../src/shipstation/shipmentStore.ts';
import { publishBuyerOrderShippedNotification, publishBuyerOrderShippedNotificationDetailed, reconcilePendingShippedNotifications } from '../src/buyerOrderShippedOutbox.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import type { NotificationEmailJobV1 } from '../../../../shared/notificationEmailJob.ts';
import { claimNotificationOutbox, markClaimedNotificationQueued } from '../src/notificationOutboxStore.ts';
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
    const label = { shipmentId: 'previous', labelId: 'old', status: 'voided', carrierCode: 'stamps_com', trackingNumber: 'TRACK1' };
    const shipmentId = 'current';
    const claim = { claimId: 'claim', claimedBy: 'staff' };
    await repository.run(NOW_MS, unit => unit.update(key, {
      shipstation: { label, ...(mode === 'new shipment' ? claim : { shipmentId }) },
    }));
    const args = { common: { repository, nowMs: NOW_MS, signal }, dropId: DROP_ID, deliveryId: 7, wallet: 'staff', shipmentId };
    if (mode === 'new shipment') {
      await persistFulfillmentShipStationShipment({ ...args, claimId: claim.claimId, externalShipmentId: 'external', packageCount: 1 });
    } else if (mode === 'replacement label') {
      await persistFulfillmentShipStationLabel({ ...args, result: { label: { labelId: 'new', shipmentId, status: 'completed' } } });
    } else {
      await retireObsoleteShipStationLabel({ ...args, labelId: label.labelId });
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
