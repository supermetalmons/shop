import { isInternalReceiptDeliveryOrderSource } from '../../../../../shared/fulfillmentSources.js';
import { staffOrderTracking } from '../../../../../shared/fulfillmentOrderTracking.js';
import { isActiveShipStationLabel, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import { shouldTransitionShipStationPurchaseState, storedFulfillmentShipStationLabel } from '../../../../../shared/shipstationLabels.js';
import { ProfileReadError } from '../dataAccess.js';
import {
  parseDeliveryOrderShipStation, parseDeliveryOrderStatus, type DeliveryOrderShipStation,
} from '../deliveryOrderReadModel.js';
import { ShipStationPurchaseConflict } from './common.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';

export const SHIPSTATION_CLAIM_TTL_MS = 120_000;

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
    throw new ShipStationPurchaseConflict('invalid-status', 'This shipment already has a label.');
  }
}

export type FulfillmentTrackingSource = { data: Record<string, unknown>; version: number };

export function captureShipStationTracking(
  common: Pick<FulfillmentStoreContext, 'orderTracking'>,
  order: FulfillmentTrackingSource,
) {
  const tracking = staffOrderTracking(order.data);
  if (common.orderTracking) common.orderTracking.snapshot = {
    fulfillmentTrackingCode: tracking.fulfillmentTrackingCode ?? null,
    fulfillmentTrackingVersion: order.version,
  };
  return tracking;
}

type PurchaseAttempt = {
  requestId: string;
  attemptId: string;
};

export function ownsPurchase(purchase: DeliveryOrderShipStation['labelPurchase'], attempt: PurchaseAttempt) {
  return purchase.attemptId === attempt.attemptId &&
    shouldTransitionShipStationPurchaseState(purchase.raw, attempt.requestId, false);
}

type ClaimPhase = 'preparing' | 'submitting';
type PurchaseClaim<Phase extends ClaimPhase> = PurchaseAttempt & { phase: Phase };

export type ClaimedShipment<Phase extends ClaimPhase> = ShipStationExpectation<PurchaseClaim<Phase>>;

export type ShipStationExpectation<Purchase = string | PurchaseClaim<ClaimPhase>> = {
  claimId: string | null;
  claimedBy: string | null;
  labelIdentity: string;
  readonly purchase: Purchase;
  shipmentId: string;
};

export function shipStationLabelIdentity(value: unknown): string {
  const label = storedFulfillmentShipStationLabel(value);
  return label ? JSON.stringify(label) : '';
}

function shipStationPurchaseIdentity(shipstation: DeliveryOrderShipStation): string {
  const purchase = shipstation.labelPurchase;
  return JSON.stringify([purchase.exactStatus, purchase.exactRequestId, purchase.claimedAt, purchase.rateId,
    purchase.attemptId, purchase.phase, purchase.acceptedLabel]);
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
    : ownsPurchase(shipstation.labelPurchase, expected.purchase) && shipstation.labelPurchase.phase === expected.purchase.phase;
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
