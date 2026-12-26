import { mutateDeliveryOrder, type ShipStationOrder } from '../fulfillmentStorePersistence.js';
import type { CommandInput } from './orderTransitions.js';

export function persistUnsupportedShipStationPackageCount(args: ShipStationOrder & CommandInput<'package-count-unsupported'>) {
  const { expected, packageCount } = args;
  return mutateDeliveryOrder(args, 'package-count-unsupported', { expected, packageCount });
}

export function discardPendingShipStationRateRequest(args: ShipStationOrder & CommandInput<'rate-request-discarded'>) {
  const { expected, requestId } = args;
  return mutateDeliveryOrder(args, 'rate-request-discarded', { expected, requestId });
}

export function persistPendingShipStationRateRequest(args: ShipStationOrder & CommandInput<'rate-request-pending'>) {
  const { expected, inputHash, request, shipmentId } = args;
  return mutateDeliveryOrder(args, 'rate-request-pending', { expected, inputHash, package: args.package, request, shipmentId });
}

export function releaseShipStationRatesClaim(args: ShipStationOrder & CommandInput<'rates-released'>) {
  const { shipmentId, claimId, wallet, discardPendingRequest } = args;
  return mutateDeliveryOrder(args, 'rates-released', { shipmentId, claimId, wallet, discardPendingRequest });
}

export function claimShipStationRateRefresh(args: ShipStationOrder & CommandInput<'rates-claimed'>) {
  const { expected, claimId, wallet, onWriteAttempt } = args;
  return mutateDeliveryOrder(args, 'rates-claimed', { expected, claimId, wallet, onWriteAttempt });
}

export function persistShipStationRatePackage(args: ShipStationOrder & CommandInput<'package-changed'>) {
  const { expected } = args;
  return mutateDeliveryOrder(args, 'package-changed', { expected, package: args.package });
}

export function completeShipStationRateRefresh(args: ShipStationOrder & CommandInput<'rates-refreshed'>) {
  const { expected, rates, wallet } = args;
  return mutateDeliveryOrder(args, 'rates-refreshed', { expected, package: args.package, rates, wallet });
}
