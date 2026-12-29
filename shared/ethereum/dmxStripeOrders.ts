import type { DeliveryOrderSummary } from '../contracts.ts';
import { parseDeliveryOrderSummary } from '../deliveryOrderSummary.ts';
import type { DmxStripeChainId } from './dmxStripe.ts';
import { DMX_SALE_MAX_QUANTITY } from './dmxSale.ts';
import { isDmxStripeSessionId, parseOrderRevision, validDmxShipment, type DmxStripeOrderRevision } from './dmxShipment.ts';
import { isTarotTokenId } from './tarotCard.ts';

export const DMX_STRIPE_ORDER_STATES = ['awaiting_payment', 'allocating', 'ready_to_ship', 'manual_review', 'expired', 'unavailable'] as const;
export type DmxStripeOrderState = typeof DMX_STRIPE_ORDER_STATES[number];
export type DmxStripeOrderSummary = {
  sessionId: string;
  quantity: number;
  state: DmxStripeOrderState;
  revision?: DmxStripeOrderRevision;
  assignment?: 'none' | 'provisional' | 'confirmed' | 'disputed';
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
      typeof order.quantity !== 'number' || !Number.isInteger(order.quantity) || order.quantity < 1 || order.quantity > DMX_SALE_MAX_QUANTITY ||
      !DMX_STRIPE_ORDER_STATES.some(state => state === order.state)) throw new Error('Invalid DMX order.');
    ids.add(order.sessionId);
    if (order.retrying !== undefined && (order.retrying !== true || order.state !== 'manual_review')) throw new Error('Invalid DMX order retry state.');
    const preview = order.provisionalCardIds;
    if (preview !== undefined && (order.state !== 'allocating' || order.delivery !== undefined ||
      !Array.isArray(preview) || preview.length !== order.quantity || !preview.every(isTarotTokenId) ||
      new Set(preview).size !== preview.length)) throw new Error('Invalid DMX provisional assignment.');
    const delivery = order.delivery === undefined ? null : parseDeliveryOrderSummary(order.delivery);
    if (order.delivery !== undefined && (!delivery || order.state !== 'ready_to_ship' ||
      delivery.stripeCheckoutSessionId !== order.sessionId || delivery.items.length !== order.quantity ||
      !validDmxShipment(order.delivery, delivery, chainId)) || order.state === 'ready_to_ship' && !delivery) {
      throw new Error('Invalid DMX order shipment.');
    }
    const result: DmxStripeOrderSummary = { sessionId: order.sessionId, quantity: order.quantity, state: order.state as DmxStripeOrderState,
      ...(order.retrying === true ? { retrying: true as const } : {}),
      ...(Array.isArray(preview) ? { provisionalCardIds: [...preview] as number[] } : {}),
      ...(delivery ? { delivery } : {}) };
    if (order.revision !== undefined || order.assignment !== undefined) {
      const revision = parseOrderRevision(order.revision);
      const assignment = delivery ? 'confirmed' : preview ? 'provisional'
        : order.state === 'allocating' && order.assignment === 'disputed' ? 'disputed' : 'none';
      if (!revision || assignment !== order.assignment ||
        (assignment !== 'disputed' && (revision.delivery > 0) !== Boolean(delivery)) ||
        (delivery && delivery.status !== 'ready_to_ship')) {
        throw new Error('Invalid DMX assignment revision.');
      }
      result.revision = revision;
      result.assignment = assignment;
    }
    return result;
  });
}
