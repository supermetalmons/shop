import type { ApiResult } from '../../../../shared/api/contracts.js';
import { commerceRoutes } from '../../../../shared/api/commerce.js';
import { dmxStripeNetwork, isDmxStripeSessionId, DMX_STRIPE_FULFILLMENT_MODE, parseDmxStripeIdentity } from '../../../../shared/ethereum/dmxStripe.js';
import type { DmxStripeOrderSummary } from '../../../../shared/ethereum/dmxStripeOrders.js';
import { normalizeStripeCheckoutIdentity } from '../../../../shared/checkoutIdentity.js';
import { validateDmxStripeSessionIdentity, validateStripeCheckoutDocumentData, type StripeCheckoutDocumentData } from '../../../../shared/stripeWebhook.js';
import { buyerShipmentSummary } from './deliveryOrderSummaries.js';
import { withAuthenticatedRequest } from './authenticatedRequest.js';
import { createTimedAbortScope, raceReadWithSignal } from './boundedRequest.js';
import { commerceKeys, D1CommerceRepository } from './commerceRepository.js';
import { ProfileReadError } from './dataAccess.js';
import { jsonResponse } from './httpResponse.js';
import { profileReadFailure, readMethodNotAllowed, readProfileRequestBody, type ReadRequestResult } from './profileReadSupport.js';
import { assertDmxGuestSubject, verifyDmxGuestRequestIdentity, type RequestAuthContext, type RequestIdentity } from './requestIdentity.js';
import { toMillisMaybe } from './time.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import { stripeKeysForMode, type StripeProviderEnv } from './stripeProviderConfig.js';
import { fetchStripeCheckoutLineItems, fetchStripeCheckoutSession } from './stripeCheckout/service.js';
import { validateStripeCheckoutContract } from './stripeCheckout/contract.js';
import { readDmxStripeAllocationPreview } from './dmxStripeAllocationPreview.js';
import type { DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import type { EthereumProviderEnvironment } from './ethereumProvider.js';

export const DMX_STRIPE_ORDERS_PATH = commerceRoutes.dmxOrders.path;

type Dependencies = {
  createRepository: (db: D1Database) => Pick<D1CommerceRepository, 'getMany'>;
  verifyIdentity: typeof verifyDmxGuestRequestIdentity;
  nowMs: () => number;
  providerFetch: typeof fetch;
  timeoutMs: number;
  previewTimeoutMs: number;
  fetchSession: typeof fetchStripeCheckoutSession;
  fetchLineItems: typeof fetchStripeCheckoutLineItems;
  readPreview: typeof readDmxStripeAllocationPreview;
};

const defaults: Dependencies = { createRepository: db => new D1CommerceRepository(db), verifyIdentity: verifyDmxGuestRequestIdentity,
  nowMs: Date.now, providerFetch: (input, init) => fetch(input, init), timeoutMs: 15_000,
  previewTimeoutMs: 2_500, readPreview: readDmxStripeAllocationPreview,
  fetchSession: fetchStripeCheckoutSession, fetchLineItems: fetchStripeCheckoutLineItems };

async function readOrderDocuments(
  repository: Pick<D1CommerceRepository, 'getMany'>,
  network: ReturnType<typeof dmxStripeNetwork>,
  sessionIds: readonly string[],
  subject: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const records = await raceReadWithSignal(repository.getMany(
    sessionIds.map(id => commerceKeys.stripeCheckout(network.dropId, id)),
  ), signal);
  signal.throwIfAborted();
  const checkouts = records.flatMap((record, index) => {
    if (!record || record.data.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) return [];
    const fields = record.data;
    const owner = normalizeStripeCheckoutIdentity(fields);
    if (owner.ownerKind !== 'anonymous' || owner.authSubject !== subject) return [];
    const sessionId = sessionIds[index];
    if (fields.dropId !== network.dropId || fields.sessionId !== sessionId || fields.livemode !== network.livemode) {
      throw new Error('Invalid stored DMX checkout identity.');
    }
    const quantity = Number(fields.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 15) throw new Error('Invalid stored DMX quantity.');
    return [{ sessionId, fields, quantity }];
  });
  const fulfilled = checkouts.filter(({ fields }) => fields.status === 'fulfilled' && Number.isSafeInteger(fields.deliveryId));
  const deliveries = await raceReadWithSignal(repository.getMany(
    fulfilled.map(({ fields }) => commerceKeys.deliveryOrder(network.dropId, String(fields.deliveryId))),
  ), signal);
  signal.throwIfAborted();
  return { checkouts, deliveries: new Map(fulfilled.map(({ sessionId }, index) => [sessionId, deliveries[index]])) };
}

async function providerOrderState(args: {
  checkout: StripeCheckoutDocumentData;
  sessionId: string;
  env: StripeProviderEnv;
  dependencies: Dependencies;
  signal: AbortSignal;
  metrics: { upstreamCalls: number; providerDurationMs: number };
}): Promise<'awaiting_payment' | 'allocating' | 'expired'> {
  const { checkout, sessionId, signal, dependencies, metrics } = args;
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    metrics.upstreamCalls++;
    const started = performance.now();
    try { return await raceReadWithSignal(operation(), signal); }
    finally { metrics.providerDurationMs += Math.max(0, performance.now() - started); }
  };
  try {
    if (!checkout.dmx) throw new Error('Invalid DMX checkout identity.');
    const network = dmxStripeNetwork(checkout.dmx.chainId);
    const { session, stripe } = await read(() => dependencies.fetchSession(sessionId, stripeKeysForMode(args.env, network.stripeMode), network.stripeMode, signal));
    if (!checkout.dmx || session.id !== sessionId || session.mode !== 'payment' || session.livemode !== network.livemode ||
      session.currency !== 'usd' || session.amount_subtotal !== checkout.unitAmountCents * checkout.quantity ||
      session.metadata?.quantity !== String(checkout.quantity) || session.automatic_tax?.enabled !== true ||
      !['open', 'complete', 'expired'].includes(session.status ?? '') || !['paid', 'unpaid'].includes(session.payment_status)) {
      throw new Error('Invalid Stripe order status.');
    }
    validateDmxStripeSessionIdentity(session.metadata ?? {}, checkout.dmx);
    const owner = normalizeStripeCheckoutIdentity(session.metadata ?? {});
    if (owner.ownerKind !== 'anonymous' || checkout.ownerKind !== 'anonymous' ||
      owner.owner !== checkout.owner || owner.authSubject !== checkout.authSubject) throw new Error('Invalid Stripe order owner.');
    if (session.payment_status === 'paid') {
      if (session.status !== 'complete') throw new Error('Invalid paid Stripe order status.');
      const lineItems = await read(() => dependencies.fetchLineItems(stripe, session, signal));
      validateStripeCheckoutContract({ session, lineItems, expectedUnitAmountCents: checkout.unitAmountCents,
        expectedQuantity: checkout.quantity, expectedLivemode: network.livemode, expectedFulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE });
      return 'allocating';
    }
    return session.status === 'expired' ? 'expired' : 'awaiting_payment';
  } catch {
    signal.throwIfAborted();
    throw new ProfileReadError('unavailable', 503, 'DMX payment status is temporarily unavailable.');
  }
}

export async function handleDmxStripeOrders(request: Request, env: Pick<Env, 'COMMERCE_DB' | 'OPS_DB'> & StripeProviderEnv & EthereumProviderEnvironment,
  authContext: RequestAuthContext = {}, overrides: Partial<Dependencies> = {}): Promise<ReadRequestResult> {
  if (request.method !== 'POST') return readMethodNotAllowed(request);
  const dependencies = { ...defaults, ...overrides };
  return withAuthenticatedRequest(request, { authContext, opsDb: env.OPS_DB, timeoutMessage: 'DMX order request timed out.', dependencies },
    async ({ deadline, metrics, trackedFetch, authenticate }) => {
      let identity: RequestIdentity | undefined;
      try {
        const body = await readProfileRequestBody(request, deadline.signal, 8192);
        const chainId = body.chainId ?? 11155111;
        if ((chainId !== 1 && chainId !== 11155111) || Object.keys(body).some(key => key !== 'sessionIds' && key !== 'chainId') ||
          !Array.isArray(body.sessionIds) || body.sessionIds.length > 20 ||
          !body.sessionIds.every((id): id is string => isDmxStripeSessionId(id, chainId))) {
          throw new ProfileReadError('invalid-argument', 400, 'Invalid DMX order request.');
        }
        const network = dmxStripeNetwork(chainId);
        identity = await authenticate();
        if (identity.kind !== 'anonymous') throw new ProfileReadError('permission-denied', 403, 'This order requires its original browser session.');
        const subject = identity.authSubject;
        assertDmxGuestSubject(request, subject);
        const { checkouts, deliveries } = await readOrderDocuments(
          dependencies.createRepository(env.COMMERCE_DB), network, [...new Set(body.sessionIds)], subject, deadline.signal,
        );
        const pendingPayments: Array<{ checkout: StripeCheckoutDocumentData; order: DmxStripeOrderSummary }> = [];
        const previews: Array<{ input: DmxStripeAllocationInput; order: DmxStripeOrderSummary }> = [];
        const orders = checkouts.map(({ sessionId, fields, quantity }) => {
          const retrying = fields.dmxAllocationAttention === true && fields.status !== 'fulfilled' && fields.status !== 'fulfillment_failed';
          const order: DmxStripeOrderSummary = { sessionId, quantity, state: fields.status === 'fulfillment_failed' || retrying ? 'manual_review'
            : fields.paymentStatus === 'paid' || fields.status === 'fulfilled' ? 'allocating' : 'awaiting_payment',
            ...(retrying ? { retrying: true } : {}) };
          if (order.state === 'awaiting_payment') {
            const checkout = validateStripeCheckoutDocumentData({ dropId: network.dropId, sessionId,
              expectedLivemode: network.livemode, checkout: fields });
            order.state = 'unavailable';
            pendingPayments.push({ checkout, order });
          }
          const shipment = deliveries.get(sessionId)?.data;
          if (shipment) {
            if (shipment.stripeCheckoutSessionId !== sessionId) return order;
            const deliveryOwner = normalizeStripeCheckoutIdentity(shipment);
            if (deliveryOwner.ownerKind !== 'anonymous' || deliveryOwner.authSubject !== subject ||
              shipment.source !== 'stripe_offchain' || shipment.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE ||
              shipment.dropId !== network.dropId || shipment.deliveryId !== fields.deliveryId) {
              throw new Error('Invalid stored DMX shipment identity.');
            }
            const delivery = buyerShipmentSummary({ ...shipment, createdAt: toMillisMaybe(shipment.createdAt),
              processedAt: toMillisMaybe(shipment.processedAt), fulfillmentUpdatedAt: toMillisMaybe(shipment.fulfillmentUpdatedAt) });
            if (delivery?.stripeCheckoutSessionId === sessionId) {
              order.delivery = delivery;
              order.state = 'ready_to_ship';
            }
          }
          const dmx = parseDmxStripeIdentity(fields.dmx);
          if (!dmx || dmx.chainId !== chainId || dmx.collectionAddress !== network.collectionAddress) {
            throw new Error('Invalid stored DMX network identity.');
          }
          previews.push({ input: { ...dmx, sessionId, quantity }, order });
          return order;
        });
        try {
          await raceReadWithSignal(mapWithConcurrency(pendingPayments, 4, async ({ checkout, order }, _index, signal) => {
            try {
              order.state = await providerOrderState({ checkout, sessionId: order.sessionId, env, dependencies, signal, metrics });
            } catch (error) {
              if (signal.aborted) throw error;
            }
          }, { signal: deadline.signal, failureMode: 'fail-fast' }), deadline.signal);
        } catch (error) {
          if (request.signal.aborted || !deadline.signal.aborted) throw error;
        }
        const previewScope = createTimedAbortScope(deadline.signal, { timeoutMs: dependencies.previewTimeoutMs,
          timeoutMessage: 'Card assignment preview timed out.' });
        try {
          await raceReadWithSignal(mapWithConcurrency(previews.filter(({ order }) => order.state === 'allocating'), 4,
            async ({ input, order }, _index, signal) => {
              try {
                const cards = await dependencies.readPreview(env, input, signal, trackedFetch);
                signal.throwIfAborted();
                if (cards) order.provisionalCardIds = cards;
              } catch (error) {
                if (signal.aborted) throw error;
              }
            }, { signal: previewScope.signal, failureMode: 'fail-fast' }), previewScope.signal);
        } catch (error) {
          if (request.signal.aborted || !previewScope.signal.aborted) throw error;
        } finally { previewScope.dispose(); }
        return { response: jsonResponse({ orders } satisfies ApiResult<typeof DMX_STRIPE_ORDERS_PATH>, 200), metrics, authOutcome: 'accepted' };
      } catch (error) { return profileReadFailure(error, request, identity, deadline, metrics); }
    });
}
