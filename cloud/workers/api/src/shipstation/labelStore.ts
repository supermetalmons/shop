import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { isActiveShipStationLabel, isShipStationLabelTrackingCode, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import {
  shouldClearShipStationPurchaseState,
  storedFulfillmentShipStationLabel, type ShipStationLabelResult,
} from '../../../../../shared/shipstationLabels.js';
import { shipStationMoneyMatches } from '../../../../../shared/shipstationRates.js';
import type { FulfillmentShipStationLabel, FulfillmentShipStationRate } from '../../../../../shared/contracts.js';
import { ProfileReadError } from '../dataAccess.js';
import { loadDeliveryOrderDocument, type DeliveryOrderDocument } from '../deliveryOrderStore.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepository.js';
import { displacedTrackingMatcher, retiredTrackingMatcher, shipStationLabelTrackingUpdates, verifiedLabelUpdate } from './tracking.js';
import { mutateDeliveryOrder, type ShipmentEmailReview } from '../fulfillmentStorePersistence.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';
import { commerceMoney } from '../profileWriteRates.js';
import { isCurrentShipDate, shipStationOriginDay, ShipStationPurchaseConflict } from './common.js';
import { compareErrorDates, type DiscoveredLabel } from './labelDiscovery.js';
import {
  type ShipStationExpectation,
  canReleasePreparation,
  isLiveShipStationPurchase,
  ownsPurchase,
  hasUnidentifiedPurchase,
  isHistoricalLabelError,
  outstandingPurchaseLabel,
  rejectLiveShipStationPurchase,
  requireAvailableShipment,
  requireShipStationState,
  shipStationLabelIdentity,
  shipStationConflict,
  rejectIrlShipStationOrder,
} from './state.js';

type ShipStationLabelPurchaseInput = {
  deliveryId: number;
  rateId: string;
  expectedTotal: { currency: string; amount: number };
  requestId: string;
};

function labelDocumentFields(
  label: FulfillmentShipStationLabel,
  wallet: string,
): NonNullable<FulfillmentDeliveryOrderUpdates['shipstation.label']> {
  const fields = storedFulfillmentShipStationLabel(label);
  if (!fields?.purchasedAt) throw new ProfileReadError('internal', 500, 'Profile request failed.');
  return { ...fields, purchasedAt: fields.purchasedAt, recordedBy: wallet };
}

type LabelOrder = {
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  wallet: string;
};

function purchaseClaimFields(body: ShipStationLabelPurchaseInput, wallet: string) {
  return {
    'shipstation.labelPurchase.requestId': body.requestId,
    'shipstation.labelPurchase.rateId': body.rateId,
    'shipstation.labelPurchase.expectedTotal': commerceMoney(body.expectedTotal),
    'shipstation.labelPurchase.claimedBy': wallet,
  };
}

function voidedPurchaseUpdates(
  purchase: DeliveryOrderShipStation['labelPurchase'], body: ShipStationLabelPurchaseInput,
  expected: ShipStationExpectation, wallet: string, matchesLabel: boolean,
): FulfillmentDeliveryOrderUpdates {
  const owned = typeof expected.purchase !== 'string' && ownsPurchase(purchase, expected.purchase) &&
    expected.purchase.requestId === body.requestId && purchase.phase === 'submitting';
  // An older Worker may have adopted this very label and removed the in-flight claim.
  if (!owned && (!matchesLabel || purchase.raw != null)) return {};
  return {
    ...purchaseClaimFields(body, wallet),
    'shipstation.labelPurchase.status': 'unknown',
    'shipstation.labelPurchase.attemptId': commerceFieldValue.delete(),
    'shipstation.labelPurchase.phase': commerceFieldValue.delete(),
    'shipstation.labelPurchase.lastError': 'ShipStation returned a voided label for this purchase.',
    'shipstation.labelPurchase.lastErrorAt': commerceFieldValue.serverTimestamp(),
    'shipstation.labelPurchase.lastErrorBy': wallet,
    'shipstation.rateQuotes': commerceFieldValue.delete(),
  };
}

export async function reconcileStoredVoidTracking(
  args: Pick<LabelOrder, 'common' | 'deliveryId' | 'dropId'> & { emailReview?: ShipmentEmailReview },
  expected: ShipStationExpectation,
  order: CommerceDocumentData,
  label: FulfillmentShipStationLabel,
): Promise<void> {
  if (label.status !== 'voided' || label.shipmentId !== expected.shipmentId) return;
  const pending = args.emailReview && parseDeliveryFulfillmentState(order).fulfillmentStatus === 'Shipped';
  if (!pending && shipStationLabelTrackingUpdates(order, label).fulfillmentTrackingCode === undefined) return;
  await mutateDeliveryOrder({
    common: args.common,
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    build: ({ data }) => {
      const current = requireShipStationState(data, expected);
      const tracking = shipStationLabelTrackingUpdates(data, current.label);
      return {
        value: undefined, updates: tracking.fulfillmentTrackingCode === undefined ? undefined : tracking,
        observedVoid: label, emailReview: args.emailReview, matchesRetiredTracking: retiredTrackingMatcher(label),
      };
    },
  });
}

export async function commitLabelObservation<T>(
  observed: FulfillmentShipStationLabel,
  commit: (signal: AbortSignal) => Promise<T>,
  signal = AbortSignal.timeout(5_000),
): Promise<T> {
  try {
    return await commit(signal);
  } catch (error) {
    if (observed.status === 'error' || signal.aborted) throw error;
    return commit(signal);
  }
}

export async function retainVerifiedTracking(args: LabelOrder, labels: readonly FulfillmentShipStationLabel[]) {
  const active = labels.filter(label => isActiveShipStationLabel(label) && (label.trackingNumber || label.carrierCode));
  if (!active.length) return;
  try {
    await commitLabelObservation(active[0], signal => mutateDeliveryOrder({
      ...args, common: { ...args.common, signal },
      build: ({ data }) => {
        rejectIrlShipStationOrder(data);
        const { shipmentId } = parseDeliveryOrderShipStation(data);
        return { value: undefined, trackingEvidence: active.filter(label => label.shipmentId === shipmentId) };
      },
    }));
  } catch {
    console.error({ event: 'shipstation_tracking_history_write_failed', dropId: args.dropId, deliveryId: args.deliveryId });
  }
}

export async function recordInactiveLabel(
  args: LabelOrder & { emailReview?: ShipmentEmailReview; paidLabel?: FulfillmentShipStationLabel },
  expected: ShipStationExpectation,
  observed: FulfillmentShipStationLabel,
  voidedPurchase?: ShipStationLabelPurchaseInput,
) {
  const voided = observed.status === 'voided';
  if ((!voided && observed.status !== 'error') || observed.shipmentId !== expected.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'ShipStation did not confirm an inactive label for this shipment.');
  }
  const commit = (signal: AbortSignal) => mutateDeliveryOrder({
    common: { ...args.common, signal },
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    build: ({ data }) => {
      rejectIrlShipStationOrder(data);
      const station = parseDeliveryOrderShipStation(data);
      if (station.shipmentId !== expected.shipmentId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      }
      const conflict = shipStationConflict(station, expected);
      const current = station.label;
      const ids = new Set(station.voidedLabelIds);
      const label = voided && current?.labelId === observed.labelId && current.shipmentId === observed.shipmentId
        ? { ...verifiedLabelUpdate(current, observed, station.retainedVerifiedDetails), status: 'voided' as const }
        : undefined;
      const updates: FulfillmentDeliveryOrderUpdates = voided && voidedPurchase
        ? voidedPurchaseUpdates(station.labelPurchase, voidedPurchase, expected, args.wallet, !!label) : {};
      const accepted = station.labelPurchase.acceptedLabel;
      if (voided && (updates['shipstation.labelPurchase.status'] === 'unknown' ||
        (accepted?.labelId === observed.labelId && accepted.shipmentId === observed.shipmentId && accepted.status !== 'voided'))) {
        updates['shipstation.labelPurchase.acceptedLabel'] = {
          labelId: observed.labelId, shipmentId: observed.shipmentId, status: 'voided',
        };
      }
      const providerCreatedAt = observed.purchasedAt ?? (label && station.labelProviderCreatedAt);
      let latestVoidedLabelCreatedAt = station.latestVoidedLabelCreatedAt;
      if (voided && providerCreatedAt && providerCreatedAt > (latestVoidedLabelCreatedAt ?? 0)) {
        latestVoidedLabelCreatedAt = providerCreatedAt;
        updates['shipstation.latestVoidedLabel'] = { shipmentId: observed.shipmentId, createdAt: providerCreatedAt };
      }
      if (voided && (!label || conflict) && !ids.has(observed.labelId)) {
        ids.add(observed.labelId);
        updates['shipstation.voidedLabelIds'] = [...ids];
      }
      const original = accepted ?? args.paidLabel;
      const paid = original?.labelId === observed.labelId && original.shipmentId === observed.shipmentId ? original : undefined;
      let matchesRetiredTracking = voided ? retiredTrackingMatcher(paid ?? observed, observed) : undefined;
      if (label && current) {
        matchesRetiredTracking = retiredTrackingMatcher(current, label);
        const changed = shipStationLabelIdentity(current) !== shipStationLabelIdentity(label);
        if (changed) {
          label.purchasedAt ||= current.purchasedAt || args.common.nowMs;
          updates['shipstation.label'] = labelDocumentFields(label, args.wallet);
          updates['shipstation.rateQuotes'] = commerceFieldValue.delete();
        }
        const tracking = shipStationLabelTrackingUpdates(data, label);
        if (changed || tracking.fulfillmentTrackingCode !== undefined) Object.assign(updates, tracking);
      } else if (current?.labelId === observed.labelId && current.shipmentId !== observed.shipmentId &&
        (!conflict || (voided && shipStationLabelIdentity(current) === expected.labelIdentity))) {
        matchesRetiredTracking = retiredTrackingMatcher(current, observed);
        const { fulfillmentTrackingCode: code } = parseDeliveryFulfillmentState(data);
        // Existing mismatched tracking is already hidden. Remove newly identified tracking before discovery can fail.
        if (code && !isShipStationLabelTrackingCode(code, current) && matchesRetiredTracking(code)) {
          Object.assign(updates, shipStationLabelTrackingUpdates(data, undefined, matchesRetiredTracking));
        }
      }
      return {
        value: { ids, label, conflict, latestVoidedLabelCreatedAt },
        matchesRetiredTracking,
        observedVoid: voided ? observed : undefined,
        trackingEvidence: voided && paid ? [paid] : undefined,
        emailReview: !conflict ? args.emailReview : undefined,
        updates: Object.keys(updates).length ? updates : undefined,
      };
    },
  });
  const result = await commitLabelObservation(observed, commit, voidedPurchase ? args.common.signal : undefined);
  // A changed claim stops this operation only after the terminal provider fact has committed.
  if (result.conflict && !voidedPurchase) throw new ProfileReadError('aborted', 409, result.conflict);
  return result;
}

type LabelWrite = LabelOrder & { expected: ShipStationExpectation; emailReview?: ShipmentEmailReview } & (
  | { operation: 'observation' | 'rate-recheck' | 'before-charge'; result: DiscoveredLabel; displaced?: FulfillmentShipStationLabel }
  | { operation: 'confirmation'; result: DiscoveredLabel; orderVersion: number; displaced?: never }
  | { operation: 'purchase'; result: ShipStationLabelResult }
);

export function purchasedLabelDetails(label: FulfillmentShipStationLabel, rate: FulfillmentShipStationRate, wallet: string) {
  return {
    rateId: rate.rateId, purchasedBy: wallet,
    ...(rate.carrierId ? { carrierId: rate.carrierId } : {}),
    carrierCode: rate.carrierCode, carrierName: rate.carrierName,
    ...(rate.trackable !== undefined ? { trackable: rate.trackable } : {}),
    ...(rate.serviceCode ? { serviceCode: rate.serviceCode } : {}),
    serviceName: rate.serviceName,
    ...label,
  };
}

function mergeLabelDetails(args: LabelWrite, previous: FulfillmentShipStationLabel | undefined, verified: boolean) {
  const observed = args.result.label;
  if (!previous) return observed;
  if (observed.status !== 'error') return verifiedLabelUpdate(previous, observed, verified);
  if (!verified) return { ...previous, ...observed };
  const { trackingNumber, ...details } = previous;
  const diagnostic = observed.trackingNumber ?? (previous.status === 'error' ? trackingNumber : undefined);
  return { ...details, status: observed.status, ...(diagnostic ? { trackingNumber: diagnostic } : {}) };
}

function planLabelWrite(order: CommerceDocumentData, args: LabelWrite) {
  const station = requireShipStationState(order, args.expected);
  if (typeof args.expected.purchase === 'string') rejectLiveShipStationPurchase(station, args.common.nowMs);
  const observed = args.result.label;
  const current = station.label;
  const voided = station.voidedLabelIds;
  const same = current?.labelId === observed.labelId && current.shipmentId === observed.shipmentId;
  if (observed.shipmentId !== station.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
  }
  const accepted = outstandingPurchaseLabel(station);
  if (args.operation === 'confirmation') {
    if (!hasUnidentifiedPurchase(station) || station.labelPurchase.exactStatus !== 'unknown' ||
      !isActiveShipStationLabel(observed) || (current && isActiveShipStationLabel(current) &&
        current.shipmentId === station.shipmentId && !same)) {
      throw new ProfileReadError('aborted', 409, 'The purchase changed. Check purchase status again.');
    }
    const rateId = station.labelPurchase.rateId;
    if (rateId && observed.rateId && observed.rateId !== rateId) {
      throw new ProfileReadError('aborted', 409, 'This label uses a different rate. Check the purchase in ShipStation.');
    }
  } else if (isActiveShipStationLabel(observed) && typeof args.expected.purchase === 'string' && hasUnidentifiedPurchase(station)) {
    throw new ProfileReadError('aborted', 409, 'Confirm the purchased label in ShipStation before continuing.');
  }
  if (accepted !== undefined && (accepted?.labelId !== observed.labelId || accepted.shipmentId !== observed.shipmentId)) {
    throw new ProfileReadError('aborted', 409, 'The purchased label does not match. Check the purchase in ShipStation.');
  }
  if (observed.status === 'voided' || voided.includes(observed.labelId) ||
    (current?.labelId === observed.labelId && current.status === 'voided')) {
    throw new ProfileReadError('aborted', 409, 'This label was already voided. Check purchase status before retrying.');
  }
  if (!same && isHistoricalLabelError(observed, station.latestVoidedLabelCreatedAt)) {
    throw new ProfileReadError('aborted', 409, 'A newer ShipStation void was confirmed. Check the label again.');
  }
  const purchasing = args.operation === 'before-charge' || args.operation === 'purchase';
  if (purchasing && (typeof args.expected.purchase === 'string' ||
    args.expected.purchase.phase !== (args.operation === 'purchase' ? 'submitting' : 'preparing'))) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation purchase claim changed.');
  }
  const active = isActiveShipStationLabel(observed);
  if (active && args.operation !== 'purchase' && args.result.source === 'list') {
    throw new ProfileReadError('aborted', 409, 'Check the label in ShipStation before continuing.');
  }
  const previous = same && args.operation !== 'purchase' && !accepted ? current : undefined;
  const verified = !!previous && (isActiveShipStationLabel(previous) || station.retainedVerifiedDetails);
  const details = mergeLabelDetails(args, previous, verified);
  const history = previous && station.labelErrorHistory;
  // A listing conflict for the current ID may echo its local purchasedAt fallback.
  const echoed = previous && args.operation !== 'purchase' && args.result.source === 'list';
  const errorCreatedAt = active ? undefined : compareErrorDates(history?.errorCreatedAt, echoed ? undefined : observed.purchasedAt).time;
  const purchasedAt = verified ? details.purchasedAt : errorCreatedAt ?? details.purchasedAt;
  const label = { ...details, purchasedAt: purchasedAt || args.common.nowMs };
  const retainedVerifiedDetails = !active && (args.operation === 'purchase' || verified);
  const providerCreatedAt = (active || args.operation === 'purchase' ? observed.purchasedAt : undefined)
    ?? (verified ? station.labelProviderCreatedAt : undefined);
  const errorPeers = args.operation !== 'purchase' && !active
    ? args.result.errorPeers ?? (history?.errorCreatedAt === errorCreatedAt ? history?.errorPeers : undefined)
    : undefined;
  const displaced = displacedTrackingMatcher(current, label, args.operation === 'purchase' ? undefined : args.displaced);
  const updates: FulfillmentDeliveryOrderUpdates = {
    dropId: args.dropId,
    'shipstation.label': {
      ...labelDocumentFields(label, args.wallet),
      ...(providerCreatedAt ? { providerCreatedAt } : {}),
      ...(errorCreatedAt ? { errorCreatedAt } : {}),
      ...(retainedVerifiedDetails ? { retainedVerifiedDetails: true } : {}),
      ...(errorPeers?.length ? { errorPeers } : {}),
    },
    'shipstation.rateQuotes': commerceFieldValue.delete(),
    ...shipStationLabelTrackingUpdates(order, label, displaced),
  };
  if (current?.status === 'voided' && !voided.includes(current.labelId)) {
    updates['shipstation.voidedLabelIds'] = [...voided, current.labelId];
  }
  if (args.operation === 'rate-recheck') {
    updates['shipstation.ratesClaimId'] = commerceFieldValue.delete();
    updates['shipstation.ratesClaimedAt'] = commerceFieldValue.delete();
    updates['shipstation.ratesClaimedBy'] = commerceFieldValue.delete();
  }
  if (shouldClearShipStationPurchaseState(label, purchasing)) {
    updates['shipstation.labelPurchase'] = commerceFieldValue.delete();
  }
  const previousVoid = current && (current.status === 'voided' || voided.includes(current.labelId));
  return {
    value: label, updates,
    emailReview: args.emailReview,
    trackingEvidence: args.operation !== 'purchase' ? args.result.trackingEvidence : undefined,
    completedReviewId: args.operation !== 'purchase' ? args.result.emailReviewId : undefined,
    matchesRetiredTracking: displaced ?? (previousVoid ? retiredTrackingMatcher(current) : undefined),
  };
}

export async function persistFulfillmentShipStationLabel(args: LabelWrite): Promise<FulfillmentShipStationLabel> {
  try {
    return await mutateDeliveryOrder({ ...args, build: ({ data, version }) => {
      if (args.operation === 'confirmation' && version !== args.orderVersion) {
        throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
      }
      return planLabelWrite(data, args);
    } });
  } catch (error) {
    if (args.operation !== 'purchase' && args.result.source === 'lookup') {
      await retainVerifiedTracking(args, [args.result.label, ...args.result.trackingEvidence ?? []]);
    }
    throw error;
  }
}

export async function rememberErrorDate(
  args: LabelOrder, expected: ShipStationExpectation, createdAt: number,
): Promise<void> {
  await mutateDeliveryOrder({
    ...args,
    build: ({ data }) => {
      const station = requireShipStationState(data, expected);
      const { errorCreatedAt: previous, errorPeers } = station.labelErrorHistory;
      if (station.label?.status !== 'error' || previous === createdAt) return { value: undefined };
      const resolved = compareErrorDates(createdAt, previous);
      if (resolved.conflict || resolved.time !== createdAt) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation error date changed. Check the label again.');
      }
      return {
        value: undefined,
        updates: {
          'shipstation.label.errorCreatedAt': createdAt,
          ...(errorPeers.length ? { 'shipstation.label.errorPeers': commerceFieldValue.delete() } : {}),
        },
      };
    },
  });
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
  station: ShipStationQuoteSource, body: ShipStationLabelPurchaseInput, today: string, evidence: ShipStationQuoteEvidence = {},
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

function requireShipStationQuote(
  station: DeliveryOrderShipStation, body: ShipStationLabelPurchaseInput, today: string, evidence?: ShipStationQuoteEvidence,
): void {
  const problem = shipStationQuoteProblem(station, body, today, evidence);
  if (problem) throw new ShipStationPurchaseConflict('invalid-rate', problem);
}

export async function claimFulfillmentShipStationLabelPurchase(args: {
  attemptId: string;
  onWriteAttempt: () => void;
  body: ShipStationLabelPurchaseInput;
  common: FulfillmentStoreContext;
  dropId: string;
  expected: ShipStationExpectation;
  wallet: string;
}): Promise<ShipStationExpectation> {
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
        updates: {
          'shipstation.labelPurchase.status': 'purchasing',
          'shipstation.labelPurchase.attemptId': args.attemptId,
          'shipstation.labelPurchase.phase': 'preparing',
          'shipstation.labelPurchase.acceptedLabel': commerceFieldValue.delete(),
          ...purchaseClaimFields(args.body, args.wallet),
          'shipstation.labelPurchase.lastError': commerceFieldValue.delete(),
          'shipstation.labelPurchase.lastErrorAt': commerceFieldValue.delete(),
          'shipstation.labelPurchase.lastErrorBy': commerceFieldValue.delete(),
          'shipstation.labelPurchase.checkedAt': commerceFieldValue.delete(),
          'shipstation.labelPurchase.checkedBy': commerceFieldValue.delete(),
          'shipstation.labelPurchase.claimedAt': commerceFieldValue.serverTimestamp(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}

export function beginPostageSubmission(args: {
  common: FulfillmentStoreContext;
  body: ShipStationLabelPurchaseInput;
  evidence: ShipStationQuoteEvidence;
  dropId: string;
  expected: ShipStationExpectation;
  nowMs: () => number;
}): Promise<{ expected: ShipStationExpectation; originDay: string }> {
  return mutateDeliveryOrder({
    common: args.common,
    deliveryId: args.body.deliveryId,
    dropId: args.dropId,
    build: ({ data }) => {
      const station = requireShipStationState(data, args.expected);
      const { purchase } = args.expected;
      const now = args.nowMs();
      if (typeof purchase === 'string' || purchase.phase !== 'preparing' || purchase.requestId !== args.body.requestId ||
        station.labelPurchase.acceptedLabel !== undefined || station.labelPurchase.rateId !== args.body.rateId ||
        !isLiveShipStationPurchase(station.labelPurchase, now)) {
        throw new ProfileReadError('aborted', 409, 'The label reservation changed or expired. Check purchase status again.');
      }
      const today = shipStationOriginDay(now);
      requireShipStationQuote(station, args.body, today, args.evidence);
      return {
        value: {
          expected: { ...args.expected, purchase: { ...purchase, phase: 'submitting' as const } },
          originDay: today,
        },
        updates: {
          'shipstation.labelPurchase.phase': 'submitting',
          'shipstation.labelPurchase.claimedAt': commerceFieldValue.serverTimestamp(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}

export async function loadOrderForLabelAction(common: FulfillmentStoreContext, dropId: string, deliveryId: number) {
  const initial = await loadDeliveryOrderDocument(common, dropId, deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const station = parseDeliveryOrderShipStation(initial.data);
  if (!canReleasePreparation(station, common.nowMs)) return initial;
  await mutateDeliveryOrder({
    common, deliveryId, dropId,
    build: ({ data, version }) => {
      const current = parseDeliveryOrderShipStation(data);
      if (version !== initial.version || current.labelPurchase.attemptId !== station.labelPurchase.attemptId ||
        !canReleasePreparation(current, common.nowMs)) {
        throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
      }
      return { value: undefined, updates: { 'shipstation.labelPurchase': commerceFieldValue.delete() } };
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
      rejectLiveShipStationPurchase(station, args.common.nowMs);
      if (initial.version !== version || !hasUnidentifiedPurchase(station) || station.labelPurchase.status !== 'purchasing') {
        throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
      }
      return {
        value: undefined,
        updates: {
          'shipstation.labelPurchase.status': 'unknown',
          'shipstation.labelPurchase.attemptId': commerceFieldValue.delete(),
          'shipstation.labelPurchase.phase': commerceFieldValue.delete(),
          'shipstation.labelPurchase.checkedBy': args.wallet,
          'shipstation.labelPurchase.checkedAt': commerceFieldValue.serverTimestamp(),
          'shipstation.rateQuotes': commerceFieldValue.delete(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}

type PurchaseTransition = Omit<LabelOrder, 'deliveryId'> & {
  attemptId: string;
  shipmentId: string;
  body: ShipStationLabelPurchaseInput;
  message: string;
} & (
  | { nextStatus: 'unknown'; acceptedLabel?: FulfillmentShipStationLabel }
  | { nextStatus: 'failed'; evidence: ShipStationQuoteEvidence; nowMs: () => number }
);

type PurchaseState = { label?: FulfillmentShipStationLabel; purchaseUnknown: boolean; quote: ShipStationQuoteSource };

export function transitionFulfillmentShipStationLabelPurchase(args: PurchaseTransition): Promise<PurchaseState> {
  const { deliveryId, requestId } = args.body;
  return mutateDeliveryOrder<PurchaseState>({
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
        !station.voidedLabelIds.includes(label.labelId)) return { value: { label, purchaseUnknown: false, quote: station } };
      if (!ownsPurchase(purchase, { requestId, attemptId: args.attemptId })) {
        return { value: { purchaseUnknown: isShipStationPurchaseUnresolved(purchase.exactStatus), quote: station } };
      }
      const updates: FulfillmentDeliveryOrderUpdates = {
        'shipstation.labelPurchase.status': args.nextStatus,
        'shipstation.labelPurchase.attemptId': commerceFieldValue.delete(),
        'shipstation.labelPurchase.phase': commerceFieldValue.delete(),
        'shipstation.labelPurchase.lastError': args.message.slice(0, 500),
        'shipstation.labelPurchase.lastErrorBy': args.wallet,
        'shipstation.labelPurchase.lastErrorAt': commerceFieldValue.serverTimestamp(),
      };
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
        updates['shipstation.labelPurchase.acceptedLabel'] = retired
          ? { labelId: accepted.labelId, shipmentId: accepted.shipmentId, status: 'voided' }
          : accepted;
        updates['shipstation.rateQuotes'] = commerceFieldValue.delete();
      }
      return { value: { purchaseUnknown: args.nextStatus !== 'failed', quote: station }, updates };
    },
  });
}
