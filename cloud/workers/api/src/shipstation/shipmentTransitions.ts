import type { FulfillmentShipStationLabel as Label } from '../../../../../shared/contracts.js';
import { canAddShipStationShipment, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import type { ShipStationPackageInput } from '../../../../../shared/shipstationPackage.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepositoryTypes.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import { commercePackage } from '../profileWriteRates.js';
import { changeLabel } from './labelTransitions.js';
import type { ShipmentEmailReview } from './shipmentEmail.js';
import { rejectIrlShipStationOrder, SHIPSTATION_CLAIM_TTL_MS, shipStationLabelIdentity } from './state.js';
import { labelTrackingDecision, retiredTrackingMatcher } from './tracking.js';
import type { OrderTransition, TransitionContext } from './transitionTypes.js';

type Claim = { claimId: string; wallet: string };
type ShipmentClaim =
  | { alreadyAdded: true; shipmentId: string; addedAt?: number }
  | { alreadyAdded: false; claimId: string; order: CommerceDocumentData };
type LabelConfirmation = { expectedLabel: Label; observedLabel?: Label };

const remove = commerceFieldValue.delete();
const timestamp = commerceFieldValue.serverTimestamp();
const releasedClaim = {
  'shipstation.claimId': remove, 'shipstation.claimedBy': remove, 'shipstation.claimedAt': remove,
};

function shipmentClaim({ claimId, wallet }: Claim) {
  return {
    'shipstation.claimId': claimId, 'shipstation.claimedBy': wallet,
    'shipstation.claimedAt': timestamp, 'shipstation.claimFenceId': remove,
  };
}

function ownsClaim(station: DeliveryOrderShipStation, input: Claim) {
  return !!station.claimId && !!station.claimedBy && station.claimId === input.claimId && station.claimedBy === input.wallet;
}

function claimFailure(retain: boolean) {
  return ({ record }: TransitionContext, input: Claim & { errorMessage: string }): OrderTransition => {
    if (!ownsClaim(parseDeliveryOrderShipStation(record.data), input)) return { value: undefined };
    return {
      value: undefined,
      updates: {
        ...(retain ? shipmentClaim(input) : { ...releasedClaim, 'shipstation.claimFenceId': input.claimId }),
        'shipstation.lastError': input.errorMessage,
        'shipstation.lastErrorAt': timestamp,
      },
    };
  };
}

function obsoleteLabel(station: DeliveryOrderShipStation, shipmentId: string, confirmation?: LabelConfirmation) {
  const label = station.label;
  if (!label || label.shipmentId === shipmentId) return;
  if (confirmation && shipStationLabelIdentity(label) !== shipStationLabelIdentity(confirmation.expectedLabel)) return;
  const observed = confirmation?.observedLabel;
  const verified = observed ?? label;
  if (verified.status !== 'voided' || verified.labelId !== label.labelId || verified.shipmentId !== label.shipmentId) return;
  return { label, observed, voidedLabelIds: [...new Set([...station.voidedLabelIds, label.labelId])] };
}

function detachLabel(
  order: CommerceDocumentData, retired: NonNullable<ReturnType<typeof obsoleteLabel>>,
  review?: ShipmentEmailReview, updates: FulfillmentDeliveryOrderUpdates = {},
) {
  const { label, observed, voidedLabelIds } = retired;
  const matchesRetiredTracking = retiredTrackingMatcher(label, observed);
  return changeLabel(order, { ...updates, 'shipstation.voidedLabelIds': voidedLabelIds }, { kind: 'remove' }, {
    tracking: labelTrackingDecision(order, undefined, matchesRetiredTracking),
    matchesRetiredTracking, observedVoid: observed ?? label, review,
  });
}

export const shipmentTransitions = {
  'shipment-claimed'(
    { record, dropId, nowMs }: TransitionContext, input: Claim & { onWriteAttempt: () => void },
  ): OrderTransition<ShipmentClaim> {
    const order = record.data;
    rejectIrlShipStationOrder(order);
    const station = parseDeliveryOrderShipStation(order);
    if (station.shipmentId) {
      return { value: { alreadyAdded: true, shipmentId: station.shipmentId, addedAt: station.createdAt } };
    }
    if (!canAddShipStationShipment({
      fulfillmentStatus: parseDeliveryFulfillmentState(order).fulfillmentStatus,
      shipstationLabel: station.label,
      shipstationPurchaseUnknown: isShipStationPurchaseUnresolved(station.labelPurchase.status),
    })) {
      throw new ProfileReadError('failed-precondition', 409, 'Check the label in ShipStation before adding this order again.');
    }
    if (station.claimedAt && nowMs - station.claimedAt < SHIPSTATION_CLAIM_TTL_MS) {
      throw new ProfileReadError('aborted', 409, 'This order is already being added to ShipStation. Try again in a moment.');
    }
    input.onWriteAttempt();
    return {
      value: { alreadyAdded: false, claimId: input.claimId, order },
      updates: { dropId, ...shipmentClaim(input) },
    };
  },

  'shipment-claim-retained': claimFailure(true),
  'shipment-claim-released': claimFailure(false),

  'shipment-linked'({ record, deliveryId, dropId }: TransitionContext, input: Claim & {
    shipmentId: string;
    externalShipmentId: string;
    packageCount: number;
    storedPackage?: ShipStationPackageInput;
  }): OrderTransition {
    const station = parseDeliveryOrderShipStation(record.data);
    if (!ownsClaim(station, input)) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment claim changed. Try again.');
    }
    if (station.shipmentId && station.shipmentId !== input.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
    }
    const updates: FulfillmentDeliveryOrderUpdates = {
      dropId, ...releasedClaim,
      'shipstation.shipmentId': input.shipmentId,
      'shipstation.externalShipmentId': input.externalShipmentId,
      'shipstation.shipmentNumber': String(deliveryId),
      'shipstation.createdBy': input.wallet,
      ...(input.storedPackage ? { 'shipstation.package': commercePackage(input.storedPackage) } : {}),
      'shipstation.packageCount': input.packageCount,
      'shipstation.claimFenceId': remove,
      'shipstation.lastError': remove,
      'shipstation.lastErrorAt': remove,
      'shipstation.createdAt': timestamp,
    };
    const retired = obsoleteLabel(station, input.shipmentId);
    return retired
      ? { value: undefined, ...detachLabel(record.data, retired, undefined, updates) }
      : { value: undefined, updates, email: { kind: 'shipment-linked' } };
  },

  'label-detached'({ record }: TransitionContext, input: LabelConfirmation & {
    shipmentId: string;
    emailReview?: ShipmentEmailReview;
    attempt: { started: boolean };
  }): OrderTransition<string[]> {
    const station = parseDeliveryOrderShipStation(record.data);
    if (input.attempt.started && station.shipmentId === input.shipmentId && !station.label &&
      station.voidedLabelIds.includes(input.expectedLabel.labelId)) {
      return { value: station.voidedLabelIds };
    }
    const retired = obsoleteLabel(station, input.shipmentId, input);
    if (!retired || station.shipmentId !== input.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
    }
    input.attempt.started = true;
    return { value: retired.voidedLabelIds, ...detachLabel(record.data, retired, input.emailReview) };
  },
} as const;
