import type { FulfillmentShipStationLabel as Label } from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel } from '../../../../../shared/fulfillmentTracking.js';
import {
  getShipStationLabelById, listShipStationLabelsForShipment, ShipStationLabelProviderError, type ShipStationLabelResult,
} from '../../../../../shared/shipstationLabels.js';
import { getShipStationShipmentById, ShipStationRatesProviderError } from '../../../../../shared/shipstationRates.js';
import type { CommerceDocumentData } from '../commerceRepository.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation, parseFulfillmentLabelTracking } from '../deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument } from '../deliveryOrderStore.js';
import { finishShipmentEmailReview, mutateDeliveryOrder, type ShipmentEmailReview } from '../fulfillmentStorePersistence.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import { profileErrorForShipStation, ShipStationProfileError } from './common.js';
import {
  compareErrorDates, decideLabelScan, decideStoredLabel, hasNewErrorTracking, storedLabelWithoutLookup,
  type DiscoveredLabel, type LabelSearch, type ScanPhase,
} from './labelDiscovery.js';
import {
  persistFulfillmentShipStationLabel, reconcileStoredVoidTracking, recordInactiveLabel, rememberErrorDate, retainVerifiedTracking,
} from './labelStore.js';
import { retireObsoleteShipStationLabel } from './shipmentStore.js';
import {
  captureShipStationTracking,
  requireShipStationState, shipStationExpectation, shipStationLabelIdentity,
  type ShipStationExpectation,
} from './state.js';
import {
  hasUnidentifiedPurchase, mergeLabelLookupFailures, outstandingPurchaseLabel, type AcceptedPurchase,
} from './purchaseState.js';

type LabelContext = {
  apiKey: string;
  common: CommerceWriteCommon;
  deliveryId: number;
  dropId: string;
  shipmentId: string;
  wallet: string;
  onInvalidRate?: () => void;
};

type Reconciliation = LabelContext & { order: CommerceDocumentData } & (
  | { purpose: 'lookup' | 'quote' | 'purchase' }
  | { purpose: 'after-update'; expected: ShipStationExpectation; inactiveDate?: number }
  | { purpose: 'recovery'; accepted: AcceptedPurchase }
);

type LabelReview = LabelSearch & {
  expected: ShipStationExpectation;
  purpose: Reconciliation['purpose'];
  trackedIds: ReadonlySet<string>;
  shipmentShipDate?: string;
  needsDateRepair?: true;
};

type ReconciledLabel =
  | { blocking: Label; downloadUrl?: string; inactive?: never; inactiveDate?: never }
  | (LabelReview & { blocking?: never; downloadUrl?: never });

function options({ common }: LabelContext) {
  return { fetch: common.providerFetch, signal: common.signal };
}

async function observeStored(args: Reconciliation, label: Label, retired: boolean) {
  const refresh = args.purpose === 'lookup' || isActiveShipStationLabel(label) ||
    (label.status === 'error' && args.purpose !== 'after-update');
  const local = storedLabelWithoutLookup(label, args.shipmentId, retired, refresh);
  if (local) return local;
  try {
    const result = await getShipStationLabelById(args.apiKey, label.labelId, options(args));
    return decideStoredLabel(label, args.shipmentId, retired, result);
  } catch (error) {
    if ((!retired && label.status !== 'error') || !(error instanceof ShipStationLabelProviderError) ||
      error.diagnostics?.status !== 404) throw error;
    return decideStoredLabel(label, args.shipmentId, retired, 'missing');
  }
}

type ScanOutcome =
  | { kind: 'adopt'; result: DiscoveredLabel }
  | { kind: 'hold' }
  | { kind: 'clear'; review: LabelReview };

async function scan(args: LabelContext, review: LabelReview, phase: ScanPhase, emailReview: ShipmentEmailReview = {}): Promise<ScanOutcome> {
  const active: Label[] = [];
  let outcome: ScanOutcome | undefined;
  try {
    outcome = await scanCandidates(args, review, phase, emailReview, active);
    return outcome;
  } catch (error) {
    await retainVerifiedTracking(args, active);
    if (active.length || phase === 'missing' || phase === 'replacement-only') {
      if (error instanceof ShipStationProfileError) throw error.withPurchaseAction('check-status');
      if (error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError) {
        throw profileErrorForShipStation(error).withPurchaseAction('check-status');
      }
    }
    throw error;
  } finally {
    if (outcome?.kind !== 'adopt' || !isActiveShipStationLabel(outcome.result.label)) {
      await finishShipmentEmailReview(args, emailReview);
    }
  }
}

async function scanCandidates(
  args: LabelContext, review: LabelReview, phase: ScanPhase, emailReview: ShipmentEmailReview, active: Label[],
): Promise<ScanOutcome> {
  const holdPendingEmail = () => mutateDeliveryOrder({
    ...args,
    build: ({ data }) => {
      requireShipStationState(data, review.expected);
      return { value: undefined, emailReview };
    },
  });
  if (phase === 'replacement-only' && !emailReview.id) await holdPendingEmail();
  const rows = await listShipStationLabelsForShipment(args.apiKey, args.shipmentId, options(args));
  const verified = new Map<string, ShipStationLabelResult>();
  const listed = rows.map(row => row.label);
  let search = review;
  const remaining = listed.filter(label => label.labelId !== review.inactive?.labelId && !review.voidedLabelIds.has(label.labelId));
  const candidates = new Set(remaining.filter(label => isActiveShipStationLabel(label) ||
    (label.status === 'voided' && review.trackedIds.has(label.labelId))).map(label => label.labelId));
  const listedVoids = review.purpose === 'lookup' ? remaining.filter(label => label.status === 'voided') : [];
  if (!emailReview.id && (candidates.size || listedVoids.length)) await holdPendingEmail();
  if (emailReview.id) for (const label of listedVoids) candidates.add(label.labelId);
  let failure: ProfileReadError | undefined;
  for (const id of [...candidates].sort()) {
    let direct: ShipStationLabelResult;
    try {
      direct = await getShipStationLabelById(args.apiKey, id, options(args));
    } catch (error) {
      if (error instanceof ShipStationLabelProviderError && error.diagnostics?.invalidRate) args.onInvalidRate?.();
      if (!(error instanceof ShipStationLabelProviderError) || args.common.signal.aborted) throw error;
      const current = profileErrorForShipStation(error);
      if ([401, 403, 429].includes(error.diagnostics?.status ?? 0)) throw mergeLabelLookupFailures(current, failure);
      // A failed lookup blocks adoption and charging. Other IDs can still confirm a terminal void.
      failure = failure ? mergeLabelLookupFailures(failure, current) : current;
      continue;
    }
    if (direct.label.shipmentId !== args.shipmentId) {
      const conflict = new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      failure = failure ? mergeLabelLookupFailures(failure, conflict) : conflict;
      continue;
    }
    verified.set(id, direct);
    if (isActiveShipStationLabel(direct.label)) active.push(direct.label);
    if (direct.label.status === 'voided') {
      const { ids, latestVoidedLabelCreatedAt } = await recordInactiveLabel({ ...args, emailReview }, review.expected, direct.label);
      search = { ...search, voidedLabelIds: ids, latestVoidedLabelCreatedAt };
    }
  }
  if (failure) throw failure;
  const decision = decideLabelScan(search, listed, verified, phase);
  if (decision.kind === 'review') throw new ProfileReadError('aborted', 409, decision.reason);
  if (decision.kind === 'adopt' && isActiveShipStationLabel(decision.result.label)) {
    return { kind: 'adopt', result: {
      ...decision.result, emailReviewId: emailReview.id,
      trackingEvidence: active.filter(label => label.labelId !== decision.result.label.labelId),
    } };
  }
  if (decision.kind === 'adopt' || decision.kind === 'hold') return decision;
  if (decision.kind === 'check-pending') {
    const shipment = await getShipStationShipmentById(args.apiKey, args.shipmentId, {
      ...options(args), allowPendingDateRepair: review.purpose === 'quote' || review.purpose === 'lookup',
    });
    if (shipment.shipment_status !== 'pending') return { kind: 'hold' };
    search = { ...search, shipmentShipDate: shipment.ship_date, needsDateRepair: shipment.needsDateRepair };
  }
  if (search.inactive?.status === 'error' && decision.inactiveDate !== undefined && decision.inactiveDate !== search.errorCreatedAt) {
    await rememberErrorDate(args, search.expected, decision.inactiveDate);
    search = { ...search, errorCreatedAt: decision.inactiveDate, errorPeers: [] };
  }
  return { kind: 'clear', review: { ...search, inactiveDate: decision.inactiveDate } };
}

export async function checkBeforeCharge(args: LabelContext, review: LabelReview, expected: ShipStationExpectation) {
  const outcome = await scan(args, { ...review, expected }, 'recheck');
  if (outcome.kind === 'hold') throw new ProfileReadError('aborted', 409, 'Check the label in ShipStation before retrying.');
  return outcome.kind === 'clear' ? null : outcome.result;
}

async function reconcile(args: Reconciliation): Promise<ReconciledLabel> {
  const initial = parseDeliveryOrderShipStation(args.order);
  const stored = initial.label;
  const initialExpectation = args.purpose === 'after-update' ? args.expected : shipStationExpectation(args.order, args.shipmentId);
  const expected = args.purpose === 'recovery'
    ? { ...initialExpectation, purchase: args.accepted.expected.purchase }
    : initialExpectation;
  const lookup = args.purpose === 'lookup';
  const unidentified = args.purpose !== 'recovery' && hasUnidentifiedPurchase(initial);
  if (args.purpose === 'recovery') {
    requireShipStationState(args.order, expected);
  } else if (unidentified && !lookup) {
    throw new ProfileReadError('aborted', 409, 'Check purchase status and confirm the label before retrying.');
  }
  let review: LabelReview = {
    expected, purpose: args.purpose, ...initial.labelErrorHistory,
    trackedIds: new Set(parseFulfillmentLabelTracking(args.order).map(row => row.labelId)),
    voidedLabelIds: new Set(initial.voidedLabelIds),
    latestVoidedLabelCreatedAt: initial.latestVoidedLabelCreatedAt, inactive: stored,
    inactiveDate: args.purpose === 'after-update' ? args.inactiveDate : undefined,
  };
  const save = (result: DiscoveredLabel, displaced?: Label, emailReview?: ShipmentEmailReview) => persistFulfillmentShipStationLabel({
    ...args, expected: review.expected, result, displaced, emailReview,
    operation: args.purpose === 'after-update' ? 'rate-recheck' : 'observation',
  });
  const adopt = async (result: DiscoveredLabel, displaced?: Label) => ({
    blocking: await save(result, displaced), downloadUrl: result.downloadUrl,
  });
  const finish = async (blocking?: Label): Promise<ReconciledLabel> => {
    args.common.signal.throwIfAborted();
    if (args.common.orderTracking && (lookup || blocking)) {
      const document = await loadDeliveryOrderDocument(args.common, args.dropId, args.deliveryId);
      requireShipStationState(document.data, review.expected);
      captureShipStationTracking(args.common, document);
    }
    return blocking ? { blocking } : review;
  };

  const accepted = args.purpose === 'recovery' ? args.accepted.label : outstandingPurchaseLabel(initial);
  if (accepted !== undefined) {
    if (!accepted || !isActiveShipStationLabel(accepted) || accepted.shipmentId !== args.shipmentId ||
      review.voidedLabelIds.has(accepted.labelId) ||
      (stored && isActiveShipStationLabel(stored) && stored.labelId !== accepted.labelId)) {
      throw new ProfileReadError('aborted', 409, 'Check the conflicting purchase in ShipStation before continuing.');
    }
    const direct = await getShipStationLabelById(args.apiKey, accepted.labelId, options(args));
    if (direct.label.shipmentId !== accepted.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The purchased label belongs to a different shipment.');
    }
    if (direct.label.status === 'voided') await recordInactiveLabel({ ...args, paidLabel: accepted }, expected, direct.label);
    if (!isActiveShipStationLabel(direct.label)) {
      throw new ProfileReadError('aborted', 409, 'The purchased label is inactive. Check its status in ShipStation.');
    }
    // A saved purchase may have passed through an error while the database was unavailable.
    const { trackingNumber: _tracking, ...purchase } = accepted;
    const details = args.purpose === 'recovery' ? accepted : purchase;
    return adopt({ ...direct, source: 'lookup', label: { ...details, ...direct.label }, trackingEvidence: [accepted] });
  }

  let directError: DiscoveredLabel | undefined;
  const emailReview: ShipmentEmailReview = {};
  const observing = unidentified ? args : { ...args, emailReview };
  if (stored) {
    const retired = review.voidedLabelIds.has(stored.labelId) || (unidentified && stored.status === 'voided');
    const observation = await observeStored(args, stored, retired);
    switch (observation.kind) {
      case 'wrong-shipment':
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      case 'retire': {
        const ids = await retireObsoleteShipStationLabel({ ...observing, expectedLabel: stored, observedLabel: observation.observed });
        review = { ...review, voidedLabelIds: new Set(ids), inactive: undefined, expected: { ...expected, labelIdentity: '' } };
        break;
      }
      case 'missing':
      case 'replacement-only': {
        const displaced = observation.kind === 'replacement-only' ? observation.observed : undefined;
        if (displaced) {
          const { ids } = await recordInactiveLabel(observing, expected, displaced);
          review = { ...review, voidedLabelIds: ids };
        }
        if (unidentified) return finish();
        const replacement = await scan(args, review, observation.kind, emailReview);
        return replacement.kind === 'adopt' ? adopt(replacement.result, displaced) : finish(stored);
      }
      case 'verified': {
        const { label } = observation.result;
        const result = { ...observation.result, source: 'lookup' as const };
        if (isActiveShipStationLabel(label)) return unidentified ? finish() : adopt(result);
        if (!lookup && hasNewErrorTracking(stored, label)) return adopt(result);
        let inactive: Label;
        if (label.status === 'voided') {
          const recorded = await recordInactiveLabel(observing, expected, label);
          if (!recorded.label) throw new ProfileReadError('aborted', 409, 'The ShipStation label changed.');
          review = { ...review, voidedLabelIds: recorded.ids, latestVoidedLabelCreatedAt: recorded.latestVoidedLabelCreatedAt };
          inactive = recorded.label;
        } else {
          directError = result;
          const { time: errorCreatedAt, conflict } = compareErrorDates(review.errorCreatedAt, label.purchasedAt);
          if (!conflict && (lookup || stored.status !== label.status)) {
            inactive = await save(result, undefined, unidentified ? undefined : emailReview);
            review = { ...review, errorCreatedAt, errorPeers: errorCreatedAt === review.errorCreatedAt ? review.errorPeers : [] };
          } else inactive = stored;
        }
        review = { ...review, inactive, inactiveDate: label.purchasedAt ?? initial.labelProviderCreatedAt,
          expected: { ...expected, labelIdentity: shipStationLabelIdentity(inactive) } };
        break;
      }
      case 'unchanged':
        await reconcileStoredVoidTracking(observing, expected, args.order, stored);
        break;
    }
  }

  if (unidentified) return finish();
  const retry = directError && stored?.status === 'error' && args.purpose !== 'recovery';
  const phase = args.purpose === 'after-update' ? 'recheck' : retry ? 'retry' : 'initial';
  const outcome = await scan(args, review, phase, emailReview);
  if (outcome.kind === 'adopt') {
    if (lookup && review.inactive && shipStationLabelIdentity(outcome.result.label) === shipStationLabelIdentity(review.inactive)) {
      return finish(review.inactive);
    }
    return adopt(outcome.result);
  }
  if (outcome.kind === 'hold') {
    if (!lookup && directError && stored?.status === 'error') return adopt(directError);
    return finish(review.inactive);
  }
  review = outcome.review;
  return finish();
}

export async function reconcileFulfillmentShipStationLabel(args: Reconciliation): Promise<ReconciledLabel> {
  try {
    return await reconcile(args);
  } catch (error) {
    if (error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError) {
      throw profileErrorForShipStation(error);
    }
    throw error;
  }
}
