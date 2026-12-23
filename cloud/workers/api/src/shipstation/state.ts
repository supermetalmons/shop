import { isInternalReceiptDeliveryOrderSource } from '../../../../../shared/fulfillmentSources.js';
import { isActiveShipStationLabel, isMismatchedShipmentTracking, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import { shouldTransitionShipStationPurchaseState, storedFulfillmentShipStationLabel } from '../../../../../shared/shipstationLabels.js';
import { ProfileReadError } from '../dataAccess.js';
import {
  parseDeliveryFulfillmentState, parseDeliveryOrderShipStation, parseDeliveryOrderStatus, type DeliveryOrderShipStation,
} from '../deliveryOrderReadModel.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';
import type { DeliveryOrderDocument } from '../deliveryOrderStore.js';

export const SHIPSTATION_CLAIM_TTL_MS = 120_000;

export function isLiveShipStationPurchase(purchase: DeliveryOrderShipStation['labelPurchase'], nowMs: number) {
  return purchase.status === 'purchasing' && purchase.claimedAt !== undefined &&
    nowMs - purchase.claimedAt < SHIPSTATION_CLAIM_TTL_MS;
}

export function hasUnidentifiedPurchase(station: DeliveryOrderShipStation) {
  const purchase = station.labelPurchase;
  return isShipStationPurchaseUnresolved(purchase.status) && purchase.acceptedLabel === undefined;
}

export function outstandingPurchaseLabel(station: DeliveryOrderShipStation) {
  const accepted = station.labelPurchase.acceptedLabel;
  if (accepted?.status === 'voided' && accepted.shipmentId === station.shipmentId &&
    (station.voidedLabelIds.includes(accepted.labelId) ||
      (station.label?.status === 'voided' && station.label.labelId === accepted.labelId &&
        station.label.shipmentId === accepted.shipmentId))) return undefined;
  return accepted;
}

export function rejectLiveShipStationPurchase(station: DeliveryOrderShipStation, nowMs: number) {
  if (isLiveShipStationPurchase(station.labelPurchase, nowMs)) {
    throw new ProfileReadError('aborted', 409, 'A label purchase is in progress. Check purchase status before retrying.');
  }
}

export function isHistoricalLabelError(
  label: { status: string; purchasedAt?: number },
  cutoff: number | undefined,
): boolean {
  return label.status === 'error' && label.purchasedAt !== undefined && cutoff !== undefined && label.purchasedAt < cutoff;
}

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

export function requireAvailableShipment(station: DeliveryOrderShipStation) {
  if (isShipStationPurchaseUnresolved(station.labelPurchase.status)) {
    throw new ProfileReadError('aborted', 409, 'A label purchase may already be in progress. Check purchase status before retrying.');
  }
  if (isActiveShipStationLabel(station.label)) {
    throw new ProfileReadError('failed-precondition', 409, 'This shipment already has a label.');
  }
}

export type PurchasePhase = 'checking' | 'claimed' | 'submitted' | 'accepted';

export function purchaseFailureAction(phase: PurchasePhase, rejectionStatus?: number) {
  if (phase === 'checking') return 'none';
  if (phase === 'claimed') return 'fail';
  if (phase === 'submitted' && rejectionStatus !== undefined &&
    [400, 401, 403, 404, 422, 429].includes(rejectionStatus)) return 'fail';
  return 'reconcile';
}

export function captureShipStationTracking(common: FulfillmentStoreContext, order: DeliveryOrderDocument) {
  if (!common.orderTracking) return;
  const { shipmentId, label } = parseDeliveryOrderShipStation(order.data);
  const { fulfillmentTrackingCode } = parseDeliveryFulfillmentState(order.data);
  common.orderTracking.snapshot = {
    fulfillmentTrackingCode: isMismatchedShipmentTracking(fulfillmentTrackingCode, shipmentId, label)
      ? null : fulfillmentTrackingCode ?? null,
    fulfillmentTrackingVersion: order.version,
  };
}

export type ShipStationExpectation = {
  claimId: string | null;
  claimedBy: string | null;
  labelIdentity: string;
  purchase: string | { requestId: string };
  shipmentId: string;
};

export function shipStationLabelIdentity(value: unknown): string {
  const label = storedFulfillmentShipStationLabel(value);
  return label ? JSON.stringify(label) : '';
}

function shipStationPurchaseIdentity(shipstation: DeliveryOrderShipStation): string {
  const purchase = shipstation.labelPurchase;
  return JSON.stringify([purchase.exactStatus, purchase.exactRequestId, purchase.claimedAt, purchase.rateId, purchase.acceptedLabel]);
}

export function shipStationExpectation(
  order: Record<string, unknown>,
  shipmentId: string,
  claim?: { claimId: string; wallet: string },
): ShipStationExpectation {
  const shipstation = parseDeliveryOrderShipStation(order);
  return {
    shipmentId,
    labelIdentity: shipStationLabelIdentity(shipstation.label),
    purchase: shipStationPurchaseIdentity(shipstation),
    claimId: claim?.claimId ?? shipstation.ratesClaimId ?? null,
    claimedBy: claim?.wallet ?? shipstation.ratesClaimedBy ?? null,
  };
}

export function shipStationConflict(
  shipstation: DeliveryOrderShipStation,
  expected: ShipStationExpectation,
): string | undefined {
  if (shipstation.shipmentId !== expected.shipmentId) {
    return 'The ShipStation shipment changed. Refresh the order and try again.';
  }
  if (shipStationLabelIdentity(shipstation.label) !== expected.labelIdentity) {
    return 'The ShipStation label changed. Check its status again.';
  }
  const samePurchase = typeof expected.purchase === 'string'
    ? shipStationPurchaseIdentity(shipstation) === expected.purchase
    : shouldTransitionShipStationPurchaseState(shipstation.labelPurchase.raw, expected.purchase.requestId, false);
  if (!samePurchase) return 'The ShipStation label purchase changed. Check its status again.';
  if ((shipstation.ratesClaimId ?? null) !== expected.claimId || (shipstation.ratesClaimedBy ?? null) !== expected.claimedBy) {
    return 'The ShipStation rate refresh claim changed. Try again.';
  }
}

export function requireShipStationState(
  order: Record<string, unknown>,
  expected: ShipStationExpectation,
): DeliveryOrderShipStation {
  rejectIrlShipStationOrder(order);
  const shipstation = parseDeliveryOrderShipStation(order);
  const conflict = shipStationConflict(shipstation, expected);
  if (conflict) throw new ProfileReadError('aborted', 409, conflict);
  return shipstation;
}
