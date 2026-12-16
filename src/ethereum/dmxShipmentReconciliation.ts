import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { DeliveryOrderSummary } from '../../shared/contracts';
import type { DmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import type { DmxStripeOrderSummary } from '../../shared/ethereum/dmxStripeOrders';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';

type ShipmentInput = {
  dropId: DmxStripeDropId;
  orders: readonly DmxStripeOrderSummary[];
  freshOrders?: readonly DmxStripeOrderSummary[];
  shipments: readonly DeliveryOrderSummary[];
  historyUpdatedAt: number;
  checkedSessions?: readonly string[];
  checkedAt: number;
  revealSession?: string;
  omittedSession?: string;
  markersBySession: ReadonlyMap<string, { quantity?: number }>;
  rejectedHistory: ReadonlySet<string>;
};

function dmxAssignmentFingerprint(sessionId: string, cardIds: readonly number[]) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([sessionId, cardIds]))));
}

function orderFingerprint(order: DmxStripeOrderSummary) {
  const ids = order.delivery?.items.map(item => item.refId) ?? order.provisionalCardIds;
  return ids && dmxAssignmentFingerprint(order.sessionId, ids);
}

export function checkoutFailure(order?: DmxStripeOrderSummary) {
  if (order?.state === 'expired') return 'This checkout expired before payment.';
  if (order?.state === 'manual_review' && !order.retrying) return 'Your payment was received. Contact support about this card order.';
}

export function reconcileDmxShipments({
  dropId, orders, freshOrders, shipments, historyUpdatedAt, checkedSessions, checkedAt,
  revealSession, omittedSession, markersBySession, rejectedHistory,
}: ShipmentInput) {
  let rejected = rejectedHistory;
  if (freshOrders && rejected.size) {
    const remaining = new Set(rejected);
    for (const order of freshOrders) {
      const key = orderFingerprint(order);
      if (key) remaining.delete(key);
    }
    if (remaining.size !== rejected.size) rejected = remaining;
  }

  const bySession = new Map(orders.map(order => [order.sessionId, { order, key: orderFingerprint(order) }]));
  const rows = new Map<number, DeliveryOrderSummary>();
  for (const { order, key } of bySession.values()) {
    if (order.delivery && !checkoutFailure(order) && !(key && rejected.has(key))) {
      rows.set(order.delivery.deliveryId, order.delivery);
    }
  }

  const firstShipment = new Map<string, DeliveryOrderSummary>();
  const ambiguous = new Set<string>();
  for (const shipment of shipments) {
    if (shipment.dropId !== dropId) continue;
    const sessionId = shipment.stripeCheckoutSessionId;
    const known = sessionId ? bySession.get(sessionId) : undefined;
    const checkout = known?.order;
    const existing = rows.get(shipment.deliveryId);
    if (existing && existing.stripeCheckoutSessionId !== sessionId) continue;
    if (checkoutFailure(checkout) || (omittedSession && sessionId === omittedSession)) continue;
    if (checkout?.state === 'awaiting_payment' && (sessionId === revealSession ||
      checkedSessions?.includes(checkout.sessionId) && historyUpdatedAt <= checkedAt)) continue;

    const ids = shipment.items.map(item => item.refId);
    const key = sessionId && (known?.key || rejected.size) ? dmxAssignmentFingerprint(sessionId, ids) : undefined;
    if (key && known?.key && key !== known.key && !rejected.has(key)) rejected = new Set(rejected).add(key);
    if (checkout?.delivery) {
      if (existing && shipment.deliveryId === checkout.delivery.deliveryId &&
        (shipment.fulfillmentUpdatedAt ?? 0) >= (checkout.delivery.fulfillmentUpdatedAt ?? 0)) {
        rows.set(shipment.deliveryId, { ...shipment, items: checkout.delivery.items });
      }
      continue;
    }
    if (sessionId) {
      const first = firstShipment.get(sessionId);
      if (first) {
        if (first.items.length !== shipment.items.length || first.items.some((item, index) =>
          item.kind !== shipment.items[index].kind || item.refId !== shipment.items[index].refId)) {
          rows.delete(first.deliveryId);
          ambiguous.add(sessionId);
        }
        continue;
      }
      firstShipment.set(sessionId, shipment);
      if (key && rejected.has(key)) continue;
    }
    const quantity = checkout?.quantity ?? (sessionId ? markersBySession.get(sessionId)?.quantity : undefined);
    if ((revealSession && sessionId === revealSession && !quantity) || (quantity && quantity !== shipment.items.length)) continue;
    if (!shipment.items.every(item => item.kind === 'dude' && isTarotTokenId(item.refId)) || new Set(ids).size !== ids.length) continue;
    rows.set(shipment.deliveryId, shipment);
  }
  return { deliveries: [...rows.values()], ambiguous, rejected };
}
