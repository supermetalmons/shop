import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { retireObsoleteShipStationLabel } from './shipmentStore.js';
import { fulfillmentRoutes } from '../../../../../shared/api/fulfillment.js';
import { isActiveShipStationLabel } from '../../../../../shared/fulfillmentTracking.js';
import {
  SHIPSTATION_CLAIM_TTL_MS,
  type ShipStationRateMutationExpectation,
  rejectIrlShipStationOrder,
  requireShipStationShipmentId,
} from './state.js';
import {
  persistFulfillmentShipStationLabel,
  transitionShipStationPurchaseState,
  claimFulfillmentShipStationLabelPurchase,
  requireShipStationQuote,
  transitionFulfillmentShipStationLabelPurchase,
} from './labelStore.js';
import { z } from 'zod';
import {
  adoptOrPurchaseShipStationLabel,
  createShipStationLabelFromRate,
  getShipStationLabelById,
  listShipStationLabelsForShipment,
  shouldTransitionShipStationPurchaseState,
  ShipStationLabelProviderError,
  type ShipStationLabelResult,
  voidShipStationLabel,
} from '../../../../../shared/shipstationLabels.js';
import {
  getShipStationRateById,
  getShipStationShipmentById,
  shipStationMoneyMatches,
  ShipStationRatesProviderError,
} from '../../../../../shared/shipstationRates.js';
import type {
  FulfillmentShipStationLabel,
  GetFulfillmentShipStationLabelResponse,
  PurchaseFulfillmentShipStationLabelResponse,
  VoidFulfillmentShipStationLabelResponse,
} from '../../../../../shared/contracts.js';
import { createTimedAbortScope, isSignalCancellationError } from '../boundedRequest.js';
import { ProfileReadError } from '../dataAccess.js';
import { loadDeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import {
  profileErrorForShipStation,
  supportedDropId,
  requireFulfillmentAccess,
  requireShipStationEnabled,
  requireCurrentShipDate,
  shipStationOriginDay,
  ShipStationProfileError,
  clientCancellationReason,
} from './common.js';
import {
  type ProfileWriteOperationContext,
  defineProfileWriteOperation,
} from '../profileWriteOperation.js';

const SHIPSTATION_LABEL_OPERATION_TIMEOUT_MS = 45_000;
const SHIPSTATION_LABEL_PURCHASE_OPERATION_TIMEOUT_MS = 55_000;
const SHIPSTATION_LABEL_PURCHASE_CLEANUP_TIMEOUT_MS = 5_000;
const SHIPSTATION_LABEL_VOID_OPERATION_TIMEOUT_MS = 45_000;
const SHIPSTATION_LABEL_VOID_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_SHIPSTATION_LABEL_REQUEST_BYTES = 2048;
const MAX_SHIPSTATION_LABEL_PURCHASE_REQUEST_BYTES = 4096;
const MAX_SHIPSTATION_LABEL_VOID_REQUEST_BYTES = 2048;
const shipStationLabelSchema = z.object({
  dropId: z.string().min(1).max(64),
  deliveryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

const shipStationLabelPurchaseSchema = z.object({
  dropId: z.string().min(1).max(64),
  deliveryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  rateId: z.string().trim().min(1).max(64),
  expectedTotal: z.object({
    currency: z.string().trim().toLowerCase().regex(/^[a-z]{3}$/),
    amount: z.number().finite().nonnegative(),
  }).strict(),
  requestId: z.string().uuid(),
}).strict();

const shipStationLabelVoidSchema = z.object({
  dropId: z.string().min(1).max(64),
  deliveryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  labelId: z.string().trim().min(1).max(64),
}).strict();

type ReconciledShipStationLabel = {
  blocking?: FulfillmentShipStationLabel;
  downloadUrl?: string;
  inactive?: FulfillmentShipStationLabel;
  inactiveProviderCreatedAt?: number;
};

function regressesVoidedShipStationLabel(
  current: FulfillmentShipStationLabel | undefined,
  next: FulfillmentShipStationLabel,
): boolean {
  return current?.status === 'voided' && current.labelId === next.labelId && next.status !== 'voided';
}

function hasNewErrorTracking(current: FulfillmentShipStationLabel | undefined, next: FulfillmentShipStationLabel): boolean {
  return current?.status === 'error' && next.status === 'error' && current.labelId === next.labelId &&
    !!next.trackingNumber && next.trackingNumber !== current.trackingNumber;
}

async function findShipStationLabel(
  apiKey: string,
  shipmentId: string,
  common: CommerceWriteCommon,
  voidedLabelIds: readonly string[],
  current?: FulfillmentShipStationLabel,
  currentProviderCreatedAt?: number,
): Promise<{ discovered?: ShipStationLabelResult; currentProviderCreatedAt?: number }> {
  const options = { fetch: common.providerFetch, signal: common.signal };
  const labels = await listShipStationLabelsForShipment(apiKey, shipmentId, options);
  let [latest] = labels;
  let conflict: ShipStationLabelResult | undefined;
  for (const candidate of labels) {
    const { label } = candidate;
    if (voidedLabelIds.includes(label.labelId) || regressesVoidedShipStationLabel(current, label)) continue;
    if (current && hasNewErrorTracking(current, label)) {
      conflict = { label: current.trackingNumber ? current : { ...current, ...label } };
    }
    if (!isActiveShipStationLabel(label)) continue;
    if (!current && latest.label.status !== 'error') return { discovered: candidate };
    if (current?.labelId === label.labelId) {
      conflict = { label: current };
      continue;
    }
    const verified = await getShipStationLabelById(apiKey, label.labelId, options);
    if (verified.label.shipmentId !== shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
    }
    if (isActiveShipStationLabel(verified.label)) return { discovered: verified };
    if (candidate === latest) latest = verified;
  }
  const createdAt = currentProviderCreatedAt
    ?? labels.find(({ label }) => label.labelId === current?.labelId)?.label.purchasedAt;
  if (latest?.label.status !== 'error' || voidedLabelIds.includes(latest.label.labelId) ||
    current?.labelId === latest.label.labelId ||
    (latest.label.purchasedAt && createdAt && latest.label.purchasedAt < createdAt)) {
    return { discovered: conflict, currentProviderCreatedAt: createdAt };
  }
  return { discovered: latest };
}

export async function reconcileFulfillmentShipStationLabel(args: {
  apiKey: string;
  common: CommerceWriteCommon;
  deliveryId: number;
  dropId: string;
  expectedPurchaseRequestId?: string;
  expectedRateMutation?: ShipStationRateMutationExpectation;
  inactiveProviderCreatedAt?: number;
  order: Record<string, unknown>;
  refreshInactiveStoredLabel: boolean;
  shipmentId: string;
  wallet: string;
}): Promise<ReconciledShipStationLabel> {
  let { label: storedLabel, voidedLabelIds } = parseDeliveryOrderShipStation(args.order);
  if (storedLabel?.status === 'voided' && storedLabel.shipmentId !== args.shipmentId) {
    voidedLabelIds = await retireObsoleteShipStationLabel({ ...args, labelId: storedLabel.labelId });
    storedLabel = undefined;
  }
  const options = { fetch: args.common.providerFetch, signal: args.common.signal };
  const persist = (result: ShipStationLabelResult, previous?: FulfillmentShipStationLabel) =>
    persistFulfillmentShipStationLabel({
      common: args.common,
      deliveryId: args.deliveryId,
      dropId: args.dropId,
      expectedCurrentLabel: previous ?? null,
      ...(args.expectedPurchaseRequestId ? { expectedPurchaseRequestId: args.expectedPurchaseRequestId } : {}),
      ...(args.expectedRateMutation ? { expectedRateMutation: args.expectedRateMutation } : {}),
      ...(previous?.labelId === result.label.labelId ? { fallbackLabel: previous } : {}),
      result,
      wallet: args.wallet,
    });
  try {
    let result: ShipStationLabelResult | undefined;
    let refreshed: FulfillmentShipStationLabel | undefined;
    if (storedLabel && (args.refreshInactiveStoredLabel || isActiveShipStationLabel(storedLabel) ||
      (storedLabel.status === 'error' && !args.expectedRateMutation))) {
      try {
        result = await getShipStationLabelById(args.apiKey, storedLabel.labelId, options);
      } catch (error) {
        if (storedLabel.status !== 'error' || !(error instanceof ShipStationLabelProviderError) ||
          error.diagnostics?.status !== 404) throw error;
        const { discovered } = await findShipStationLabel(
          args.apiKey, args.shipmentId, args.common, voidedLabelIds, storedLabel,
        );
        if (!discovered || !isActiveShipStationLabel(discovered.label)) return { blocking: storedLabel };
        result = discovered;
      }
      if (result.label.shipmentId !== args.shipmentId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      }
      if (!args.refreshInactiveStoredLabel && hasNewErrorTracking(storedLabel, result.label)) {
        return { blocking: await persist(result, storedLabel) };
      }
      if (regressesVoidedShipStationLabel(storedLabel, result.label)) {
        result = undefined;
      } else if (!isActiveShipStationLabel(result.label) &&
        (args.refreshInactiveStoredLabel || storedLabel.status !== result.label.status)) {
        refreshed = await persist(result, storedLabel);
      }
    }
    let inactiveProviderCreatedAt: number | undefined;
    if (!isActiveShipStationLabel(result?.label)) {
      const { discovered, currentProviderCreatedAt } = await findShipStationLabel(
        args.apiKey, args.shipmentId, args.common, voidedLabelIds, refreshed ?? storedLabel,
        result?.label.purchasedAt ?? args.inactiveProviderCreatedAt,
      );
      inactiveProviderCreatedAt = currentProviderCreatedAt;
      if (discovered) {
        result = discovered;
      } else if (storedLabel?.status === 'error' && result?.label.status === 'error' && !args.expectedPurchaseRequestId) {
        const shipment = await getShipStationShipmentById(args.apiKey, args.shipmentId, options);
        if (shipment.shipment_status === 'pending') return { inactive: refreshed ?? storedLabel, inactiveProviderCreatedAt };
      }
    }
    if (!result) return { inactive: storedLabel, inactiveProviderCreatedAt };
    const label = refreshed?.labelId === result.label.labelId && !hasNewErrorTracking(refreshed, result.label)
      ? refreshed : await persist(result, refreshed ?? storedLabel);
    if (label.status === 'voided') return { inactive: label, inactiveProviderCreatedAt };
    return {
      blocking: label,
      ...(result.downloadUrl && label.labelId === result.label.labelId ? { downloadUrl: result.downloadUrl } : {}),
    };
  } catch (error) {
    if (error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError) {
      throw profileErrorForShipStation(error);
    }
    throw error;
  }
}

async function getFulfillmentShipStationLabel(
  body: z.infer<typeof shipStationLabelSchema>,
  wallet: string,
  common: CommerceWriteCommon,
  apiKey: string,
): Promise<GetFulfillmentShipStationLabelResponse> {
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  }
  const initial = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
  const order = initial.data;
  rejectIrlShipStationOrder(order);
  const shipmentId = requireShipStationShipmentId(order);
  const { labelPurchase: purchase, label: storedLabel } = parseDeliveryOrderShipStation(order);
  if (purchase.status === 'purchasing' && purchase.claimedAt !== undefined &&
    common.nowMs - purchase.claimedAt < SHIPSTATION_CLAIM_TTL_MS) {
    return { deliveryId: body.deliveryId, shipmentId, label: storedLabel?.shipmentId === shipmentId ? storedLabel : undefined, purchaseUnknown: true };
  }
  const reconciled = await reconcileFulfillmentShipStationLabel({
    apiKey,
    common,
    deliveryId: body.deliveryId,
    dropId,
    order,
    refreshInactiveStoredLabel: true,
    shipmentId,
    wallet,
  });
  if (reconciled.blocking && isActiveShipStationLabel(reconciled.blocking)) {
    return {
      deliveryId: body.deliveryId,
      shipmentId,
      label: reconciled.blocking,
      ...(reconciled.downloadUrl ? { labelDownloadUrl: reconciled.downloadUrl } : {}),
    };
  }
  const purchaseStatus = purchase.exactStatus ?? '';
  const purchaseRequestId = purchase.exactRequestId;
  const resolvedPurchase = purchaseStatus === 'purchasing'
    ? await transitionShipStationPurchaseState({
        common,
        deliveryId: body.deliveryId,
        dropId,
        expectedRequestId: purchaseRequestId,
        expectedShipmentId: shipmentId,
        wallet,
      })
    : { purchaseUnknown: purchaseStatus === 'unknown' };
  const label = resolvedPurchase.label ?? reconciled.blocking ?? reconciled.inactive;
  return {
    deliveryId: body.deliveryId,
    shipmentId,
    ...(label ? { label } : {}),
    ...(!resolvedPurchase.purchaseUnknown && !resolvedPurchase.label && reconciled.inactive?.status === 'error'
      ? { canRetryLabel: true } : {}),
    ...(resolvedPurchase.purchaseUnknown ? { purchaseUnknown: true } : {}),
  };
}

function expectedFulfillmentShipStationLabelForVoid(
  order: Record<string, unknown>,
  shipmentId: string,
  labelId: string,
): FulfillmentShipStationLabel {
  const label = parseDeliveryOrderShipStation(order).label;
  if (!label || label.labelId !== labelId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
  }
  if (label.shipmentId !== shipmentId) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
  }
  return label;
}

async function persistVoidedFulfillmentShipStationLabel(args: {
  common: CommerceWriteCommon;
  deliveryId: number;
  dropId: string;
  label: FulfillmentShipStationLabel;
  wallet: string;
}): Promise<FulfillmentShipStationLabel & { status: 'voided' }> {
  const result = await persistFulfillmentShipStationLabel({
    common: args.common,
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    expectedCurrentLabel: args.label,
    fallbackLabel: args.label,
    result: { label: { ...args.label, status: 'voided' } },
    wallet: args.wallet,
  });
  if (result.status !== 'voided') {
    throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
  }
  return { ...result, status: 'voided' };
}

function shipStationLabelVoidFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ShipStationLabelProviderError || error instanceof ProfileReadError) {
    return { code: error.code, message: error.message.slice(0, 500) };
  }
  return { code: 'internal', message: 'Failed to void the ShipStation label' };
}

async function recoverAmbiguousFulfillmentShipStationLabelVoid(args: {
  apiKey: string;
  body: z.infer<typeof shipStationLabelVoidSchema>;
  common: CommerceWriteCommon;
  dropId: string;
  shipmentId: string;
  wallet: string;
}): Promise<VoidFulfillmentShipStationLabelResponse | undefined> {
  const scope = createTimedAbortScope(undefined, {
    timeoutMs: SHIPSTATION_LABEL_VOID_CLEANUP_TIMEOUT_MS,
    timeoutMessage: 'Label void cleanup timed out',
  });
  const common = { ...args.common, signal: scope.signal };
  try {
    try {
      const current = await loadDeliveryOrderDocument(common, args.dropId, args.body.deliveryId);
      const currentLabel = expectedFulfillmentShipStationLabelForVoid(
        current.data,
        args.shipmentId,
        args.body.labelId,
      );
      if (currentLabel.status === 'voided') {
        return {
          deliveryId: args.body.deliveryId,
          shipmentId: args.shipmentId,
          label: { ...currentLabel, status: 'voided' },
        };
      }
      const providerResult = await getShipStationLabelById(args.apiKey, args.body.labelId, {
        fetch: common.providerFetch,
        signal: common.signal,
      });
      if (
        providerResult.label.shipmentId !== args.shipmentId ||
        providerResult.label.status !== 'voided'
      ) return undefined;
      const label = await persistVoidedFulfillmentShipStationLabel({
        common,
        deliveryId: args.body.deliveryId,
        dropId: args.dropId,
        label: currentLabel,
        wallet: args.wallet,
      });
      return { deliveryId: args.body.deliveryId, shipmentId: args.shipmentId, label };
    } catch (error) {
      const failure = shipStationLabelVoidFailure(error);
      console.error(JSON.stringify({
        event: 'fulfillment_shipstation_label_void_reconcile_failed',
        dropId: args.dropId,
        deliveryId: args.body.deliveryId,
        code: failure.code,
      }));
      return undefined;
    }
  } finally {
    scope.dispose();
  }
}

async function voidFulfillmentShipStationLabel(
  body: z.infer<typeof shipStationLabelVoidSchema>,
  wallet: string,
  common: ProfileWriteOperationContext,
  apiKey: string,
): Promise<VoidFulfillmentShipStationLabelResponse> {
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  }
  const initial = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const shipmentId = requireShipStationShipmentId(initial.data);
  const initialLabel = expectedFulfillmentShipStationLabelForVoid(initial.data, shipmentId, body.labelId);
  if (initialLabel.status === 'voided') {
    return {
      deliveryId: body.deliveryId,
      shipmentId,
      label: { ...initialLabel, status: 'voided' },
    };
  }
  if (initialLabel.status === 'processing') {
    throw new ProfileReadError('failed-precondition', 409, 'Wait for this ShipStation label to finish processing before voiding it.');
  }
  if (initialLabel.status !== 'completed') {
    throw new ProfileReadError('failed-precondition', 409, 'Only completed ShipStation labels can be voided.');
  }
  let voidAccepted = false;
  let voidAttempted = false;
  try {
    if (common.signal.aborted) throw common.signal.reason;
    voidAttempted = true;
    await voidShipStationLabel(apiKey, body.labelId, {
      fetch: common.providerFetch,
      signal: common.signal,
    });
    voidAccepted = true;
    const label = await persistVoidedFulfillmentShipStationLabel({
      common,
      deliveryId: body.deliveryId,
      dropId,
      label: initialLabel,
      wallet,
    });
    return { deliveryId: body.deliveryId, shipmentId, label };
  } catch (error) {
    const signalCancelled = isSignalCancellationError(common.signal, error);
    const clientCancellation = clientCancellationReason(error, common);
    const failure = shipStationLabelVoidFailure(error);
    const ambiguous = voidAccepted || (
      voidAttempted && (
        signalCancelled || (
          error instanceof ShipStationLabelProviderError &&
          ['deadline-exceeded', 'unavailable', 'internal'].includes(error.code)
        )
      )
    );
    if (ambiguous) {
      const recovered = await recoverAmbiguousFulfillmentShipStationLabelVoid({
        apiKey,
        body,
        common,
        dropId,
        shipmentId,
        wallet,
      });
      if (clientCancellation !== undefined) throw clientCancellation;
      if (recovered) return recovered;
      throw new ProfileReadError(
        'aborted',
        409,
        'ShipStation did not confirm the label void. Check its status before trying again.',
      );
    }
    if (signalCancelled) throw common.signal.reason;
    if (error instanceof ShipStationLabelProviderError) throw profileErrorForShipStation(error);
    if (error instanceof ProfileReadError) throw error;
    throw new ProfileReadError('internal', 500, failure.message);
  }
}

function shipStationLabelPurchaseFailure(error: unknown): { code: string; message: string } {
  if (
    error instanceof ShipStationLabelProviderError
    || error instanceof ShipStationRatesProviderError
    || error instanceof ProfileReadError
  ) {
    return { code: error.code, message: error.message.slice(0, 500) };
  }
  return { code: 'internal', message: 'Failed to purchase the ShipStation label' };
}

function shipStationDiagnosticId(value: string): string | undefined {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value) ? value : undefined;
}

async function failFulfillmentShipStationLabelPurchase(args: {
  body: z.infer<typeof shipStationLabelPurchaseSchema>;
  common: CommerceWriteCommon;
  dropId: string;
  message: string;
  shipmentId: string;
  wallet: string;
}): Promise<{ label?: FulfillmentShipStationLabel; purchaseUnknown: boolean }> {
  const scope = createTimedAbortScope(undefined, {
    timeoutMs: SHIPSTATION_LABEL_PURCHASE_CLEANUP_TIMEOUT_MS,
    timeoutMessage: 'Label purchase cleanup timed out',
  });
  try {
    return await transitionFulfillmentShipStationLabelPurchase({
      ...args,
      common: { ...args.common, signal: scope.signal },
      nextStatus: 'failed',
    });
  } finally {
    scope.dispose();
  }
}

async function recoverAmbiguousFulfillmentShipStationLabelPurchase(args: {
  apiKey: string;
  body: z.infer<typeof shipStationLabelPurchaseSchema>;
  common: CommerceWriteCommon;
  dropId: string;
  message: string;
  shipmentId: string;
  wallet: string;
}): Promise<PurchaseFulfillmentShipStationLabelResponse | undefined> {
  const scope = createTimedAbortScope(undefined, {
    timeoutMs: SHIPSTATION_LABEL_PURCHASE_CLEANUP_TIMEOUT_MS,
    timeoutMessage: 'Label purchase cleanup timed out',
  });
  const common = { ...args.common, signal: scope.signal };
  try {
    try {
      const current = await loadDeliveryOrderDocument(common, args.dropId, args.body.deliveryId);
      const recovered = await reconcileFulfillmentShipStationLabel({
        apiKey: args.apiKey,
        common,
        deliveryId: args.body.deliveryId,
        dropId: args.dropId,
        expectedPurchaseRequestId: args.body.requestId,
        order: current.data,
        refreshInactiveStoredLabel: false,
        shipmentId: args.shipmentId,
        wallet: args.wallet,
      });
      if (recovered.blocking && isActiveShipStationLabel(recovered.blocking)) {
        return {
          deliveryId: args.body.deliveryId,
          shipmentId: args.shipmentId,
          label: recovered.blocking,
          ...(recovered.downloadUrl ? { labelDownloadUrl: recovered.downloadUrl } : {}),
          alreadyPurchased: false,
        };
      }
    } catch (error) {
      const failure = shipStationLabelPurchaseFailure(error);
      console.error(JSON.stringify({
        event: 'fulfillment_shipstation_label_purchase_reconcile_failed',
        dropId: args.dropId,
        deliveryId: args.body.deliveryId,
        code: failure.code,
      }));
    }
    try {
      const failureState = await transitionFulfillmentShipStationLabelPurchase({
        body: args.body,
        common,
        dropId: args.dropId,
        message: args.message,
        nextStatus: 'unknown',
        shipmentId: args.shipmentId,
        wallet: args.wallet,
      });
      if (failureState.label) {
        return {
          deliveryId: args.body.deliveryId,
          shipmentId: args.shipmentId,
          label: failureState.label,
          alreadyPurchased: true,
        };
      }
    } catch (error) {
      const failure = shipStationLabelPurchaseFailure(error);
      console.error(JSON.stringify({
        event: 'fulfillment_shipstation_label_purchase_cleanup_failed',
        dropId: args.dropId,
        deliveryId: args.body.deliveryId,
        code: failure.code,
      }));
    }
    return undefined;
  } finally {
    scope.dispose();
  }
}

async function purchaseFulfillmentShipStationLabel(
  body: z.infer<typeof shipStationLabelPurchaseSchema>,
  wallet: string,
  common: ProfileWriteOperationContext,
  apiKey: string,
  nowMs: () => number,
): Promise<PurchaseFulfillmentShipStationLabelResponse> {
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  }
  const initial = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const shipmentId = requireShipStationShipmentId(initial.data);
  let claimAcquired = false;
  let purchaseAttempted = false;
  let purchaseAccepted = false;
  try {
    const reconciled = await reconcileFulfillmentShipStationLabel({
      apiKey,
      common,
      deliveryId: body.deliveryId,
      dropId,
      order: initial.data,
      refreshInactiveStoredLabel: false,
      shipmentId,
      wallet,
    });
    const station = parseDeliveryOrderShipStation(initial.data);
    if (reconciled.blocking) {
      const previous = station.labelPurchase.status;
      if (reconciled.blocking.status === 'error' && (previous === 'unknown' || previous === 'purchasing')) {
        throw new ProfileReadError('aborted', 409, 'A label purchase may already be in progress. Check purchase status before retrying.');
      }
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        label: reconciled.blocking,
        ...(reconciled.downloadUrl ? { labelDownloadUrl: reconciled.downloadUrl } : {}),
        alreadyPurchased: isActiveShipStationLabel(reconciled.blocking),
      };
    }
    const claim = await claimFulfillmentShipStationLabelPurchase({ body, common, dropId, shipmentId, wallet });
    if (claim.alreadyPurchased) {
      const result = await getShipStationLabelById(apiKey, claim.label.labelId, {
        fetch: common.providerFetch,
        signal: common.signal,
      });
      const label = await persistFulfillmentShipStationLabel({
        common,
        deliveryId: body.deliveryId,
        dropId,
        expectedCurrentLabel: claim.label,
        fallbackLabel: claim.label,
        result,
        wallet,
      });
      if (!isActiveShipStationLabel(label)) {
        throw new ProfileReadError(
          'failed-precondition',
          409,
          'The existing ShipStation label is no longer active. Refresh rates before purchasing.',
        );
      }
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        label,
        ...(result.downloadUrl ? { labelDownloadUrl: result.downloadUrl } : {}),
        alreadyPurchased: true,
      };
    }
    claimAcquired = true;
    const selectedRate = await getShipStationRateById(apiKey, body.rateId, shipmentId, {
      fetch: common.providerFetch,
      signal: common.signal,
    });
    if (selectedRate.shipmentId !== shipmentId) {
      throw new ProfileReadError('permission-denied', 403, 'The selected rate does not belong to this shipment.');
    }
    if (!shipStationMoneyMatches(body.expectedTotal, selectedRate.totalAmount)) {
      throw new ProfileReadError(
        'failed-precondition',
        409,
        'The selected rate changed. Refresh rates before purchasing.',
      );
    }
    let labelAppearedBeforePurchase: FulfillmentShipStationLabel | undefined;
    const resolution = await adoptOrPurchaseShipStationLabel(
      async () => (await findShipStationLabel(
        apiKey, shipmentId, common, station.voidedLabelIds, reconciled.inactive, reconciled.inactiveProviderCreatedAt,
      )).discovered ?? null,
      async () => {
        const shipment = await getShipStationShipmentById(apiKey, shipmentId, {
          fetch: common.providerFetch, signal: common.signal,
        });
        if (shipment.shipment_status !== 'pending') {
          throw new ProfileReadError('failed-precondition', 409, 'The shipment is no longer pending. Check purchase status before retrying.');
        }
        const current = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
        const currentShipstation = parseDeliveryOrderShipStation(current.data);
        if (currentShipstation.shipmentId !== shipmentId) {
          throw new ProfileReadError(
            'aborted',
            409,
            'The ShipStation shipment changed. Refresh the order and try again.',
          );
        }
        const currentLabel = currentShipstation.label;
        if (currentLabel && isActiveShipStationLabel(currentLabel)) {
          labelAppearedBeforePurchase = currentLabel;
          return getShipStationLabelById(apiKey, currentLabel.labelId, {
            fetch: common.providerFetch,
            signal: common.signal,
          });
        }
        if (currentLabel?.status === 'error' && (
          reconciled.inactive?.status !== 'error' || reconciled.inactive.labelId !== currentLabel.labelId
        )) {
          throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check purchase status before retrying.');
        }
        const currentPurchase = currentShipstation.labelPurchase;
        if (!shouldTransitionShipStationPurchaseState(currentPurchase.raw, body.requestId, false)) {
          throw new ProfileReadError(
            'aborted',
            409,
            'The ShipStation label purchase changed. Check its status again.',
          );
        }
        const today = shipStationOriginDay(nowMs());
        requireShipStationQuote(currentShipstation, body, today);
        requireCurrentShipDate(today, shipment.ship_date);
        requireCurrentShipDate(today, selectedRate.shipDate);
        purchaseAttempted = true;
        const result = await createShipStationLabelFromRate(apiKey, body.rateId, {
          fetch: common.providerFetch,
          signal: common.signal,
        });
        purchaseAccepted = true;
        return result;
      },
    );
    if (resolution.result.label.shipmentId !== shipmentId) {
      throw new ProfileReadError('internal', 500, 'ShipStation returned a label for the wrong shipment');
    }
    const fallbackLabel = resolution.alreadyPurchased
      ? undefined
      : labelAppearedBeforePurchase ?? {
          rateId: body.rateId,
          purchasedBy: wallet,
          carrierId: selectedRate.carrierId,
          carrierCode: selectedRate.carrierCode,
          carrierName: selectedRate.carrierName,
          ...(selectedRate.trackable !== undefined ? { trackable: selectedRate.trackable } : {}),
          serviceCode: selectedRate.serviceCode,
          serviceName: selectedRate.serviceName,
        };
    const label = await persistFulfillmentShipStationLabel({
      common,
      releasePurchaseClaim: purchaseAccepted || resolution.alreadyPurchased,
      ...(resolution.alreadyPurchased ? { expectedCurrentLabel: reconciled.inactive ?? null } : {}),
      deliveryId: body.deliveryId,
      dropId,
      expectedPurchaseRequestId: body.requestId,
      ...(fallbackLabel ? { fallbackLabel } : {}),
      result: resolution.result,
      wallet,
    });
    if (labelAppearedBeforePurchase && !isActiveShipStationLabel(label)) {
      throw new ProfileReadError(
        'failed-precondition',
        409,
        'The existing ShipStation label is no longer active. Refresh rates before purchasing.',
      );
    }
    return {
      deliveryId: body.deliveryId,
      shipmentId,
      label,
      ...(label.labelId === resolution.result.label.labelId && resolution.result.downloadUrl
        ? { labelDownloadUrl: resolution.result.downloadUrl }
        : {}),
      alreadyPurchased: isActiveShipStationLabel(label) && (resolution.alreadyPurchased
        || labelAppearedBeforePurchase !== undefined
        || label.labelId !== resolution.result.label.labelId),
    };
  } catch (error) {
    const failure = shipStationLabelPurchaseFailure(error);
    const diagnostics = error instanceof ShipStationLabelProviderError
      || error instanceof ShipStationRatesProviderError
      || error instanceof ShipStationProfileError
      ? error.diagnostics : undefined;
    console.error(JSON.stringify({
      event: 'fulfillment_shipstation_label_purchase_failed',
      dropId,
      deliveryId: body.deliveryId,
      shipmentId: shipStationDiagnosticId(shipmentId),
      rateId: shipStationDiagnosticId(body.rateId),
      purchaseRequestId: body.requestId,
      purchaseAttempted,
      purchaseAccepted,
      code: failure.code,
      ...(diagnostics ? { provider: diagnostics } : {}),
    }));
    if (!claimAcquired) throw error;
    const signalCancelled = isSignalCancellationError(common.signal, error);
    const clientCancellation = clientCancellationReason(error, common);
    const ambiguous = purchaseAccepted || (
      purchaseAttempted
      && ['deadline-exceeded', 'unavailable', 'internal', 'unknown'].includes(failure.code)
    );
    if (ambiguous) {
      const recovered = await recoverAmbiguousFulfillmentShipStationLabelPurchase({
        apiKey,
        body,
        common,
        dropId,
        message: failure.message,
        shipmentId,
        wallet,
      });
      if (clientCancellation !== undefined) throw clientCancellation;
      if (recovered) return recovered;
      throw new ProfileReadError(
        'aborted',
        409,
        'ShipStation did not confirm the label purchase. Check purchase status or open ShipStation before retrying.',
      );
    }
    let failureState: Awaited<ReturnType<typeof failFulfillmentShipStationLabelPurchase>>;
    try {
      failureState = await failFulfillmentShipStationLabelPurchase({
        body,
        common,
        dropId,
        message: failure.message,
        shipmentId,
        wallet,
      });
    } catch (cleanupError) {
      if (clientCancellation !== undefined) throw clientCancellation;
      if (signalCancelled) throw common.signal.reason;
      throw cleanupError;
    }
    if (clientCancellation !== undefined) throw clientCancellation;
    if (signalCancelled) throw common.signal.reason;
    if (failureState.label) {
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        label: failureState.label,
        alreadyPurchased: true,
      };
    }
    if (error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError) {
      throw profileErrorForShipStation(error);
    }
    if (error instanceof ProfileReadError) throw error;
    throw new ProfileReadError('internal', 500, 'Failed to purchase the ShipStation label');
  }
}

export const shipStationLabelOperations = [
  defineProfileWriteOperation({
    path: fulfillmentRoutes.label.path,
    schema: shipStationLabelSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env }) => getFulfillmentShipStationLabel(
      body, wallet, common,
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
    ),
  }),
  defineProfileWriteOperation({
    path: fulfillmentRoutes.labelPurchase.path,
    schema: shipStationLabelPurchaseSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_PURCHASE_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_PURCHASE_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env, dependencies }) => purchaseFulfillmentShipStationLabel(
      body, wallet, common,
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
      dependencies.nowMs,
    ),
  }),
  defineProfileWriteOperation({
    path: fulfillmentRoutes.labelVoid.path,
    schema: shipStationLabelVoidSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_VOID_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_VOID_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env }) => voidFulfillmentShipStationLabel(
      body, wallet, common,
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
    ),
  }),
];
