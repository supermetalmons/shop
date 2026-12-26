import { z } from 'zod';
import type {
  FulfillmentShipStationLabel, ShipStationPurchaseAction, ShipStationPurchaseFailureDetails,
} from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import { ProfileReadError } from '../dataAccess.js';
import type { DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { ShipStationProfileError, ShipStationPurchaseConflict } from './common.js';
import { SHIPSTATION_CLAIM_TTL_MS, type ClaimedShipment } from './state.js';

function isLiveShipStationPurchase(purchase: DeliveryOrderShipStation['labelPurchase'], nowMs: number) {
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

function canReleasePreparation(station: DeliveryOrderShipStation, nowMs: number) {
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

export function purchaseState(station: DeliveryOrderShipStation, nowMs: number) {
  const purchase = station.labelPurchase;
  if (!isShipStationPurchaseUnresolved(purchase.status)) return 'available';
  if (isLiveShipStationPurchase(purchase, nowMs)) return 'live';
  if (canReleasePreparation(station, nowMs)) return 'release-preparation';
  if (purchase.acceptedLabel !== undefined) return 'reconcile';
  return purchase.status === 'purchasing' ? 'expired' : 'unidentified';
}

export type AcceptedPurchase = {
  expected: ClaimedShipment<'submitting'>;
  label: FulfillmentShipStationLabel;
};

type AttemptState =
  | { phase: 'checking' }
  | { phase: 'claiming' }
  | { phase: 'submitted'; expected: ClaimedShipment<'submitting'> }
  | { phase: 'accepted'; purchase?: AcceptedPurchase };

type FailurePlan =
  | { kind: 'unclaimed' }
  | { kind: 'failed' }
  | { kind: 'reconcile'; accepted?: AcceptedPurchase };

export class PostageAttempt {
  private state: AttemptState = { phase: 'checking' };

  constructor(readonly attemptId: string, readonly requestId: string) {}

  claim() {
    if (this.state.phase !== 'checking' && this.state.phase !== 'claiming') {
      throw new Error('Cannot reclaim a submitted purchase.');
    }
    this.state = { phase: 'claiming' };
  }

  dispatch(expected: ClaimedShipment<'submitting'>) {
    if (this.state.phase !== 'claiming' || expected.purchase.attemptId !== this.attemptId ||
      expected.purchase.requestId !== this.requestId || expected.purchase.phase !== 'submitting') {
      throw new Error('Postage submission does not match the purchase claim.');
    }
    this.state = { phase: 'submitted', expected };
  }

  accept(label: FulfillmentShipStationLabel) {
    if (this.state.phase !== 'submitted') throw new Error('No pending postage submission.');
    const { expected } = this.state;
    this.state = { phase: 'accepted' };
    if (label.shipmentId !== expected.shipmentId) {
      throw new ProfileReadError('internal', 500, 'ShipStation returned a label for the wrong shipment');
    }
    if (isActiveShipStationLabel(label) || label.status === 'voided') {
      this.state = { phase: 'accepted', purchase: { expected, label } };
    }
  }

  get diagnostics() {
    return {
      purchaseAttempted: this.state.phase === 'submitted' || this.state.phase === 'accepted',
      purchaseAccepted: this.state.phase === 'accepted',
    };
  }

  failure(status?: number): FailurePlan {
    switch (this.state.phase) {
      case 'checking': return { kind: 'unclaimed' };
      case 'claiming': return { kind: 'failed' };
      case 'submitted':
        return status !== undefined && [400, 401, 403, 404, 422, 429].includes(status)
          ? { kind: 'failed' } : { kind: 'reconcile' };
      case 'accepted': return { kind: 'reconcile', accepted: this.state.purchase };
    }
  }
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
