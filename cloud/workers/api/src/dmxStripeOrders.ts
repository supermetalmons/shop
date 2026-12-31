import { dmxOrdersRoute } from '../../../../shared/api/dmxOrders.js';
import { dmxStripeNetwork, isDmxStripeSessionId, DMX_STRIPE_FULFILLMENT_MODE } from '../../../../shared/ethereum/dmxStripe.js';
import { normalizeStripeCheckoutIdentity } from '../../../../shared/checkoutIdentity.js';
import { validateDmxStripeSessionIdentity, validateStripeCheckoutDocumentData, type StripeCheckoutDocumentData } from '../../../../shared/stripeWebhook.js';
import { withAuthenticatedRequest } from './authenticatedRequest.js';
import { createTimedAbortScope, raceReadWithSignal } from './boundedRequest.js';
import { D1CommerceRepository } from './commerceRepository.js';
import { ProfileReadError } from './dataAccess.js';
import { apiResponse } from './httpResponse.js';
import { profileReadFailure, readMethodNotAllowed, readProfileRequestBody, type ReadRequestResult } from './profileReadSupport.js';
import { assertDmxGuestSubject, verifyDmxGuestRequestIdentity, type RequestAuthContext, type RequestIdentity } from './requestIdentity.js';
import { readDmxOrderProjections, type DmxOrderRepository } from './dmxStripeOrderProjection.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import { stripeKeysForMode, type StripeProviderEnv } from './stripeProviderConfig.js';
import { fetchStripeCheckoutLineItems, fetchStripeCheckoutSession } from './stripeCheckout/service.js';
import { validateStripeCheckoutContract } from './stripeCheckout/contract.js';
import { readDmxStripeAllocationPreview } from './dmxStripeAllocationPreview.js';
import type { EthereumProviderEnvironment } from './ethereumProvider.js';

export const DMX_STRIPE_ORDERS_PATH = dmxOrdersRoute.path;

type Dependencies = {
  createRepository: (db: D1Database) => DmxOrderRepository;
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
        const checkouts = await readDmxOrderProjections(
          dependencies.createRepository(env.COMMERCE_DB), network, body.sessionIds, subject, deadline.signal, 'orders',
        );
        const pendingPayments = checkouts.flatMap(({ order, fields, status }) => {
          if (order.state !== 'awaiting_payment') return [];
          const checkout = validateStripeCheckoutDocumentData({ dropId: network.dropId, sessionId: order.sessionId,
            expectedLivemode: network.livemode, checkout: fields, status });
          order.state = 'unavailable';
          return [{ checkout, order }];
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
          const previews = checkouts.filter(({ order }) => order.state === 'allocating' && order.assignment === 'none');
          await raceReadWithSignal(mapWithConcurrency(previews, 4,
            async ({ input, order }, _index, signal) => {
              try {
                const cards = await dependencies.readPreview(env, input, signal, trackedFetch);
                signal.throwIfAborted();
                if (cards) {
                  order.provisionalCardIds = cards;
                  order.assignment = 'provisional';
                }
              } catch (error) {
                if (signal.aborted) throw error;
              }
            }, { signal: previewScope.signal, failureMode: 'fail-fast' }), previewScope.signal);
        } catch (error) {
          if (request.signal.aborted || !previewScope.signal.aborted) throw error;
        } finally { previewScope.dispose(); }
        const orders = checkouts.map(({ order }) => order);
        return { response: apiResponse(dmxOrdersRoute, { sessionIds: body.sessionIds, chainId }, { orders }), metrics, authOutcome: 'accepted' };
      } catch (error) { return profileReadFailure(error, request, identity, deadline, metrics); }
    });
}
