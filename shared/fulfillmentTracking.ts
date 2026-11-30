import type { FulfillmentShipStationLabel } from './contracts.ts';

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

export function shipStationTrackingCodeUpdate(
  currentTrackingCode: string | undefined,
  currentLabel: Pick<FulfillmentShipStationLabel, 'labelId' | 'trackingNumber'> | undefined,
  nextLabel: Pick<FulfillmentShipStationLabel, 'labelId' | 'status' | 'trackingNumber'> | undefined,
): string | null | undefined {
  if (!nextLabel) return undefined;
  const active = isActiveShipStationLabel(nextLabel);
  if (active && nextLabel.trackingNumber) return nextLabel.trackingNumber;
  if (
    currentTrackingCode &&
    currentLabel?.trackingNumber === currentTrackingCode &&
    (currentLabel.labelId !== nextLabel.labelId || !active)
  ) {
    return null;
  }
  return undefined;
}
