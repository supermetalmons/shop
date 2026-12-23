import {
  ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  type AdminIrlRedeemFinalizePendingResponse,
  type AdminIrlRedeemFinalizeResult,
  type AdminIrlRedeemFinalizeStatusRequest,
  type AdminIrlRedeemPrepareRequest,
  type AdminIrlRedeemPreparedTxResponse,
  type IssueReceiptsResult,
  type PrepareDeliveryRequest,
  type PrepareDeliveryResponse,
  type PrepareIrlClaimRequest,
  type PrepareIrlClaimResponse,
  type PrepareReceiptTransferRequest,
  type PrepareReceiptTransferResponse,
  type RecoverDeliveryOrdersRequest,
  type RecoverDeliveryOrdersResult,
  type RevealDudesResponse,
  type StripeCheckoutSessionRequest,
  type StripeCheckoutSessionResponse,
  type StripeReceiptClaimRequest,
  type StripeReceiptClaimResult,
} from '../contracts.ts';
import { DMX_STRIPE_ORDERS_PATH } from '../ethereum/dmxGuest.ts';
import type { DmxStripeChainId } from '../ethereum/dmxStripe.ts';
import type { DmxStripeOrderSummary } from '../ethereum/dmxStripeOrders.ts';
import {
  STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS,
  STRIPE_RECEIPT_CLAIM_START_PATH,
  STRIPE_RECEIPT_CLAIM_STATUS_PATH,
  type StripeReceiptClaimPendingResponse,
  type StripeReceiptClaimStatusRequest,
} from '../stripeReceiptClaimWorkflow.ts';
import { route } from './route.ts';

type RevealDudesRequest = { owner: string; boxAssetId: string; dropId: string };
type IssueReceiptsRequest = { owner: string; deliveryId: number; signature: string; dropId: string };
export type AdminIrlRedeemFinalizeRequest = { requestId: string; dropId: string; transferSignature: string };
type AdminFinalizeResponse = AdminIrlRedeemFinalizeResult | AdminIrlRedeemFinalizePendingResponse;
type StripeClaimResponse = StripeReceiptClaimResult | StripeReceiptClaimPendingResponse;

export const commerceRoutes = {
  reveal: route<RevealDudesRequest, RevealDudesResponse>()('/boxes/reveal', 65_000),
  checkout: route<StripeCheckoutSessionRequest, StripeCheckoutSessionResponse>()('/checkout/session', 35_000),
  dmxOrders: route<{ sessionIds: string[]; chainId?: DmxStripeChainId }, { orders: DmxStripeOrderSummary[] }>()(DMX_STRIPE_ORDERS_PATH),
  deliveryPrepare: route<PrepareDeliveryRequest, PrepareDeliveryResponse>()('/delivery/prepare', 65_000),
  transferPrepare: route<PrepareReceiptTransferRequest, PrepareReceiptTransferResponse>()('/receipts/transfer/prepare', 65_000),
  adminPrepare: route<AdminIrlRedeemPrepareRequest, AdminIrlRedeemPreparedTxResponse>()('/admin/irl-redeem/prepare', 65_000),
  adminFinalize: route<AdminIrlRedeemFinalizeRequest, AdminFinalizeResponse>()(
    '/admin/irl-redeem/finalize', ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  ),
  adminFinalizeStatus: route<AdminIrlRedeemFinalizeStatusRequest, AdminFinalizeResponse>()(
    ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH, ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  ),
  issue: route<IssueReceiptsRequest, IssueReceiptsResult>()('/delivery/receipts/issue', 65_000),
  recover: route<RecoverDeliveryOrdersRequest, RecoverDeliveryOrdersResult>()('/delivery/receipts/recover', 65_000),
  claimPrepare: route<PrepareIrlClaimRequest, PrepareIrlClaimResponse>()('/claims/irl/prepare', 65_000),
  stripeClaim: route<StripeReceiptClaimRequest, StripeClaimResponse>()(
    STRIPE_RECEIPT_CLAIM_START_PATH, STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS,
  ),
  stripeClaimStatus: route<StripeReceiptClaimStatusRequest, StripeClaimResponse>()(
    STRIPE_RECEIPT_CLAIM_STATUS_PATH, STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS,
  ),
};
