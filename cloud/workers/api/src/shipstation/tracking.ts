import type { FulfillmentShipStationLabel } from '../../../../../shared/contracts.js';
import type { FulfillmentStatus } from '../../../../../shared/fulfillmentStatus.js';
import {
  automaticShipStationTrackingUpdate,
  fulfillmentTrackingForShipment,
  isActiveShipStationLabel,
  isAutomaticShipStationTracking,
  isMismatchedShipmentTracking,
  isShipStationLabelTrackingCode,
  normalizeOptionalFulfillmentTrackingCode,
  shipStationTrackingHref,
} from '../../../../../shared/fulfillmentTracking.js';
import { commerceFieldValue, isCommerceDeleteField, type CommerceDocumentData } from '../commerceRepositoryTypes.js';
import { ProfileReadError } from '../dataAccess.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import {
  numberedShipStationLabelId,
  parseDeliveryFulfillmentState,
  parseDeliveryOrderShipStation,
  parseFulfillmentLabelTracking,
  parseFulfillmentTrackingOwnership,
  type FulfillmentLabelTracking,
  type FulfillmentTrackingOwnership,
} from '../deliveryOrderReadModel.js';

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

export function retainShipStationTracking(
  order: Record<string, unknown>,
  updates: FulfillmentDeliveryOrderUpdates,
  observedVoid?: FulfillmentShipStationLabel,
  trackingEvidence: readonly FulfillmentShipStationLabel[] = [],
) {
  const change = updates['shipstation.label'];
  if (!change && !observedVoid && !trackingEvidence.length) return;
  const station = parseDeliveryOrderShipStation(order);
  const current = station.label;
  const accepted = station.labelPurchase.acceptedLabel;
  if (!change && !accepted && !trackingEvidence.length && current?.status === 'voided' && current.trackingNumber &&
    current.labelId === observedVoid?.labelId && current.shipmentId === observedVoid.shipmentId) return;
  const next = isCommerceDeleteField(change) ? undefined : change ?? current;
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
  if (history.length > previousCount) updates.fulfillmentLabelTracking = history;
}

export function isRetiredShipStationTracking(
  order: Record<string, unknown>, code: string | undefined, retiring?: FulfillmentShipStationLabel,
): boolean {
  const value = normalizeOptionalFulfillmentTrackingCode(code);
  if (!value) return false;
  const station = parseDeliveryOrderShipStation(order);
  const label = station.trackingLabel;
  if (label && label.labelId !== retiring?.labelId && label.shipmentId === station.shipmentId && isActiveShipStationLabel(label) &&
    (value === label.trackingNumber || value === shipStationTrackingHref(label))) return false;
  if (label?.status === 'voided' && isShipStationLabelTrackingCode(value, label)) return true;
  const retired = new Set(station.voidedLabelIds);
  if (label?.status === 'voided') retired.add(label.labelId);
  if (retiring) retired.add(retiring.labelId);
  if (!retired.size) return false;
  return parseFulfillmentLabelTracking(order).some(row =>
    retired.has(row.labelId) && isShipStationLabelTrackingCode(value, { ...row, status: 'voided' }));
}

export function isBuyerTrackingEligible(order: Record<string, unknown>, code: string, previouslyRetired = false) {
  const { shipmentId, trackingLabel: label } = parseDeliveryOrderShipStation(order);
  if (isMismatchedShipmentTracking(code, shipmentId, label)) return false;
  if (previouslyRetired) return !!label && label.shipmentId === shipmentId && shipStationTrackingHref(label) === code;
  return !isRetiredShipStationTracking(order, code);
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

function readTracking(order: Record<string, unknown>, nextLabel?: FulfillmentShipStationLabel) {
  const station = parseDeliveryOrderShipStation(order);
  const { trackingLabel: label, shipmentId } = station;
  const saved = parseFulfillmentTrackingOwnership(order);
  if (saved) return { label, shipmentId, ownership: saved };

  const { fulfillmentTrackingCode: code, fulfillmentStatus } = parseDeliveryFulfillmentState(order);
  const status = fulfillmentStatus ?? null;
  const history = station.legacyTrackingHistory;
  const numberedLabelId = numberedShipStationLabelId(label, history && label ? label.labelId : null);
  const confirmedVoid = nextLabel?.status === 'voided' && label?.labelId === nextLabel.labelId
    ? retiredTrackingMatcher(label, nextLabel) : undefined;
  let ownership: FulfillmentTrackingOwnership;
  if (!code && fulfillmentStatus === 'Shipped' && numberedLabelId && history !== 'assigned') {
    ownership = { status, mode: 'cleared', numberedLabelId, code: null };
  } else if (code && !isAutomaticShipStationTracking(code, label) && !confirmedVoid?.(code) &&
    !isRetiredShipStationTracking(order, code, nextLabel?.status === 'voided' ? nextLabel : undefined)) {
    ownership = { status, mode: 'manual', numberedLabelId, code };
  } else {
    ownership = { status, mode: 'automatic', numberedLabelId, code: code ?? null };
  }
  return { label, shipmentId, ownership };
}

function tracksVoidedLabel(order: Record<string, unknown>, ownership: FulfillmentTrackingOwnership) {
  return ownership.mode === 'automatic' && isRetiredShipStationTracking(order, ownership.code ?? undefined);
}

export function visibleShipStationTrackingCode(order: Record<string, unknown>): string | null {
  const { label, shipmentId, ownership } = readTracking(order);
  const code = ownership.code ?? undefined;
  if (isMismatchedShipmentTracking(code, shipmentId, label)) return null;
  if (ownership.mode !== 'automatic') return ownership.code;
  if (!code && label?.shipmentId !== shipmentId) return null;
  const visible = fulfillmentTrackingForShipment(code, label, ownership.status ?? undefined);
  return isRetiredShipStationTracking(order, visible) ? null : visible ?? null;
}

export function fulfillmentStatusTracking(order: CommerceDocumentData, edit: {
  status: FulfillmentStatus | '' | null;
  trackingCode?: string;
  useCarrierTracking?: boolean;
}): FulfillmentTrackingOwnership {
  const { label, shipmentId, ownership } = readTracking(order);
  const code = ownership.code ?? undefined;
  const { numberedLabelId } = ownership;
  const status = edit.status || null;
  const automatic = (value?: string): FulfillmentTrackingOwnership => ({
    mode: 'automatic', status, numberedLabelId, code: value ?? null,
  });
  const unlinked = label && label.shipmentId !== shipmentId;
  const carrier = shipStationTrackingHref(label);
  const retired = tracksVoidedLabel(order, ownership);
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
    (!preserve && !edit.useCarrierTracking && requested && !isBuyerTrackingEligible(order, requested))) {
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

export function shipStationLabelTrackingUpdates(
  order: CommerceDocumentData,
  nextLabel: FulfillmentShipStationLabel | undefined,
  matchesRetiredTracking?: (code: string) => boolean,
): Pick<FulfillmentDeliveryOrderUpdates, 'fulfillmentTrackingOwnership' | 'fulfillmentTrackingCode'> {
  const { label, ownership } = readTracking(order, nextLabel);
  const code = ownership.code ?? undefined;
  const numberedLabelId = numberedShipStationLabelId(nextLabel, ownership.numberedLabelId);
  if (ownership.mode === 'manual' && !(code && matchesRetiredTracking?.(code))) {
    return { fulfillmentTrackingOwnership: { ...ownership, numberedLabelId } };
  }
  if (ownership.mode === 'cleared' && numberedLabelId === ownership.numberedLabelId) {
    return { fulfillmentTrackingOwnership: ownership };
  }
  const previous = label && nextLabel && compatibleService(label, nextLabel) ? label : undefined;
  const value = automaticShipStationTrackingUpdate(code, previous, nextLabel);
  return {
    fulfillmentTrackingOwnership: {
      mode: 'automatic', status: ownership.status, numberedLabelId, code: value === undefined ? ownership.code : value,
    },
    ...(value !== undefined ? { fulfillmentTrackingCode: value ?? commerceFieldValue.delete() } : {}),
  };
}
