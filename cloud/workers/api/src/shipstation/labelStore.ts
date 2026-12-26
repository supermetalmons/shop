import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { isActiveShipStationLabel, isShipStationLabelTrackingCode } from '../../../../../shared/fulfillmentTracking.js';
import {
  storedFulfillmentShipStationLabel, type ShipStationLabelResult,
} from '../../../../../shared/shipstationLabels.js';
import type { FulfillmentShipStationLabel, FulfillmentShipStationRate, PurchaseFulfillmentShipStationLabelRequest } from '../../../../../shared/contracts.js';
import { ProfileReadError } from '../dataAccess.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepository.js';
import { displacedTrackingMatcher, retiredTrackingMatcher, shipStationLabelTrackingUpdates, verifiedLabelUpdate } from './tracking.js';
import { mutateDeliveryOrder, type ShipmentEmailReview } from '../fulfillmentStorePersistence.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import { hasUnidentifiedPurchase, outstandingPurchaseLabel, rejectLiveShipStationPurchase } from './purchaseState.js';
import { resolvedPurchaseUpdates, voidedPurchaseUpdates, type LabelOrder } from './purchaseStore.js';
import { compareErrorDates, type DiscoveredLabel } from './labelDiscovery.js';
import {
  type ShipStationExpectation,
  type ClaimedShipment,
  isHistoricalLabelError,
  requireShipStationState,
  shipStationLabelIdentity,
  shipStationConflict,
  rejectIrlShipStationOrder,
} from './state.js';

function labelDocumentFields(
  label: FulfillmentShipStationLabel,
  wallet: string,
): NonNullable<FulfillmentDeliveryOrderUpdates['shipstation.label']> {
  const fields = storedFulfillmentShipStationLabel(label);
  if (!fields?.purchasedAt) throw new ProfileReadError('internal', 500, 'Profile request failed.');
  return { ...fields, purchasedAt: fields.purchasedAt, recordedBy: wallet };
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
  voidedPurchase?: PurchaseFulfillmentShipStationLabelRequest,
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
      const accepted = station.labelPurchase.acceptedLabel;
      const updates: FulfillmentDeliveryOrderUpdates = voided
        ? voidedPurchaseUpdates(station.labelPurchase, observed, expected, args.wallet, !!label, voidedPurchase) : {};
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
  | { operation: 'before-charge'; expected: ClaimedShipment<'preparing'>; result: DiscoveredLabel; displaced?: never }
  | { operation: 'observation' | 'rate-recheck'; result: DiscoveredLabel; displaced?: FulfillmentShipStationLabel }
  | { operation: 'confirmation'; result: DiscoveredLabel; orderVersion: number; displaced?: never }
  | { operation: 'purchase'; expected: ClaimedShipment<'submitting'>; result: ShipStationLabelResult }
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
    ...resolvedPurchaseUpdates(label, purchasing),
  };
  if (current?.status === 'voided' && !voided.includes(current.labelId)) {
    updates['shipstation.voidedLabelIds'] = [...voided, current.labelId];
  }
  if (args.operation === 'rate-recheck') {
    updates['shipstation.ratesClaimId'] = commerceFieldValue.delete();
    updates['shipstation.ratesClaimedAt'] = commerceFieldValue.delete();
    updates['shipstation.ratesClaimedBy'] = commerceFieldValue.delete();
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
