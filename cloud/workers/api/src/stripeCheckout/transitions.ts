import { DMX_STRIPE_FULFILLMENT_MODE } from '../../../../../shared/ethereum/dmxStripe.js';
import { STRIPE_CHECKOUT_STATUS as STATUS } from '../../../../../shared/stripeCheckoutSession.js';
import {
  STRIPE_FAILURE_FIELDS,
  STRIPE_LEASE_FIELDS,
  stripeWebhookTransition,
  type StripeWebhookAction,
  type StripeWebhookTransition,
} from '../../../../../shared/stripeWebhook.js';
import { commerceFieldValue, type CommerceDocumentKey } from '../commerceRepositoryTypes.js';
import { commerceTimestamp } from '../commerceTransactions.js';
import {
  validateStripeCheckoutForFulfillment,
  type ValidatedStripeCheckoutRecord,
} from './commerce.js';
import type { StripeCheckoutSnapshot, StripeCheckoutUpdate, StripeCheckoutWebhookUpdate } from './repository.js';
import { STRIPE_CHECKOUT_PROCESSING_LEASE_MS } from './contract.js';

type Checkout = StripeCheckoutSnapshot | null;
type Skipped = 'already_fulfilled' | 'stale_processing_attempt';
type AttemptTransition<Result extends string> = StripeFulfillmentTransition<{ status: Result | Skipped }>;

type FulfillmentChange =
  | {
      notification?: never;
      update?: StripeCheckoutUpdate & { status?: typeof STATUS.PROCESSING | typeof STATUS.FULFILLMENT_PENDING };
    }
  | {
      notification: 'fulfilled';
      update: StripeCheckoutUpdate & { status: typeof STATUS.FULFILLED; deliveryId: number };
    }
  | {
      notification: 'manual_review';
      update: StripeCheckoutUpdate & { status: typeof STATUS.FULFILLMENT_FAILED; manualRefundReviewRequired: true };
    };

export type StripeFulfillmentTransition<Result> = { value: Result } & FulfillmentChange;

export type StripeCheckoutFulfillmentStartSkippedReason = 'already_fulfilled' | 'processing' | 'not_pending' | 'failed';
export type StripeCheckoutFulfillmentStart =
  | {
      started: true;
      checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
      checkout: ValidatedStripeCheckoutRecord;
      variantKey?: string;
      processingAttemptId: string;
    }
  | { started: false; reason: StripeCheckoutFulfillmentStartSkippedReason };

export type StripeCheckoutFulfillmentCompletionFields = {
  fulfillmentCompletedBy: string;
  fulfillmentCompletedAt?: number;
};

export type StripeFulfillmentDelivery = {
  deliveryId: number;
  metadataId?: number;
  metadataIds?: number[];
  receiptTx?: string | null;
  processingAttemptId?: string;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
};

const dmxAttention = {
  manualRefundReviewRequired: true,
  manualRefundReviewReason: 'dmx_allocation_activation_attention',
} as const;

function clear<Field extends StripeWebhookTransition['deleteFields'][number]>(fields: readonly Field[]) {
  const updates: Partial<Record<Field, ReturnType<typeof commerceFieldValue.delete>>> = {};
  for (const field of fields) updates[field] = commerceFieldValue.delete();
  return updates;
}

function leaseExpired(checkout: StripeCheckoutSnapshot, nowMs: number): boolean {
  const { processingLeaseExpiresAt: expires, processingStartedAt: started } = checkout.state;
  if (expires) return expires <= nowMs;
  return Boolean(started && nowMs - started >= STRIPE_CHECKOUT_PROCESSING_LEASE_MS);
}

function staleAttempt(checkout: Checkout, processingAttemptId?: string): boolean {
  return Boolean(processingAttemptId && checkout?.state.processingAttemptId !== processingAttemptId);
}

function skipAttempt(checkout: Checkout, processingAttemptId?: string): Skipped | undefined {
  if (checkout?.state.status === STATUS.FULFILLED) return 'already_fulfilled';
  if (staleAttempt(checkout, processingAttemptId)) return 'stale_processing_attempt';
}

function retryFields(attempt: number, error: unknown) {
  return {
    lastRetryableFulfillmentAttempt: attempt,
    lastRetryableFulfillmentError: error,
    lastRetryableFulfillmentErrorAt: commerceFieldValue.serverTimestamp(),
    updatedAt: commerceFieldValue.serverTimestamp(),
  };
}

export function normalizedMetadataIds(metadataIds: unknown, metadataId: unknown): number[] {
  if (Array.isArray(metadataIds)) {
    const ids = metadataIds.map(value => Math.floor(Number(value)))
      .filter(value => Number.isFinite(value) && value > 0 && value <= 0xffff_ffff);
    if (ids.length) return ids;
  }
  const legacy = Math.floor(Number(metadataId));
  return Number.isFinite(legacy) && legacy > 0 ? [legacy] : [];
}

export const stripeFulfillmentTransitions = {
  webhook(checkout: StripeCheckoutSnapshot, action: Extract<StripeWebhookAction, { kind: 'enqueue' }>): {
    value: Pick<StripeWebhookTransition, 'outcome' | 'deliveryId'>;
    update: StripeCheckoutWebhookUpdate;
  } {
    const transition = stripeWebhookTransition(checkout.metadata, action, checkout.state.status);
    const update: StripeCheckoutWebhookUpdate = {
      ...transition.fields,
      stripeWebhookEventIds: commerceFieldValue.arrayUnion(action.eventId),
    };
    for (const field of transition.deleteFields) update[field] = commerceFieldValue.delete();
    for (const field of transition.serverTimestampFields) update[field] = commerceFieldValue.serverTimestamp();
    const { outcome, deliveryId } = transition;
    return { value: { outcome, ...(deliveryId ? { deliveryId } : {}) }, update };
  },

  start(checkout: Checkout, input: {
    dropId: string; sessionId: string; expectedLivemode?: boolean; nowMs: number; processingAttemptId: string;
  }): StripeFulfillmentTransition<StripeCheckoutFulfillmentStart> {
    const skip = (reason: StripeCheckoutFulfillmentStartSkippedReason) => ({ value: { started: false as const, reason } });
    if (!checkout) return skip('not_pending');
    switch (checkout.state.status) {
      case STATUS.FULFILLED: return skip('already_fulfilled');
      case STATUS.FULFILLMENT_FAILED: return skip('failed');
      case STATUS.PROCESSING:
        if (!leaseExpired(checkout, input.nowMs)) return skip('processing');
        break;
      case STATUS.FULFILLMENT_PENDING: break;
      default: return skip('not_pending');
    }

    const { dropId, sessionId, expectedLivemode, nowMs, processingAttemptId } = input;
    const variantKey = String(checkout.metadata.variantKey || '').trim();
    const variant = variantKey ? { variantKey } : {};
    const validated = validateStripeCheckoutForFulfillment(checkout, { dropId, sessionId, expectedLivemode, ...variant });
    return {
      value: { started: true, checkoutKey: checkout.key, checkout: validated, ...variant, processingAttemptId },
      update: {
        ...clear(STRIPE_FAILURE_FIELDS),
        ...(checkout.metadata.dmxAllocationAttention === true ? {
          ...dmxAttention, lastFulfillmentError: checkout.metadata.lastFulfillmentError,
        } : {}),
        status: STATUS.PROCESSING,
        processingStartedAt: commerceFieldValue.serverTimestamp(),
        processingAttemptCount: commerceFieldValue.increment(1),
        processingAttemptId,
        processingLeaseExpiresAt: commerceTimestamp(nowMs + STRIPE_CHECKOUT_PROCESSING_LEASE_MS),
        updatedAt: commerceFieldValue.serverTimestamp(),
      },
    };
  },

  recordRetry(checkout: Checkout, input: {
    processingAttemptId?: string; attempt: number; error: unknown; nextRetryAtMs: number;
  }): StripeFulfillmentTransition<'recorded' | 'stale'> {
    if (staleAttempt(checkout, input.processingAttemptId)) return { value: 'stale' };
    return {
      value: 'recorded',
      update: { ...retryFields(input.attempt, input.error), nextFulfillmentRetryAt: commerceTimestamp(input.nextRetryAtMs) },
    };
  },

  release(checkout: Checkout, input: {
    processingAttemptId: string; attempt: number; summarizeError: () => unknown;
  }): AttemptTransition<'released'> {
    const status = skipAttempt(checkout, input.processingAttemptId);
    if (status) return { value: { status } };
    return {
      value: { status: 'released' },
      update: {
        ...clear(STRIPE_LEASE_FIELDS),
        ...retryFields(input.attempt, input.summarizeError()),
        status: STATUS.FULFILLMENT_PENDING,
        nextFulfillmentRetryAt: commerceFieldValue.delete(),
        processingStartedAt: commerceFieldValue.delete(),
      },
    };
  },

  attention(checkout: Checkout, processingAttemptId: string, reason: string): StripeFulfillmentTransition<boolean> {
    if (skipAttempt(checkout, processingAttemptId)) return { value: false };
    if (checkout?.metadata.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) throw new Error('Invalid DMX attention marker.');
    return {
      value: true,
      update: {
        ...dmxAttention,
        dmxAllocationAttention: true,
        lastFulfillmentError: { code: 'failed-precondition', message: reason },
        updatedAt: commerceFieldValue.serverTimestamp(),
      },
    };
  },

  fail(checkout: Checkout, input: {
    processingAttemptId?: string; error: unknown; sessionIdentity?: { dropId: string; sessionId: string };
  }): AttemptTransition<'failed'> {
    const status = skipAttempt(checkout, input.processingAttemptId);
    if (status) return { value: { status } };
    const { sessionIdentity } = input;
    return {
      value: { status: 'failed' },
      notification: 'manual_review',
      update: {
        ...clear(STRIPE_LEASE_FIELDS),
        ...(sessionIdentity ? { dropId: sessionIdentity.dropId, sessionId: sessionIdentity.sessionId } : {}),
        status: STATUS.FULFILLMENT_FAILED,
        failedAt: commerceFieldValue.serverTimestamp(),
        lastFulfillmentError: input.error,
        manualRefundReviewRequired: true,
        manualRefundReviewReason: 'fulfillment_failed_after_payment',
        dmxAllocationAttention: commerceFieldValue.delete(),
        nextFulfillmentRetryAt: commerceFieldValue.delete(),
        updatedAt: commerceFieldValue.serverTimestamp(),
      },
    };
  },

  fulfill(checkout: Checkout, delivery: StripeFulfillmentDelivery): AttemptTransition<'fulfilled'> {
    const status = delivery.processingAttemptId && skipAttempt(checkout, delivery.processingAttemptId);
    if (status) return { value: { status } };
    const { deliveryId, receiptTx, fulfillmentCompletionFields: completion } = delivery;
    const metadataIds = normalizedMetadataIds(delivery.metadataIds, delivery.metadataId);
    return {
      value: { status: 'fulfilled' },
      notification: 'fulfilled',
      update: {
        ...clear(STRIPE_FAILURE_FIELDS),
        ...clear(STRIPE_LEASE_FIELDS),
        dmxAllocationAttention: commerceFieldValue.delete(),
        status: STATUS.FULFILLED,
        deliveryId,
        ...(metadataIds.length ? {
          metadataId: metadataIds.length === 1 ? metadataIds[0] : commerceFieldValue.delete(),
          metadataIds, quantity: metadataIds.length,
        } : {}),
        ...(typeof receiptTx === 'string' || receiptTx === null ? { receiptTx } : {}),
        ...(completion ? {
          fulfillmentCompletedBy: completion.fulfillmentCompletedBy,
          fulfillmentCompletedAt: completion.fulfillmentCompletedAt ?? commerceFieldValue.serverTimestamp(),
        } : {}),
        fulfilledAt: commerceFieldValue.serverTimestamp(),
        updatedAt: commerceFieldValue.serverTimestamp(),
      },
    };
  },
};
