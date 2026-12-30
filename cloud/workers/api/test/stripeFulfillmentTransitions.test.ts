import assert from 'node:assert/strict';
import test from 'node:test';
import { commerceKeys } from '../src/commerceRepository.ts';
import { isCommerceDeleteField, isCommerceTimestamp } from '../src/commerceRepositoryTypes.ts';
import { stripeCheckoutRecord } from '../src/stripeCheckout/commerce.ts';
import { stripeFulfillmentTransitions as transitions } from '../src/stripeCheckout/transitions.ts';

const processingAttemptId = 'current';

function checkout(status: string, attempt = processingAttemptId) {
  const key = commerceKeys.stripeCheckout('drop', 'cs_session');
  return stripeCheckoutRecord(key, {
    key, version: 1, processedAt: null, createTime: '', updateTime: '',
    data: { status, processingAttemptId: attempt },
  });
}

test('inline retries keep the lease, queue retries release it, and terminal states keep the start time', () => {
  const current = checkout('processing');
  const attempt = { processingAttemptId, attempt: 1, error: 'transient' };
  const retry = transitions.recordRetry(current, { ...attempt, nextRetryAtMs: 1000 });
  assert.equal(retry.value, 'recorded');
  assert.ok(isCommerceTimestamp(retry.update?.nextFulfillmentRetryAt));
  assert.equal(retry.update?.processingAttemptId, undefined);
  assert.equal(retry.update?.processingLeaseExpiresAt, undefined);
  assert.equal(retry.notification, undefined);
  const release = transitions.release(current, { ...attempt, summarizeError: () => attempt.error });
  assert.equal(release.update?.status, 'fulfillment_pending');
  assert.ok(isCommerceDeleteField(release.update.processingStartedAt));
  assert.equal(release.notification, undefined);

  const failed = transitions.fail(current, attempt);
  const fulfilled = transitions.fulfill(current, { processingAttemptId, deliveryId: 1 });
  assert.equal(failed.notification, 'manual_review');
  assert.equal(fulfilled.notification, 'fulfilled');
  for (const outcome of [failed, fulfilled]) assert.equal(outcome.update.processingStartedAt, undefined);
  for (const outcome of [release, failed, fulfilled]) {
    assert.ok(isCommerceDeleteField(outcome.update?.processingAttemptId));
    assert.ok(isCommerceDeleteField(outcome.update?.processingLeaseExpiresAt));
    assert.ok(isCommerceDeleteField(outcome.update?.nextFulfillmentRetryAt));
  }
});

for (const [status, expected] of [['processing', 'stale_processing_attempt'], ['fulfilled', 'already_fulfilled']]) {
  test(`late completion against a ${status} checkout plans no writes or notifications`, () => {
    const current = checkout(status, 'replacement');
    const skip = { value: { status: expected } };
    assert.deepEqual(transitions.fail(current, { processingAttemptId, error: 'late' }), skip);
    assert.deepEqual(transitions.fulfill(current, { processingAttemptId, deliveryId: 1 }), skip);
    assert.deepEqual(transitions.release(current, { processingAttemptId, attempt: 1, summarizeError: () => assert.fail() }), skip);
    assert.deepEqual(transitions.attention(current, processingAttemptId, 'late'), { value: false });
    assert.deepEqual(transitions.recordRetry(current, {
      processingAttemptId, attempt: 1, error: 'late', nextRetryAtMs: 1000,
    }), { value: 'stale' });
  });
}
