import type { FulfillmentOrder, FulfillmentShipStationLabel, ShipStationErrorIdentity } from './contracts.ts';
import type { FulfillmentStatus } from './fulfillmentStatus.ts';
import { shipStationRateCarrier } from './shipstationCarriers.ts';
import { normalizeOptionalFulfillmentTrackingCode } from './trackingLinks.ts';

export {
  normalizeOptionalFulfillmentTrackingCode,
  resolveFulfillmentTrackingHref,
  sanitizeFulfillmentTrackingCode,
  shouldDisplayFulfillmentTrackingCode,
} from './trackingLinks.ts';

export const FULFILLMENT_TRACKING_HEADER = 'X-Mons-Tracking';
export const FULFILLMENT_ORDER_TRACKING_HEADER = 'X-Mons-Order-Tracking';
export const FULFILLMENT_ORDER_TRACKING_VERSIONED = '2';
export const FULFILLMENT_EXPECTED_STATUS_HEADER = 'X-Mons-Expected-Status';

export function isShipStationPurchaseUnresolved(status: unknown): boolean {
  return status === 'purchasing' || status === 'unknown';
}

export function shipStationErrorIdentity(label: FulfillmentShipStationLabel | undefined): ShipStationErrorIdentity | undefined {
  if (label?.status !== 'error') return undefined;
  const { shipmentId, labelId, trackingNumber } = label;
  return { shipmentId, labelId, ...(trackingNumber ? { trackingNumber } : {}) };
}

export function sameShipStationError(a: ShipStationErrorIdentity | undefined, b: ShipStationErrorIdentity | undefined) {
  if (!a || !b) return a === b;
  return a.shipmentId === b.shipmentId && a.labelId === b.labelId && a.trackingNumber === b.trackingNumber;
}

export function canAddShipStationShipment(order: Pick<FulfillmentOrder,
  'fulfillmentStatus' | 'shipstationShipmentId' | 'shipstationLabel' | 'shipstationUnlinkedLabelError' | 'shipstationPurchaseUnknown'
>): boolean {
  return order.fulfillmentStatus !== 'Shipped' && !order.shipstationShipmentId &&
    !order.shipstationPurchaseUnknown && !order.shipstationUnlinkedLabelError &&
    (!order.shipstationLabel || order.shipstationLabel.status === 'voided');
}

export function isActiveShipStationLabel(
  label: Pick<FulfillmentShipStationLabel, 'status'> | null | undefined,
): boolean {
  return label?.status === 'completed' || label?.status === 'processing';
}

type TrackingLabel = Pick<FulfillmentShipStationLabel, 'status' | 'trackingNumber' | 'carrierCode' | 'serviceCode' | 'trackable'>;

export function shipStationLabelForTracking(
  label: FulfillmentShipStationLabel | undefined,
  voidedLabelIds: unknown,
): FulfillmentShipStationLabel | undefined {
  return label && label.status !== 'voided' && Array.isArray(voidedLabelIds) && voidedLabelIds.includes(label.labelId)
    ? { ...label, status: 'voided' } : label;
}

export function shipStationTrackingHref(label: TrackingLabel | undefined): string | undefined {
  if (!label || !isActiveShipStationLabel(label) || label.trackable === false) return undefined;
  return carrierTrackingHref(label);
}

function carrierTrackingHref(label: TrackingLabel): string | undefined {
  const number = normalizeOptionalFulfillmentTrackingCode(label.trackingNumber);
  if (!number) return undefined;
  const carrier = shipStationRateCarrier(label.carrierCode);
  const service = label.serviceCode?.trim().toLowerCase();
  if (carrier === 'dhl') {
    const query = new URLSearchParams({ 'tracking-id': number, submit: '1' });
    return `https://www.dhl.com/us-en/home/tracking.html?${query}`;
  }
  if (label.carrierCode?.trim().toLowerCase() === 'globalpost' ||
    (carrier === 'usps' && (service?.startsWith('globalpost_') || service === 'gp_plus'))) {
    return `https://www.goglobalpost.com/track-detail/?${new URLSearchParams({ t: number })}`;
  }
  if (carrier === 'usps') {
    return `https://tools.usps.com/go/TrackConfirmAction?${new URLSearchParams({ tLabels: number })}`;
  }
  return undefined;
}

export function isShipStationLabelTrackingCode(code: string | undefined, label: TrackingLabel | undefined): boolean {
  const normalized = normalizeOptionalFulfillmentTrackingCode(code);
  return Boolean(normalized && label && (normalized === label.trackingNumber?.trim() || normalized === carrierTrackingHref(label)));
}

export function isAutomaticShipStationTracking(code: string | undefined, label: TrackingLabel | undefined): boolean {
  if (label?.status === 'voided') return isShipStationLabelTrackingCode(code, label);
  return Boolean(code && label && (code === label.trackingNumber || code === shipStationTrackingHref(label)));
}

export function isMismatchedShipmentTracking(
  code: string | undefined,
  shipmentId: string | undefined,
  label: FulfillmentShipStationLabel | undefined,
): boolean {
  return Boolean(shipmentId && label && shipmentId !== label.shipmentId && isShipStationLabelTrackingCode(code, label));
}

export function fulfillmentTrackingForShipment(
  trackingCode: string | undefined,
  label: TrackingLabel | undefined,
  currentStatus: FulfillmentStatus | '' | undefined,
): string | undefined {
  if (label?.status === 'voided' && isShipStationLabelTrackingCode(trackingCode, label)) return undefined;
  const useLabel = trackingCode === undefined
    ? currentStatus !== 'Shipped'
    : trackingCode !== '' && trackingCode.trim() === label?.trackingNumber;
  return useLabel ? shipStationTrackingHref(label) ?? trackingCode : trackingCode;
}

export function automaticShipStationTrackingUpdate(
  currentTrackingCode: string | undefined,
  currentLabel: FulfillmentShipStationLabel | undefined,
  nextLabel: FulfillmentShipStationLabel | undefined,
): string | null | undefined {
  if (nextLabel && isActiveShipStationLabel(nextLabel)) {
    if (nextLabel.trackingNumber) return shipStationTrackingHref(nextLabel) ?? nextLabel.trackingNumber;
    if (currentLabel?.labelId === nextLabel.labelId && currentLabel.shipmentId === nextLabel.shipmentId) return undefined;
  }
  return currentTrackingCode ? null : undefined;
}

export function shipStationTrackingCodeUpdate(
  currentTrackingCode: string | undefined,
  currentLabel: FulfillmentShipStationLabel | undefined,
  nextLabel: FulfillmentShipStationLabel | undefined,
  currentStatus?: FulfillmentStatus,
): string | null | undefined {
  if (!nextLabel) return undefined;
  const cleared = !currentTrackingCode && currentStatus === 'Shipped' && currentLabel?.labelId === nextLabel.labelId &&
    currentLabel.trackingNumber && isActiveShipStationLabel(currentLabel);
  const manual = currentTrackingCode && !isAutomaticShipStationTracking(currentTrackingCode, currentLabel) &&
    !isMismatchedShipmentTracking(currentTrackingCode, nextLabel.shipmentId, currentLabel);
  if (cleared || manual) return undefined;
  return automaticShipStationTrackingUpdate(currentTrackingCode, currentLabel, nextLabel);
}
