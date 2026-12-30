import { normalizeStripeCheckoutIdentity } from '../../../../../shared/checkoutIdentity.js';
import { DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE, dmxStripeChainIdForDropId, dmxStripeNetwork, parseDmxStripeAllocation,
  type DmxStripeIdentity } from '../../../../../shared/ethereum/dmxStripe.js';
import { dmxAllocationOrderId, type DmxStripeAllocationResult } from '../dmxStripeAllocation.js';
import { STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES } from '../../../../../shared/stripeCheckoutSession.js';
import { validateDmxStripeSessionIdentity } from '../../../../../shared/stripeWebhook.js';
import { commerceKeys } from '../commerceRepository.js';
import type { StripeCheckoutCommerceContext } from './commerce.js';
import { buildStripeOffchainAddressSnapshot, stripeCheckoutSessionOrderHash, validateStripeCheckoutContract,
  type StripeAddressEncryptionResult } from './contract.js';
import { StaleStripeCheckoutProcessingAttemptError, StripeCheckoutFulfillmentError, StripeCheckoutFulfillmentPendingError,
  StripeCheckoutProcessingAttemptOwnershipCheckError } from './errors.js';
import { createOrGetStripeOffchainDeliveryOrder, fetchStripeCheckoutLineItems, fetchStripeCheckoutSession,
  processStripeCheckoutFulfillmentOperation } from './service.js';
import { markDmxStripeAllocationAttention } from './store.js';
import type { StripeCheckoutFulfillmentCompletionFields } from './transitions.js';

async function readDmxStripePayment<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new StripeCheckoutFulfillmentError('unavailable', 'Stripe payment verification is temporarily unavailable.');
  }
}

export async function processDmxStripeCheckoutFulfillment(args: {
  commerce: StripeCheckoutCommerceContext;
  sessionId: string;
  dropId?: string;
  signal: AbortSignal;
  apiKeys: readonly string[];
  encryptAddress: (plaintext: string) => StripeAddressEncryptionResult | null;
  requestAllocation: (input: DmxStripeIdentity & { sessionId: string; quantity: number }) => Promise<DmxStripeAllocationResult>;
  isAlreadyExistsError: (error: unknown) => boolean;
  summarizeError: (error: unknown) => unknown;
  treatRetryableFailureAsTerminal?: boolean;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
  fetchSession?: typeof fetchStripeCheckoutSession;
  fetchLineItems?: typeof fetchStripeCheckoutLineItems;
}) {
  const dropId = args.dropId ?? DMX_STRIPE_DROP_ID;
  const chainId = dmxStripeChainIdForDropId(dropId);
  if (chainId === null) throw new StripeCheckoutFulfillmentError('failed-precondition', 'Invalid DMX product.');
  const network = dmxStripeNetwork(chainId);
  const checkoutKey = commerceKeys.stripeCheckout(dropId, args.sessionId);
  let fetched: Awaited<ReturnType<typeof fetchStripeCheckoutSession>> | undefined;
  return processStripeCheckoutFulfillmentOperation({
    commerce: args.commerce, dropId, sessionId: args.sessionId, checkoutKey, expectedLivemode: network.livemode,
    deps: { signal: args.signal, summarizeError: args.summarizeError },
    treatRetryableFailureAsTerminal: false,
    fulfill: async (checkout, processingAttemptId) => {
      if (checkout.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE || !checkout.dmx || checkout.dmx.chainId !== chainId || checkout.ownerKind !== 'anonymous') {
        throw new StripeCheckoutFulfillmentError('failed-precondition', 'Invalid DMX checkout identity.');
      }
      fetched ??= await readDmxStripePayment(() =>
        (args.fetchSession ?? fetchStripeCheckoutSession)(args.sessionId, args.apiKeys, network.stripeMode, args.signal));
      const { session, stripe } = fetched;
      if (session.id !== args.sessionId) throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout session does not match the order.');
      const lineItems = await readDmxStripePayment(() =>
        (args.fetchLineItems ?? fetchStripeCheckoutLineItems)(stripe, session, args.signal));
      try {
        validateDmxStripeSessionIdentity(session.metadata ?? {}, checkout.dmx);
        const identity = normalizeStripeCheckoutIdentity(session.metadata ?? {});
        if (identity.ownerKind !== 'anonymous' || identity.owner !== checkout.owner || identity.authSubject !== checkout.authSubject) {
          throw new Error('Stripe checkout owner does not match the order.');
        }
        validateStripeCheckoutContract({ session, lineItems,
          expectedUnitAmountCents: checkout.unitAmountCents, expectedQuantity: checkout.quantity,
          expectedLivemode: network.livemode, expectedFulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE });
      } catch (error) {
        throw new StripeCheckoutFulfillmentError('failed-precondition', error instanceof Error ? error.message : 'Invalid Stripe payment.');
      }
      let addressSnapshot: Record<string, unknown>;
      try {
        addressSnapshot = buildStripeOffchainAddressSnapshot({ session, encryptAddress: plaintext => {
          try {
            const encrypted = args.encryptAddress(plaintext);
            if (!encrypted) throw new Error();
            return encrypted;
          } catch {
            throw new StripeCheckoutFulfillmentError('unavailable', 'Shipping address encryption is temporarily unavailable.');
          }
        },
          allowedCountries: STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES });
      } catch (error) {
        if (error instanceof StripeCheckoutFulfillmentError) throw error;
        throw new StripeCheckoutFulfillmentError('failed-precondition', error instanceof Error ? error.message : 'Invalid shipping address.');
      }
      const input = { ...checkout.dmx, sessionId: args.sessionId, quantity: checkout.quantity };
      let allocation: DmxStripeAllocationResult;
      try {
        allocation = await args.requestAllocation(input);
      } catch {
        throw new StripeCheckoutFulfillmentError('unavailable', 'The paid allocation is still being reconciled.');
      }
      if (!allocation || !['pending', 'attention', 'failed', 'ready'].includes(allocation.status)) {
        throw new StripeCheckoutFulfillmentError('unavailable', 'The paid allocation status needs reconciliation.');
      }
      if (allocation.status === 'attention') {
        if (!await markDmxStripeAllocationAttention(args.commerce, checkoutKey, processingAttemptId, allocation.reason)) {
          throw new StaleStripeCheckoutProcessingAttemptError();
        }
      }
      if (allocation.status === 'pending' || allocation.status === 'attention') {
        throw new StripeCheckoutFulfillmentPendingError(allocation.fulfillmentScheduled === true);
      }
      if (allocation.status === 'failed') throw new StripeCheckoutFulfillmentError('failed-precondition', allocation.reason);
      const dmx = parseDmxStripeAllocation({ ...checkout.dmx, ...allocation });
      if (!dmx || dmx.cardIds.length !== checkout.quantity || dmx.orderId !== dmxAllocationOrderId(input)) {
        throw new StripeCheckoutFulfillmentError('unavailable', 'The paid allocation proof needs reconciliation.');
      }
      const result = await createOrGetStripeOffchainDeliveryOrder({
        commerce: args.commerce, checkoutKey, processingAttemptId,
        fulfillmentCompletionFields: args.fulfillmentCompletionFields,
        isAlreadyExistsError: args.isAlreadyExistsError,
        order: { dropId, owner: checkout.owner, ownerKind: 'anonymous', authSubject: checkout.authSubject,
          fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, dmx, metadataIds: dmx.cardIds,
          orderHashHex: stripeCheckoutSessionOrderHash(args.sessionId, network.livemode).toString('hex'),
          stripeSession: session, addressSnapshot },
      }).catch((error: unknown) => {
        if (error instanceof StaleStripeCheckoutProcessingAttemptError || error instanceof StripeCheckoutProcessingAttemptOwnershipCheckError) throw error;
        throw new StripeCheckoutFulfillmentError('unavailable', 'The physical order publication is still being reconciled.');
      });
      if (result.checkoutStatus === 'stale_processing_attempt') throw new StaleStripeCheckoutProcessingAttemptError();
      return { dropId, deliveryId: result.deliveryId, metadataIds: dmx.cardIds };
    },
  });
}
