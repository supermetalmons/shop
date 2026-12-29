import { profileRoutes } from '../../../../shared/api/profile.js';
import { dmxStripeNetwork, isDmxStripeSessionId } from '../../../../shared/ethereum/dmxStripe.js';
import { DMX_STRIPE_HISTORY_PATH } from '../../../../shared/ethereum/dmxGuest.js';
import { stripeCheckoutAnonymousOwnerId } from '../../../../shared/checkoutIdentity.js';
import { DEFAULT_SHIPMENT_PAGE_LIMIT, isShipmentHistoryCursor } from '../../../../shared/shipmentHistory.js';
import { withAuthenticatedRequest } from './authenticatedRequest.js';
import { raceReadWithSignal } from './boundedRequest.js';
import { D1CommerceRepository } from './commerceRepository.js';
import { ProfileReadError } from './dataAccess.js';
import { readDmxOrderProjections, type DmxOrderRepository } from './dmxStripeOrderProjection.js';
import { apiResponse } from './httpResponse.js';
import { exactKeys, parseShipmentsPage, profileReadFailure, readMethodNotAllowed, readProfileRequestBody,
  type ReadRequestResult } from './profileReadSupport.js';
import { assertDmxGuestSubject, verifyDmxGuestRequestIdentity, type RequestAuthContext, type RequestIdentity } from './requestIdentity.js';

export { DMX_STRIPE_HISTORY_PATH };

const defaults = {
  createRepository: (db: D1Database): Pick<D1CommerceRepository, 'queryShipmentHistoryPage'> & DmxOrderRepository => new D1CommerceRepository(db),
  verifyIdentity: verifyDmxGuestRequestIdentity,
  nowMs: Date.now,
  providerFetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
  timeoutMs: 15_000,
};

export async function handleDmxStripeHistory(request: Request, env: Pick<Env, 'COMMERCE_DB' | 'OPS_DB'>,
  authContext: RequestAuthContext = {}, overrides: Partial<typeof defaults> = {}): Promise<ReadRequestResult> {
  if (request.method !== 'POST') return readMethodNotAllowed(request);
  const dependencies = {...defaults, ...overrides};
  return withAuthenticatedRequest(request, {authContext, opsDb: env.OPS_DB,
    timeoutMessage: 'Card shipment history timed out.', dependencies}, async ({deadline, metrics, authenticate}) => {
    let identity: RequestIdentity | undefined;
    try {
      const body = await readProfileRequestBody(request, deadline.signal);
      const chainId = body.chainId ?? 11155111;
      if ((chainId !== 1 && chainId !== 11155111) || !exactKeys(body, ['shipmentsPage', 'chainId'])) {
        throw new ProfileReadError('invalid-argument', 400, 'Invalid request.');
      }
      const network = dmxStripeNetwork(chainId);
      const { dropId } = network;
      const page = parseShipmentsPage(body);
      identity = await authenticate();
      if (identity.kind !== 'anonymous') throw new ProfileReadError('permission-denied', 403, 'Card order session required.');
      assertDmxGuestSubject(request, identity.authSubject);
      const owner = stripeCheckoutAnonymousOwnerId(identity.authSubject);
      if (page.cursor && (!isShipmentHistoryCursor(page.cursor, owner) || page.cursor.documentPath.split('/')[1] !== dropId)) {
        throw new ProfileReadError('invalid-argument', 400, 'Invalid card shipment cursor.');
      }
      const repository = dependencies.createRepository(env.COMMERCE_DB);
      const result = await raceReadWithSignal(repository.queryShipmentHistoryPage({
        owner, dropId, dmxGuest: true,
        limit: page.limit ?? DEFAULT_SHIPMENT_PAGE_LIMIT, ...(page.cursor ? {startAfter: page.cursor} : {}),
      }), deadline.signal);
      const rows = result.orders.filter(row => row.dropId === dropId);
      const sessions = rows.flatMap(({ stripeCheckoutSessionId: id }) => isDmxStripeSessionId(id, chainId) ? [id] : []);
      const checkouts = await readDmxOrderProjections(repository, network, sessions, identity.authSubject, deadline.signal, 'history');
      const bySession = new Map(checkouts.map(({ order }) => [order.sessionId, order]));
      const disputes = checkouts.flatMap(({ order }) => order.assignment === 'disputed'
        ? [{ sessionId: order.sessionId, revision: order.revision }] : []);
      const orders = rows.flatMap(row => {
        if (!row.stripeCheckoutSessionId) return [row];
        const order = bySession.get(row.stripeCheckoutSessionId);
        if (order?.assignment !== 'confirmed' || order.delivery?.deliveryId !== row.deliveryId) return [];
        return [{ ...order.delivery, orderRevision: order.revision }];
      });
      return { response: apiResponse(profileRoutes.dmxHistory, { shipmentsPage: page, chainId },
        { orders, nextCursor: result.nextCursor, ...(disputes.length ? { disputes } : {}) }), metrics, authOutcome: 'accepted' };
    } catch (error) { return profileReadFailure(error, request, identity, deadline, metrics); }
  });
}
