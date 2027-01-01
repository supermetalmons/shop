import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR } from '../../../../shared/stripeCheckoutFulfillmentJob.ts';
import { STRIPE_CHECKOUT_STATUS } from '../../../../shared/stripeCheckoutSession.ts';
import { commerceKeys } from '../src/commerceRepository.ts';
import { emptyReconciliationResult } from '../src/reconciliationResult.ts';
import { idleCommerceJobs } from '../src/scheduledCommerce.ts';
import { STRIPE_FULFILLMENT_REQUEUE_AFTER_MS } from '../src/stripeCheckoutReconciliation.ts';
import { RECEIPT_CLAIM_WORKFLOW_WINDOW_MS } from '../src/stripeReceiptClaimWorkflowState.ts';
import { runScheduledReconciliations } from '../src/workerScheduled.ts';
import {
  createCommerceD1Harness, seedCommerceDocument, seedNotificationOutbox, seedPackStatusOutbox,
  type CommerceD1CallObservation,
} from './commerceD1Harness.ts';

const now = 1_800_000_000_000;
const jobs = ['stripe', 'stripeNotifications', 'shippedNotifications', 'notifications', 'packStatus'];

function fixture(t: TestContext, options: Parameters<typeof createCommerceD1Harness>[0] = {}) {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: call => calls.push(call), ...options });
  t.after(() => harness.database.close());
  const idle = (time: number) => idleCommerceJobs(harness.db, t.signal, time);
  return { ...harness, idle, calls };
}

const noop = async () => emptyReconciliationResult();
const overrides = { ops: noop, ethereumReveal: noop, ethereum: noop, passkeyMints: noop };

test('one indexed Commerce read checks Stripe and the outboxes without scanning receipt history', async t => {
  const { database, idle, calls } = fixture(t);
  assert.deepEqual(await idle(now), new Set(jobs));
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, 'first');
  assert.match(call.sql, /commerce_runtime_authority/);
  assert.doesNotMatch(call.sql, /receipt_claim|storage_mode/);
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${call.sql}`).all().map(row => row.detail).join('\n');
  assert.doesNotMatch(plan, /USE TEMP B-TREE|SCAN /);
  for (const index of ['commerce_stripe_checkout_state_reconciliation_due', 'commerce_notification_outbox_family_due',
    'commerce_notification_outbox_stripe_due_at', 'commerce_pack_status_outbox_due']) assert.ok(plan.includes(index), index);
});

test('each notification family and pack status wakes only its own handler at the retry deadline', async t => {
  const harness = fixture(t);
  const dropId = 'card_nft_2';
  const delivery = commerceKeys.deliveryOrder(dropId, '7');
  const checkout = commerceKeys.stripeCheckout(dropId, 'cs_test');
  seedCommerceDocument(harness, { key: delivery, data: { status: 'ready_to_ship', deliveryId: 7, dropId } });
  seedCommerceDocument(harness, { key: checkout, data: { status: 'fulfilled' } });
  for (const [index, family] of (['ready', 'shipped', 'stripe_terminal'] as const).entries()) {
    const key = family === 'stripe_terminal' ? checkout : delivery;
    seedNotificationOutbox(harness, {
      parentPath: key.path, family, dropId, generation: crypto.randomUUID(), revision: 1, state: 'pending',
      outcome: family === 'stripe_terminal' ? 'fulfilled' : null, nextAttemptAtMs: now + index,
      entries: [{ kind: family === 'shipped' ? 'buyer_order_shipped' : 'buyer_order_received',
        idempotencyKey: `${dropId}:${key.documentId}:${family === 'shipped' ? 'order_shipped' : 'order_received'}`,
        jobId: crypto.randomUUID(), state: 'pending' }],
      claimId: null, claimExpiresAtMs: null, attemptCount: 0, retryUntilMs: now + 1000,
      createdAtMs: now, updatedAtMs: now, lastErrorCode: null,
    });
  }
  seedPackStatusOutbox(harness, {
    parentPath: delivery.path, dropId, generation: crypto.randomUUID(), state: 'pending', revision: 1,
    failureCount: 0, nextAttemptAtMs: now + 3, completedAtMs: null, failedAtMs: null, lastErrorCode: null,
    createdAtMs: now, updatedAtMs: now,
  });
  const expected = new Set(jobs);
  assert.deepEqual(await harness.idle(now - 1), expected);
  for (const [i, job] of ['notifications', 'shippedNotifications', 'stripeNotifications', 'packStatus'].entries()) {
    expected.delete(job);
    assert.deepEqual(await harness.idle(now + i), expected);
  }
});

test('an idle shared probe still runs receipt failure discovery on every tick', async t => {
  const harness = fixture(t);
  t.mock.method(console, 'log', () => {});
  seedCommerceDocument(harness, {
    key: commerceKeys.claimCode('ABCDEF-1234567890'),
    data: {
      namespace: 'stripe_receipt_v1', status: 'processing', dropId: 'card_nft_2', deliveryId: 7,
      boxId: 16, recipient: '1'.repeat(32), processingStartedAt: now - RECEIPT_CLAIM_WORKFLOW_WINDOW_MS,
    },
  });
  const sent: unknown[] = [];
  const env = { COMMERCE_DB: harness.db, NOTIFICATION_EMAIL_QUEUE: { sendBatch: async (batch: unknown[]) => sent.push(...batch) } };
  let time = now - 1;
  t.mock.method(Date, 'now', () => time);
  await runScheduledReconciliations(env as unknown as Env, t.signal, overrides);
  assert.equal(sent.length, 0);
  time = now;
  await runScheduledReconciliations(env as unknown as Env, t.signal, overrides);
  assert.equal(sent.length, 1);
});

for (const probeFails of [false, true]) test(`due Stripe checkout reaches the queue once with a ${probeFails ? 'failed' : 'healthy'} probe`, async t => {
  const errors: unknown[] = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (entry: unknown) => errors.push(entry));
  t.mock.method(Date, 'now', () => now);
  const harness = fixture(t);
  seedCommerceDocument(harness, {
    key: commerceKeys.stripeCheckout('drop', 'cs_test'), data: {
      fulfillmentProcessor: STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR,
      lastStripeWebhookEventId: 'evt_test', status: STRIPE_CHECKOUT_STATUS.FULFILLMENT_PENDING,
      updatedAt: now - STRIPE_FULFILLMENT_REQUEUE_AFTER_MS,
    },
  });
  assert.deepEqual(await harness.idle(now - 1), new Set(jobs));
  if (probeFails) {
    t.mock.method(harness.db, 'prepare', () => { throw new Error('private SQL details'); }, { times: 1 });
  }
  const sent: unknown[] = [];
  const env = { COMMERCE_DB: harness.db, STRIPE_FULFILLMENT_QUEUE: { send: async (job: unknown) => { sent.push(job); } } };
  await runScheduledReconciliations(env as unknown as Env, t.signal, overrides);
  assert.equal(sent.length, 1);
  assert.deepEqual(errors, probeFails ? [{ event: 'commerce_scheduler_probe_failed', error: { name: 'Error' } }] : []);
});

test('an older schema or an aborted read cannot masquerade as idle', async t => {
  const { idle } = fixture(t, { commerceStorageRetirementMigration: false });
  await assert.rejects(idle(now), { code: 'unavailable' });
  const { db } = fixture(t);
  const controller = new AbortController();
  const interrupted = idleCommerceJobs(db, controller.signal, now);
  controller.abort(new Error('cancelled'));
  await assert.rejects(interrupted, /cancelled/);
});
