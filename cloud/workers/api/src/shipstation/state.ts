import { isInternalReceiptDeliveryOrderSource } from '../../../../../shared/fulfillmentSources.js';
import { storedFulfillmentShipStationLabel } from '../../../../../shared/shipstationLabels.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation, parseDeliveryOrderStatus, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';

export const SHIPSTATION_CLAIM_TTL_MS = 120_000;

export function rejectIrlShipStationOrder(order: Record<string, unknown>): void {
  if (isInternalReceiptDeliveryOrderSource(parseDeliveryOrderStatus(order).source)) {
    throw new ProfileReadError('failed-precondition', 409, 'Internal receipt orders do not have a delivery address');
  }
}

export function requireShipStationShipmentId(order: Record<string, unknown>): string {
  const shipmentId = parseDeliveryOrderShipStation(order).shipmentId;
  if (!shipmentId) {
    throw new ProfileReadError('failed-precondition', 409, 'Add this order to ShipStation before getting rates.');
  }
  return shipmentId;
}

export type ShipStationRateMutationExpectation = {
  claimId: string | null;
  claimedBy: string | null;
  labelIdentity: string;
  purchaseIdentity: string;
  shipmentId: string;
};

export function shipStationLabelIdentity(value: unknown): string {
  const label = storedFulfillmentShipStationLabel(value);
  return label ? JSON.stringify([
    label.labelId,
    label.shipmentId,
    label.status,
    label.rateId ?? null,
    label.trackingNumber ?? null,
    label.trackable ?? null,
    label.carrierId ?? null,
    label.carrierCode ?? null,
    label.carrierName ?? null,
    label.serviceCode ?? null,
    label.serviceName ?? null,
    label.shipmentCost?.currency ?? null,
    label.shipmentCost?.amount ?? null,
    label.insuranceCost?.currency ?? null,
    label.insuranceCost?.amount ?? null,
    label.totalCost?.currency ?? null,
    label.totalCost?.amount ?? null,
    label.purchasedAt ?? null,
    label.purchasedBy ?? null,
  ]) : '';
}

function shipStationPurchaseIdentity(shipstation: DeliveryOrderShipStation): string {
  const purchase = shipstation.labelPurchase;
  return `${purchase.status ?? ''}\n${purchase.requestId ?? ''}`;
}

export function rateMutationExpectation(
  order: Record<string, unknown>,
  shipmentId: string,
  claim?: { claimId: string; wallet: string },
): ShipStationRateMutationExpectation {
  const shipstation = parseDeliveryOrderShipStation(order);
  return {
    shipmentId,
    labelIdentity: shipStationLabelIdentity(shipstation.label),
    purchaseIdentity: shipStationPurchaseIdentity(shipstation),
    claimId: claim?.claimId ?? shipstation.ratesClaimId ?? null,
    claimedBy: claim?.wallet ?? shipstation.ratesClaimedBy ?? null,
  };
}

export function requireRateMutationState(
  order: Record<string, unknown>,
  expected: ShipStationRateMutationExpectation,
): DeliveryOrderShipStation {
  const shipstation = parseDeliveryOrderShipStation(order);
  if (shipstation.shipmentId !== expected.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
  }
  if (shipStationLabelIdentity(shipstation.label) !== expected.labelIdentity) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
  }
  if (shipStationPurchaseIdentity(shipstation) !== expected.purchaseIdentity) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation label purchase changed. Check its status again.');
  }
  if (
    (shipstation.ratesClaimId ?? null) !== expected.claimId ||
    (shipstation.ratesClaimedBy ?? null) !== expected.claimedBy
  ) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation rate refresh claim changed. Try again.');
  }
  return shipstation;
}
