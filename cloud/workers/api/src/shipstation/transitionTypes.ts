import type { DeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import type { ShipmentEmailIntent } from './shipmentEmail.js';

export type TransitionContext = {
  record: DeliveryOrderDocument;
  nowMs: number;
  dropId: string;
  deliveryId: number;
};

export type OrderTransition<T = void> = {
  value: T;
  updates?: FulfillmentDeliveryOrderUpdates;
  email?: ShipmentEmailIntent;
};
