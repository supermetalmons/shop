import { preparedDeliveryRecoveryNextCheckMs, processingDeliveryRecoveryNextCheckMs } from '../../../../shared/deliveryRecovery.js';
import { normalizeFulfillmentStatus, type FulfillmentStatus } from '../../../../shared/fulfillmentStatus.js';
import {
  isActiveShipStationLabel, normalizeOptionalFulfillmentTrackingCode, shipStationLabelForTracking,
} from '../../../../shared/fulfillmentTracking.js';
import { storedFulfillmentShipStationLabel } from '../../../../shared/shipstationLabels.js';
import { parseShipStationPackage } from '../../../../shared/shipstationPackage.js';
import { parseLegacyPositiveInteger } from '../../../../shared/positiveInteger.js';
import type { FulfillmentShipStationLabel } from '../../../../shared/contracts.js';
import type { ShipStationPackageInput } from '../../../../shared/shipstationPackage.js';
import type { CommerceDocumentData, CommerceJsonValue } from './commerceRepositoryTypes.js';
import { isRecord } from './dataAccess.js';
import { optionalString, storedShipStationRateQuotes } from './profileWriteRates.js';

export type DeliveryFulfillmentState = {
  fulfillmentStatus: FulfillmentStatus | undefined;
  fulfillmentTrackingCode: string | undefined;
};

export function parseDeliveryFulfillmentState(order: Record<string, unknown>): DeliveryFulfillmentState {
  return {
    fulfillmentStatus: normalizeFulfillmentStatus(order.fulfillmentStatus),
    fulfillmentTrackingCode: normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode),
  };
}

export type FulfillmentTrackingOwnership = { status: FulfillmentStatus | null } & (
  | { mode: 'automatic'; code: string | null; numberedLabelId: string | null }
  | { mode: 'manual'; code: string; numberedLabelId: string | null }
  | { mode: 'cleared'; code: null; numberedLabelId: string }
);

export function numberedShipStationLabelId(label: FulfillmentShipStationLabel | undefined, previous: string | null): string | null {
  if (!label || label.status === 'voided') return null;
  return label.labelId === previous || (isActiveShipStationLabel(label) && label.trackingNumber) ? label.labelId : null;
}

export function parseFulfillmentTrackingOwnership(order: Record<string, unknown>): FulfillmentTrackingOwnership | undefined {
  const ownership = order.fulfillmentTrackingOwnership;
  if (!isRecord(ownership)) return;
  const { mode, numberedLabelId } = ownership;
  if (numberedLabelId !== null && (typeof numberedLabelId !== 'string' || !numberedLabelId)) return;
  const { fulfillmentTrackingCode, fulfillmentStatus } = parseDeliveryFulfillmentState(order);
  const code = fulfillmentTrackingCode ?? null;
  const status = fulfillmentStatus ?? null;
  if (code !== ownership.code) return;
  const currentLabelId = numberedShipStationLabelId(parseDeliveryOrderShipStation(order).trackingLabel, numberedLabelId);
  if (mode === 'manual' && code) return { mode, status, code, numberedLabelId: currentLabelId };
  if (status !== ownership.status || numberedLabelId !== currentLabelId) return;
  if (mode === 'automatic') return { mode, status, code, numberedLabelId };
  if (mode === 'cleared' && code === null && numberedLabelId && fulfillmentStatus === 'Shipped') {
    return { mode, status, code, numberedLabelId };
  }
}

type DeliveryAddressSnapshot = {
  label?: string;
  email?: string;
  phone?: string;
  country?: string;
  countryCode?: string;
  hint?: string;
  encrypted?: string;
};

export function parseDeliveryAddressSnapshot(order: Record<string, unknown>): DeliveryAddressSnapshot {
  const snapshot = isRecord(order.addressSnapshot) ? order.addressSnapshot : {};
  return {
    ...(typeof snapshot.label === 'string' ? { label: snapshot.label } : {}),
    ...(typeof snapshot.email === 'string' ? { email: snapshot.email } : {}),
    ...(typeof snapshot.phone === 'string' ? { phone: snapshot.phone } : {}),
    ...(typeof snapshot.country === 'string' ? { country: snapshot.country } : {}),
    ...(typeof snapshot.countryCode === 'string' ? { countryCode: snapshot.countryCode } : {}),
    ...(typeof snapshot.hint === 'string' ? { hint: snapshot.hint } : {}),
    ...(typeof snapshot.encrypted === 'string' ? { encrypted: snapshot.encrypted } : {}),
  };
}

export type ShipStationErrorPeer = { labelId: string; trackingNumber: string | null };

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

export type DeliveryOrderShipStation = {
  shipmentId: string | undefined;
  claimId: string | undefined;
  claimedBy: string | undefined;
  claimFenceId: string | undefined;
  ratesClaimId: string | undefined;
  ratesClaimedBy: string | undefined;
  ratesClaimFenceId: string | undefined;
  createdAt: number | undefined;
  claimedAt: number | undefined;
  ratesClaimedAt: number | undefined;
  ratesUpdatedAt: number | undefined;
  labelPurchase: {
    raw: unknown;
    attemptId?: string;
    phase?: 'preparing' | 'submitting';
    acceptedLabel?: FulfillmentShipStationLabel | null;
    rateId?: string;
    claimedAt: number | undefined;
    status: string | undefined;
    requestId: string | undefined;
    exactStatus: string | undefined;
    exactRequestId: string | undefined;
  };
  readonly label: FulfillmentShipStationLabel | undefined;
  readonly trackingLabel: FulfillmentShipStationLabel | undefined;
  readonly labelProviderCreatedAt: number | undefined;
  readonly labelErrorHistory: { errorCreatedAt?: number; errorPeers: ShipStationErrorPeer[] };
  readonly retainedVerifiedDetails: boolean;
  readonly legacyTrackingHistory: 'assigned' | 'cleared' | undefined;
  readonly voidedLabelIds: string[];
  readonly latestVoidedLabelCreatedAt: number | undefined;
  readonly package: ShipStationPackageInput | undefined;
  readonly packageCount: number;
  readonly hasStoredRateQuotes: boolean;
  readonly rateQuotes: ReturnType<typeof storedShipStationRateQuotes>;
  readonly rateRequest: {
    requestId: string | undefined;
    shipmentId: string | undefined;
    inputHash: string | undefined;
    createdAt: string | undefined;
    package: ShipStationPackageInput | undefined;
    requestedAt: number | undefined;
  };
};

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export function parseDeliveryOrderShipStation(order: Record<string, unknown>): DeliveryOrderShipStation {
  const state = isRecord(order.shipstation) ? order.shipstation : {};
  const purchase = isRecord(state.labelPurchase) ? state.labelPurchase : {};
  return {
    shipmentId: optionalString(state.shipmentId),
    claimId: optionalString(state.claimId),
    claimedBy: optionalString(state.claimedBy),
    claimFenceId: optionalString(state.claimFenceId),
    ratesClaimId: optionalString(state.ratesClaimId),
    ratesClaimedBy: optionalString(state.ratesClaimedBy),
    ratesClaimFenceId: optionalString(state.ratesClaimFenceId),
    createdAt: numberValue(state.createdAt),
    claimedAt: numberValue(state.claimedAt),
    ratesClaimedAt: numberValue(state.ratesClaimedAt),
    ratesUpdatedAt: numberValue(state.ratesUpdatedAt),
    labelPurchase: {
      raw: state.labelPurchase,
      ...(typeof purchase.attemptId === 'string' ? { attemptId: purchase.attemptId } : {}),
      ...(purchase.phase === 'preparing' || purchase.phase === 'submitting' ? { phase: purchase.phase } : {}),
      ...(purchase.rateId !== undefined ? { rateId: optionalString(purchase.rateId) } : {}),
      ...(purchase.acceptedLabel !== undefined
        ? { acceptedLabel: storedFulfillmentShipStationLabel(purchase.acceptedLabel) ?? null } : {}),
      claimedAt: numberValue(purchase.claimedAt),
      status: optionalString(purchase.status),
      requestId: optionalString(purchase.requestId),
      exactStatus: typeof purchase.status === 'string' ? purchase.status : undefined,
      exactRequestId: typeof purchase.requestId === 'string' ? purchase.requestId : undefined,
    },
    // Unrelated legacy fields must not trigger coercive validation during other operations.
    get label() {
      return storedFulfillmentShipStationLabel(state.label);
    },
    get trackingLabel() {
      return shipStationLabelForTracking(this.label, state.voidedLabelIds);
    },
    get labelProviderCreatedAt() {
      if (!isRecord(state.label)) return;
      const time = numberValue(state.label.providerCreatedAt);
      return time && time > 0 && Number.isSafeInteger(time) ? time : undefined;
    },
    get labelErrorHistory() {
      if (!isRecord(state.label) || state.label.status !== 'error') return { errorPeers: [] };
      const peers = state.label.errorPeers;
      const errorPeers = Array.isArray(peers) ? peers.filter((peer): peer is ShipStationErrorPeer => isRecord(peer) &&
        typeof peer.labelId === 'string' && (peer.trackingNumber === null || typeof peer.trackingNumber === 'string')) : [];
      // Older records only prove purchasedAt came from the provider when they recorded a tie.
      const time = numberValue(state.label.errorCreatedAt ?? (errorPeers.length ? state.label.purchasedAt : undefined));
      return { errorCreatedAt: time && time > 0 && Number.isSafeInteger(time) ? time : undefined, errorPeers };
    },
    get retainedVerifiedDetails() {
      return isRecord(state.label) && state.label.status === 'error' && state.label.retainedVerifiedDetails === true;
    },
    get legacyTrackingHistory() {
      const history = isRecord(state.label) && state.label.trackingHistory;
      return history === 'assigned' || history === 'cleared' ? history : undefined;
    },
    get voidedLabelIds() {
      return Array.isArray(state.voidedLabelIds) ? state.voidedLabelIds.filter(id => typeof id === 'string') : [];
    },
    get latestVoidedLabelCreatedAt() {
      const latest = state.latestVoidedLabel;
      if (!isRecord(latest) || latest.shipmentId !== optionalString(state.shipmentId)) return;
      const time = numberValue(latest.createdAt);
      return time && time > 0 && Number.isSafeInteger(time) ? time : undefined;
    },
    get package() {
      return parseShipStationPackage(state.package) ?? undefined;
    },
    get packageCount() {
      return Math.max(0, Math.floor(Number(state.packageCount) || 0));
    },
    get hasStoredRateQuotes() {
      return state.rateQuotes !== undefined;
    },
    get rateQuotes() {
      return storedShipStationRateQuotes(state.rateQuotes);
    },
    get rateRequest() {
      const request = isRecord(state.rateRequest) ? state.rateRequest : {};
      return {
        requestId: optionalString(request.requestId),
        shipmentId: optionalString(request.shipmentId),
        inputHash: optionalString(request.inputHash),
        createdAt: optionalString(request.createdAt),
        package: parseShipStationPackage(request.package) ?? undefined,
        requestedAt: numberValue(request.requestedAt),
      };
    },
  };
}

export type DeliveryRecoveryState = {
  status: string | undefined;
  createdAtMs: number | null;
  processingAtMs: number | null;
  lastAttemptAtMs: number | null;
  leaseExpiresAtMs: number | null;
  rawAttemptCount: CommerceJsonValue | undefined;
  rawLastAttemptAt: CommerceJsonValue | undefined;
  rawPreparedProbeCount: CommerceJsonValue | undefined;
  preparedNextCheckAt: (nowMs?: number) => number | null;
  processingNextCheckAt: (nowMs: number) => number | null;
};

function finiteMillis(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseDeliveryRecoveryState(order: CommerceDocumentData): DeliveryRecoveryState {
  const recovery = isRecord(order.receiptRecovery) ? order.receiptRecovery : {};
  return {
    status: typeof order.status === 'string' ? order.status : undefined,
    createdAtMs: finiteMillis(order.createdAt),
    processingAtMs: finiteMillis(order.processingAt),
    lastAttemptAtMs: finiteMillis(recovery.lastAttemptAt),
    leaseExpiresAtMs: finiteMillis(recovery.leaseExpiresAt),
    rawAttemptCount: recovery.attemptCount,
    rawLastAttemptAt: recovery.lastAttemptAt,
    rawPreparedProbeCount: recovery.preparedProbeCount,
    preparedNextCheckAt: (nowMs) => preparedDeliveryRecoveryNextCheckMs(order, nowMs),
    processingNextCheckAt: (nowMs) => processingDeliveryRecoveryNextCheckMs(order, nowMs),
  };
}

export function parseDeliveryOrderOwnership(order: Record<string, unknown>): {
  owner: string | undefined;
  hasOwner: boolean;
} {
  return {
    owner: typeof order.owner === 'string' ? order.owner : undefined,
    hasOwner: Boolean(order.owner),
  };
}

export function parseDeliveryOrderStatus(order: Record<string, unknown>): {
  status: string | undefined;
  source: string | undefined;
} {
  return {
    status: typeof order.status === 'string' ? order.status : undefined,
    source: typeof order.source === 'string' ? order.source : undefined,
  };
}

export function parseDeliveryShipmentItemCounts(order: Record<string, unknown>): {
  boxCount: number;
  looseItemCount: number;
} {
  const items = Array.isArray(order.items) ? order.items : [];
  let boxCount = 0;
  let looseItemCount = 0;
  for (const item of items) {
    if (!isRecord(item) || (item.kind !== 'box' && item.kind !== 'dude')) continue;
    if (parseLegacyPositiveInteger(item.refId) === null) continue;
    if (item.kind === 'box') boxCount += 1;
    else looseItemCount += 1;
  }
  return { boxCount, looseItemCount };
}
