import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { checkBeforeCharge, reconcileFulfillmentShipStationLabel, type AcceptedPurchase } from './labelReconciliation.js';
import { fulfillmentRoutes } from '../../../../../shared/api/fulfillment.js';
import {
  FULFILLMENT_ORDER_TRACKING_HEADER, FULFILLMENT_ORDER_TRACKING_VERSIONED,
  isActiveShipStationLabel, isShipStationPurchaseUnresolved,
} from '../../../../../shared/fulfillmentTracking.js';
import {
  canReleasePreparation,
  captureShipStationTracking,
  hasUnidentifiedPurchase,
  isLiveShipStationPurchase,
  rejectLiveShipStationPurchase,
  rejectIrlShipStationOrder,
  requireShipStationShipmentId,
  shipStationConflict,
  shipStationExpectation,
  purchaseRecoveryAction,
  purchaseFailureAction, type PurchasePhase,
} from './state.js';
import {
  commitLabelObservation,
  beginPostageSubmission,
  isFailedPurchaseReplay,
  loadOrderForLabelAction,
  markExpiredPurchaseUnknown,
  persistFulfillmentShipStationLabel,
  purchasedLabelDetails,
  reconcileStoredVoidTracking,
  recordInactiveLabel,
  shipStationQuoteProblem, type ShipStationQuoteEvidence, type ShipStationQuoteSource,
  claimFulfillmentShipStationLabelPurchase,
  transitionFulfillmentShipStationLabelPurchase,
} from './labelStore.js';
import { z } from 'zod';
import {
  adoptOrPurchaseShipStationLabel,
  createShipStationLabelFromRate,
  getShipStationLabelById,
  ShipStationLabelProviderError,
  voidShipStationLabel,
} from '../../../../../shared/shipstationLabels.js';
import {
  getShipStationRateById,
  getShipStationShipmentById,
  shipStationMoneyMatches,
  shipStationRateIdSchema,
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
import { loadDeliveryOrderDocument, readDeliveryOrder } from '../deliveryOrderStore.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import {
  profileErrorForShipStation,
  supportedDropId,
  requireFulfillmentAccess,
  requireShipStationEnabled,
  requireCurrentShipDate,
  shipStationOriginDay,
  ShipStationProfileError,
  ShipStationPurchaseConflict,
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
  confirmLabel: z.object({
    labelId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
    shipmentId: z.string().trim().min(1).max(64),
    orderVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict().optional(),
}).strict();

const shipStationLabelPurchaseSchema = z.object({
  dropId: z.string().min(1).max(64),
  deliveryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  rateId: shipStationRateIdSchema,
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

async function getFulfillmentShipStationLabel(
  body: z.infer<typeof shipStationLabelSchema>,
  wallet: string,
  common: CommerceWriteCommon,
  apiKey: string,
  headers: Headers,
): Promise<GetFulfillmentShipStationLabelResponse> {
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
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
  if (confirmLabel) {
    const { labelId, orderVersion } = confirmLabel;
    if (orderVersion !== initial.version || confirmLabel.shipmentId !== shipmentId ||
      purchase.exactStatus !== 'unknown' || !hasUnidentifiedPurchase(station) || canReleasePreparation(station, common.nowMs) ||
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
  if (isLiveShipStationPurchase(purchase, common.nowMs)) {
    captureShipStationTracking(common, initial);
    const label = station.trackingLabel;
    return { deliveryId, shipmentId, label: label?.shipmentId === shipmentId ? label : undefined, purchaseUnknown: true };
  }
  if (hasUnidentifiedPurchase(station)) {
    let reviewed = initial;
    if (purchase.status === 'purchasing') {
      await markExpiredPurchaseUnknown({ common, dropId, deliveryId, wallet }, initial);
      if (storedLabel) {
        reviewed = await loadDeliveryOrderDocument(common, dropId, deliveryId);
        const current = parseDeliveryOrderShipStation(reviewed.data);
        if (current.shipmentId !== shipmentId || current.labelPurchase.status !== 'unknown' || !hasUnidentifiedPurchase(current)) {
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
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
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
        approved: voidAccepted,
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
  attemptId: string;
  body: z.infer<typeof shipStationLabelPurchaseSchema>;
  common: CommerceWriteCommon;
  evidence: ShipStationQuoteEvidence;
  nowMs: () => number;
  dropId: string;
  message: string;
  shipmentId: string;
  wallet: string;
}) {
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
  attemptId: string;
  body: z.infer<typeof shipStationLabelPurchaseSchema>;
  common: CommerceWriteCommon;
  dropId: string;
  message: string;
  shipmentId: string;
  wallet: string;
  accepted?: AcceptedPurchase;
}): Promise<PurchaseFulfillmentShipStationLabelResponse | undefined> {
  const scope = createTimedAbortScope(undefined, {
    timeoutMs: SHIPSTATION_LABEL_PURCHASE_CLEANUP_TIMEOUT_MS,
    timeoutMessage: 'Label purchase cleanup timed out',
  });
  const common = { ...args.common, signal: scope.signal };
  try {
    if (args.accepted?.label.status === 'voided') {
      const { expected, label } = args.accepted;
      try {
        await recordInactiveLabel({ ...args, common, deliveryId: args.body.deliveryId }, expected, label, args.body);
      } catch (error) {
        console.error(JSON.stringify({
          event: 'fulfillment_shipstation_label_purchase_cleanup_failed',
          dropId: args.dropId, deliveryId: args.body.deliveryId, code: shipStationLabelPurchaseFailure(error).code,
        }));
      }
      return;
    }
    if (args.accepted) {
      try {
        const current = await loadDeliveryOrderDocument(common, args.dropId, args.body.deliveryId);
        const recovered = await reconcileFulfillmentShipStationLabel({
          apiKey: args.apiKey,
          common,
          deliveryId: args.body.deliveryId,
          dropId: args.dropId,
          order: current.data,
          purpose: 'recovery',
          accepted: args.accepted,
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
    }
    try {
      const remember = (signal: AbortSignal) => transitionFulfillmentShipStationLabelPurchase({
        attemptId: args.attemptId,
        body: args.body,
        common: { ...common, signal },
        acceptedLabel: args.accepted?.label,
        dropId: args.dropId,
        message: args.message,
        nextStatus: 'unknown',
        shipmentId: args.shipmentId,
        wallet: args.wallet,
      });
      const failureState = args.accepted
        ? await commitLabelObservation(args.accepted.label, remember)
        : await remember(scope.signal);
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
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured').withPurchaseAction('check-status');
  }
  const initial = await loadOrderForLabelAction(common, dropId, body.deliveryId);
  const shipmentId = requireShipStationShipmentId(initial.data);
  const station = parseDeliveryOrderShipStation(initial.data);
  rejectLiveShipStationPurchase(station, common.nowMs);
  const attemptId = crypto.randomUUID();
  const purchase: { phase: PurchasePhase; accepted?: AcceptedPurchase } = { phase: 'checking' };
  const evidence: ShipStationQuoteEvidence = {};
  try {
    const reconciled = await reconcileFulfillmentShipStationLabel({
      apiKey,
      common,
      deliveryId: body.deliveryId,
      dropId,
      order: initial.data,
      purpose: 'purchase',
      shipmentId,
      wallet,
    });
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
    evidence.shipmentShipDate = reconciled.shipmentShipDate;
    let expected = await claimFulfillmentShipStationLabelPurchase({
      attemptId, body, common, dropId, expected: reconciled.expected, wallet,
      onWriteAttempt: () => { purchase.phase = 'claimed'; },
    });
    const selectedRate = await getShipStationRateById(apiKey, body.rateId, shipmentId, {
      fetch: common.providerFetch,
      signal: common.signal,
      onRateObserved: rate => { evidence.rate = rate; },
    });
    if (selectedRate.shipmentId !== shipmentId) {
      throw new ProfileReadError('permission-denied', 403, 'The selected rate does not belong to this shipment.');
    }
    if (!shipStationMoneyMatches(body.expectedTotal, selectedRate.totalAmount)) {
      throw new ShipStationPurchaseConflict('invalid-rate', 'The selected rate changed. Refresh rates before purchasing.');
    }
    const resolution = await adoptOrPurchaseShipStationLabel(
      () => checkBeforeCharge({
        apiKey, common, deliveryId: body.deliveryId, dropId, shipmentId, wallet,
        onInvalidRate: () => { evidence.invalidRate = true; },
      }, reconciled, expected),
      async () => {
        const shipment = await getShipStationShipmentById(apiKey, shipmentId, {
          fetch: common.providerFetch, signal: common.signal,
        });
        evidence.shipmentShipDate = shipment.ship_date ?? evidence.shipmentShipDate;
        if (shipment.shipment_status !== 'pending') {
          throw new ShipStationPurchaseConflict('invalid-status', 'The shipment is no longer pending. Check purchase status before retrying.');
        }
        const submission = await beginPostageSubmission({ common, body, dropId, expected, nowMs, evidence });
        common.signal.throwIfAborted();
        requireCurrentShipDate(shipStationOriginDay(nowMs()), submission.originDay);
        expected = submission.expected;
        purchase.phase = 'submitted';
        const result = await createShipStationLabelFromRate(apiKey, body.rateId, {
          fetch: common.providerFetch,
          signal: common.signal,
        });
        purchase.phase = 'accepted';
        return result;
      },
    );
    if (resolution.result.label.shipmentId !== shipmentId) {
      throw new ProfileReadError('internal', 500, 'ShipStation returned a label for the wrong shipment');
    }
    const write = { common, expected, deliveryId: body.deliveryId, dropId, wallet };
    let label: FulfillmentShipStationLabel;
    if (resolution.alreadyPurchased) {
      label = await persistFulfillmentShipStationLabel({ ...write, operation: 'before-charge', result: resolution.result });
    } else {
      if (resolution.result.label.status === 'voided') {
        purchase.accepted = { expected, label: resolution.result.label };
        throw new ProfileReadError('aborted', 409, 'ShipStation returned a voided label for this purchase.');
      }
      const purchased = purchasedLabelDetails(resolution.result.label, selectedRate, wallet);
      if (isActiveShipStationLabel(purchased)) purchase.accepted = { expected, label: purchased };
      label = await persistFulfillmentShipStationLabel({ ...write, operation: 'purchase', result: { label: purchased } });
    }
    return {
      deliveryId: body.deliveryId,
      shipmentId,
      label,
      ...(resolution.result.downloadUrl ? { labelDownloadUrl: resolution.result.downloadUrl } : {}),
      alreadyPurchased: resolution.alreadyPurchased && isActiveShipStationLabel(label),
    };
  } catch (error) {
    const failure = shipStationLabelPurchaseFailure(error);
    const providerError = error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError
      ? profileErrorForShipStation(error) : error instanceof ShipStationProfileError ? error : undefined;
    if (providerError?.invalidRate || (error instanceof ShipStationPurchaseConflict && error.reason === 'invalid-rate')) {
      evidence.invalidRate = true;
    }
    const diagnostics = providerError?.diagnostics;
    console.error(JSON.stringify({
      event: 'fulfillment_shipstation_label_purchase_failed',
      dropId,
      deliveryId: body.deliveryId,
      shipmentId: shipStationDiagnosticId(shipmentId),
      rateId: shipStationDiagnosticId(body.rateId),
      purchaseRequestId: body.requestId,
      purchaseAttempted: purchase.phase === 'submitted' || purchase.phase === 'accepted',
      purchaseAccepted: purchase.phase === 'accepted',
      code: failure.code,
      ...(diagnostics ? { provider: diagnostics } : {}),
    }));
    const recovery = providerError && purchaseRecoveryAction(providerError);
    const failureForQuote = (quote: ShipStationQuoteSource) => {
      if (!providerError || recovery !== 'review') return providerError ?? error;
      const problem = shipStationQuoteProblem(quote, body, shipStationOriginDay(nowMs()), evidence);
      if (problem) return providerError.withPurchaseAction('refresh-rates', problem);
      return isFailedPurchaseReplay(quote, body.requestId) ? providerError.withPurchaseAction('check-status') : providerError;
    };
    const action = purchaseFailureAction(purchase.phase, diagnostics?.status);
    if (action === 'none') {
      if (!providerError || !recovery || recovery === 'check-status') throw providerError ?? error;
      const current = await readDeliveryOrder(common, initial.key);
      const latest = current && parseDeliveryOrderShipStation(current.data);
      if (!latest || isActiveShipStationLabel(latest.label) || isShipStationPurchaseUnresolved(latest.labelPurchase.status) ||
        shipStationConflict(latest, shipStationExpectation(initial.data, shipmentId))) {
        throw new ShipStationProfileError('aborted', 409,
          'The label purchase could not be verified. Check purchase status before retrying.', undefined, diagnostics);
      }
      throw failureForQuote(latest);
    }
    const signalCancelled = isSignalCancellationError(common.signal, error);
    const clientCancellation = clientCancellationReason(error, common);
    if (action === 'reconcile') {
      const recovered = await recoverAmbiguousFulfillmentShipStationLabelPurchase({
        apiKey,
        attemptId,
        body,
        common,
        accepted: purchase.accepted,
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
        attemptId,
        body,
        common,
        evidence,
        nowMs,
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
    if (failureState.purchaseUnknown) {
      throw new ProfileReadError('aborted', 409, 'The label purchase changed. Check purchase status before retrying.');
    }
    if (providerError) throw failureForQuote(failureState.quote);
    if (error instanceof ProfileReadError) throw error;
    throw new ProfileReadError('internal', 500, 'Failed to purchase the ShipStation label');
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
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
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
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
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
      typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '',
    ),
  }),
];
