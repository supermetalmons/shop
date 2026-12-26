import type { FulfillmentShipStationLabel, FulfillmentShipStationRate, PurchaseFulfillmentShipStationLabelRequest } from '../../../../../shared/contracts.js';
import type { CommerceDocumentData } from '../commerceRepository.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryFulfillmentState } from '../deliveryOrderReadModel.js';
import { mutateDeliveryOrder, type ShipmentEmailReview } from '../fulfillmentStorePersistence.js';
import { verifiedTrackingLabels, type LabelWrite } from './labelTransitions.js';
import type { LabelOrder } from './purchaseStore.js';
import type { ShipStationExpectation } from './state.js';
import { labelTrackingDecision } from './tracking.js';

export async function reconcileStoredVoidTracking(
  args: Pick<LabelOrder, 'common' | 'deliveryId' | 'dropId'> & { emailReview?: ShipmentEmailReview },
  expected: ShipStationExpectation,
  order: CommerceDocumentData,
  label: FulfillmentShipStationLabel,
): Promise<void> {
  if (label.status !== 'voided' || label.shipmentId !== expected.shipmentId) return;
  const pending = args.emailReview && parseDeliveryFulfillmentState(order).fulfillmentStatus === 'Shipped';
  if (!pending && labelTrackingDecision(order, label).code === undefined) return;
  await mutateDeliveryOrder(args, 'void-rechecked', { expected, review: args.emailReview });
}

export async function commitLabelObservation<T>(
  observed: FulfillmentShipStationLabel,
  commit: (signal: AbortSignal) => Promise<T>,
  signal = AbortSignal.timeout(5_000),
): Promise<T> {
  try {
    return await commit(signal);
  } catch (error) {
    if (observed.status === 'error' || signal.aborted) throw error;
    return commit(signal);
  }
}

export async function retainVerifiedTracking(args: LabelOrder, labels: readonly FulfillmentShipStationLabel[]) {
  const active = verifiedTrackingLabels(labels);
  if (!active.length) return;
  try {
    await commitLabelObservation(active[0], signal =>
      mutateDeliveryOrder({ ...args, common: { ...args.common, signal } }, 'tracking-observed', { labels: active }));
  } catch {
    console.error({ event: 'shipstation_tracking_history_write_failed', dropId: args.dropId, deliveryId: args.deliveryId });
  }
}

export async function recordInactiveLabel(
  args: LabelOrder & { emailReview?: ShipmentEmailReview; paidLabel?: FulfillmentShipStationLabel },
  expected: ShipStationExpectation,
  observed: FulfillmentShipStationLabel,
  voidedPurchase?: PurchaseFulfillmentShipStationLabelRequest,
) {
  const commit = (signal: AbortSignal) => mutateDeliveryOrder(
    { ...args, common: { ...args.common, signal } }, 'inactive-observed',
    { expected, observed, wallet: args.wallet, paidLabel: args.paidLabel, emailReview: args.emailReview, voidedPurchase },
  );
  const result = await commitLabelObservation(observed, commit, voidedPurchase ? args.common.signal : undefined);
  // A changed claim stops this operation only after the terminal provider fact has committed.
  if (result.conflict && !voidedPurchase) throw new ProfileReadError('aborted', 409, result.conflict);
  return result;
}

export function purchasedLabelDetails(label: FulfillmentShipStationLabel, rate: FulfillmentShipStationRate, wallet: string) {
  return {
    rateId: rate.rateId, purchasedBy: wallet,
    ...(rate.carrierId ? { carrierId: rate.carrierId } : {}),
    carrierCode: rate.carrierCode, carrierName: rate.carrierName,
    ...(rate.trackable !== undefined ? { trackable: rate.trackable } : {}),
    ...(rate.serviceCode ? { serviceCode: rate.serviceCode } : {}),
    serviceName: rate.serviceName,
    ...label,
  };
}

export async function persistFulfillmentShipStationLabel(args: LabelOrder & LabelWrite): Promise<FulfillmentShipStationLabel> {
  try {
    return await mutateDeliveryOrder(args, 'label-recorded', args);
  } catch (error) {
    if (args.operation !== 'purchase' && args.result.source === 'lookup') {
      await retainVerifiedTracking(args, [args.result.label, ...args.result.trackingEvidence ?? []]);
    }
    throw error;
  }
}

export async function rememberErrorDate(
  args: LabelOrder, expected: ShipStationExpectation, createdAt: number,
): Promise<void> {
  await mutateDeliveryOrder(args, 'error-dated', { expected, createdAt });
}
