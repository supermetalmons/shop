import assert from 'node:assert/strict';
import test from 'node:test';
import { stripeCheckoutOperationState } from '../../../src/api/commerce.ts';
import { ProfileApiError } from '../../../src/api/transport.ts';
import { transitionCheckout, type CheckoutEvent, type StripeCheckoutState } from '../../../src/shop/purchase/stripeCheckoutState.ts';

const href = 'https://mons.shop/little_swag_hoodies#art';
const request = { dropId: 'little_swag_hoodies', quantity: 1, variantKey: 'M', returnUrl: href };
const attempt = Symbol();
const operation = stripeCheckoutOperationState(null, request, null, () => 'first');
const idle: StripeCheckoutState = { phase: 'idle' };
const preparing = transitionCheckout(idle, { type: 'start', attempt });
const creating = transitionCheckout(preparing, { type: 'request', attempt, operation });
const bound = transitionCheckout(creating, { type: 'credential', attempt, subject: 'buyer' });
const waiting = transitionCheckout(bound, { type: 'wait', attempt });
const redirecting = transitionCheckout(bound, { type: 'redirect', attempt });

test('only a completed session can wait or redirect, and waiting preserves the original stop deadline', () => {
  assert.equal(preparing.phase, 'preparing');
  assert.equal(creating.phase, 'creating');
  assert.equal(waiting.phase, 'waiting');
  assert.equal(redirecting.phase, 'redirecting');
  assert.equal(transitionCheckout(preparing, { type: 'redirect', attempt }), preparing);
  assert.equal(transitionCheckout(creating, { type: 'timeout', attempt }), creating);
  assert.equal(transitionCheckout(waiting, { type: 'interrupted', attempt, href }), waiting);
  assert.equal(transitionCheckout(redirecting, { type: 'wait', attempt }), redirecting);
  for (const state of [waiting, redirecting]) {
    assert.equal(transitionCheckout(state, { type: 'stop', attempt, href }), state);
    const slow = transitionCheckout(state, { type: 'timeout', attempt });
    assert.deepEqual(slow, { ...state, canStop: true });
    assert.deepEqual(transitionCheckout(slow, { type: 'stop', attempt, href }),
      { phase: 'retryable', operation: bound.operation, href });
  }
  const slow = transitionCheckout(waiting, { type: 'timeout', attempt });
  assert.deepEqual(transitionCheckout(slow, { type: 'redirect', attempt }), { ...redirecting, canStop: true });
});

test('departure in every active phase forgets the operation and ignores late events', () => {
  for (const state of [preparing, creating, waiting, redirecting]) {
    assert.equal(transitionCheckout(state, { type: 'start', attempt: Symbol() }), state);
    const left = transitionCheckout(state, { type: 'leave', attempt });
    assert.deepEqual(left, idle);
    assert.equal(transitionCheckout(left, { type: 'redirect', attempt }), left);
    assert.equal(transitionCheckout(left, { type: 'failure', attempt, error: new Error(), href }), left);
  }
});

test('stale callbacks cannot change a retry even when it uses the identical operation', () => {
  const retry = transitionCheckout(redirecting, { type: 'interrupted', attempt, href });
  assert.equal(retry.phase, 'retryable');
  assert.equal(retry.operation.authSubject, 'buyer');
  const next = Symbol();
  const newAttempt = transitionCheckout(retry, { type: 'start', attempt: next });
  const retrying = transitionCheckout(newAttempt, { type: 'request', attempt: next, operation: retry.operation });
  const events: CheckoutEvent[] = [
    { type: 'leave', attempt }, { type: 'credential', attempt, subject: 'someone else' },
    { type: 'wait', attempt }, { type: 'redirect', attempt }, { type: 'timeout', attempt },
    { type: 'stop', attempt, href }, { type: 'interrupted', attempt, href },
    { type: 'failure', attempt, error: new Error(), href },
  ];
  const slow = transitionCheckout(transitionCheckout(retrying, { type: 'redirect', attempt: next }), { type: 'timeout', attempt: next });
  for (const event of events) {
    assert.equal(transitionCheckout(retrying, event), retrying);
    assert.equal(transitionCheckout(slow, event), slow);
  }
});

test('retry eligibility follows the credential and failure policy, and expires on leaving the product', () => {
  assert.throws(() => transitionCheckout(bound, { type: 'credential', attempt, subject: 'other' }), ProfileApiError);
  const fail = (error: unknown) => transitionCheckout(bound, { type: 'failure', attempt, error, href });
  assert.deepEqual(fail(new ProfileApiError({ code: 'rejected', message: 'Rejected' })), idle);
  const uncertain = fail(new TypeError('Offline'));
  assert.equal(uncertain.phase, 'retryable');
  assert.equal(uncertain.operation, bound.operation);
  const fragment = transitionCheckout(uncertain, { type: 'navigate', history: true, href: href + 'work' });
  assert.deepEqual(fragment, { ...uncertain, href: href + 'work' });
  assert.deepEqual(transitionCheckout(fragment, { type: 'navigate', history: true, href: href.replace('#art', '?changed') }), idle);
  assert.deepEqual(transitionCheckout(fragment, { type: 'navigate', history: false, href }), idle);
});
