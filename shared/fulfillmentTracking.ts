import type { FulfillmentShipStationLabel } from './contracts.ts';
import type { FulfillmentStatus } from './fulfillmentStatus.ts';
import { shipStationRateCarrier } from './shipstationCarriers.ts';

export const FULFILLMENT_TRACKING_HEADER = 'X-Mons-Tracking';
export const FULFILLMENT_EXPECTED_STATUS_HEADER = 'X-Mons-Expected-Status';

export function sanitizeFulfillmentTrackingCode(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeOptionalFulfillmentTrackingCode(value: unknown): string | undefined {
  const normalized = sanitizeFulfillmentTrackingCode(value);
  return normalized || undefined;
}

export function resolveFulfillmentTrackingHref(value: unknown): string | undefined {
  const normalized = normalizeOptionalFulfillmentTrackingCode(value);
  if (!normalized || !/^https:\/\//i.test(normalized)) return undefined;
  try {
    const url = new URL(normalized);
    return url.protocol === 'https:' && url.hostname ? normalized : undefined;
  } catch {
    return undefined;
  }
}

export function shouldDisplayFulfillmentTrackingCode(
  status: unknown,
  trackingCode: unknown,
): boolean {
  return status === 'Shipped' && Boolean(normalizeOptionalFulfillmentTrackingCode(trackingCode));
}

export function isActiveShipStationLabel(
  label: Pick<FulfillmentShipStationLabel, 'status'> | null | undefined,
): boolean {
  return label?.status === 'completed' || label?.status === 'processing';
}

type TrackingLabel = Pick<FulfillmentShipStationLabel, 'status' | 'trackingNumber' | 'carrierCode' | 'serviceCode' | 'trackable'>;
type IdentifiedLabel = TrackingLabel & Pick<FulfillmentShipStationLabel, 'labelId'>;

export function shipStationTrackingHref(label: TrackingLabel | undefined): string | undefined {
  if (!label || !isActiveShipStationLabel(label) || label.trackable === false) return undefined;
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

export function fulfillmentTrackingForShipment(
  trackingCode: string | undefined,
  label: TrackingLabel | undefined,
  currentStatus: FulfillmentStatus | '' | undefined,
): string | undefined {
  const useLabel = trackingCode === undefined
    ? currentStatus !== 'Shipped'
    : trackingCode !== '' && trackingCode.trim() === label?.trackingNumber;
  return useLabel ? shipStationTrackingHref(label) ?? trackingCode : trackingCode;
}

export function shipStationTrackingCodeUpdate(
  currentTrackingCode: string | undefined,
  currentLabel: IdentifiedLabel | undefined,
  nextLabel: IdentifiedLabel | undefined,
  currentStatus?: FulfillmentStatus,
): string | null | undefined {
  if (!nextLabel) return undefined;
  const sameLabel = currentLabel?.labelId === nextLabel.labelId;
  const cleared = !currentTrackingCode && currentStatus === 'Shipped' && sameLabel &&
    currentLabel.trackingNumber && isActiveShipStationLabel(currentLabel);
  const manual = currentTrackingCode && currentTrackingCode !== currentLabel?.trackingNumber &&
    currentTrackingCode !== shipStationTrackingHref(currentLabel);
  if (cleared || manual) return undefined;
  const active = isActiveShipStationLabel(nextLabel);
  if (active && nextLabel.trackingNumber) {
    return shipStationTrackingHref(nextLabel) ?? nextLabel.trackingNumber;
  }
  if (currentTrackingCode && (!sameLabel || !active)) return null;
  return undefined;
}
