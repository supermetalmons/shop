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
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepository.js';
import { ProfileReadError } from '../dataAccess.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import {
  numberedShipStationLabelId,
  parseDeliveryFulfillmentState,
  parseDeliveryOrderShipStation,
  parseFulfillmentTrackingOwnership,
  type FulfillmentTrackingOwnership,
} from '../deliveryOrderReadModel.js';

export function retiredTrackingMatcher(stored: FulfillmentShipStationLabel, observed?: FulfillmentShipStationLabel) {
  const sources = observed ? [stored, observed, { ...stored, ...observed }, { ...observed, ...stored }] : [stored];
  return (code: string) => sources.some(source => isShipStationLabelTrackingCode(code, source));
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

function readTracking(order: CommerceDocumentData) {
  const station = parseDeliveryOrderShipStation(order);
  const { label, shipmentId } = station;
  const saved = parseFulfillmentTrackingOwnership(order);
  if (saved) return { label, shipmentId, ownership: saved };

  const { fulfillmentTrackingCode: code, fulfillmentStatus } = parseDeliveryFulfillmentState(order);
  const status = fulfillmentStatus ?? null;
  const history = station.legacyTrackingHistory;
  const numberedLabelId = numberedShipStationLabelId(label, history && label ? label.labelId : null);
  let ownership: FulfillmentTrackingOwnership;
  if (!code && fulfillmentStatus === 'Shipped' && numberedLabelId && history !== 'assigned') {
    ownership = { status, mode: 'cleared', numberedLabelId, code: null };
  } else if (code && !isAutomaticShipStationTracking(code, label)) {
    ownership = { status, mode: 'manual', numberedLabelId, code };
  } else {
    ownership = { status, mode: 'automatic', numberedLabelId, code: code ?? null };
  }
  return { label, shipmentId, ownership };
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
  const preserved = ownership.mode === 'automatic' && code === label?.trackingNumber
    ? automatic(carrier ?? code) : { ...ownership, status };
  if (edit.status !== 'Shipped') {
    if (ownership.mode === 'cleared' || isMismatchedShipmentTracking(code, shipmentId, label)) return automatic();
    return preserved;
  }
  const editing = edit.trackingCode !== undefined;
  const requested = editing ? normalizeOptionalFulfillmentTrackingCode(edit.trackingCode) : code;
  const preserveLegacy = !shipmentId && !editing && !edit.useCarrierTracking;
  if (unlinked && !preserveLegacy && (edit.useCarrierTracking || isShipStationLabelTrackingCode(requested, label))) {
    throw new ProfileReadError('failed-precondition', 409, 'Check the label in ShipStation. It does not match the order shipment.');
  }
  if (edit.useCarrierTracking) {
    if (!carrier) throw new ProfileReadError('aborted', 409, 'Carrier tracking is unavailable. Refresh the order.');
    return automatic(carrier);
  }
  if (!editing || (ownership.mode === 'manual' && requested === ownership.code)) {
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
  const { label, ownership } = readTracking(order);
  const code = ownership.code ?? undefined;
  const numberedLabelId = numberedShipStationLabelId(nextLabel, ownership.numberedLabelId);
  if (ownership.mode === 'manual' && !(code && matchesRetiredTracking?.(code))) {
    return { fulfillmentTrackingOwnership: { ...ownership, numberedLabelId } };
  }
  if (ownership.mode === 'cleared' && numberedLabelId === ownership.numberedLabelId) {
    return { fulfillmentTrackingOwnership: ownership };
  }
  const value = automaticShipStationTrackingUpdate(code, label, nextLabel);
  return {
    fulfillmentTrackingOwnership: {
      mode: 'automatic', status: ownership.status, numberedLabelId, code: value === undefined ? ownership.code : value,
    },
    ...(value !== undefined ? { fulfillmentTrackingCode: value ?? commerceFieldValue.delete() } : {}),
  };
}
