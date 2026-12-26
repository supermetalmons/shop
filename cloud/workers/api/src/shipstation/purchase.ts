import type {
  FulfillmentShipStationLabel, FulfillmentShipStationRate, PurchaseFulfillmentShipStationLabelRequest as PurchaseRequest,
  PurchaseFulfillmentShipStationLabelResponse as PurchaseResponse,
} from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import { createShipStationLabelFromRate, ShipStationLabelProviderError } from '../../../../../shared/shipstationLabels.js';
import {
  getShipStationRateById, getShipStationShipmentById, shipStationMoneyMatches, ShipStationRatesProviderError,
} from '../../../../../shared/shipstationRates.js';
import { createTimedAbortScope, isSignalCancellationError } from '../boundedRequest.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument, readDeliveryOrder, type DeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { ProfileWriteOperationContext } from '../profileWriteOperation.js';
import {
  clientCancellationReason, profileErrorForShipStation, requireCurrentShipDate, requireShipStationDrop,
  shipStationOriginDay, ShipStationProfileError, ShipStationPurchaseConflict,
} from './common.js';
import { checkBeforeCharge, reconcileFulfillmentShipStationLabel } from './labelReconciliation.js';
import { commitLabelObservation, persistFulfillmentShipStationLabel, purchasedLabelDetails, recordInactiveLabel } from './labelStore.js';
import { PostageAttempt, purchaseRecoveryAction, rejectLiveShipStationPurchase, type AcceptedPurchase } from './purchaseState.js';
import {
  beginPostageSubmission, claimFulfillmentShipStationLabelPurchase, isFailedPurchaseReplay, loadOrderForLabelAction,
  matchesReviewedError, recordPurchaseFailure, shipStationQuoteProblem, type ShipStationQuoteEvidence, type ShipStationQuoteSource,
} from './purchaseStore.js';
import { requireShipStationShipmentId, shipStationConflict, shipStationExpectation, type ClaimedShipment } from './state.js';

type Purchase = {
  body: PurchaseRequest;
  common: ProfileWriteOperationContext;
  dropId: string;
  shipmentId: string;
  wallet: string;
  apiKey: string;
  nowMs: () => number;
  initial: DeliveryOrderDocument;
  attempt: PostageAttempt;
  evidence: ShipStationQuoteEvidence;
};

function labelOrder({ body, common, dropId, shipmentId, wallet }: Purchase) {
  return { common, deliveryId: body.deliveryId, dropId, shipmentId, wallet };
}

function response(
  { body, shipmentId }: Purchase, label: FulfillmentShipStationLabel, alreadyPurchased: boolean, downloadUrl?: string,
): PurchaseResponse {
  return {
    deliveryId: body.deliveryId, shipmentId, label, alreadyPurchased,
    ...(downloadUrl ? { labelDownloadUrl: downloadUrl } : {}),
  };
}

export async function purchaseFulfillmentShipStationLabel(
  body: PurchaseRequest, wallet: string, common: ProfileWriteOperationContext, apiKey: string, nowMs: () => number,
): Promise<PurchaseResponse> {
  const dropId = requireShipStationDrop(body.dropId, wallet);
  if (!apiKey) {
    throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured').withPurchaseAction('check-status');
  }
  const initial = await loadOrderForLabelAction(common, dropId, body.deliveryId);
  const shipmentId = requireShipStationShipmentId(initial.data);
  rejectLiveShipStationPurchase(parseDeliveryOrderShipStation(initial.data), common.nowMs);
  const attempt = new PostageAttempt(crypto.randomUUID(), body.requestId);
  const purchase: Purchase = { body, common, dropId, shipmentId, wallet, apiKey, nowMs, initial, attempt, evidence: {} };
  try {
    return await preparePurchase(purchase);
  } catch (error) {
    return recoverPurchase(purchase, error);
  }
}

async function preparePurchase(purchase: Purchase): Promise<PurchaseResponse> {
  const { initial, attempt, evidence, body, apiKey, common, shipmentId } = purchase;
  const order = labelOrder(purchase);
  const review = await reconcileFulfillmentShipStationLabel({
    ...order, apiKey, order: initial.data, purpose: 'purchase',
  });
  if (review.blocking) {
    const previous = parseDeliveryOrderShipStation(initial.data).labelPurchase;
    if (review.blocking.status === 'error' && isShipStationPurchaseUnresolved(previous.status)) {
      throw new ProfileReadError('aborted', 409, 'A label purchase may already be in progress. Check purchase status before retrying.');
    }
    return response(purchase, review.blocking, isActiveShipStationLabel(review.blocking), review.downloadUrl);
  }

  evidence.shipmentShipDate = review.shipmentShipDate;
  const expected = await claimFulfillmentShipStationLabelPurchase({
    ...order, body, attemptId: attempt.attemptId, expected: review.expected, onWriteAttempt: () => attempt.claim(),
  });
  const rate = await getShipStationRateById(apiKey, body.rateId, shipmentId, {
    fetch: common.providerFetch, signal: common.signal, onRateObserved: observed => { evidence.rate = observed; },
  });
  if (rate.shipmentId !== shipmentId) {
    throw new ProfileReadError('permission-denied', 403, 'The selected rate does not belong to this shipment.');
  }
  if (!shipStationMoneyMatches(body.expectedTotal, rate.totalAmount)) {
    throw new ShipStationPurchaseConflict('invalid-rate', 'The selected rate changed. Refresh rates before purchasing.');
  }

  const existing = await checkBeforeCharge({
    ...order, apiKey, onInvalidRate: () => { evidence.invalidRate = true; },
  }, review, expected);
  if (existing) {
    const label = await persistFulfillmentShipStationLabel({ ...order, expected, operation: 'before-charge', result: existing });
    return response(purchase, label, isActiveShipStationLabel(label), existing.downloadUrl);
  }

  return submitPostage(purchase, expected, rate);
}

async function submitPostage(
  purchase: Purchase, claim: ClaimedShipment<'preparing'>, rate: FulfillmentShipStationRate,
): Promise<PurchaseResponse> {
  const { apiKey, body, common, dropId, shipmentId, wallet, evidence, attempt, nowMs } = purchase;
  const options = { fetch: common.providerFetch, signal: common.signal };
  const shipment = await getShipStationShipmentById(apiKey, shipmentId, options);
  evidence.shipmentShipDate = shipment.ship_date ?? evidence.shipmentShipDate;
  if (shipment.shipment_status !== 'pending') {
    throw new ShipStationPurchaseConflict('invalid-status', 'The shipment is no longer pending. Check purchase status before retrying.');
  }

  const { expected, originDay } = await beginPostageSubmission({ common, body, dropId, expected: claim, nowMs, evidence });
  common.signal.throwIfAborted();
  requireCurrentShipDate(shipStationOriginDay(nowMs()), originDay);
  attempt.dispatch(expected);
  const result = await createShipStationLabelFromRate(apiKey, body.rateId, options);
  const paid = result.label.status === 'voided' ? result.label : purchasedLabelDetails(result.label, rate, wallet);
  attempt.accept(paid);
  if (paid.status === 'voided') {
    throw new ProfileReadError('aborted', 409, 'ShipStation returned a voided label for this purchase.');
  }
  const label = await persistFulfillmentShipStationLabel({
    ...labelOrder(purchase), expected, operation: 'purchase', result: { label: paid },
  });
  return response(purchase, label, false, result.downloadUrl);
}

function failureDetails(error: unknown) {
  if (error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError || error instanceof ProfileReadError) {
    return { code: error.code, message: error.message.slice(0, 500) };
  }
  return { code: 'internal', message: 'Failed to purchase the ShipStation label' };
}

function diagnosticId(value: string): string | undefined {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value) ? value : undefined;
}

function failureForQuote(purchase: Purchase, error: ShipStationProfileError, quote: ShipStationQuoteSource) {
  if (purchaseRecoveryAction(error) !== 'review') return error;
  const problem = shipStationQuoteProblem(quote, purchase.body, shipStationOriginDay(purchase.nowMs()), purchase.evidence);
  if (problem) return error.withPurchaseAction('refresh-rates', problem);
  return isFailedPurchaseReplay(quote, purchase.body.requestId) ? error.withPurchaseAction('check-status') : error;
}

async function unclaimedFailure(purchase: Purchase, error: ShipStationProfileError): Promise<never> {
  const action = purchaseRecoveryAction(error);
  if (!action || action === 'check-status') throw error;
  const { common, initial, shipmentId } = purchase;
  const current = await readDeliveryOrder(common, initial.key);
  const latest = current && parseDeliveryOrderShipStation(current.data);
  if (!latest || !matchesReviewedError(latest, purchase.body) || isActiveShipStationLabel(latest.label) ||
    isShipStationPurchaseUnresolved(latest.labelPurchase.status) ||
    shipStationConflict(latest, shipStationExpectation(initial.data, shipmentId))) {
    throw new ShipStationProfileError('aborted', 409,
      'The label purchase could not be verified. Check purchase status before retrying.', undefined, error.diagnostics);
  }
  throw failureForQuote(purchase, error, latest);
}

async function recoverPurchase(purchase: Purchase, error: unknown): Promise<PurchaseResponse> {
  const { attempt, body, common, dropId, evidence, shipmentId, nowMs } = purchase;
  const failure = failureDetails(error);
  const providerError = error instanceof ShipStationLabelProviderError || error instanceof ShipStationRatesProviderError
    ? profileErrorForShipStation(error) : error instanceof ShipStationProfileError ? error : undefined;
  if (providerError?.invalidRate || (error instanceof ShipStationPurchaseConflict && error.reason === 'invalid-rate')) {
    evidence.invalidRate = true;
  }
  const diagnostics = providerError?.diagnostics;
  console.error(JSON.stringify({
    event: 'fulfillment_shipstation_label_purchase_failed', dropId, deliveryId: body.deliveryId,
    shipmentId: diagnosticId(shipmentId), rateId: diagnosticId(body.rateId), purchaseRequestId: body.requestId,
    ...attempt.diagnostics, code: failure.code, ...(diagnostics ? { provider: diagnostics } : {}),
  }));

  const plan = attempt.failure(diagnostics?.status);
  if (plan.kind === 'unclaimed') {
    if (!providerError) throw error;
    return unclaimedFailure(purchase, providerError);
  }
  const clientCancellation = clientCancellationReason(error, common);
  const scope = createTimedAbortScope(undefined, { timeoutMs: 5_000, timeoutMessage: 'Label purchase cleanup timed out' });
  const cleanup = { ...purchase, common: { ...common, signal: scope.signal } };
  try {
    if (plan.kind === 'reconcile') {
      const recovered = await reconcileCharge(cleanup, failure.message, plan.accepted);
      if (clientCancellation !== undefined) throw clientCancellation;
      if (recovered) return recovered;
      throw new ProfileReadError('aborted', 409,
        'ShipStation did not confirm the label purchase. Check purchase status or open ShipStation before retrying.');
    }

    const cancelled = isSignalCancellationError(common.signal, error);
    let result;
    try {
      result = await recordPurchaseFailure({
        ...labelOrder(cleanup), attemptId: attempt.attemptId, body, message: failure.message, nextStatus: 'failed', evidence, nowMs,
      });
    } finally {
      if (clientCancellation !== undefined) throw clientCancellation;
      if (cancelled) throw common.signal.reason;
    }
    if (result.kind === 'purchased') return response(purchase, result.label, true);
    if (result.kind === 'unknown') {
      throw new ProfileReadError('aborted', 409, 'The label purchase changed. Check purchase status before retrying.');
    }
    if (providerError) throw failureForQuote(purchase, providerError, result.quote);
    if (error instanceof ProfileReadError) throw error;
    throw new ProfileReadError('internal', 500, failure.message);
  } finally {
    scope.dispose();
  }
}

async function reconcileCharge(
  purchase: Purchase, message: string, accepted?: AcceptedPurchase,
): Promise<PurchaseResponse | undefined> {
  const { common, apiKey, attempt, body } = purchase;
  const order = labelOrder(purchase);
  const logFailure = (event: string, error: unknown) => console.error(JSON.stringify({
    event, dropId: order.dropId, deliveryId: order.deliveryId, code: failureDetails(error).code,
  }));

  try {
    if (accepted?.label.status === 'voided') {
      await recordInactiveLabel(order, accepted.expected, accepted.label, body);
      return;
    }
    if (accepted) {
      try {
        const current = await loadDeliveryOrderDocument(common, order.dropId, order.deliveryId);
        const verified = await reconcileFulfillmentShipStationLabel({
          ...order, apiKey, order: current.data, purpose: 'recovery', accepted,
        });
        if (verified.blocking && isActiveShipStationLabel(verified.blocking)) {
          return response(purchase, verified.blocking, false, verified.downloadUrl);
        }
      } catch (error) {
        logFailure('fulfillment_shipstation_label_purchase_reconcile_failed', error);
      }
    }
    const remember = (signal: AbortSignal) => recordPurchaseFailure({
      ...order, common: { ...common, signal }, attemptId: attempt.attemptId, body, message,
      nextStatus: 'unknown', acceptedLabel: accepted?.label,
    });
    const result = accepted ? await commitLabelObservation(accepted.label, remember) : await remember(common.signal);
    if (result.kind === 'purchased') return response(purchase, result.label, true);
  } catch (error) {
    logFailure('fulfillment_shipstation_label_purchase_cleanup_failed', error);
  }
}
