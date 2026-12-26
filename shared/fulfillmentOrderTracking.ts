import { isRecord } from './api/validation.ts';
import type { FulfillmentOrder, FulfillmentShipStationLabel } from './contracts.ts';
import { normalizeFulfillmentStatus, type FulfillmentStatus } from './fulfillmentStatus.ts';
import {
  fulfillmentTrackingForShipment,
  isActiveShipStationLabel,
  isMismatchedShipmentTracking,
  isShipStationLabelTrackingCode,
  isShipStationPurchaseUnresolved,
  normalizeOptionalFulfillmentTrackingCode,
  shipStationLabelForTracking,
  shipStationTrackingHref,
} from './fulfillmentTracking.ts';
import { storedFulfillmentShipStationLabel } from './shipstationLabels.ts';

export type FulfillmentTrackingOwnership = { status: FulfillmentStatus | null } & (
  | { mode: 'automatic'; code: string | null; numberedLabelId: string | null }
  | { mode: 'manual'; code: string; numberedLabelId: string | null }
  | { mode: 'cleared'; code: null; numberedLabelId: string }
);

export type FulfillmentLabelTracking = {
  labelId: string;
  trackingNumber?: string;
  carrierCode?: string;
  serviceCode?: string;
};

export function parseFulfillmentLabelTracking(order: Record<string, unknown>): FulfillmentLabelTracking[] {
  if (!Array.isArray(order.fulfillmentLabelTracking)) return [];
  return order.fulfillmentLabelTracking.filter((row): row is FulfillmentLabelTracking =>
    isRecord(row) && typeof row.labelId === 'string' && !!row.labelId &&
    (row.trackingNumber === undefined || typeof row.trackingNumber === 'string') &&
    (row.carrierCode === undefined || typeof row.carrierCode === 'string') &&
    !!(row.trackingNumber || row.carrierCode) &&
    (row.serviceCode === undefined || typeof row.serviceCode === 'string'));
}

export function numberedShipStationLabelId(label: FulfillmentShipStationLabel | undefined, previous: string | null): string | null {
  if (!label || label.status === 'voided') return null;
  return label.labelId === previous || (isActiveShipStationLabel(label) && label.trackingNumber) ? label.labelId : null;
}

function savedOwnership(
  ownership: unknown, label: FulfillmentShipStationLabel | undefined, code: string | null, status: FulfillmentStatus | null,
): FulfillmentTrackingOwnership | undefined {
  if (!isRecord(ownership)) return;
  const { mode, numberedLabelId } = ownership;
  if (numberedLabelId !== null && (typeof numberedLabelId !== 'string' || !numberedLabelId)) return;
  if (code !== ownership.code) return;
  const currentLabelId = numberedShipStationLabelId(label, numberedLabelId);
  if (mode === 'manual' && code) return { mode, status, code, numberedLabelId: currentLabelId };
  if (status !== ownership.status || numberedLabelId !== currentLabelId) return;
  if (mode === 'automatic') return { mode, status, code, numberedLabelId };
  if (mode === 'cleared' && code === null && numberedLabelId && status === 'Shipped') {
    return { mode, status, code, numberedLabelId };
  }
}

export function readOrderTracking(order: Record<string, unknown>) {
  const station = isRecord(order.shipstation) ? order.shipstation : {};
  const shipmentId = typeof station.shipmentId === 'string' ? station.shipmentId.trim() || undefined : undefined;
  const stored = storedFulfillmentShipStationLabel(station.label);
  const label = shipStationLabelForTracking(stored, station.voidedLabelIds);
  const history = isRecord(station.label) && station.label.trackingHistory;
  const purchase = isRecord(station.labelPurchase) && station.labelPurchase.status;
  const code = normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode);
  const status = normalizeFulfillmentStatus(order.fulfillmentStatus) ?? null;
  const ownership = savedOwnership(order.fulfillmentTrackingOwnership, label, code ?? null, status);

  function isRetired(value: string | undefined, retiring?: FulfillmentShipStationLabel): boolean {
    const normalized = normalizeOptionalFulfillmentTrackingCode(value);
    if (!normalized) return false;
    if (label && label.labelId !== retiring?.labelId && label.shipmentId === shipmentId && isActiveShipStationLabel(label) &&
      (normalized === label.trackingNumber || normalized === shipStationTrackingHref(label))) return false;
    if (label?.status === 'voided' && isShipStationLabelTrackingCode(normalized, label)) return true;
    const ids = Array.isArray(station.voidedLabelIds) ? station.voidedLabelIds : [];
    if (!ids.length && label?.status !== 'voided' && !retiring) return false;
    const retired = new Set(ids);
    if (label?.status === 'voided') retired.add(label.labelId);
    if (retiring) retired.add(retiring.labelId);
    return parseFulfillmentLabelTracking(order).some(row =>
      retired.has(row.labelId) && isShipStationLabelTrackingCode(normalized, { ...row, status: 'voided' }));
  }

  function canShowToBuyer(value: string, previouslyRetired = false) {
    if (isMismatchedShipmentTracking(value, shipmentId, label)) return false;
    if (previouslyRetired) return !!label && label.shipmentId === shipmentId && shipStationTrackingHref(label) === value;
    return !isRetired(value);
  }

  return {
    shipmentId, label, storedStatus: stored?.status,
    legacyHistory: history === 'assigned' || history === 'cleared' ? history : undefined,
    unresolved: isShipStationPurchaseUnresolved(purchase),
    code, status, ownership, isRetired, canShowToBuyer,
  };
}

function staffTrackingCode(tracking: ReturnType<typeof readOrderTracking>) {
  const { code, status, label, shipmentId, ownership } = tracking;
  if (isMismatchedShipmentTracking(code, shipmentId, label)) return;
  if (ownership?.mode === 'manual') return code;
  if (!code && label?.shipmentId !== shipmentId) return;
  const visible = fulfillmentTrackingForShipment(code, label, status ?? undefined);
  return tracking.isRetired(visible) ? undefined : visible;
}

type StaffOrderTracking = Pick<FulfillmentOrder,
  'fulfillmentTrackingCode' | 'shipstationShipmentId' | 'shipstationLabel' | 'shipstationUnlinkedLabelError' | 'shipstationPurchaseUnknown'
>;

export function staffOrderTracking(order: Record<string, unknown>): StaffOrderTracking {
  const source = readOrderTracking(order);
  const { label, shipmentId, storedStatus, unresolved } = source;
  const conflict = !!label && label.shipmentId !== shipmentId;
  const unlinkedError = conflict && !shipmentId && storedStatus === 'error';
  const unknown = unresolved || (conflict && !unlinkedError && (!!shipmentId || storedStatus !== 'voided'));
  return {
    fulfillmentTrackingCode: staffTrackingCode(source),
    shipstationShipmentId: shipmentId,
    ...(label && !conflict ? { shipstationLabel: label } : {}),
    ...(unlinkedError ? { shipstationUnlinkedLabelError: true } : {}),
    ...(unknown ? { shipstationPurchaseUnknown: true } : {}),
  };
}
