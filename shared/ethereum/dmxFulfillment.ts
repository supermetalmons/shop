import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE, STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE } from '../fulfillmentSources.ts';
import { dmxStripeChainIdForDropId, DMX_STRIPE_FULFILLMENT_MODE, parseDmxStripeAllocation,
  type DmxStripeAllocation } from './dmxStripe.ts';
import { parseDmxRedemptionProof, type DmxRedemptionProof } from './dmxRedemption.ts';

type DmxFulfillmentProof = { kind: 'stripe'; proof: DmxStripeAllocation } |
  { kind: 'redemption'; proof: DmxRedemptionProof };

export function parseDmxFulfillmentProof(order: Record<string, unknown>, dropId: unknown): DmxFulfillmentProof | null {
  const chainId = dmxStripeChainIdForDropId(dropId);
  if (!chainId || order.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) return null;
  if (order.source === STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE && order.dmxRedemption === undefined) {
    const proof = parseDmxStripeAllocation(order.dmx);
    return proof?.chainId === chainId ? { kind: 'stripe', proof } : null;
  }
  if (order.source === DMX_REDEMPTION_DELIVERY_ORDER_SOURCE && order.dmx === undefined) {
    const proof = parseDmxRedemptionProof(order.dmxRedemption);
    return proof?.chainId === chainId && proof.orderId === order.deliveryId ? { kind: 'redemption', proof } : null;
  }
  return null;
}
