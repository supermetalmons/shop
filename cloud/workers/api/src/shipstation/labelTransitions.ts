import type { FulfillmentShipStationLabel as Label, PurchaseFulfillmentShipStationLabelRequest } from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel, isShipStationLabelTrackingCode } from '../../../../../shared/fulfillmentTracking.js';
import { storedFulfillmentShipStationLabel, type ShipStationLabelResult } from '../../../../../shared/shipstationLabels.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepositoryTypes.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import type { FulfillmentDeliveryOrderUpdates as Updates } from '../fulfillmentDeliveryOrderUpdates.js';
import { compareErrorDates, type DiscoveredLabel } from './labelDiscovery.js';
import { hasUnidentifiedPurchase, outstandingPurchaseLabel, rejectLiveShipStationPurchase } from './purchaseState.js';
import { resolvedPurchaseUpdates, voidedPurchaseUpdates } from './purchaseTransitions.js';
import { clearRateClaim, requireRateClaim } from './rateTransitions.js';
import type { ShipmentEmailReview } from './shipmentEmail.js';
import type { OrderTransition, TransitionContext } from './transitionTypes.js';
import {
  displacedTrackingMatcher, labelTrackingDecision, retiredTrackingMatcher, updatedTrackingHistory, verifiedLabelUpdate, type LabelChange,
} from './tracking.js';
import {
  type ShipStationExpectation,
  type ClaimedShipment,
  isHistoricalLabelError,
  requireShipStationState,
  shipStationLabelIdentity,
  shipStationConflict,
  rejectIrlShipStationOrder,
} from './state.js';

const remove = commerceFieldValue.delete();

function labelFields(label: Label, wallet: string) {
  const fields = storedFulfillmentShipStationLabel(label);
  if (!fields?.purchasedAt) throw new ProfileReadError('internal', 500, 'Profile request failed.');
  return { ...fields, purchasedAt: fields.purchasedAt, recordedBy: wallet };
}

export function changeLabel(order: CommerceDocumentData, updates: Updates, change: LabelChange, effects: {
  tracking?: ReturnType<typeof labelTrackingDecision>;
  observedVoid?: Label;
  trackingEvidence?: readonly Label[];
  matchesRetiredTracking?: (code: string) => boolean;
  review?: ShipmentEmailReview;
  completedReviewId?: string;
}): Omit<OrderTransition, 'value'> {
  const { tracking, observedVoid, trackingEvidence, matchesRetiredTracking, review, completedReviewId } = effects;
  if (change.kind === 'replace') updates['shipstation.label'] = change.label;
  if (change.kind === 'remove') updates['shipstation.label'] = remove;
  const history = updatedTrackingHistory(order, change, observedVoid, trackingEvidence);
  if (history) updates.fulfillmentLabelTracking = history;
  if (tracking) {
    updates.fulfillmentTrackingOwnership = tracking.ownership;
    if (tracking.code !== undefined) updates.fulfillmentTrackingCode = tracking.code ?? remove;
  }
  const trackingChanged = tracking?.code !== undefined;
  const checkEmail = change.kind !== 'keep' || trackingChanged || matchesRetiredTracking || review;
  return {
    updates: Object.keys(updates).length ? updates : undefined,
    email: checkEmail ? {
      kind: 'label', change: change.kind, trackingChanged, confirmedVoid: !!observedVoid,
      matchesRetiredTracking, review, completedReviewId,
    } : undefined,
  };
}

export type LabelWrite = { wallet: string; expected: ShipStationExpectation; emailReview?: ShipmentEmailReview } & (
  | { operation: 'before-charge'; expected: ClaimedShipment<'preparing'>; result: DiscoveredLabel; displaced?: never }
  | { operation: 'observation' | 'rate-recheck'; result: DiscoveredLabel; displaced?: Label }
  | { operation: 'confirmation'; result: DiscoveredLabel; orderVersion: number; displaced?: never }
  | { operation: 'purchase'; expected: ClaimedShipment<'submitting'>; result: ShipStationLabelResult }
);

function mergeLabelDetails(args: LabelWrite, previous: Label | undefined, verified: boolean) {
  const observed = args.result.label;
  if (!previous) return observed;
  if (observed.status !== 'error') return verifiedLabelUpdate(previous, observed, verified);
  if (!verified) return { ...previous, ...observed };
  const { trackingNumber, ...details } = previous;
  const diagnostic = observed.trackingNumber ?? (previous.status === 'error' ? trackingNumber : undefined);
  return { ...details, status: observed.status, ...(diagnostic ? { trackingNumber: diagnostic } : {}) };
}

function recordLabel({ record, dropId, nowMs }: TransitionContext, args: LabelWrite): OrderTransition<Label> {
  if (args.operation === 'confirmation' && record.version !== args.orderVersion) {
    throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
  }
  const order = record.data;
  const station = args.operation === 'rate-recheck'
    ? requireRateClaim(order, args.expected, args.wallet)
    : requireShipStationState(order, args.expected);
  if (typeof args.expected.purchase === 'string') rejectLiveShipStationPurchase(station, nowMs);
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
  const label = { ...details, purchasedAt: purchasedAt || nowMs };
  const retainedVerifiedDetails = !active && (args.operation === 'purchase' || verified);
  const providerCreatedAt = (active || args.operation === 'purchase' ? observed.purchasedAt : undefined)
    ?? (verified ? station.labelProviderCreatedAt : undefined);
  const errorPeers = args.operation !== 'purchase' && !active
    ? args.result.errorPeers ?? (history?.errorCreatedAt === errorCreatedAt ? history?.errorPeers : undefined)
    : undefined;
  const previousVoid = current && (current.status === 'voided' || voided.includes(current.labelId));
  const displaced = displacedTrackingMatcher(current, label, args.operation === 'purchase' ? undefined : args.displaced);
  const stored = {
    ...labelFields(label, args.wallet),
    ...(providerCreatedAt ? { providerCreatedAt } : {}),
    ...(errorCreatedAt ? { errorCreatedAt } : {}),
    ...(retainedVerifiedDetails ? { retainedVerifiedDetails: true as const } : {}),
    ...(errorPeers?.length ? { errorPeers } : {}),
  };
  const updates: Updates = {
    dropId,
    'shipstation.rateQuotes': remove,
    ...resolvedPurchaseUpdates(label, purchasing),
    ...(args.operation === 'rate-recheck' ? clearRateClaim : {}),
  };
  if (current?.status === 'voided' && !voided.includes(current.labelId)) {
    updates['shipstation.voidedLabelIds'] = [...voided, current.labelId];
  }
  return {
    value: label,
    ...changeLabel(order, updates, { kind: 'replace', label: stored }, {
      tracking: labelTrackingDecision(order, label, displaced),
      matchesRetiredTracking: displaced ?? (previousVoid ? retiredTrackingMatcher(current) : undefined),
      review: args.emailReview,
      completedReviewId: args.operation !== 'purchase' ? args.result.emailReviewId : undefined,
      trackingEvidence: args.operation !== 'purchase' ? args.result.trackingEvidence : undefined,
    }),
  };
}

function observeInactive({ record: { data: order }, nowMs, deliveryId }: TransitionContext, args: {
  expected: ShipStationExpectation;
  observed: Label;
  wallet: string;
  paidLabel?: Label;
  voidedPurchase?: PurchaseFulfillmentShipStationLabelRequest;
  emailReview?: ShipmentEmailReview;
}) {
  const { expected, observed, wallet } = args;
  const voided = observed.status === 'voided';
  if ((!voided && observed.status !== 'error') || observed.shipmentId !== expected.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'ShipStation did not confirm an inactive label for this shipment.');
  }
  if (args.voidedPurchase && (!voided || args.voidedPurchase.deliveryId !== deliveryId ||
    typeof expected.purchase === 'string' || expected.purchase.phase !== 'submitting' ||
    expected.purchase.requestId !== args.voidedPurchase.requestId)) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation purchase claim changed.');
  }
  rejectIrlShipStationOrder(order);
  const station = parseDeliveryOrderShipStation(order);
  if (station.shipmentId !== expected.shipmentId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
  }
  const conflict = shipStationConflict(station, expected);
  const { label: current, labelPurchase } = station;
  const ids = new Set(station.voidedLabelIds);
  const label = voided && current?.labelId === observed.labelId && current.shipmentId === observed.shipmentId
    ? { ...verifiedLabelUpdate(current, observed, station.retainedVerifiedDetails), status: 'voided' as const }
    : undefined;
  const updates: Updates = voided
    ? voidedPurchaseUpdates(labelPurchase, observed, expected, wallet, !!label, args.voidedPurchase)
    : {};
  const createdAt = observed.purchasedAt ?? (label && station.labelProviderCreatedAt);
  let latestVoidedLabelCreatedAt = station.latestVoidedLabelCreatedAt;
  if (voided && createdAt && createdAt > (latestVoidedLabelCreatedAt ?? 0)) {
    latestVoidedLabelCreatedAt = createdAt;
    updates['shipstation.latestVoidedLabel'] = { shipmentId: observed.shipmentId, createdAt };
  }
  if (voided && (!label || conflict) && !ids.has(observed.labelId)) {
    ids.add(observed.labelId);
    updates['shipstation.voidedLabelIds'] = [...ids];
  }
  const original = labelPurchase.acceptedLabel ?? args.paidLabel;
  const paid = original?.labelId === observed.labelId && original.shipmentId === observed.shipmentId ? original : undefined;
  let change: LabelChange = { kind: 'keep' };
  let tracking: ReturnType<typeof labelTrackingDecision> | undefined;
  let matchesRetiredTracking = voided ? retiredTrackingMatcher(paid ?? observed, observed) : undefined;
  if (label && current) {
    matchesRetiredTracking = retiredTrackingMatcher(current, label);
    const replace = shipStationLabelIdentity(current) !== shipStationLabelIdentity(label);
    if (replace) {
      label.purchasedAt ||= current.purchasedAt || nowMs;
      change = { kind: 'replace', label: labelFields(label, wallet) };
      updates['shipstation.rateQuotes'] = remove;
    }
    const decision = labelTrackingDecision(order, label);
    if (replace || decision.code !== undefined) tracking = decision;
  } else if (current?.labelId === observed.labelId && current.shipmentId !== observed.shipmentId &&
    (!conflict || (voided && shipStationLabelIdentity(current) === expected.labelIdentity))) {
    matchesRetiredTracking = retiredTrackingMatcher(current, observed);
    const code = parseDeliveryFulfillmentState(order).fulfillmentTrackingCode;
    if (code && !isShipStationLabelTrackingCode(code, current) && matchesRetiredTracking(code)) {
      tracking = labelTrackingDecision(order, undefined, matchesRetiredTracking);
    }
  }
  return {
    value: { ids, label, conflict, latestVoidedLabelCreatedAt },
    ...changeLabel(order, updates, change, {
      tracking, matchesRetiredTracking, review: conflict ? undefined : args.emailReview,
      observedVoid: voided ? observed : undefined, trackingEvidence: voided && paid ? [paid] : undefined,
    }),
  };
}

export function verifiedTrackingLabels(labels: readonly Label[]) {
  return labels.filter(label => isActiveShipStationLabel(label) && (label.trackingNumber || label.carrierCode));
}

export const labelTransitions = {
  'label-recorded': recordLabel,
  'inactive-observed': observeInactive,

  'void-rechecked'({ record: { data } }: TransitionContext, input: {
    expected: ShipStationExpectation; review?: ShipmentEmailReview;
  }): OrderTransition {
    const { label } = requireShipStationState(data, input.expected);
    if (label?.status !== 'voided' || label.shipmentId !== input.expected.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
    }
    const tracking = labelTrackingDecision(data, label);
    return {
      value: undefined,
      ...changeLabel(data, {}, { kind: 'keep' }, {
        tracking: tracking.code === undefined ? undefined : tracking,
        observedVoid: label, matchesRetiredTracking: retiredTrackingMatcher(label), review: input.review,
      }),
    };
  },

  'tracking-observed'({ record: { data } }: TransitionContext, { labels }: { labels: readonly Label[] }): OrderTransition {
    rejectIrlShipStationOrder(data);
    const { shipmentId } = parseDeliveryOrderShipStation(data);
    const trackingEvidence = verifiedTrackingLabels(labels).filter(label => label.shipmentId === shipmentId);
    return { value: undefined, ...changeLabel(data, {}, { kind: 'keep' }, { trackingEvidence }) };
  },

  'error-dated'({ record: { data } }: TransitionContext, { expected, createdAt }: {
    expected: ShipStationExpectation; createdAt: number;
  }): OrderTransition {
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
        ...(errorPeers.length ? { 'shipstation.label.errorPeers': remove } : {}),
      },
    };
  },
};
