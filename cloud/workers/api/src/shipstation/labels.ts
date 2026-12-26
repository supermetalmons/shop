import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { reconcileFulfillmentShipStationLabel } from './labelReconciliation.js';
import { purchaseFulfillmentShipStationLabel } from './purchase.js';
import { fulfillmentRoutes } from '../../../../../shared/api/fulfillment.js';
import {
  FULFILLMENT_ORDER_TRACKING_HEADER, FULFILLMENT_ORDER_TRACKING_VERSIONED,
  isActiveShipStationLabel, isShipStationPurchaseUnresolved,
} from '../../../../../shared/fulfillmentTracking.js';
import {
  captureShipStationTracking, rejectIrlShipStationOrder, requireShipStationShipmentId, shipStationExpectation,
} from './state.js';
import { purchaseState, rejectLiveShipStationPurchase } from './purchaseState.js';
import { loadOrderForLabelAction, markExpiredPurchaseUnknown } from './purchaseStore.js';
import { persistFulfillmentShipStationLabel, reconcileStoredVoidTracking, recordInactiveLabel } from './labelStore.js';
import { z } from 'zod';
import {
  getShipStationLabelById,
  ShipStationLabelProviderError,
  voidShipStationLabel,
} from '../../../../../shared/shipstationLabels.js';
import { shipStationRateIdSchema } from '../../../../../shared/shipstationRates.js';
import type {
  FulfillmentShipStationLabel,
  GetFulfillmentShipStationLabelResponse,
  VoidFulfillmentShipStationLabelResponse,
} from '../../../../../shared/contracts.js';
import { createTimedAbortScope, isSignalCancellationError } from '../boundedRequest.js';
import { ProfileReadError } from '../dataAccess.js';
import { loadDeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import {
  profileErrorForShipStation,
  requireShipStationDrop,
  shipStationApiKey,
  shipStationOrderSchema,
  ShipStationProfileError,
  clientCancellationReason,
} from './common.js';
import {
  type ProfileWriteOperationContext,
  defineProfileWriteOperation,
} from '../profileWriteOperation.js';

const SHIPSTATION_LABEL_OPERATION_TIMEOUT_MS = 45_000;
const SHIPSTATION_LABEL_PURCHASE_OPERATION_TIMEOUT_MS = 55_000;
const SHIPSTATION_LABEL_VOID_OPERATION_TIMEOUT_MS = 45_000;
const SHIPSTATION_LABEL_VOID_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_SHIPSTATION_LABEL_REQUEST_BYTES = 2048;
const MAX_SHIPSTATION_LABEL_PURCHASE_REQUEST_BYTES = 4096;
const MAX_SHIPSTATION_LABEL_VOID_REQUEST_BYTES = 2048;
const shipStationLabelSchema = shipStationOrderSchema.extend({
  confirmLabel: z.object({
    labelId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
    shipmentId: z.string().trim().min(1).max(64),
    orderVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict().optional(),
}).strict();

const shipStationLabelPurchaseSchema = shipStationOrderSchema.extend({
  rateId: shipStationRateIdSchema,
  expectedTotal: z.object({
    currency: z.string().trim().toLowerCase().regex(/^[a-z]{3}$/),
    amount: z.number().finite().nonnegative(),
  }).strict(),
  requestId: z.string().uuid(),
  reviewedError: z.strictObject({
    shipmentId: z.string().trim().min(1),
    labelId: z.string().trim().min(1),
    trackingNumber: z.string().trim().min(1).optional(),
  }).optional(),
}).strict();

const shipStationLabelVoidSchema = shipStationOrderSchema.extend({
  labelId: z.string().trim().min(1).max(64),
}).strict();

async function getFulfillmentShipStationLabel(
  body: z.infer<typeof shipStationLabelSchema>,
  wallet: string,
  common: CommerceWriteCommon,
  apiKey: string,
  headers: Headers,
): Promise<GetFulfillmentShipStationLabelResponse> {
  const dropId = requireShipStationDrop(body.dropId, wallet);
  if (body.confirmLabel && headers.get(FULFILLMENT_ORDER_TRACKING_HEADER) !== FULFILLMENT_ORDER_TRACKING_VERSIONED) {
    throw new ProfileReadError('invalid-argument', 400, 'Label confirmation requires versioned order tracking. Refresh the page and try again.');
  }
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  }
  const initial = body.confirmLabel
    ? await loadDeliveryOrderDocument(common, dropId, body.deliveryId)
    : await loadOrderForLabelAction(common, dropId, body.deliveryId);
  const order = initial.data;
  rejectIrlShipStationOrder(order);
  const shipmentId = requireShipStationShipmentId(order);
  const station = parseDeliveryOrderShipStation(order);
  const { labelPurchase: purchase, label: storedLabel } = station;
  const { deliveryId, confirmLabel } = body;
  const state = purchaseState(station, common.nowMs);
  if (confirmLabel) {
    const { labelId, orderVersion } = confirmLabel;
    if (orderVersion !== initial.version || confirmLabel.shipmentId !== shipmentId ||
      purchase.exactStatus !== 'unknown' || state !== 'unidentified' ||
      station.voidedLabelIds.includes(labelId) || (storedLabel?.labelId === labelId && storedLabel.status === 'voided')) {
      throw new ProfileReadError('aborted', 409, 'This label cannot be confirmed. Check purchase status again.');
    }
    const expected = shipStationExpectation(order, shipmentId);
    try {
      const result = await getShipStationLabelById(apiKey, labelId, { fetch: common.providerFetch, signal: common.signal });
      if (result.label.shipmentId !== shipmentId) {
        throw new ProfileReadError('aborted', 409, 'This label belongs to a different shipment.');
      }
      if (result.label.status === 'voided') {
        await recordInactiveLabel({ common, deliveryId, dropId, wallet }, expected, result.label);
        throw new ProfileReadError('aborted', 409, 'This label was voided. Check purchase status again.');
      }
      if (!isActiveShipStationLabel(result.label)) {
        throw new ProfileReadError('aborted', 409, 'ShipStation did not confirm an active label for this shipment.');
      }
      const label = await persistFulfillmentShipStationLabel({
        common, deliveryId, dropId, expected, wallet, operation: 'confirmation', orderVersion,
        result: { ...result, source: 'lookup' },
      });
      return { deliveryId, shipmentId, label, ...(result.downloadUrl ? { labelDownloadUrl: result.downloadUrl } : {}) };
    } catch (error) {
      if (error instanceof ShipStationLabelProviderError) throw profileErrorForShipStation(error);
      throw error;
    }
  }
  if (state === 'live') {
    captureShipStationTracking(common, initial);
    const label = station.trackingLabel;
    return { deliveryId, shipmentId, label: label?.shipmentId === shipmentId ? label : undefined, purchaseUnknown: true };
  }
  if (state === 'expired' || state === 'unidentified') {
    let reviewed = initial;
    if (state === 'expired') {
      await markExpiredPurchaseUnknown({ common, dropId, deliveryId, wallet }, initial);
      if (storedLabel) {
        reviewed = await loadDeliveryOrderDocument(common, dropId, deliveryId);
        const current = parseDeliveryOrderShipStation(reviewed.data);
        if (current.shipmentId !== shipmentId || purchaseState(current, common.nowMs) !== 'unidentified') {
          throw new ProfileReadError('aborted', 409, 'The order changed. Check purchase status again.');
        }
      }
    } else if (!storedLabel) {
      captureShipStationTracking(common, initial);
    }
    const previous = storedLabel && await reconcileFulfillmentShipStationLabel({
      apiKey, common, deliveryId, dropId, order: reviewed.data, purpose: 'lookup', shipmentId, wallet,
    });
    const label = previous?.inactive;
    return {
      deliveryId, shipmentId, purchaseUnknown: true, canConfirmLabel: true,
      ...(label?.shipmentId === shipmentId && !isActiveShipStationLabel(label) ? { label } : {}),
    };
  }
  const reconciled = await reconcileFulfillmentShipStationLabel({
    apiKey,
    common,
    deliveryId: body.deliveryId,
    dropId,
    order,
    purpose: 'lookup',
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
  const purchaseUnknown = isShipStationPurchaseUnresolved(purchase.status);
  const label = reconciled.blocking ?? reconciled.inactive;
  return {
    deliveryId: body.deliveryId,
    shipmentId,
    ...(label ? { label } : {}),
    ...(!purchaseUnknown && reconciled.inactive?.status === 'error'
      ? { canRetryLabel: true } : {}),
    ...(purchaseUnknown ? { purchaseUnknown: true } : {}),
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

function shipStationLabelVoidFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ShipStationLabelProviderError || error instanceof ProfileReadError) {
    return { code: error.code, message: error.message.slice(0, 500) };
  }
  return { code: 'internal', message: 'Failed to void the ShipStation label' };
}

async function recoverAmbiguousFulfillmentShipStationLabelVoid(args: {
  approved: boolean;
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
        captureShipStationTracking(common, current);
        await reconcileStoredVoidTracking(
          { common, deliveryId: args.body.deliveryId, dropId: args.dropId },
          shipStationExpectation(current.data, args.shipmentId), current.data, currentLabel,
        );
        return {
          deliveryId: args.body.deliveryId,
          shipmentId: args.shipmentId,
          label: { ...currentLabel, status: 'voided' },
        };
      }
      if (args.approved) return undefined;
      const providerResult = await getShipStationLabelById(args.apiKey, args.body.labelId, {
        fetch: common.providerFetch,
        signal: common.signal,
      });
      if (
        providerResult.label.shipmentId !== args.shipmentId ||
        providerResult.label.status !== 'voided'
      ) return undefined;
      const { label } = await recordInactiveLabel(
        { common, deliveryId: args.body.deliveryId, dropId: args.dropId, wallet: args.wallet },
        shipStationExpectation(current.data, args.shipmentId),
        providerResult.label,
      );
      if (!label) return undefined;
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
  const dropId = requireShipStationDrop(body.dropId, wallet);
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  }
  const initial = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const shipmentId = requireShipStationShipmentId(initial.data);
  rejectLiveShipStationPurchase(parseDeliveryOrderShipStation(initial.data), common.nowMs);
  const initialLabel = expectedFulfillmentShipStationLabelForVoid(initial.data, shipmentId, body.labelId);
  if (initialLabel.status === 'voided') {
    captureShipStationTracking(common, initial);
    await reconcileStoredVoidTracking(
      { common, deliveryId: body.deliveryId, dropId },
      shipStationExpectation(initial.data, shipmentId), initial.data, initialLabel,
    );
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
  let phase: 'checking' | 'submitted' | 'accepted' = 'checking';
  try {
    if (common.signal.aborted) throw common.signal.reason;
    phase = 'submitted';
    await voidShipStationLabel(apiKey, body.labelId, {
      fetch: common.providerFetch,
      signal: common.signal,
    });
    phase = 'accepted';
    const { label } = await recordInactiveLabel(
      { common, deliveryId: body.deliveryId, dropId, wallet },
      shipStationExpectation(initial.data, shipmentId),
      {
        labelId: initialLabel.labelId, shipmentId, status: 'voided',
        purchasedAt: parseDeliveryOrderShipStation(initial.data).labelProviderCreatedAt,
      },
    );
    if (!label) throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
    return { deliveryId: body.deliveryId, shipmentId, label };
  } catch (error) {
    const signalCancelled = isSignalCancellationError(common.signal, error);
    const clientCancellation = clientCancellationReason(error, common);
    const failure = shipStationLabelVoidFailure(error);
    const ambiguous = phase === 'accepted' || (
      phase === 'submitted' && (
        signalCancelled || (
          error instanceof ShipStationLabelProviderError &&
          ['deadline-exceeded', 'unavailable', 'internal'].includes(error.code)
        )
      )
    );
    if (ambiguous) {
      const recovered = await recoverAmbiguousFulfillmentShipStationLabelVoid({
        approved: phase === 'accepted',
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

export const shipStationLabelOperations = [
  defineProfileWriteOperation({
    route: fulfillmentRoutes.label,
    schema: shipStationLabelSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env, headers }) => getFulfillmentShipStationLabel(
      body, wallet, common,
      shipStationApiKey(env),
      headers,
    ),
  }),
  defineProfileWriteOperation({
    route: fulfillmentRoutes.labelPurchase,
    schema: shipStationLabelPurchaseSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_PURCHASE_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_PURCHASE_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env, dependencies }) => purchaseFulfillmentShipStationLabel(
      body, wallet, common,
      shipStationApiKey(env),
      dependencies.nowMs,
    ),
  }),
  defineProfileWriteOperation({
    route: fulfillmentRoutes.labelVoid,
    schema: shipStationLabelVoidSchema,
    maxBytes: MAX_SHIPSTATION_LABEL_VOID_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_LABEL_VOID_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env }) => voidFulfillmentShipStationLabel(
      body, wallet, common,
      shipStationApiKey(env),
    ),
  }),
];
