import { mutateDeliveryOrder, type ShipStationOrder } from '../fulfillmentStorePersistence.js';
import { commitLabelObservation } from './labelStore.js';
import type { CommandInput } from './orderTransitions.js';

export function claimFulfillmentShipStationShipment(args: ShipStationOrder & CommandInput<'shipment-claimed'>) {
  const { claimId, wallet, onWriteAttempt } = args;
  return mutateDeliveryOrder(args, 'shipment-claimed', { claimId, wallet, onWriteAttempt });
}

export function transitionFulfillmentShipStationShipmentClaim(
  args: ShipStationOrder & CommandInput<'shipment-claim-retained'> & { retain: boolean },
): Promise<void> {
  const { claimId, wallet, errorMessage } = args;
  const failure = { claimId, wallet, errorMessage };
  return args.retain
    ? mutateDeliveryOrder(args, 'shipment-claim-retained', failure)
    : mutateDeliveryOrder(args, 'shipment-claim-released', failure);
}

export function retireObsoleteShipStationLabel(args: ShipStationOrder & Omit<CommandInput<'label-detached'>, 'attempt'>): Promise<string[]> {
  const { shipmentId, expectedLabel, observedLabel, emailReview } = args;
  const attempt = { started: false };
  const commit = (signal: AbortSignal) => mutateDeliveryOrder(
    { common: { ...args.common, signal }, deliveryId: args.deliveryId, dropId: args.dropId },
    'label-detached', { shipmentId, expectedLabel, observedLabel, emailReview, attempt },
  );
  return observedLabel ? commitLabelObservation(observedLabel, commit) : commit(args.common.signal);
}

export function persistFulfillmentShipStationShipment(args: ShipStationOrder & CommandInput<'shipment-linked'>): Promise<void> {
  const { claimId, wallet, shipmentId, externalShipmentId, packageCount, storedPackage } = args;
  return mutateDeliveryOrder(args, 'shipment-linked', {
    claimId, wallet, shipmentId, externalShipmentId, packageCount, storedPackage,
  });
}
