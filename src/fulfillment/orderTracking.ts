import type { DeliveryOrderFulfillmentResponse } from '../../shared/api/fulfillment.ts';
import type {
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentOrder,
  FulfillmentTrackingResponse,
  GetFulfillmentShipStationLabelResponse,
} from '../../shared/contracts.ts';
import { normalizeFulfillmentStatus } from '../../shared/fulfillmentStatus.ts';
import {
  fulfillmentTrackingForShipment,
  isAutomaticShipStationTracking,
  normalizeOptionalFulfillmentTrackingCode,
  sanitizeFulfillmentTrackingCode,
  shipStationTrackingCodeUpdate,
  shipStationTrackingHref,
} from '../../shared/fulfillmentTracking.ts';

type OrderTracking = Pick<FulfillmentOrder, 'fulfillmentTrackingCode' | 'fulfillmentTrackingVersion'>;

export type StatusTrackingDraft = { mode: 'manual'; value: string } | { mode: 'carrier' };

export type StatusSaveResult = {
  response: DeliveryOrderFulfillmentResponse;
  carrierRetry?: string;
};

export function statusTracking(order: FulfillmentOrder | null, draft?: StatusTrackingDraft) {
  const saved = normalizeOptionalFulfillmentTrackingCode(order?.fulfillmentTrackingCode);
  const carrierLink = shipStationTrackingHref(order?.shipstationLabel);
  const suggested = order?.fulfillmentTrackingVersion !== undefined && saved
    ? saved
    : fulfillmentTrackingForShipment(saved, order?.shipstationLabel, order?.fulfillmentStatus) ?? '';
  const useCarrier = draft?.mode === 'carrier' && carrierLink !== undefined;
  const input = draft?.mode === 'manual' ? draft.value : useCarrier ? carrierLink : suggested;
  const value = sanitizeFulfillmentTrackingCode(input);
  const request = draft?.mode === 'manual' && value !== suggested
    ? value
    : { mode: useCarrier ? 'carrier' : 'preserve', value } as const;
  return {
    input, request, saved, useCarrier,
    changed: useCarrier || value !== (saved ?? ''),
    canSelectCarrier: Boolean(carrierLink && !useCarrier && (saved === carrierLink || value !== carrierLink)),
  };
}

export function statusSaveResult(
  response: DeliveryOrderFulfillmentResponse,
  tracking: ReturnType<typeof statusTracking>,
): StatusSaveResult {
  if (response.fulfillmentStatus !== 'Shipped' || !tracking.useCarrier || !tracking.saved ||
    response.fulfillmentTrackingVersion !== undefined || response.fulfillmentTrackingCode !== tracking.saved) return { response };
  return {
    response,
    carrierRetry: `Order ${response.deliveryId} is marked Shipped. We couldn't confirm automatic tracking updates. Try saving the carrier link again in a moment.`,
  };
}

function orderTrackingUpdate(
  current: FulfillmentOrder,
  requested: FulfillmentOrder,
  response: FulfillmentTrackingResponse,
  legacyUpdate: () => string | null | undefined,
): OrderTracking {
  const version = response.fulfillmentTrackingVersion;
  if (version !== undefined && version <= (current.fulfillmentTrackingVersion ?? 0)) return {};

  const unversionedChange = current.fulfillmentTrackingVersion === requested.fulfillmentTrackingVersion &&
    (current.fulfillmentTrackingCode !== requested.fulfillmentTrackingCode || current.shipstationLabel !== requested.shipstationLabel);
  if (version !== undefined && !unversionedChange) {
    return { fulfillmentTrackingVersion: version, fulfillmentTrackingCode: response.fulfillmentTrackingCode ?? undefined };
  }

  const code = legacyUpdate();
  return {
    ...(version !== undefined ? { fulfillmentTrackingVersion: version } : {}),
    ...(code !== undefined ? { fulfillmentTrackingCode: code ?? undefined } : {}),
  };
}

export function applyFulfillmentStatus(
  current: FulfillmentOrder,
  requested: FulfillmentOrder,
  response: DeliveryOrderFulfillmentResponse,
  manualTracking: boolean,
): FulfillmentOrder {
  const fulfillmentStatus = normalizeFulfillmentStatus(response.fulfillmentStatus);
  const tracking = orderTrackingUpdate(current, requested, response, () => {
    const saved = normalizeOptionalFulfillmentTrackingCode(response.fulfillmentTrackingCode);
    if (fulfillmentStatus === 'Shipped' && manualTracking) return saved ?? null;
    const previous = normalizeOptionalFulfillmentTrackingCode(requested.fulfillmentTrackingCode);
    const latest = normalizeOptionalFulfillmentTrackingCode(current.fulfillmentTrackingCode);
    const followsLabel = isAutomaticShipStationTracking(saved, requested.shipstationLabel);
    if (latest !== previous && (followsLabel || saved === previous)) return undefined;
    if (followsLabel && current.shipstationLabel !== requested.shipstationLabel) {
      return shipStationTrackingCodeUpdate(saved, requested.shipstationLabel, current.shipstationLabel, fulfillmentStatus) ?? null;
    }
    return fulfillmentStatus === 'Shipped' ? saved ?? null : saved;
  });
  return { ...current, fulfillmentStatus, ...tracking };
}

export function shipmentTrackingUpdate(
  current: FulfillmentOrder,
  requested: FulfillmentOrder,
  response: AddFulfillmentOrderToShipStationResponse,
): OrderTracking {
  return orderTrackingUpdate(current, requested, response, () =>
    current.fulfillmentTrackingCode === requested.fulfillmentTrackingCode ? response.fulfillmentTrackingCode : undefined);
}

export function applyShipStationLabel(
  current: FulfillmentOrder,
  requested: FulfillmentOrder,
  response: GetFulfillmentShipStationLabelResponse,
): FulfillmentOrder {
  const { label, fulfillmentTrackingCode } = response;
  const tracking = orderTrackingUpdate(current, requested, response, () => {
    const latest = normalizeOptionalFulfillmentTrackingCode(current.fulfillmentTrackingCode);
    const previous = normalizeOptionalFulfillmentTrackingCode(requested.fulfillmentTrackingCode);
    if (latest !== previous &&
      (!isAutomaticShipStationTracking(latest, requested.shipstationLabel) || latest === shipStationTrackingHref(label))) {
      return undefined;
    }
    return fulfillmentTrackingCode !== undefined
      ? fulfillmentTrackingCode
      : shipStationTrackingCodeUpdate(latest, current.shipstationLabel, label, current.fulfillmentStatus);
  });
  return { ...current, shipstationLabel: label, shipstationPurchaseUnknown: Boolean(response.purchaseUnknown), ...tracking };
}
