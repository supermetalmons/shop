import { DMX_STRIPE_ORDERS_PATH } from '../ethereum/dmxGuest.ts';
import type { DmxStripeChainId } from '../ethereum/dmxStripe.ts';
import { parseDmxStripeOrders } from '../ethereum/dmxStripeOrders.ts';
import { validatedRoute } from './validatedRoute.ts';

type DmxOrdersRequest = { sessionIds: string[]; chainId?: DmxStripeChainId };

export const dmxOrdersRoute = validatedRoute(DMX_STRIPE_ORDERS_PATH, (value, request: DmxOrdersRequest) => {
  const orders = parseDmxStripeOrders(value, request.chainId);
  return orders.every(order => request.sessionIds.includes(order.sessionId)) ? { orders } : null;
});
