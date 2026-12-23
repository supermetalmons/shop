import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import {
  canAddShipStationShipment, isMismatchedShipmentTracking, isShipStationLabelTrackingCode, isShipStationPurchaseUnresolved,
} from '../../../../../shared/fulfillmentTracking.js';
import type { ShipStationPackageInput } from '../../../../../shared/shipstationPackage.js';
import { ProfileReadError } from '../dataAccess.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepository.js';
import { mutateDeliveryOrder } from '../fulfillmentStorePersistence.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';
import { commercePackage } from '../profileWriteRates.js';
import { rejectIrlShipStationOrder, SHIPSTATION_CLAIM_TTL_MS } from './state.js';

type ShipStationShipmentClaim =
  | { alreadyAdded: true; shipmentId: string; addedAt?: number; fulfillmentTrackingCode: string | null }
  | { alreadyAdded: false; claimId: string; order: CommerceDocumentData };

export async function claimFulfillmentShipStationShipment(args: {
  claimId: string;
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  onWriteAttempt: () => void;
  wallet: string;
}): Promise<ShipStationShipmentClaim> {
  return mutateDeliveryOrder<ShipStationShipmentClaim>({
    common: args.common,
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    build: ({ data: order }) => {
      rejectIrlShipStationOrder(order);
      const shipstation = parseDeliveryOrderShipStation(order);
      const shipmentId = shipstation.shipmentId;
      const { fulfillmentStatus, fulfillmentTrackingCode } = parseDeliveryFulfillmentState(order);
      if (shipmentId) {
        const addedAt = shipstation.createdAt;
        return { value: {
          alreadyAdded: true, shipmentId, addedAt,
          fulfillmentTrackingCode: isMismatchedShipmentTracking(fulfillmentTrackingCode, shipmentId, shipstation.label)
            ? null : fulfillmentTrackingCode ?? null,
        } };
      }
      if (!canAddShipStationShipment({
        fulfillmentStatus,
        shipstationLabel: shipstation.label,
        shipstationPurchaseUnknown: isShipStationPurchaseUnresolved(shipstation.labelPurchase.status),
      })) {
        throw new ProfileReadError('failed-precondition', 409, 'Check the label in ShipStation before adding this order again.');
      }
      const claimedAt = shipstation.claimedAt ?? 0;
      if (claimedAt && args.common.nowMs - claimedAt < SHIPSTATION_CLAIM_TTL_MS) {
        throw new ProfileReadError(
          'aborted',
          409,
          'This order is already being added to ShipStation. Try again in a moment.',
        );
      }
      args.onWriteAttempt();
      return {
        value: { alreadyAdded: false, claimId: args.claimId, order },
        updates: {
          dropId: args.dropId,
          'shipstation.claimId': args.claimId,
          'shipstation.claimedBy': args.wallet,
          'shipstation.claimFenceId': commerceFieldValue.delete(),
          'shipstation.claimedAt': commerceFieldValue.serverTimestamp(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}

export async function transitionFulfillmentShipStationShipmentClaim(args: {
  claimId: string;
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  errorMessage: string;
  retain: boolean;
  wallet: string;
}): Promise<void> {
  await mutateDeliveryOrder<void>({
    common: args.common,
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    build: ({ data: order }) => {
      const shipstation = parseDeliveryOrderShipStation(order);
      const currentClaimId = shipstation.claimId;
      const currentClaimedBy = shipstation.claimedBy;
      if (currentClaimId !== args.claimId || currentClaimedBy !== args.wallet) return { value: undefined };
      const updates: FulfillmentDeliveryOrderUpdates = args.retain
        ? {
            'shipstation.claimId': args.claimId,
            'shipstation.claimedBy': args.wallet,
            'shipstation.claimFenceId': commerceFieldValue.delete(),
            'shipstation.lastError': args.errorMessage,
            'shipstation.claimedAt': commerceFieldValue.serverTimestamp(),
          }
        : {
            'shipstation.claimId': commerceFieldValue.delete(),
            'shipstation.claimedAt': commerceFieldValue.delete(),
            'shipstation.claimedBy': commerceFieldValue.delete(),
            'shipstation.claimFenceId': args.claimId,
            'shipstation.lastError': args.errorMessage,
          };
      return {
        value: undefined,
        updates: {
          ...updates,
          'shipstation.lastErrorAt': commerceFieldValue.serverTimestamp(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}

function obsoleteLabelUpdates(order: CommerceDocumentData, station: DeliveryOrderShipStation, shipmentId: string) {
  const label = station.label;
  if (label?.status !== 'voided' || label.shipmentId === shipmentId) return;
  const { fulfillmentTrackingCode } = parseDeliveryFulfillmentState(order);
  return {
    'shipstation.label': commerceFieldValue.delete(),
    'shipstation.voidedLabelIds': [...new Set([...station.voidedLabelIds, label.labelId])],
    ...(isShipStationLabelTrackingCode(fulfillmentTrackingCode, label)
      ? { fulfillmentTrackingCode: commerceFieldValue.delete() } : {}),
  } satisfies FulfillmentDeliveryOrderUpdates;
}

export function retireObsoleteShipStationLabel(args: {
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  shipmentId: string;
  labelId: string;
}): Promise<string[]> {
  return mutateDeliveryOrder({
    common: args.common, deliveryId: args.deliveryId, dropId: args.dropId,
    build: ({ data }) => {
      const station = parseDeliveryOrderShipStation(data);
      const updates = obsoleteLabelUpdates(data, station, args.shipmentId);
      if (!updates || station.shipmentId !== args.shipmentId || station.label?.labelId !== args.labelId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation label changed. Check its status again.');
      }
      return { value: updates['shipstation.voidedLabelIds'], updates };
    },
  });
}

export async function persistFulfillmentShipStationShipment(args: {
  claimId: string;
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
  externalShipmentId: string;
  packageCount: number;
  shipmentId: string;
  storedPackage?: ShipStationPackageInput;
  wallet: string;
}): Promise<string | null> {
  return mutateDeliveryOrder({
    common: args.common,
    deliveryId: args.deliveryId,
    dropId: args.dropId,
    build: ({ data: order }) => {
      const shipstation = parseDeliveryOrderShipStation(order);
      if (
        shipstation.claimId !== args.claimId ||
        shipstation.claimedBy !== args.wallet
      ) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment claim changed. Try again.');
      }
      const currentShipmentId = shipstation.shipmentId;
      if (currentShipmentId && currentShipmentId !== args.shipmentId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      }
      const retired = obsoleteLabelUpdates(order, shipstation, args.shipmentId);
      return {
        value: retired?.fulfillmentTrackingCode ? null : parseDeliveryFulfillmentState(order).fulfillmentTrackingCode ?? null,
        updates: {
          dropId: args.dropId,
          ...retired,
          'shipstation.shipmentId': args.shipmentId,
          'shipstation.externalShipmentId': args.externalShipmentId,
          'shipstation.shipmentNumber': String(args.deliveryId),
          'shipstation.createdBy': args.wallet,
          ...(args.storedPackage ? { 'shipstation.package': commercePackage(args.storedPackage) } : {}),
          'shipstation.packageCount': args.packageCount,
          'shipstation.claimId': commerceFieldValue.delete(),
          'shipstation.claimedAt': commerceFieldValue.delete(),
          'shipstation.claimedBy': commerceFieldValue.delete(),
          'shipstation.claimFenceId': commerceFieldValue.delete(),
          'shipstation.lastError': commerceFieldValue.delete(),
          'shipstation.lastErrorAt': commerceFieldValue.delete(),
          'shipstation.createdAt': commerceFieldValue.serverTimestamp(),
        } satisfies FulfillmentDeliveryOrderUpdates,
      };
    },
  });
}
