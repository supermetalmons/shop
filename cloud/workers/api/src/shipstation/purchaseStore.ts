import { parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import {
  isActiveShipStationLabel, isShipStationPurchaseUnresolved, sameShipStationError, shipStationErrorIdentity,
} from '../../../../../shared/fulfillmentTracking.js';
import { shouldClearShipStationPurchaseState } from '../../../../../shared/shipstationLabels.js';
import { shipStationMoneyMatches } from '../../../../../shared/shipstationRates.js';
import type { FulfillmentShipStationLabel, FulfillmentShipStationRate, PurchaseFulfillmentShipStationLabelRequest } from '../../../../../shared/contracts.js';
import { ProfileReadError } from '../dataAccess.js';
import { loadDeliveryOrderDocument, type DeliveryOrderDocument } from '../deliveryOrderStore.js';
import { commerceFieldValue } from '../commerceRepositoryTypes.js';
import { mutateDeliveryOrder } from '../fulfillmentStorePersistence.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';
import { commerceMoney } from '../profileWriteRates.js';
import { isCurrentShipDate, shipStationOriginDay, ShipStationPurchaseConflict } from './common.js';
import { purchaseState } from './purchaseState.js';
import {
  ownsPurchase, rejectIrlShipStationOrder, requireAvailableShipment, requireShipStationState,
  type ClaimedShipment, type ShipStationExpectation,
} from './state.js';

type PurchaseInput = Omit<PurchaseFulfillmentShipStationLabelRequest, 'dropId'>;

export type LabelOrder = {
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  wallet: string;
};

function purchaseClaimFields(body: PurchaseInput, wallet: string) {
  return {
    'shipstation.labelPurchase.requestId': body.requestId,
    'shipstation.labelPurchase.rateId': body.rateId,
    'shipstation.labelPurchase.expectedTotal': commerceMoney(body.expectedTotal),
    'shipstation.labelPurchase.claimedBy': wallet,
  };
}

type PurchaseWrite =
  | { kind: 'preparing'; body: PurchaseInput; attemptId: string; wallet: string }
  | { kind: 'submitting' }
  | { kind: 'checked'; wallet: string }
  | { kind: 'failed' | 'unknown'; wallet: string; message: string }
  | { kind: 'clear' };

function purchaseFields(change: PurchaseWrite): FulfillmentDeliveryOrderUpdates {
  const remove = commerceFieldValue.delete();
  const now = commerceFieldValue.serverTimestamp();
  switch (change.kind) {
    case 'clear':
      return { 'shipstation.labelPurchase': remove };
    case 'preparing':
      return {
        ...purchaseClaimFields(change.body, change.wallet),
        'shipstation.labelPurchase.status': 'purchasing',
        'shipstation.labelPurchase.attemptId': change.attemptId,
        'shipstation.labelPurchase.phase': change.kind,
        'shipstation.labelPurchase.claimedAt': now,
        'shipstation.labelPurchase.acceptedLabel': remove,
        'shipstation.labelPurchase.lastError': remove,
        'shipstation.labelPurchase.lastErrorAt': remove,
        'shipstation.labelPurchase.lastErrorBy': remove,
        'shipstation.labelPurchase.checkedAt': remove,
        'shipstation.labelPurchase.checkedBy': remove,
      };
    case 'submitting':
      return { 'shipstation.labelPurchase.phase': change.kind, 'shipstation.labelPurchase.claimedAt': now };
    case 'checked':
      return {
        'shipstation.labelPurchase.status': 'unknown',
        'shipstation.labelPurchase.attemptId': remove,
        'shipstation.labelPurchase.phase': remove,
        'shipstation.labelPurchase.checkedBy': change.wallet,
        'shipstation.labelPurchase.checkedAt': now,
        'shipstation.rateQuotes': remove,
      };
    case 'failed':
    case 'unknown':
      return {
        'shipstation.labelPurchase.status': change.kind,
        'shipstation.labelPurchase.attemptId': remove,
        'shipstation.labelPurchase.phase': remove,
        'shipstation.labelPurchase.lastError': change.message.slice(0, 500),
        'shipstation.labelPurchase.lastErrorBy': change.wallet,
        'shipstation.labelPurchase.lastErrorAt': now,
      };
  }
}

export function resolvedPurchaseUpdates(label: FulfillmentShipStationLabel, purchasing: boolean) {
  return shouldClearShipStationPurchaseState(label, purchasing) ? purchaseFields({ kind: 'clear' }) : {};
}

function voidedLabel({ labelId, shipmentId }: FulfillmentShipStationLabel) {
  return { labelId, shipmentId, status: 'voided' as const };
}

export function voidedPurchaseUpdates(
  purchase: DeliveryOrderShipStation['labelPurchase'], observed: FulfillmentShipStationLabel, expected: ShipStationExpectation,
  wallet: string, matchesLabel: boolean, body?: PurchaseInput,
): FulfillmentDeliveryOrderUpdates {
  const owned = body && typeof expected.purchase !== 'string' && ownsPurchase(purchase, expected.purchase) &&
    expected.purchase.requestId === body.requestId && purchase.phase === 'submitting';
  // An older Worker may have adopted this very label and removed the in-flight claim.
  if (body && (owned || (matchesLabel && purchase.raw == null))) {
    return {
      ...purchaseClaimFields(body, wallet),
      ...purchaseFields({ kind: 'unknown', wallet, message: 'ShipStation returned a voided label for this purchase.' }),
      'shipstation.labelPurchase.acceptedLabel': voidedLabel(observed),
      'shipstation.rateQuotes': commerceFieldValue.delete(),
    };
  }
  const accepted = purchase.acceptedLabel;
  if (accepted?.labelId === observed.labelId && accepted.shipmentId === observed.shipmentId && accepted.status !== 'voided') {
    return { 'shipstation.labelPurchase.acceptedLabel': voidedLabel(observed) };
  }
  return {};
}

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

export async function claimFulfillmentShipStationLabelPurchase(args: {
  attemptId: string;
  onWriteAttempt: () => void;
  body: PurchaseInput;
  common: FulfillmentStoreContext;
  dropId: string;
  expected: ShipStationExpectation;
  wallet: string;
}): Promise<ClaimedShipment<'preparing'>> {
  return mutateDeliveryOrder({
    common: args.common,
    deliveryId: args.body.deliveryId,
    dropId: args.dropId,
    build: ({ data: order }) => {
      const shipstation = requireShipStationState(order, args.expected);
      requireAvailableShipment(shipstation);
      requireShipStationQuote(shipstation, args.body, shipStationOriginDay(args.common.nowMs));
      if (isFailedPurchaseReplay(shipstation, args.body.requestId)) {
        throw new ProfileReadError('aborted', 409, 'This label purchase request was already handled. Check purchase status before retrying.');
      }
      args.onWriteAttempt();
      return {
        value: { ...args.expected, purchase: { requestId: args.body.requestId, attemptId: args.attemptId, phase: 'preparing' as const } },
        updates: purchaseFields({ kind: 'preparing', body: args.body, attemptId: args.attemptId, wallet: args.wallet }),
      };
    },
  });
}

export function beginPostageSubmission(args: {
  common: FulfillmentStoreContext;
  body: PurchaseInput;
  evidence: ShipStationQuoteEvidence;
  dropId: string;
  expected: ClaimedShipment<'preparing'>;
  nowMs: () => number;
}): Promise<{ expected: ClaimedShipment<'submitting'>; originDay: string }> {
  return mutateDeliveryOrder({
    common: args.common,
    deliveryId: args.body.deliveryId,
    dropId: args.dropId,
    build: ({ data }) => {
      const station = requireShipStationState(data, args.expected);
      const { purchase } = args.expected;
      const now = args.nowMs();
      if (purchase.phase !== 'preparing' || purchase.requestId !== args.body.requestId ||
        station.labelPurchase.acceptedLabel !== undefined || station.labelPurchase.rateId !== args.body.rateId ||
        purchaseState(station, now) !== 'live') {
        throw new ProfileReadError('aborted', 409, 'The label reservation changed or expired. Check purchase status again.');
      }
      const today = shipStationOriginDay(now);
      requireShipStationQuote(station, args.body, today, args.evidence);
      return {
        value: {
          expected: { ...args.expected, purchase: { ...purchase, phase: 'submitting' as const } },
          originDay: today,
        },
        updates: purchaseFields({ kind: 'submitting' }),
      };
    },
  });
}

export async function loadOrderForLabelAction(common: FulfillmentStoreContext, dropId: string, deliveryId: number) {
  const initial = await loadDeliveryOrderDocument(common, dropId, deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const station = parseDeliveryOrderShipStation(initial.data);
  if (purchaseState(station, common.nowMs) !== 'release-preparation') return initial;
  await mutateDeliveryOrder({
    common, deliveryId, dropId,
    build: ({ data, version }) => {
      const current = parseDeliveryOrderShipStation(data);
      if (version !== initial.version || current.labelPurchase.attemptId !== station.labelPurchase.attemptId ||
        purchaseState(current, common.nowMs) !== 'release-preparation') {
        throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
      }
      return { value: undefined, updates: purchaseFields({ kind: 'clear' }) };
    },
  });
  const refreshed = await loadDeliveryOrderDocument(common, dropId, deliveryId);
  rejectIrlShipStationOrder(refreshed.data);
  return refreshed;
}

export function markExpiredPurchaseUnknown(args: LabelOrder, initial: DeliveryOrderDocument) {
  return mutateDeliveryOrder({
    ...args,
    build: ({ data, version }) => {
      const station = parseDeliveryOrderShipStation(data);
      if (initial.version !== version || purchaseState(station, args.common.nowMs) !== 'expired') {
        throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
      }
      return {
        value: undefined,
        updates: purchaseFields({ kind: 'checked', wallet: args.wallet }),
      };
    },
  });
}

type PurchaseTransition = Omit<LabelOrder, 'deliveryId'> & {
  attemptId: string;
  shipmentId: string;
  body: PurchaseInput;
  message: string;
} & (
  | { nextStatus: 'unknown'; acceptedLabel?: FulfillmentShipStationLabel }
  | { nextStatus: 'failed'; evidence: ShipStationQuoteEvidence; nowMs: () => number }
);

type CleanupResult =
  | { kind: 'purchased'; label: FulfillmentShipStationLabel }
  | { kind: 'unknown' }
  | { kind: 'failed'; quote: ShipStationQuoteSource };

export function recordPurchaseFailure(args: PurchaseTransition): Promise<CleanupResult> {
  const { deliveryId, requestId } = args.body;
  return mutateDeliveryOrder<CleanupResult>({
    common: args.common, dropId: args.dropId, deliveryId,
    build: ({ data }) => {
      const station = parseDeliveryOrderShipStation(data);
      if (station.shipmentId !== args.shipmentId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      }
      const { label, labelPurchase: purchase } = station;
      const accepted = args.nextStatus === 'unknown' ? args.acceptedLabel : undefined;
      if (label && isActiveShipStationLabel(label) && label.shipmentId === args.shipmentId &&
        (accepted ? accepted.labelId === label.labelId : args.nextStatus === 'failed' && !isShipStationPurchaseUnresolved(purchase.status)) &&
        !station.voidedLabelIds.includes(label.labelId)) return { value: { kind: 'purchased', label } };
      if (!ownsPurchase(purchase, { requestId, attemptId: args.attemptId })) {
        return { value: isShipStationPurchaseUnresolved(purchase.exactStatus)
          ? { kind: 'unknown' } : { kind: 'failed', quote: station } };
      }
      const updates = purchaseFields({ kind: args.nextStatus, wallet: args.wallet, message: args.message });
      if (args.nextStatus === 'failed' && shipStationQuoteProblem(station, args.body, shipStationOriginDay(args.nowMs()), args.evidence)) {
        const quotes = station.rateQuotes;
        const remaining = quotes.filter(quote => quote.rateId !== args.body.rateId || quote.shipmentId !== args.shipmentId ||
          !shipStationMoneyMatches(quote.totalAmount, args.body.expectedTotal));
        if (remaining.length !== quotes.length) {
          updates['shipstation.rateQuotes'] = remaining.length ? remaining : commerceFieldValue.delete();
        }
      }
      if (accepted) {
        const retired = station.voidedLabelIds.includes(accepted.labelId) ||
          (label?.status === 'voided' && label.labelId === accepted.labelId);
        updates['shipstation.labelPurchase.acceptedLabel'] = retired ? voidedLabel(accepted) : accepted;
        updates['shipstation.rateQuotes'] = commerceFieldValue.delete();
      }
      return { value: args.nextStatus === 'unknown' ? { kind: 'unknown' } : { kind: 'failed', quote: station }, updates };
    },
  });
}
