import type { FulfillmentStatus } from './fulfillmentStatus.ts';
import type { ShipStationPackageInput } from './shipstationPackage.ts';
import type { ShipmentHistoryCursor, ShipmentPageRequest } from './shipmentHistory.ts';
import type { DropFamily } from './deploymentCore.ts';

export type PackStatusBreakdownItem = {
  key: 'redeemed' | 'unsealed' | 'total';
  label: string;
  amount: number;
  percentage: number;
};

export type PackStatusBreakdown = {
  dropId: string;
  total: number;
  totalInitialSupply: number;
  totalCards: number;
  cardsPerPack: number;
  unsealedOnline: number;
  unsealedCards: number;
  redeemedIrl: number;
  redeemedIrlNormal: number;
  redeemedIrlStripe: number;
  redeemedUnsealedCards: number;
  redeemedCards: number;
  items: PackStatusBreakdownItem[];
};

export type SubscribeToNotificationsRequest = {
  email: string;
  dropFamily?: Exclude<DropFamily, 'default'>;
};

export type SubscribeToNotificationsResponse = {
  subscribed: true;
};

export type StripeCheckoutSessionRequest = {
  dropId: string;
  variantKey?: string;
  quantity?: number;
  returnUrl?: string;
};

export const STRIPE_CHECKOUT_OPERATION_HEADER = 'X-Mons-Checkout-Operation-Id';
export const STRIPE_CHECKOUT_RETRY_HEADER = 'X-Mons-Checkout-Retry';
export const STRIPE_CHECKOUT_RETRY_SAME_OPERATION = 'same-operation';

export type StripeCheckoutSessionResponse = {
  id: string;
  url: string;
  livemode: boolean;
};

export type ProfileAddress = {
  id: string;
  country: string;
  countryCode?: string;
  countryName?: string;
  hint: string;
  encrypted: string;
  email?: string;
};

export type SaveProfileAddressRequest = Omit<ProfileAddress, 'id' | 'countryName'> & {
  id?: string;
};

export type DeliveryOrderItemSummary = {
  kind: 'box' | 'dude' | 'relic';
  refId: number;
};

export type DeliveryOrderSummary = {
  dropId: string;
  deliveryId: number;
  status: string;
  stripeCheckoutSessionId?: string;
  createdAt?: number;
  processingAt?: number;
  processedAt?: number;
  items: DeliveryOrderItemSummary[];
  fulfillmentStatus?: FulfillmentStatus;
  fulfillmentTrackingCode?: string;
  fulfillmentUpdatedAt?: number;
};

export type GetProfileShipmentsResponse = {
  responseMode: 'shipments';
  wallet: string;
  orders: DeliveryOrderSummary[];
  nextCursor: ShipmentHistoryCursor | null;
};

export type ProfileStateSection<T> =
  | { status: 'ready'; value: T }
  | { status: 'error'; error: { code: 'deadline-exceeded' | 'unavailable'; message: string } };

export type ProfileStateProfile = {
  wallet: string;
  email?: string;
};

export type GetProfileStateResponse = {
  responseMode: 'profile-state';
  sessionWallet: string | null;
  profile: ProfileStateSection<ProfileStateProfile> | null;
  shipments: ProfileStateSection<DeliveryOrderSummary[]> | null;
  nextCursor?: ShipmentHistoryCursor | null;
};

export type DeliveryRecoveryState = {
  nextCheckAt?: number;
};

export type WalletDeliveryRecoveryState = {
  remainingProcessing: number;
  nextCheckAt: number | null;
};

export type Profile = {
  wallet: string;
  email?: string;
  orders?: DeliveryOrderSummary[];
  deliveryRecovery?: DeliveryRecoveryState;
};

export type ReconcileProfileStateRequest = {
  mergeStripeDeliveryOrders?: boolean;
  includeDeliveryRecovery?: boolean;
};

export type ReconcileProfileStateResponse = {
  mergedStripeDeliveryOrders: number;
  deliveryRecovery?: {
    nextCheckAt: number;
  };
};

export type RevealDudesResponse = {
  signature: string;
  dudeIds: number[];
};

export type RevealDudesSubmissionUnknownDetails = {
  kind: 'reveal-submission-unknown';
  submission: RevealDudesResponse & {
    recentBlockhash: string;
  };
};

export type GetAdminProfileViewRequest = {
  ownerWallet: string;
  shipmentsPage?: ShipmentPageRequest;
};

export type GetAdminProfileViewResponse = {
  nextCursor: ShipmentHistoryCursor | null;
  profile: Profile;
};

export type IssueReceiptsResult = {
  processed: true;
  deliveryId: number;
  receiptsMinted: number;
  receiptTxs: string[];
  closeDeliveryTx: string | null;
};

export type DeliveryRecoveryOutcome =
  | 'recovered'
  | 'failed'
  | 'lease_active'
  | 'attempt_capped'
  | 'not_eligible'
  | 'missing_delivery'
  | 'not_found'
  | 'skipped_status';

type TargetedDeliveryRecovery = {
  dropId: string;
  deliveryId: number;
  force?: boolean;
  cursor?: never;
};

type DeliveryRecoveryPage = {
  dropId?: string;
  deliveryId?: never;
  force?: boolean;
  cursor: string | null;
};

export type RecoverDeliveryOrdersArgs = TargetedDeliveryRecovery | Partial<DeliveryRecoveryPage>;
export type RecoverDeliveryOrdersRequest = TargetedDeliveryRecovery | DeliveryRecoveryPage;

export type RecoverDeliveryOrdersItemResult = {
  dropId: string;
  deliveryId: number;
  statusBefore: string;
  outcome: DeliveryRecoveryOutcome;
  verification: 'delivery_pda';
  message?: string;
  errorCode?: string;
};

export type RecoverDeliveryOrdersResult = {
  attempted: number;
  recovered: number;
  remainingProcessing: number;
  nextCheckAt?: number;
  walletRecovery: WalletDeliveryRecoveryState;
  results: RecoverDeliveryOrdersItemResult[];
  nextCursor?: string | null;
};

export type FulfillmentOrderAddress = {
  label?: string;
  email?: string;
  phone?: string;
  country?: string;
  countryCode?: string;
  hint?: string;
  encrypted?: string;
  full?: string | null;
};

export type FulfillmentOrderBox = {
  boxId: number;
  assetId?: string;
  claimCode?: string;
  receiptClaimCode?: string;
  receiptClaimStatus?: string;
  dudeIds: number[];
};

export type FulfillmentOrderCardClaim = {
  figureId: number;
  assetId?: string;
  receiptClaimCode?: string;
  receiptClaimStatus?: string;
};

export type ShipStationMoney = {
  currency: string;
  amount: number;
};

export type FulfillmentShipStationRate = {
  rateId: string;
  shipmentId: string;
  carrierId: string;
  carrierCode: string;
  carrierName: string;
  carrierNickname?: string;
  serviceCode: string;
  serviceName: string;
  packageType?: string;
  rateType?: string;
  zone?: number;
  carrierDeliveryDays?: string;
  shipDate?: string;
  negotiatedRate?: boolean;
  trackable?: boolean;
  shippingAmount: ShipStationMoney;
  insuranceAmount: ShipStationMoney;
  confirmationAmount: ShipStationMoney;
  otherAmount: ShipStationMoney;
  taxAmount?: ShipStationMoney;
  totalAmount: ShipStationMoney;
  deliveryDays?: number;
  estimatedDeliveryDate?: string;
  guaranteedService: boolean;
  warningMessages: string[];
};

export type FulfillmentShipStationInvalidRate = {
  carrierId: string;
  carrierCode: string;
  carrierName: string;
  serviceCode: string;
  serviceName: string;
  errorMessages: string[];
  responseIssue?: true;
};

export type FulfillmentShipStationLabel = {
  labelId: string;
  shipmentId: string;
  status: 'processing' | 'completed' | 'error' | 'voided';
  rateId?: string;
  trackingNumber?: string;
  trackable?: boolean;
  carrierId?: string;
  carrierCode?: string;
  carrierName?: string;
  serviceCode?: string;
  serviceName?: string;
  shipmentCost?: ShipStationMoney;
  insuranceCost?: ShipStationMoney;
  totalCost?: ShipStationMoney;
  purchasedAt?: number;
  purchasedBy?: string;
};

export type FulfillmentOrder = {
  dmx?: import('./ethereum/dmxStripe.ts').DmxStripeAllocation;
  dmxRedemption?: import('./ethereum/dmxRedemption.ts').DmxRedemptionProof;
  fulfillmentMode?: string;
  dropId: string;
  deliveryId: number;
  owner: string;
  source?: string;
  ethereumTransaction?: { chainId: 1 | 11155111 | 31337; hash: string };
  stripeChargeback?: boolean;
  status: string;
  createdAt?: number;
  processedAt?: number;
  fulfillmentStatus?: FulfillmentStatus;
  fulfillmentTrackingCode?: string;
  fulfillmentTrackingVersion?: number;
  fulfillmentUpdatedAt?: number;
  buyerOrderShippedEmailState?: 'pending' | 'queued';
  fulfillmentInternalStatus?: string;
  shipstationShipmentId?: string;
  shipstationAddedAt?: number;
  shipstationPackage?: ShipStationPackageInput;
  shipstationPackageCount?: number;
  shipstationLabel?: FulfillmentShipStationLabel;
  shipstationUnlinkedLabelError?: true;
  shipstationPurchaseUnknown?: boolean;
  address: FulfillmentOrderAddress;
  boxes: FulfillmentOrderBox[];
  looseDudes: number[];
  relics: number[];
  cardClaims: FulfillmentOrderCardClaim[];
};

export type StripeCheckoutManualReviewAddress = {
  email?: string;
  country?: string;
  countryCode?: string;
  full?: string | null;
};

export type StripeCheckoutManualReviewSummary = {
  dropId: string;
  sessionId: string;
  owner: string;
  authSubject?: string;
  quantity?: number;
  amountTotal?: number;
  currency?: string;
  createdAt?: number;
  failedAt?: number;
  manualRefundReviewReason?: string;
  errorMessage?: string;
  address: StripeCheckoutManualReviewAddress;
};

export type FulfillmentManualReviewCheckout = Omit<StripeCheckoutManualReviewSummary, 'address'> & {
  address: FulfillmentOrderAddress;
};

export type FulfillmentManualReviewCursor = {
  version: 1;
  dropId: string;
  sortAtMs: number;
  sessionId: string;
  documentPath: string;
};

export type FulfillmentManualReviewPage = {
  checkouts: FulfillmentManualReviewCheckout[];
  nextCursor: FulfillmentManualReviewCursor | null;
};

export type UpdateFulfillmentAddressRequest = {
  dropId: string;
  deliveryId: number;
  full: string;
};

export type UpdateFulfillmentAddressResponse = {
  deliveryId: number;
  address: FulfillmentOrderAddress;
};

export const SHIPSTATION_EDITABLE_ADDRESS_FIELDS = [
  'name',
  'address_line1',
  'address_line2',
  'address_line3',
  'city_locality',
  'state_province',
  'postal_code',
  'country_code',
] as const;

export type ShipStationEditableAddressField = typeof SHIPSTATION_EDITABLE_ADDRESS_FIELDS[number];

export type ShipStationAddressPatch = Partial<Record<ShipStationEditableAddressField, string>>;

export type FulfillmentShipStationAddressCorrectionDetails = {
  kind: 'shipstation-address-correction';
  fields: ShipStationEditableAddressField[];
};

export type AddFulfillmentOrderToShipStationRequest = {
  dropId: string;
  deliveryId: number;
  /** Defaults are used when omitted. */
  package?: ShipStationPackageInput;
  addressPatch?: ShipStationAddressPatch;
};

export type FulfillmentTrackingResponse = {
  fulfillmentTrackingCode?: string | null;
  fulfillmentTrackingVersion?: number;
};

export type AddFulfillmentOrderToShipStationResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  shipmentId: string;
  /** True when the order was already in ShipStation and no new shipment was created. */
  alreadyAdded: boolean;
  shipstationAddedAt?: number;
};

export type GetFulfillmentShipStationRatesRequest = {
  dropId: string;
  deliveryId: number;
  package?: ShipStationPackageInput;
};

export type GetFulfillmentShipStationRatesResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  shipmentId: string;
  package?: ShipStationPackageInput;
  packageCount: number;
  rates: FulfillmentShipStationRate[];
  invalidRates: FulfillmentShipStationInvalidRate[];
  label?: FulfillmentShipStationLabel;
  labelDownloadUrl?: string;
  purchaseUnknown?: boolean;
  canRetryLabel?: true;
};

export type PurchaseFulfillmentShipStationLabelRequest = {
  dropId: string;
  deliveryId: number;
  rateId: string;
  expectedTotal: ShipStationMoney;
  requestId: string;
};

export type PurchaseFulfillmentShipStationLabelResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  shipmentId: string;
  label: FulfillmentShipStationLabel;
  labelDownloadUrl?: string;
  alreadyPurchased: boolean;
};

export type GetFulfillmentShipStationLabelRequest = {
  dropId: string;
  deliveryId: number;
  confirmLabel?: { labelId: string; shipmentId: string; orderVersion: number };
};

export type GetFulfillmentShipStationLabelResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  shipmentId: string;
  label?: FulfillmentShipStationLabel;
  labelDownloadUrl?: string;
  purchaseUnknown?: boolean;
  canConfirmLabel?: true;
  canRetryLabel?: true;
};

export type VoidFulfillmentShipStationLabelRequest = {
  dropId: string;
  deliveryId: number;
  labelId: string;
};

export type VoidFulfillmentShipStationLabelResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  shipmentId: string;
  label: FulfillmentShipStationLabel & { status: 'voided' };
};

export type FulfillmentOrdersCursor = {
  processedAt: {
    seconds: number;
    nanos: number;
  };
  id: string;
};

export type PreparedTxResponse = {
  encodedTx: string;
  dropId?: string;
  feeLamports?: number;
  deliveryLamports?: number;
  deliveryId?: number;
  certificates?: number[];
  message?: string;
  allowedQuantity?: number;
  orderId?: string;
  certificateId?: string;
};

export type PrepareDeliveryRequest = DeliverySelection & {
  owner: string;
  dropId: string;
};

export const DELIVERY_PREPARE_ATTEMPT_HEADER = 'X-Mons-Delivery-Prepare-Attempt';

export type PrepareDeliveryResponse = {
  encodedTx: string;
  blockhashContextSlot: number;
  deliveryLamports: number;
  deliveryId: number;
};

export type PrepareIrlClaimRequest = {
  owner: string;
  code: string;
};

export type PrepareIrlClaimResponse = {
  encodedTx: string;
  blockhashContextSlot: number;
  dropId: string;
  certificates: number[];
  certificateId: string;
  message: string;
};

export type PrepareReceiptTransferRequest = {
  owner: string;
  dropId: string;
  receiptAssetId: string;
  destination: string;
};

export type PrepareReceiptTransferResponse = {
  encodedTx: string;
  dropId: string;
  certificateId: string;
};

export const ADMIN_IRL_REDEEM_PREPARE_ATTEMPT_HEADER = 'X-Mons-Admin-Irl-Redeem-Prepare-Attempt';

export type AdminIrlRedeemPrepareRequest = {
  owner: string;
  dropId: string;
  itemIds: string[];
};

export type AdminIrlRedeemPreparedTxResponse = PreparedTxResponse & {
  requestId: string;
  dropId: string;
  adminWallet: string;
  itemCount: number;
  targetKind: 'pack' | 'card_receipt';
};

export type AdminIrlRedeemFinalizeResult = {
  processed: true;
  dropId: string;
  requestId: string;
  deliveryId?: number;
  receiptTxs: string[];
  claimCodes: string[];
  boxes: Array<{
    boxId: number;
    receiptAssetId?: string;
    claimCode?: string;
    dudeIds?: number[];
  }>;
  cards: Array<{
    figureId: number;
    receiptAssetId: string;
    claimCode?: string;
  }>;
};

export const ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH = '/admin/irl-redeem/finalize/status';
export const ADMIN_IRL_REDEEM_FINALIZE_OPERATION_PREFIX = 'airf-v1';
export const ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS = 2_000;
export const ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS = 20_000;
export const ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS = 550_000;
export const ADMIN_IRL_REDEEM_FINALIZE_RECOVERY = 'ensure-running' as const;

export type AdminIrlRedeemFinalizeRecovery = typeof ADMIN_IRL_REDEEM_FINALIZE_RECOVERY;

export type AdminIrlRedeemFinalizeOperationId = `${typeof ADMIN_IRL_REDEEM_FINALIZE_OPERATION_PREFIX}-${string}`;

export type AdminIrlRedeemFinalizeOperationTuple = readonly [
  dropId: string,
  requestId: string,
  transferSignature: string,
  canonicalStaffWallet: string,
];

export async function createAdminIrlRedeemFinalizeOperationId(
  tuple: AdminIrlRedeemFinalizeOperationTuple,
): Promise<AdminIrlRedeemFinalizeOperationId> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(tuple)),
  );
  const hash = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${ADMIN_IRL_REDEEM_FINALIZE_OPERATION_PREFIX}-${hash}`;
}

export type AdminIrlRedeemFinalizeStatusRequest = {
  operationId: AdminIrlRedeemFinalizeOperationId;
};

export type AdminIrlRedeemFinalizePendingResponse = {
  accepted: true;
  operationId: AdminIrlRedeemFinalizeOperationId;
  status: 'pending';
  retryAfterMs: typeof ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS;
};

export function isAdminIrlRedeemFinalizeOperationId(
  value: unknown,
): value is AdminIrlRedeemFinalizeOperationId {
  return typeof value === 'string' &&
    value.startsWith(`${ADMIN_IRL_REDEEM_FINALIZE_OPERATION_PREFIX}-`) &&
    /^[a-f0-9]{64}$/.test(value.slice(ADMIN_IRL_REDEEM_FINALIZE_OPERATION_PREFIX.length + 1));
}

export function parseAdminIrlRedeemFinalizePendingResponse(
  value: unknown,
): AdminIrlRedeemFinalizePendingResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 4 ||
    !['accepted', 'operationId', 'status', 'retryAfterMs'].every((key) => Object.hasOwn(record, key)) ||
    record.accepted !== true ||
    !isAdminIrlRedeemFinalizeOperationId(record.operationId) ||
    record.status !== 'pending' ||
    record.retryAfterMs !== ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS
  ) return null;
  return {
    accepted: true,
    operationId: record.operationId,
    status: 'pending',
    retryAfterMs: ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  };
}

export type StripeReceiptClaimResult = {
  processed: true;
  dropId: string;
  deliveryId: number;
  receiptsTransferred: number;
  receiptTxs: string[];
  receiptKind?: 'box' | 'figure';
  figureIds?: number[];
  receiptAssetIds?: string[];
};

export type StripeReceiptClaimRequest = {
  code: string;
  recipient: string;
};

export type DeliverySelection = {
  itemIds: string[];
  addressId: string;
};
