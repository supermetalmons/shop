import type { FulfillmentShipStationLabel as Label } from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel } from '../../../../../shared/fulfillmentTracking.js';
import {
  getShipStationLabelById, listShipStationLabelsForShipment, ShipStationLabelProviderError, type ShipStationLabelResult,
} from '../../../../../shared/shipstationLabels.js';
import { getShipStationShipmentById, ShipStationRatesProviderError } from '../../../../../shared/shipstationRates.js';
import type { CommerceDocumentData } from '../commerceRepository.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import { profileErrorForShipStation } from './common.js';
import {
  compareErrorDates, decideLabelScan, decideStoredLabel, hasNewErrorTracking, storedLabelWithoutLookup,
  type DiscoveredLabel, type LabelSearch, type ScanPhase,
} from './labelDiscovery.js';
import { persistFulfillmentShipStationLabel, reconcileStoredVoidTracking, recordInactiveLabel, rememberErrorDate } from './labelStore.js';
import { retireObsoleteShipStationLabel } from './shipmentStore.js';
import {
  captureShipStationTracking, hasUnidentifiedPurchase, outstandingPurchaseLabel,
  requireShipStationState, shipStationExpectation, shipStationLabelIdentity,
  type ShipStationExpectation,
} from './state.js';

type LabelContext = {
  apiKey: string;
  common: CommerceWriteCommon;
  deliveryId: number;
  dropId: string;
  shipmentId: string;
  wallet: string;
};

export type AcceptedPurchase = { label: Label; expected: ShipStationExpectation };

type Reconciliation = LabelContext & { order: CommerceDocumentData } & (
  | { purpose: 'lookup' | 'quote' | 'purchase' }
  | { purpose: 'after-update'; expected: ShipStationExpectation; inactiveDate?: number }
  | { purpose: 'recovery'; requestId: string; accepted: AcceptedPurchase }
);

type LabelReview = LabelSearch & { expected: ShipStationExpectation };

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

async function scan(args: LabelContext, review: LabelReview, phase: ScanPhase): Promise<ScanOutcome> {
  const rows = await listShipStationLabelsForShipment(args.apiKey, args.shipmentId, options(args));
  const verified = new Map<string, ShipStationLabelResult>();
  const listed = rows.map(row => row.label);
  let search = review;
  for (const label of listed) {
    const id = label.labelId;
    if (!isActiveShipStationLabel(label) || search.inactive?.labelId === id ||
      search.voidedLabelIds.has(id) || verified.has(id)) continue;
    const direct = await getShipStationLabelById(args.apiKey, id, options(args));
    if (direct.label.shipmentId !== args.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
    }
    verified.set(id, direct);
    if (isActiveShipStationLabel(direct.label)) break;
    if (direct.label.status === 'voided') {
      const { ids, latestVoidedLabelCreatedAt } = await recordInactiveLabel(args, review.expected, direct.label);
      search = { ...search, voidedLabelIds: ids, latestVoidedLabelCreatedAt };
    }
  }
  const decision = decideLabelScan(search, listed, verified, phase);
  if (decision.kind === 'review') throw new ProfileReadError('aborted', 409, decision.reason);
  if (decision.kind === 'adopt' || decision.kind === 'hold') return decision;
  if (decision.kind === 'check-pending') {
    const shipment = await getShipStationShipmentById(args.apiKey, args.shipmentId, options(args));
    if (shipment.shipment_status !== 'pending') return { kind: 'hold' };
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
  const expected = args.purpose === 'after-update' ? args.expected : shipStationExpectation(args.order, args.shipmentId);
  const lookup = args.purpose === 'lookup';
  const unidentified = args.purpose !== 'recovery' && hasUnidentifiedPurchase(initial);
  if (args.purpose === 'recovery') {
    expected.purchase = { requestId: args.requestId };
    requireShipStationState(args.order, expected);
  } else if (unidentified && !lookup) {
    throw new ProfileReadError('aborted', 409, 'Check purchase status and confirm the label before retrying.');
  }
  let review: LabelReview = {
    expected, ...initial.labelErrorHistory,
    voidedLabelIds: new Set(initial.voidedLabelIds),
    latestVoidedLabelCreatedAt: initial.latestVoidedLabelCreatedAt, inactive: stored,
    inactiveDate: args.purpose === 'after-update' ? args.inactiveDate : undefined,
  };
  const save = (result: DiscoveredLabel, displaced?: Label) => persistFulfillmentShipStationLabel({
    ...args, expected: review.expected, result, displaced,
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
    if (direct.label.status === 'voided') await recordInactiveLabel(args, expected, direct.label);
    if (!isActiveShipStationLabel(direct.label)) {
      throw new ProfileReadError('aborted', 409, 'The purchased label is inactive. Check its status in ShipStation.');
    }
    return adopt({ ...direct, source: 'lookup', label: { ...accepted, ...direct.label } });
  }

  let directError: DiscoveredLabel | undefined;
  if (stored) {
    const retired = review.voidedLabelIds.has(stored.labelId) || (unidentified && stored.status === 'voided');
    const observation = await observeStored(args, stored, retired);
    switch (observation.kind) {
      case 'wrong-shipment':
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      case 'retire': {
        const ids = await retireObsoleteShipStationLabel({ ...args, expectedLabel: stored, observedLabel: observation.observed });
        review = { ...review, voidedLabelIds: new Set(ids), inactive: undefined, expected: { ...expected, labelIdentity: '' } };
        break;
      }
      case 'missing':
      case 'replacement-only': {
        const displaced = observation.kind === 'replacement-only' ? observation.observed : undefined;
        if (displaced) {
          const { ids } = await recordInactiveLabel(args, expected, displaced);
          review = { ...review, voidedLabelIds: ids };
        }
        if (unidentified) return finish();
        const replacement = await scan(args, review, observation.kind);
        return replacement.kind === 'adopt' ? adopt(replacement.result, displaced) : finish(stored);
      }
      case 'verified': {
        const { label } = observation.result;
        const result = { ...observation.result, source: 'lookup' as const };
        if (isActiveShipStationLabel(label)) return unidentified ? finish() : adopt(result);
        if (!lookup && hasNewErrorTracking(stored, label)) return adopt(result);
        let inactive: Label;
        if (label.status === 'voided') {
          const recorded = await recordInactiveLabel(args, expected, label);
          if (!recorded.label) throw new ProfileReadError('aborted', 409, 'The ShipStation label changed.');
          review = { ...review, voidedLabelIds: recorded.ids, latestVoidedLabelCreatedAt: recorded.latestVoidedLabelCreatedAt };
          inactive = recorded.label;
        } else {
          directError = result;
          if (lookup || stored.status !== label.status) {
            inactive = await save(result);
            const errorCreatedAt = compareErrorDates(label.purchasedAt, review.errorCreatedAt).time;
            review = { ...review, errorCreatedAt, errorPeers: errorCreatedAt === review.errorCreatedAt ? review.errorPeers : [] };
          } else inactive = stored;
        }
        review = { ...review, inactive, inactiveDate: label.purchasedAt ?? initial.labelProviderCreatedAt,
          expected: { ...expected, labelIdentity: shipStationLabelIdentity(inactive) } };
        break;
      }
      case 'unchanged':
        await reconcileStoredVoidTracking(args, expected, args.order, stored);
        break;
    }
  }

  if (unidentified) return finish();
  const retry = directError && stored?.status === 'error' && args.purpose !== 'recovery';
  const phase = args.purpose === 'after-update' ? 'recheck' : retry ? 'retry' : 'initial';
  const outcome = await scan(args, review, phase);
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
