import type { FulfillmentShipStationLabel, FulfillmentShipStationRate, PurchaseFulfillmentShipStationLabelRequest } from '../../../../../shared/contracts.js';
import {
  isActiveShipStationLabel, isShipStationPurchaseUnresolved, sameShipStationError, shipStationErrorIdentity,
} from '../../../../../shared/fulfillmentTracking.js';
import { shouldClearShipStationPurchaseState } from '../../../../../shared/shipstationLabels.js';
import { shipStationMoneyMatches } from '../../../../../shared/shipstationRates.js';
import { commerceFieldValue } from '../commerceRepositoryTypes.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import { commerceMoney } from '../profileWriteRates.js';
import { isCurrentShipDate, shipStationOriginDay, ShipStationPurchaseConflict } from './common.js';
import { purchaseState } from './purchaseState.js';
import {
  ownsPurchase, rejectIrlShipStationOrder, requireAvailableShipment, requireShipStationState,
  type ClaimedShipment, type ShipStationExpectation,
} from './state.js';
import type { OrderTransition, TransitionContext } from './transitionTypes.js';

type PurchaseInput = Omit<PurchaseFulfillmentShipStationLabelRequest, 'dropId'>;

export type ShipStationQuoteSource = Pick<DeliveryOrderShipStation, 'ratesUpdatedAt' | 'rateQuotes' | 'shipmentId' | 'labelPurchase'>;
export type ShipStationQuoteEvidence = {
  rate?: Pick<FulfillmentShipStationRate, 'shipDate' | 'totalAmount'>;
  shipmentShipDate?: string;
  invalidRate?: true;
};

export function isFailedPurchaseReplay(station: ShipStationQuoteSource, requestId: string) {
  return station.labelPurchase.status === 'failed' && station.labelPurchase.requestId === requestId;
}

export function shipStationQuoteProblem(
  station: ShipStationQuoteSource, body: PurchaseInput, today: string, evidence: ShipStationQuoteEvidence = {},
) {
  if (!isCurrentShipDate(today, evidence.rate?.shipDate) || !isCurrentShipDate(today, evidence.shipmentShipDate) ||
    (station.ratesUpdatedAt !== undefined && !isCurrentShipDate(today, shipStationOriginDay(station.ratesUpdatedAt)))) {
    return 'The selected quote has expired. Refresh rates before purchasing.';
  }
  const quote = station.rateQuotes.find(rate => rate.rateId === body.rateId);
  if (evidence.invalidRate || !quote || quote.shipmentId !== station.shipmentId) {
    return 'Refresh rates before purchasing this label.';
  }
  if (!shipStationMoneyMatches(body.expectedTotal, quote.totalAmount) ||
    (evidence.rate && !shipStationMoneyMatches(body.expectedTotal, evidence.rate.totalAmount))) {
    return 'The selected quote changed. Refresh rates before purchasing.';
  }
}

export function matchesReviewedError(station: DeliveryOrderShipStation, body: PurchaseInput) {
  const { reviewedError } = body;
  return (!reviewedError || reviewedError.shipmentId === station.shipmentId) &&
    sameShipStationError(reviewedError, shipStationErrorIdentity(station.label));
}

function requireShipStationQuote(
  station: DeliveryOrderShipStation, body: PurchaseInput, today: string, evidence?: ShipStationQuoteEvidence,
): void {
  if (!matchesReviewedError(station, body)) {
    throw new ProfileReadError('aborted', 409, body.reviewedError
      ? 'The label or its tracking number changed. Check label status again before purchasing.'
      : 'Reload the page and check label status before retrying this purchase.');
  }
  const problem = shipStationQuoteProblem(station, body, today, evidence);
  if (problem) throw new ShipStationPurchaseConflict('invalid-rate', problem);
}

type PurchaseUpdates = Pick<FulfillmentDeliveryOrderUpdates,
  Extract<keyof FulfillmentDeliveryOrderUpdates, `shipstation.labelPurchase${string}` | 'shipstation.rateQuotes'>>;
type PurchaseTransition<T = void> = Pick<OrderTransition<T>, 'value'> & {
  updates?: PurchaseUpdates;
  email?: { kind: 'purchase-claimed' };
};

function purchaseClaimFields(body: PurchaseInput, wallet: string): PurchaseUpdates {
  return {
    'shipstation.labelPurchase.requestId': body.requestId,
    'shipstation.labelPurchase.rateId': body.rateId,
    'shipstation.labelPurchase.expectedTotal': commerceMoney(body.expectedTotal),
    'shipstation.labelPurchase.claimedBy': wallet,
  };
}

const remove = commerceFieldValue.delete();
const timestamp = commerceFieldValue.serverTimestamp();

type PurchaseClaim = {
  attemptId: string;
  onWriteAttempt: () => void;
  body: PurchaseInput;
  expected: ShipStationExpectation;
  wallet: string;
};

type PostageSubmission = {
  body: PurchaseInput;
  evidence: ShipStationQuoteEvidence;
  expected: ClaimedShipment<'preparing'>;
  nowMs: () => number;
};

type FailedAttempt = {
  wallet: string;
  attemptId: string;
  shipmentId: string;
  body: PurchaseInput;
  message: string;
};

type CleanupResult =
  | { kind: 'purchased'; label: FulfillmentShipStationLabel }
  | { kind: 'unknown' }
  | { kind: 'failed'; quote: ShipStationQuoteSource };

function requireTarget(ctx: TransitionContext, body: PurchaseInput) {
  if (ctx.deliveryId !== body.deliveryId) {
    throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
  }
}

function failureFields(status: 'unknown' | 'failed', wallet: string, message: string): PurchaseUpdates {
  return {
    'shipstation.labelPurchase.status': status,
    'shipstation.labelPurchase.attemptId': remove,
    'shipstation.labelPurchase.phase': remove,
    'shipstation.labelPurchase.lastError': message.slice(0, 500),
    'shipstation.labelPurchase.lastErrorBy': wallet,
    'shipstation.labelPurchase.lastErrorAt': timestamp,
  };
}

function failureTarget(
  ctx: TransitionContext, input: FailedAttempt, status: 'unknown' | 'failed', accepted?: FulfillmentShipStationLabel,
): { station: DeliveryOrderShipStation } | { value: CleanupResult } {
  requireTarget(ctx, input.body);
  rejectIrlShipStationOrder(ctx.record.data);
  const station = parseDeliveryOrderShipStation(ctx.record.data);
  if (station.shipmentId !== input.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
  }
  if (accepted && (accepted.shipmentId !== input.shipmentId || !isActiveShipStationLabel(accepted))) {
    throw new ProfileReadError('aborted', 409, 'The purchased label does not match. Check the purchase in ShipStation.');
  }
  const { label, labelPurchase: purchase } = station;
  if (label && isActiveShipStationLabel(label) && label.shipmentId === input.shipmentId &&
    (accepted ? accepted.labelId === label.labelId : status === 'failed' && !isShipStationPurchaseUnresolved(purchase.status)) &&
    !station.voidedLabelIds.includes(label.labelId)) return { value: { kind: 'purchased', label } };
  if (!ownsPurchase(purchase, { requestId: input.body.requestId, attemptId: input.attemptId })) {
    return { value: isShipStationPurchaseUnresolved(purchase.exactStatus)
      ? { kind: 'unknown' } : { kind: 'failed', quote: station } };
  }
  return { station };
}

export const purchaseTransitions = {
  'purchase-claimed'(ctx: TransitionContext, input: PurchaseClaim): PurchaseTransition<ClaimedShipment<'preparing'>> {
    const { expected, body, attemptId, wallet } = input;
    requireTarget(ctx, body);
    const station = requireShipStationState(ctx.record.data, expected);
    requireAvailableShipment(station);
    requireShipStationQuote(station, body, shipStationOriginDay(ctx.nowMs));
    if (isFailedPurchaseReplay(station, body.requestId)) {
      throw new ProfileReadError('aborted', 409, 'This label purchase request was already handled. Check purchase status before retrying.');
    }
    input.onWriteAttempt();
    return {
      value: { ...expected, purchase: { requestId: body.requestId, attemptId, phase: 'preparing' } },
      email: { kind: 'purchase-claimed' },
      updates: {
        ...purchaseClaimFields(body, wallet),
        'shipstation.labelPurchase.status': 'purchasing',
        'shipstation.labelPurchase.attemptId': attemptId,
        'shipstation.labelPurchase.phase': 'preparing',
        'shipstation.labelPurchase.claimedAt': timestamp,
        'shipstation.labelPurchase.acceptedLabel': remove,
        'shipstation.labelPurchase.lastError': remove,
        'shipstation.labelPurchase.lastErrorAt': remove,
        'shipstation.labelPurchase.lastErrorBy': remove,
        'shipstation.labelPurchase.checkedAt': remove,
        'shipstation.labelPurchase.checkedBy': remove,
      },
    };
  },

  'purchase-submitting'(ctx: TransitionContext, input: PostageSubmission): PurchaseTransition<{
    expected: ClaimedShipment<'submitting'>; originDay: string;
  }> {
    const { expected, body } = input;
    requireTarget(ctx, body);
    const station = requireShipStationState(ctx.record.data, expected);
    const { purchase } = expected;
    const now = input.nowMs();
    if (purchase.phase !== 'preparing' || purchase.requestId !== body.requestId ||
      station.labelPurchase.acceptedLabel !== undefined || station.labelPurchase.rateId !== body.rateId ||
      purchaseState(station, now) !== 'live') {
      throw new ProfileReadError('aborted', 409, 'The label reservation changed or expired. Check purchase status again.');
    }
    const originDay = shipStationOriginDay(now);
    requireShipStationQuote(station, body, originDay, input.evidence);
    return {
      value: { expected: { ...expected, purchase: { ...purchase, phase: 'submitting' } }, originDay },
      updates: { 'shipstation.labelPurchase.phase': 'submitting', 'shipstation.labelPurchase.claimedAt': timestamp },
    };
  },

  'preparation-released'({ record, nowMs }: TransitionContext, input: { version: number; attemptId: string | undefined }): PurchaseTransition {
    rejectIrlShipStationOrder(record.data);
    const current = parseDeliveryOrderShipStation(record.data);
    if (record.version !== input.version || current.labelPurchase.attemptId !== input.attemptId ||
      purchaseState(current, nowMs) !== 'release-preparation') {
      throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
    }
    return { value: undefined, updates: { 'shipstation.labelPurchase': remove } };
  },

  'purchase-expired'({ record, nowMs }: TransitionContext, input: { version: number; wallet: string }): PurchaseTransition {
    rejectIrlShipStationOrder(record.data);
    const station = parseDeliveryOrderShipStation(record.data);
    if (record.version !== input.version || purchaseState(station, nowMs) !== 'expired') {
      throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
    }
    return {
      value: undefined,
      updates: {
        'shipstation.labelPurchase.status': 'unknown',
        'shipstation.labelPurchase.attemptId': remove,
        'shipstation.labelPurchase.phase': remove,
        'shipstation.labelPurchase.checkedBy': input.wallet,
        'shipstation.labelPurchase.checkedAt': timestamp,
        'shipstation.rateQuotes': remove,
      },
    };
  },

  'purchase-failed'(ctx: TransitionContext, input: FailedAttempt & {
    nowMs: () => number; evidence: ShipStationQuoteEvidence;
  }): PurchaseTransition<CleanupResult> {
    const target = failureTarget(ctx, input, 'failed');
    if ('value' in target) return target;
    const { station } = target;
    const { body, shipmentId, wallet, message, evidence } = input;
    const updates = failureFields('failed', wallet, message);
    if (shipStationQuoteProblem(station, body, shipStationOriginDay(input.nowMs()), evidence)) {
      const quotes = station.rateQuotes;
      const remaining = quotes.filter(quote => quote.rateId !== body.rateId || quote.shipmentId !== shipmentId ||
        !shipStationMoneyMatches(quote.totalAmount, body.expectedTotal));
      if (remaining.length !== quotes.length) updates['shipstation.rateQuotes'] = remaining.length ? remaining : remove;
    }
    return { value: { kind: 'failed', quote: station }, updates };
  },

  'purchase-unknown'(ctx: TransitionContext, input: FailedAttempt & {
    acceptedLabel?: FulfillmentShipStationLabel;
  }): PurchaseTransition<CleanupResult> {
    const { wallet, message, acceptedLabel: accepted } = input;
    const target = failureTarget(ctx, input, 'unknown', accepted);
    if ('value' in target) return target;
    const updates = failureFields('unknown', wallet, message);
    if (accepted) {
      const { label, voidedLabelIds } = target.station;
      const retired = voidedLabelIds.includes(accepted.labelId) ||
        (label?.status === 'voided' && label.labelId === accepted.labelId);
      updates['shipstation.labelPurchase.acceptedLabel'] = retired ? voidedLabel(accepted) : accepted;
      updates['shipstation.rateQuotes'] = remove;
    }
    return { value: { kind: 'unknown' }, updates };
  },
} as const;

export function resolvedPurchaseUpdates(label: FulfillmentShipStationLabel, purchasing: boolean): PurchaseUpdates {
  return shouldClearShipStationPurchaseState(label, purchasing) ? { 'shipstation.labelPurchase': commerceFieldValue.delete() } : {};
}

function voidedLabel({ labelId, shipmentId }: FulfillmentShipStationLabel) {
  return { labelId, shipmentId, status: 'voided' as const };
}

export function voidedPurchaseUpdates(
  purchase: DeliveryOrderShipStation['labelPurchase'], observed: FulfillmentShipStationLabel, expected: ShipStationExpectation,
  wallet: string, matchesLabel: boolean, body?: PurchaseInput,
): PurchaseUpdates {
  const owned = body && typeof expected.purchase !== 'string' && ownsPurchase(purchase, expected.purchase) &&
    expected.purchase.requestId === body.requestId && purchase.phase === 'submitting';
  // An older Worker may have adopted this very label and removed the in-flight claim.
  if (body && (owned || (matchesLabel && purchase.raw == null))) {
    return {
      ...purchaseClaimFields(body, wallet),
      ...failureFields('unknown', wallet, 'ShipStation returned a voided label for this purchase.'),
      'shipstation.labelPurchase.acceptedLabel': voidedLabel(observed),
      'shipstation.rateQuotes': remove,
    };
  }
  const accepted = purchase.acceptedLabel;
  if (accepted?.labelId === observed.labelId && accepted.shipmentId === observed.shipmentId && accepted.status !== 'voided') {
    return { 'shipstation.labelPurchase.acceptedLabel': voidedLabel(observed) };
  }
  return {};
}
