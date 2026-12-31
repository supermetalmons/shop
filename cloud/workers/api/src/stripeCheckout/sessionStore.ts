import {
  StripeCheckoutSessionError,
  type StripeCheckoutCreatedDocument,
} from '../../../../../shared/stripeCheckoutSession.js';
import type { StripeWebhookAction, StripeWebhookTransition } from '../../../../../shared/stripeWebhook.js';
import { stripeFulfillmentTransitions } from './transitions.js';
import {
  CommerceRepositoryError,
  commerceFieldValue,
  commerceKeyFromPath,
  commerceKeys,
  type CommerceDocumentKey,
} from '../commerceRepository.js';
import { runCommerceTransaction, type CommerceTransactionTarget } from '../commerceTransactions.js';
import type { StripeCheckoutCreate, StripeReconciliationFailure } from './repository.js';

type StripeCheckoutIdentity = { dropId: string; sessionId: string };

export function stripeCheckoutCreateInput(document: StripeCheckoutCreatedDocument): StripeCheckoutCreate {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = document;
  return fields;
}

export function stripeCheckoutKeyFromPath(path: string): CommerceDocumentKey<'stripe_checkout'> {
  const key = commerceKeyFromPath(path);
  if (!key || key.kind !== 'stripe_checkout') {
    throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe checkout document path.');
  }
  return { ...key, kind: key.kind };
}

export function createStripeCheckoutDocument(
  commerce: CommerceTransactionTarget,
  key: CommerceDocumentKey<'stripe_checkout'>,
  document: StripeCheckoutCreate,
): Promise<void> {
  return runCommerceTransaction(commerce, async (transaction) => {
    const existing = await transaction.stripeCheckouts.get(key);
    if (existing) {
      if (
        existing.metadata.operationId === document.operationId &&
        existing.metadata.sessionId === document.sessionId &&
        existing.metadata.dropId === document.dropId
      ) return;
      throw new StripeCheckoutSessionError('failed-precondition', 'Stripe checkout operation conflicts with an existing session.');
    }
    await transaction.stripeCheckouts.create(key, document);
  }, { shouldRetry: (error) => error.code === 'aborted' });
}

export function applyStripeCheckoutWebhook(
  action: Extract<StripeWebhookAction, { kind: 'enqueue' }>,
  commerce: CommerceTransactionTarget,
): Promise<Pick<StripeWebhookTransition, 'outcome' | 'deliveryId'>> {
  const key = commerceKeys.stripeCheckout(action.dropId, action.sessionId);
  return runCommerceTransaction(commerce, async transaction => {
    const document = await transaction.stripeCheckouts.get(key);
    if (!document) throw new Error('Stripe checkout session was not created by this app');
    const { value, update } = stripeFulfillmentTransitions.webhook(document, action);
    await transaction.stripeCheckouts.applyWebhook(key, update);
    return value;
  });
}

export function markStripeCheckoutReenqueued(
  commerce: CommerceTransactionTarget,
  identity: StripeCheckoutIdentity,
): Promise<void> {
  return runCommerceTransaction(commerce, (transaction) => transaction.stripeCheckouts.update(
    commerceKeys.stripeCheckout(identity.dropId, identity.sessionId),
    {
      fulfillmentQueueReenqueuedAt: commerceFieldValue.serverTimestamp(),
      updatedAt: commerceFieldValue.serverTimestamp(),
    },
  ), { shouldRetry: (error) => error.code === 'aborted' });
}

export function recordStripeCheckoutReconciliationFailure(
  commerce: CommerceTransactionTarget,
  identity: StripeCheckoutIdentity,
  failure: StripeReconciliationFailure,
): Promise<void> {
  return runCommerceTransaction(commerce, (transaction) => transaction.stripeCheckouts.update(
    commerceKeys.stripeCheckout(identity.dropId, identity.sessionId),
    {
      lastFulfillmentReconciliationError: failure,
      lastFulfillmentReconciliationErrorAt: commerceFieldValue.serverTimestamp(),
      updatedAt: commerceFieldValue.serverTimestamp(),
    },
  ), { shouldRetry: (error) => error.code === 'aborted' });
}
