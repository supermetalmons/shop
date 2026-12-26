import type {
  FulfillmentShipStationLabel,
  FulfillmentShipStationRate,
  ShipStationMoney,
} from '../../../../shared/contracts.js';
import type { FulfillmentStatus } from '../../../../shared/fulfillmentStatus.js';
import type { FulfillmentLabelTracking, FulfillmentTrackingOwnership } from '../../../../shared/fulfillmentOrderTracking.js';
import type { ShipStationPackageInput } from '../../../../shared/shipstationPackage.js';
import type { ShipStationErrorPeer } from './deliveryOrderReadModel.js';
import type { commerceFieldValue } from './commerceRepository.js';

type DeletedField = ReturnType<typeof commerceFieldValue.delete>;
type TimestampUpdate = number | ReturnType<typeof commerceFieldValue.serverTimestamp>;

export type StoredShipStationLabel = FulfillmentShipStationLabel & {
  purchasedAt: number;
  providerCreatedAt?: number;
  errorCreatedAt?: number;
  retainedVerifiedDetails?: true;
  errorPeers?: ShipStationErrorPeer[];
  recordedBy: string;
};

type TrackingUpdates = {
  dropId?: string;
  fulfillmentTrackingCode?: string | DeletedField;
  fulfillmentTrackingOwnership?: FulfillmentTrackingOwnership;
};

export type FulfillmentStatusUpdates = TrackingUpdates & {
  fulfillmentUpdatedBy?: string;
  fulfillmentUpdatedAt?: ReturnType<typeof commerceFieldValue.serverTimestamp>;
  fulfillmentStatus?: FulfillmentStatus | DeletedField;
};

export type FulfillmentUpdates = FulfillmentStatusUpdates & FulfillmentDeliveryOrderUpdates;

export type FulfillmentDeliveryOrderUpdates = TrackingUpdates & {
  'addressSnapshot.encrypted'?: string;
  'addressSnapshot.hint'?: string;
  fulfillmentAddressUpdatedBy?: string;
  fulfillmentAddressUpdatedAt?: TimestampUpdate;
  fulfillmentLabelTracking?: FulfillmentLabelTracking[];
  fulfillmentShippedLabel?: {
    jobId: string;
    trackingUrl?: string;
    reviewId: string;
    reviewUntilMs: number;
  } | DeletedField;
  'shipstation.shipmentId'?: string;
  'shipstation.externalShipmentId'?: string;
  'shipstation.shipmentNumber'?: string;
  'shipstation.createdBy'?: string;
  'shipstation.createdAt'?: TimestampUpdate;
  'shipstation.claimId'?: string | DeletedField;
  'shipstation.claimedBy'?: string | DeletedField;
  'shipstation.claimedAt'?: TimestampUpdate | DeletedField;
  'shipstation.claimFenceId'?: string | DeletedField;
  'shipstation.lastError'?: string | DeletedField;
  'shipstation.lastErrorAt'?: TimestampUpdate | DeletedField;
  'shipstation.package'?: ShipStationPackageInput | DeletedField;
  'shipstation.packageCount'?: number;
  'shipstation.rateQuotes'?: Array<Pick<FulfillmentShipStationRate, 'rateId' | 'shipmentId' | 'totalAmount'>> | DeletedField;
  'shipstation.rateRequest'?: DeletedField;
  'shipstation.rateRequest.requestId'?: string;
  'shipstation.rateRequest.createdAt'?: string | DeletedField;
  'shipstation.rateRequest.shipmentId'?: string;
  'shipstation.rateRequest.inputHash'?: string;
  'shipstation.rateRequest.package'?: ShipStationPackageInput;
  'shipstation.rateRequest.requestedAt'?: TimestampUpdate;
  'shipstation.ratesClaimId'?: string | DeletedField;
  'shipstation.ratesClaimedAt'?: TimestampUpdate | DeletedField;
  'shipstation.ratesClaimedBy'?: string | DeletedField;
  'shipstation.ratesClaimFenceId'?: string | DeletedField;
  'shipstation.ratesUpdatedBy'?: string;
  'shipstation.ratesUpdatedAt'?: TimestampUpdate;
  'shipstation.label'?: StoredShipStationLabel | DeletedField;
  'shipstation.label.errorCreatedAt'?: number;
  'shipstation.label.errorPeers'?: DeletedField;
  'shipstation.voidedLabelIds'?: string[];
  'shipstation.latestVoidedLabel'?: { shipmentId: string; createdAt: number };
  'shipstation.labelPurchase'?: DeletedField;
  'shipstation.labelPurchase.acceptedLabel'?: FulfillmentShipStationLabel | DeletedField;
  'shipstation.labelPurchase.status'?: 'purchasing' | 'unknown' | 'failed';
  'shipstation.labelPurchase.attemptId'?: string | DeletedField;
  'shipstation.labelPurchase.phase'?: 'preparing' | 'submitting' | DeletedField;
  'shipstation.labelPurchase.requestId'?: string;
  'shipstation.labelPurchase.rateId'?: string;
  'shipstation.labelPurchase.expectedTotal'?: ShipStationMoney;
  'shipstation.labelPurchase.claimedBy'?: string;
  'shipstation.labelPurchase.claimedAt'?: TimestampUpdate;
  'shipstation.labelPurchase.lastError'?: string | DeletedField;
  'shipstation.labelPurchase.lastErrorAt'?: TimestampUpdate | DeletedField;
  'shipstation.labelPurchase.lastErrorBy'?: string | DeletedField;
  'shipstation.labelPurchase.checkedAt'?: TimestampUpdate | DeletedField;
  'shipstation.labelPurchase.checkedBy'?: string | DeletedField;
};
