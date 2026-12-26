import type { FulfillmentShipStationLabel } from '../../../../../shared/contracts.js';
import type { FulfillmentStatus } from '../../../../../shared/fulfillmentStatus.js';
import {
  automaticShipStationTrackingUpdate,
  isActiveShipStationLabel,
  isAutomaticShipStationTracking,
  isMismatchedShipmentTracking,
  isShipStationLabelTrackingCode,
  normalizeOptionalFulfillmentTrackingCode,
  shipStationTrackingHref,
} from '../../../../../shared/fulfillmentTracking.js';
import {
  numberedShipStationLabelId,
  parseFulfillmentLabelTracking,
  readOrderTracking,
  type FulfillmentLabelTracking,
  type FulfillmentTrackingOwnership,
} from '../../../../../shared/fulfillmentOrderTracking.js';
import type { CommerceDocumentData } from '../commerceRepositoryTypes.js';
import type { StoredShipStationLabel } from '../fulfillmentDeliveryOrderUpdates.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';

function normalizedCode(code?: string) {
  return code?.trim().toLowerCase();
}

function compatibleService(a: FulfillmentLabelTracking, b: FulfillmentLabelTracking) {
  return a.labelId === b.labelId &&
    (!a.serviceCode || !b.serviceCode || normalizedCode(a.serviceCode) === normalizedCode(b.serviceCode));
}

export function verifiedLabelUpdate(
  previous: FulfillmentShipStationLabel, observed: FulfillmentShipStationLabel, retained = false,
) {
  if (previous.status === 'error' && !retained) return observed;
  const { trackingNumber: _number, ...details } = previous;
  if (!compatibleService(previous, observed)) {
    const { carrierCode: _carrier, serviceCode: _service, ...purchase } = details;
    return { ...purchase, ...observed };
  }
  return { ...(previous.status === 'error' ? details : previous), ...observed };
}

export type LabelChange =
  | { kind: 'keep' }
  | { kind: 'replace'; label: StoredShipStationLabel }
  | { kind: 'remove' };

export function updatedTrackingHistory(
  order: Record<string, unknown>,
  change: LabelChange,
  observedVoid?: FulfillmentShipStationLabel,
  trackingEvidence: readonly FulfillmentShipStationLabel[] = [],
) {
  if (change.kind === 'keep' && !observedVoid && !trackingEvidence.length) return;
  const station = parseDeliveryOrderShipStation(order);
  const current = station.label;
  const accepted = station.labelPurchase.acceptedLabel;
  if (change.kind === 'keep' && !accepted && !trackingEvidence.length && current?.status === 'voided' && current.trackingNumber &&
    current.labelId === observedVoid?.labelId && current.shipmentId === observedVoid.shipmentId) return;
  const next = change.kind === 'remove' ? undefined : change.kind === 'replace' ? change.label : current;
  const history = parseFulfillmentLabelTracking(order);
  const previousCount = history.length;
  const identity = ({ labelId, trackingNumber, carrierCode, serviceCode }: FulfillmentLabelTracking) =>
    JSON.stringify([labelId, trackingNumber, normalizedCode(carrierCode), normalizedCode(serviceCode)]);
  const seen = new Set(history.map(identity));
  const remember = (source: FulfillmentLabelTracking) => {
    const { labelId, trackingNumber, carrierCode, serviceCode } = source;
    if (!trackingNumber && !carrierCode) return;
    const key = identity(source);
    if (seen.has(key)) return;
    seen.add(key);
    history.push({
      labelId, ...(trackingNumber ? { trackingNumber } : {}),
      ...(carrierCode ? { carrierCode } : {}), ...(serviceCode ? { serviceCode } : {}),
    });
  };
  const sources = [current, accepted, ...trackingEvidence];
  for (const prior of sources) {
    if (!prior || prior.status === 'error') continue;
    if (prior.status === 'voided' && !prior.trackingNumber) continue;
    if (!next || !isActiveShipStationLabel(next) || identity(prior) !== identity(next)) remember(prior);
  }
  if (observedVoid) {
    const prior = sources.find(row => row?.labelId === observedVoid.labelId && row.status !== 'error');
    const direct = prior ? verifiedLabelUpdate(prior, observedVoid) : observedVoid;
    remember(direct);
    const matches = new Map<string, FulfillmentLabelTracking>();
    for (const row of history) {
      if (!compatibleService(row, direct)) continue;
      if (direct.trackingNumber) {
        if (row.trackingNumber || !row.carrierCode) continue;
        if (direct.carrierCode && normalizedCode(row.carrierCode) !== normalizedCode(direct.carrierCode)) continue;
      } else if (!direct.carrierCode || row.carrierCode || !row.trackingNumber) continue;
      const merged = { ...row, ...direct };
      matches.set(identity(merged), merged);
    }
    if (matches.size === 1) matches.forEach(remember);
  }
  if (history.length > previousCount) return history;
}

export function retiredTrackingMatcher(stored: FulfillmentShipStationLabel, observed?: FulfillmentShipStationLabel) {
  const direct = observed && verifiedLabelUpdate(stored, observed);
  return (code: string) => isShipStationLabelTrackingCode(code, direct) ||
    (stored.status !== 'error' && isShipStationLabelTrackingCode(code, stored));
}

export function displacedTrackingMatcher(
  stored: FulfillmentShipStationLabel | undefined,
  next: FulfillmentShipStationLabel,
  displaced?: FulfillmentShipStationLabel,
) {
  if (!stored || stored.shipmentId === next.shipmentId) return;
  if (stored.labelId !== next.labelId || !isActiveShipStationLabel(next)) return retiredTrackingMatcher(stored, displaced);
  const previous = retiredTrackingMatcher(stored, { ...next, trackingNumber: stored.trackingNumber });
  return (code: string) => !isShipStationLabelTrackingCode(code, next) && previous(code);
}

function trackingOwnership(
  tracking: ReturnType<typeof readOrderTracking>, nextLabel?: FulfillmentShipStationLabel,
): FulfillmentTrackingOwnership {
  const { label, status, code, ownership, legacyHistory } = tracking;
  if (ownership) return ownership;
  const numberedLabelId = numberedShipStationLabelId(label, legacyHistory && label ? label.labelId : null);
  const retiring = nextLabel?.status === 'voided' ? nextLabel : undefined;
  const confirmedVoid = retiring && label?.labelId === retiring.labelId ? retiredTrackingMatcher(label, retiring) : undefined;
  if (!code && status === 'Shipped' && numberedLabelId && legacyHistory !== 'assigned') {
    return { status, mode: 'cleared', numberedLabelId, code: null };
  }
  if (code && !isAutomaticShipStationTracking(code, label) && !confirmedVoid?.(code) && !tracking.isRetired(code, retiring)) {
    return { status, mode: 'manual', numberedLabelId, code };
  }
  return { status, mode: 'automatic', numberedLabelId, code: code ?? null };
}

export function fulfillmentStatusTracking(order: CommerceDocumentData, edit: {
  status: FulfillmentStatus | '' | null;
  trackingCode?: string;
  useCarrierTracking?: boolean;
}): FulfillmentTrackingOwnership {
  const tracking = readOrderTracking(order);
  const { label, shipmentId, code } = tracking;
  const ownership = trackingOwnership(tracking);
  const { numberedLabelId } = ownership;
  const status = edit.status || null;
  const automatic = (value?: string): FulfillmentTrackingOwnership => ({
    mode: 'automatic', status, numberedLabelId, code: value ?? null,
  });
  const unlinked = label && label.shipmentId !== shipmentId;
  const carrier = shipStationTrackingHref(label);
  const retired = ownership.mode === 'automatic' && tracking.isRetired(code);
  const preserved = ownership.mode === 'automatic' && code === label?.trackingNumber
    ? automatic(carrier ?? code) : { ...ownership, status };
  if (edit.status !== 'Shipped') {
    if (retired || ownership.mode === 'cleared' || isMismatchedShipmentTracking(code, shipmentId, label)) return automatic();
    return preserved;
  }
  const editing = edit.trackingCode !== undefined;
  const requested = editing ? normalizeOptionalFulfillmentTrackingCode(edit.trackingCode) : code;
  const preserve = !editing || (ownership.mode === 'manual' && requested === ownership.code);
  const preserveLegacy = !shipmentId && !editing && !edit.useCarrierTracking;
  if (unlinked && !preserveLegacy && (edit.useCarrierTracking || isShipStationLabelTrackingCode(requested, label))) {
    throw new ProfileReadError('failed-precondition', 409, 'Check the label in ShipStation. It does not match the order shipment.');
  }
  if ((label?.status === 'voided' && edit.useCarrierTracking) ||
    (!preserve && !edit.useCarrierTracking && requested && !tracking.canShowToBuyer(requested))) {
    throw new ProfileReadError('failed-precondition', 409, 'This label was voided. Enter different tracking or refresh the order.');
  }
  if (edit.useCarrierTracking) {
    if (!carrier) throw new ProfileReadError('aborted', 409, 'Carrier tracking is unavailable. Refresh the order.');
    return automatic(carrier);
  }
  if (preserve) {
    if (retired) return automatic();
    return !unlinked && ownership.mode === 'automatic' ? automatic(carrier ?? code) : preserved;
  }
  if (!requested) {
    return numberedLabelId ? { mode: 'cleared', status, code: null, numberedLabelId } : automatic();
  }
  if (isAutomaticShipStationTracking(requested, label)) return automatic(carrier ?? requested);
  return { mode: 'manual', status, numberedLabelId, code: requested };
}

export function labelTrackingDecision(
  order: CommerceDocumentData,
  nextLabel: FulfillmentShipStationLabel | undefined,
  matchesRetiredTracking?: (code: string) => boolean,
): { ownership: FulfillmentTrackingOwnership; code?: string | null } {
  const tracking = readOrderTracking(order);
  const { label, code } = tracking;
  const ownership = trackingOwnership(tracking, nextLabel);
  const numberedLabelId = numberedShipStationLabelId(nextLabel, ownership.numberedLabelId);
  if (ownership.mode === 'manual' && !(code && matchesRetiredTracking?.(code))) {
    return { ownership: { ...ownership, numberedLabelId } };
  }
  if (ownership.mode === 'cleared' && numberedLabelId === ownership.numberedLabelId) {
    return { ownership };
  }
  const previous = label && nextLabel && compatibleService(label, nextLabel) ? label : undefined;
  const value = automaticShipStationTrackingUpdate(code, previous, nextLabel);
  return {
    ownership: {
      mode: 'automatic', status: ownership.status, numberedLabelId, code: value === undefined ? ownership.code : value,
    },
    code: value,
  };
}
