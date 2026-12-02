import type { DeliveryOrderSummary } from '../contracts.ts';
import { parseDeliveryOrderSummary } from '../deliveryOrderSummary.ts';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId } from './dmxStripe.ts';
import { isTarotTokenId } from './tarotCard.ts';

export const DMX_STRIPE_ORDERS_PATH = '/checkout/dmx/orders';
export const DMX_STRIPE_ORDER_STATES = ['awaiting_payment', 'allocating', 'ready_to_ship', 'manual_review', 'expired', 'unavailable'] as const;
export type DmxStripeOrderState = typeof DMX_STRIPE_ORDER_STATES[number];
export type DmxStripeOrderSummary = {
  sessionId: string;
  quantity: number;
  state: DmxStripeOrderState;
  retrying?: true;
  provisionalCardIds?: number[];
  delivery?: DeliveryOrderSummary;
};

export function parseDmxStripeOrders(value: unknown, chainId: DmxStripeChainId = 11155111): DmxStripeOrderSummary[] {
  if (!value || typeof value !== 'object' || !('orders' in value) || !Array.isArray(value.orders) || value.orders.length > 20) {
    throw new Error('Invalid DMX order response.');
  }
  const ids = new Set<string>();
  return value.orders.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid DMX order.');
    const order = raw as Record<string, unknown>;
    if (!isDmxStripeSessionId(order.sessionId, chainId) || ids.has(order.sessionId) ||
      typeof order.quantity !== 'number' || !Number.isInteger(order.quantity) || order.quantity < 1 || order.quantity > 15 ||
      !DMX_STRIPE_ORDER_STATES.some(state => state === order.state)) throw new Error('Invalid DMX order.');
    ids.add(order.sessionId);
    if (order.retrying !== undefined && (order.retrying !== true || order.state !== 'manual_review')) throw new Error('Invalid DMX order retry state.');
    const preview = order.provisionalCardIds;
    if (preview !== undefined && (order.state !== 'allocating' || order.delivery !== undefined ||
      !Array.isArray(preview) || preview.length !== order.quantity || !preview.every(isTarotTokenId) ||
      new Set(preview).size !== preview.length)) throw new Error('Invalid DMX provisional assignment.');
    const delivery = order.delivery === undefined ? null : parseDeliveryOrderSummary(order.delivery);
    if (order.delivery !== undefined && (!delivery || delivery.dropId !== dmxStripeNetwork(chainId).dropId ||
      delivery.stripeCheckoutSessionId !== order.sessionId || delivery.items.length !== order.quantity ||
      delivery.items.some(item => item.kind !== 'dude' || !isTarotTokenId(item.refId)) ||
      new Set(delivery.items.map(item => item.refId)).size !== order.quantity) || order.state === 'ready_to_ship' && !delivery) {
      throw new Error('Invalid DMX order shipment.');
    }
    return { sessionId: order.sessionId, quantity: order.quantity, state: order.state as DmxStripeOrderState,
      ...(order.retrying === true ? { retrying: true as const } : {}),
      ...(Array.isArray(preview) ? { provisionalCardIds: [...preview] as number[] } : {}),
      ...(delivery ? { delivery } : {}) };
  });
}
