import type { commerceFieldValue } from './commerceRepositoryTypes.js';
import type { FulfillmentUpdates } from './fulfillmentDeliveryOrderUpdates.js';
import type { ApiErrorCode } from './dataAccess.js';
import type { DeliveryCloseUpdate, DeliveryProcessingUpdate, DeliveryReadyUpdate } from './deliveryReceiptTypes.js';
import type { EthereumDeliveryOrderCreate } from './deliveryOrderCreate.js';

type DeleteField = ReturnType<typeof commerceFieldValue.delete>;
type ServerTimestamp = ReturnType<typeof commerceFieldValue.serverTimestamp>;
type Timestamp = ReturnType<typeof commerceFieldValue.timestamp>;

export type PreparedDeliveryRecoveryUpdate = {
  status: 'prepared_abandoned';
  preparedRecoveryAbandonedAt: Timestamp;
};

export type DeliveryOwnerMergeUpdate = {
  mergedAuthSubject: string;
  owner: string;
  ownerKind: 'wallet';
  ownerMergedAt: ServerTimestamp;
  previousOwner: string;
};

export type DeliveryReceiptClaimFields = {
  namespace: 'stripe_receipt_v1';
  code: string;
  boxId: number;
  status: 'processing' | 'unclaimed' | 'claimed';
  recipient?: string | DeleteField;
  processingLeaseExpiresAt?: Timestamp | DeleteField;
  processingStartedAt?: ServerTimestamp | DeleteField;
  lastClaimError?: { kind: string; code: ApiErrorCode; message: string };
  receiptTxs?: string[];
  receiptKind?: 'box' | 'figure';
  receiptsTransferred?: number;
  figureIds?: number[] | DeleteField;
  claimedAt?: ServerTimestamp;
};

export type DeliveryReceiptClaimValues = Omit<DeliveryReceiptClaimFields, 'namespace' | 'code' | 'boxId' | 'status'>;

export type DeliveryReceiptClaimUpdates = {
  [Field in keyof DeliveryReceiptClaimFields as `stripeReceiptClaim.${Field}`]?: DeliveryReceiptClaimFields[Field];
} & {
  [Field in keyof DeliveryReceiptClaimFields as `stripeReceiptClaimsByBoxId.box_${number}.${Field}`]-?: Exclude<DeliveryReceiptClaimFields[Field], undefined>;
} & { dropId?: string };

export type EthereumOrderClaim = Pick<EthereumDeliveryOrderCreate['irlClaims'][number], 'boxId' | 'code' | 'status'> & {
  receiptTokenId?: string;
};

type EthereumOrderUpdate = { status: 'processing'; irlClaims: [] } | { irlClaims: EthereumOrderClaim[] } |
  (Pick<EthereumDeliveryOrderCreate, 'irlClaims' | 'deliverySignature' | 'receiptTxs'> &
    Partial<Pick<EthereumDeliveryOrderCreate, 'status' | 'processedAt'>>);

export type DeliveryOrderUpdates = EthereumOrderUpdate | FulfillmentUpdates | DeliveryOwnerMergeUpdate | DeliveryProcessingUpdate |
  DeliveryReadyUpdate | DeliveryCloseUpdate | DeliveryReceiptClaimUpdates | PreparedDeliveryRecoveryUpdate;
