import { z } from 'zod';
import type { ShipStationPurchaseAction, ShipStationPurchaseFailureDetails } from '../../../../../shared/contracts.js';
import { isInternalReceiptDeliveryOrderSource } from '../../../../../shared/fulfillmentSources.js';
import { isActiveShipStationLabel, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import { shouldTransitionShipStationPurchaseState, storedFulfillmentShipStationLabel } from '../../../../../shared/shipstationLabels.js';
import { ProfileReadError } from '../dataAccess.js';
import {
  parseDeliveryOrderShipStation, parseDeliveryOrderStatus, type DeliveryOrderShipStation,
} from '../deliveryOrderReadModel.js';
import { visibleShipStationTrackingCode } from './tracking.js';
import { ShipStationProfileError, ShipStationPurchaseConflict } from './common.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';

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
    throw new ShipStationPurchaseConflict('invalid-status', 'This shipment already has a label.');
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

export function purchaseRecoveryAction(error: ProfileReadError): ShipStationPurchaseAction | undefined {
  if (error.status !== 409 && error.status !== 429) return undefined;
  if (error instanceof ShipStationPurchaseConflict) return error.reason === 'invalid-rate' ? 'refresh-rates' : 'check-status';
  if (error.code === 'aborted') return 'check-status';
  if (!(error instanceof ShipStationProfileError)) return undefined;
  if (error.purchase) return error.purchase.action;
  if (error.diagnostics?.invalidStatus || error.diagnostics?.malformedErrors) return 'check-status';
  if (error.invalidRate) return 'refresh-rates';
  if (error.diagnostics?.status === 404) return 'check-status';
  return 'review';
}

export function mergeLabelLookupFailures(primary: ProfileReadError, other?: ProfileReadError): ProfileReadError {
  if (!other) return primary;
  const failures = [primary, other];
  const actions = failures.map(error => purchaseRecoveryAction(error) ?? 'check-status');
  const action = actions.includes('check-status') ? 'check-status' : actions.includes('refresh-rates') ? 'refresh-rates' : 'review';
  const invalidRate = failures.some(error => error instanceof ShipStationProfileError && error.invalidRate);
  const diagnostics = primary instanceof ShipStationProfileError ? primary.diagnostics : undefined;
  return new ShipStationProfileError(primary.code, primary.status, primary.message, primary.details, diagnostics, { action, invalidRate });
}

export function purchaseFailureDetails(error: ProfileReadError): ShipStationPurchaseFailureDetails | undefined {
  const action = purchaseRecoveryAction(error);
  return action && { kind: 'shipstation-label-purchase', action };
}

export type FulfillmentTrackingSource = { data: Record<string, unknown>; version: number };

export function captureShipStationTracking(
  common: Pick<FulfillmentStoreContext, 'orderTracking'>,
  order: FulfillmentTrackingSource,
) {
  if (!common.orderTracking) return;
  common.orderTracking.snapshot = {
    fulfillmentTrackingCode: visibleShipStationTrackingCode(order.data),
    fulfillmentTrackingVersion: order.version,
  };
}

type PurchaseAttempt = {
  requestId: string;
  attemptId: string;
};

export function ownsPurchase(purchase: DeliveryOrderShipStation['labelPurchase'], attempt: PurchaseAttempt) {
  return purchase.attemptId === attempt.attemptId &&
    shouldTransitionShipStationPurchaseState(purchase.raw, attempt.requestId, false);
}

const attemptIdSchema = z.uuidv4();
const checkedPreparationSchema = z.strictObject({
  status: z.literal('unknown'),
  phase: z.literal('preparing'),
  attemptId: attemptIdSchema,
  requestId: z.uuid(),
  rateId: z.string().min(1).max(64),
  expectedTotal: z.strictObject({ currency: z.string().regex(/^[a-z]{3}$/), amount: z.number().nonnegative() }),
  claimedBy: z.string().regex(/^\S+$/),
  claimedAt: z.number().int().positive(),
  checkedBy: z.string().regex(/^\S+$/),
  checkedAt: z.number().int().positive(),
});

export function canReleasePreparation(station: DeliveryOrderShipStation, nowMs: number) {
  const purchase = station.labelPurchase;
  const { claimedAt } = purchase;
  if (purchase.phase !== 'preparing' || purchase.acceptedLabel !== undefined || !purchase.rateId ||
    claimedAt === undefined || !Number.isSafeInteger(claimedAt) || claimedAt <= 0 ||
    !Number.isSafeInteger(nowMs) || nowMs - claimedAt < SHIPSTATION_CLAIM_TTL_MS) return false;
  if (purchase.exactStatus === 'purchasing') return !!purchase.requestId && attemptIdSchema.safeParse(purchase.attemptId).success;
  // The previous Worker marked expired claims unknown and deleted quotes without touching the phase.
  if (purchase.exactStatus !== 'unknown' || !station.shipmentId || station.hasStoredRateQuotes) return false;
  const checked = checkedPreparationSchema.safeParse(purchase.raw);
  return checked.success && checked.data.checkedAt <= nowMs && checked.data.checkedAt - claimedAt >= SHIPSTATION_CLAIM_TTL_MS;
}

export type ShipStationExpectation = {
  claimId: string | null;
  claimedBy: string | null;
  labelIdentity: string;
  purchase: string | (PurchaseAttempt & { phase: 'preparing' | 'submitting' });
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
