import type { DeliveryOrderSummary } from '../contracts.ts';
import { isRecord } from '../api/validation.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import type { ShipmentHistoryPage } from '../shipmentHistory.ts';
import { dmxProduct } from './dmxProducts.ts';
import { DMX_SALE_MAX_QUANTITY } from './dmxSale.ts';
import type { DmxStripeChainId } from './dmxStripe.ts';
import { isTarotTokenId } from './tarotCard.ts';

export type DmxStripeOrderRevision = { checkout: number; delivery: number };
export type DmxOrderDispute = { sessionId: string; revision: DmxStripeOrderRevision };
export type DmxShipment = DeliveryOrderSummary & { orderRevision?: DmxStripeOrderRevision };
export type DmxShipmentPage = Omit<ShipmentHistoryPage, 'orders'> & { orders: DmxShipment[]; disputes?: DmxOrderDispute[] };

export function isDmxStripeSessionId(sessionId: unknown, chainId?: DmxStripeChainId): sessionId is string {
  return typeof sessionId === 'string' && (chainId === 1 ? /^cs_live_[A-Za-z0-9_]{1,240}$/
    : chainId === 11155111 ? /^cs_test_[A-Za-z0-9_]{1,240}$/ : /^cs_(?:test|live)_[A-Za-z0-9_]{1,240}$/).test(sessionId);
}

export function parseOrderRevision(value: unknown): DmxStripeOrderRevision | null {
  if (!isRecord(value) || !isPositiveSafeInteger(value.checkout) ||
    !(value.delivery === 0 || isPositiveSafeInteger(value.delivery))) return null;
  return { checkout: value.checkout, delivery: value.delivery };
}

export function validDmxCards(items: DeliveryOrderSummary['items']) {
  return items.length > 0 && items.length <= DMX_SALE_MAX_QUANTITY &&
    items.every(item => item.kind === 'dude' && isTarotTokenId(item.refId)) &&
    new Set(items.map(item => item.refId)).size === items.length;
}

export function validDmxShipment(raw: unknown, delivery: DeliveryOrderSummary, chainId: DmxStripeChainId) {
  return delivery.dropId === dmxProduct(chainId).dropId && isDmxStripeSessionId(delivery.stripeCheckoutSessionId, chainId) &&
    isRecord(raw) && Array.isArray(raw.items) && raw.items.length === delivery.items.length && validDmxCards(delivery.items);
}
