import type { D1CommerceRepository, CommerceUnitOfWork } from '../commerceRepository.js';
import { runCommerceTransaction } from '../commerceTransactions.js';
import { enqueueStripeTerminalNotifications } from './notificationOutboxState.js';
import type { StripeFulfillmentTransition } from './transitions.js';
import type { CommerceDocumentKey } from '../commerceRepositoryTypes.js';
import type { StripeCheckoutSnapshot } from './repository.js';
import type { StripeCheckoutStatus } from '../../../../../shared/stripeCheckoutState.js';
import { STRIPE_CHECKOUT_STATUS } from '../../../../../shared/stripeCheckoutStatus.js';
import { validateStripeCheckoutDocumentData, type StripeCheckoutDocumentData } from '../../../../../shared/stripeWebhook.js';
import { StripeCheckoutFulfillmentError } from './errors.js';

export type StripeCheckoutCommerceContext = {
  repository: Pick<D1CommerceRepository, 'get' | 'run' | 'notificationOutbox' | 'stripeCheckouts'>;
  nowMs: () => number;
  signal?: AbortSignal;
};

export type ValidatedStripeCheckoutRecord = StripeCheckoutDocumentData & {
  key: CommerceDocumentKey<'stripe_checkout'>;
  status: StripeCheckoutStatus;
};

export function validateStripeCheckoutForFulfillment(
  record: StripeCheckoutSnapshot,
  expected: { dropId: string; sessionId: string; variantKey?: string; expectedLivemode?: boolean },
): ValidatedStripeCheckoutRecord {
  try {
    const { status } = record.state;
    const checkout = validateStripeCheckoutDocumentData({ ...expected, checkout: record.metadata, status });
    return { ...checkout, key: record.key, status };
  } catch (error) {
    throw new StripeCheckoutFulfillmentError(
      'failed-precondition',
      error instanceof Error ? error.message : String(error),
      { dropId: expected.dropId, sessionId: expected.sessionId },
    );
  }
}

export async function applyStripeCheckoutTransition<T>(
  transaction: CommerceUnitOfWork,
  key: CommerceDocumentKey<'stripe_checkout'>,
  before: StripeCheckoutSnapshot | null,
  transition: StripeFulfillmentTransition<T>,
  commerce: StripeCheckoutCommerceContext,
): Promise<T> {
  const { update, notification, value } = transition;
  if (!update) return value;

  if (update.status === STRIPE_CHECKOUT_STATUS.FULFILLMENT_FAILED) {
    await transaction.stripeCheckouts.mergeFailure(key, update);
  } else {
    await transaction.stripeCheckouts.update(key, update);
  }
  if (notification) {
    await enqueueStripeTerminalNotifications({
      transaction, key, before, outcome: notification,
      deliveryId: notification === 'fulfilled' ? update.deliveryId : undefined,
      nowMs: commerce.nowMs(),
    });
  }
  return value;
}

export function runStripeCheckoutTransition<T>(
  commerce: StripeCheckoutCommerceContext,
  key: CommerceDocumentKey<'stripe_checkout'>,
  decide: (checkout: StripeCheckoutSnapshot | null) => StripeFulfillmentTransition<T>,
): Promise<T> {
  return runCommerceTransaction(commerce, async tx => {
    const checkout = await tx.stripeCheckouts.get(key);
    return applyStripeCheckoutTransition(tx, key, checkout, decide(checkout), commerce);
  }, { shouldRetry: error => error.code === 'aborted' });
}
