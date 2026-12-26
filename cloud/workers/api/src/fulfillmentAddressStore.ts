import { mutateDeliveryOrder, type ShipStationOrder } from './fulfillmentStorePersistence.js';
import type { CommandInput } from './shipstation/orderTransitions.js';

export function setFulfillmentAddress(args: ShipStationOrder & CommandInput<'address-changed'>) {
  const { full, encrypted, hint, wallet } = args;
  return mutateDeliveryOrder(args, 'address-changed', { full, encrypted, hint, wallet });
}
