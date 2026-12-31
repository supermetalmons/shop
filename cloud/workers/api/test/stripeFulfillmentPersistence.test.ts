import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStripeCheckoutStateRow } from '../../../../shared/stripeCheckoutState.ts';
import { commerceKeys, D1CommerceRepository } from '../src/commerceRepository.ts';
import {
  markStripeCheckoutFulfillmentFailed,
  markStripeCheckoutFulfillmentFulfilled,
} from '../src/stripeCheckout/store.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';

test('fulfillment replaces manual review, checkout metadata and lifecycle state in one commit', async context => {
  const harness = createCommerceD1Harness();
  const { database, db } = harness;
  context.after(() => database.close());
  const repository = new D1CommerceRepository(db);
  const key = commerceKeys.stripeCheckout('drop', 'cs_review');
  const now = 1_800_000_000_000;
  const commerce = { repository, nowMs: () => now };
  const historical = { provider: { retained: [false, null, 0] } };
  seedCommerceDocument(harness, { key, data: {
    status: 'processing', processingAttemptId: 'current', processingStartedAt: now - 100,
    processingLeaseExpiresAt: now + 100, processingAttemptCount: 2,
    metadataId: 7, historical, lastRetryableFulfillmentAttempt: 1,
  } });
  const persisted = () => {
    const row = database.prepare(`SELECT document_json, version, state.*
      FROM commerce_documents JOIN commerce_stripe_checkout_state AS state USING (document_path)
      WHERE document_path = ?`).get(key.path);
    assert.ok(row);
    const state = parseStripeCheckoutStateRow(row);
    assert.equal(state.documentVersion, row.version);
    return { metadata: JSON.parse(String(row.document_json)), state };
  };
  const notification = () => repository.notificationOutbox.get(key.path, 'stripe_terminal');
  await markStripeCheckoutFulfillmentFailed(commerce, key, 'requires review', {
    processingAttemptId: 'current', summarizeError: String,
  });
  const failed = persisted();
  const review = await notification();
  assert.ok(review);
  assert.equal(review.outcome, 'manual_review');
  assert.equal(failed.state.status, 'fulfillment_failed');
  assert.equal(failed.state.processingAttemptId, null);
  assert.equal(failed.state.processingLeaseExpiresAt, null);
  assert.equal(failed.metadata.manualRefundReviewRequired, true);
  assert.equal(failed.metadata.lastFulfillmentError, 'requires review');

  const finish = () => markStripeCheckoutFulfillmentFulfilled(commerce, key, {
    deliveryId: 123, metadataIds: [7, 8], receiptTx: null,
  });
  database.exec(`CREATE TRIGGER reject_replacement AFTER UPDATE ON commerce_notification_outbox
    WHEN OLD.outcome = 'manual_review' AND NEW.outcome = 'fulfilled'
    BEGIN SELECT RAISE(ABORT, 'outbox replacement failed'); END`);
  await assert.rejects(finish(), /outbox replacement failed/);
  assert.deepEqual(persisted(), failed);
  assert.deepEqual(await notification(), review);

  database.exec('DROP TRIGGER reject_replacement');
  assert.deepEqual(await finish(), { status: 'fulfilled' });
  const { metadata, state } = persisted();
  assert.equal(state.documentVersion, failed.state.documentVersion + 1);
  assert.equal(state.status, 'fulfilled');
  assert.equal(state.processingStartedAt, now - 100);
  assert.equal(state.processingAttemptCount, 2);
  assert.equal(state.lastRetryableFulfillmentAttempt, null);
  assert.equal(state.updatedAt, now + 1);
  assert.deepEqual(metadata, {
    deliveryId: 123, metadataIds: [7, 8], quantity: 2, receiptTx: null, historical, fulfilledAt: state.updatedAt,
  });
  const fulfilled = await notification();
  assert.ok(fulfilled);
  assert.equal(fulfilled.outcome, 'fulfilled');
  assert.notEqual(fulfilled.generation, review.generation);
  assert.equal(fulfilled.revision, review.revision + 1);
});
