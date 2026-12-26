import {
  ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  parseAdminIrlRedeemFinalizePendingResponse,
  type AdminIrlRedeemFinalizeStatusRequest,
  type AdminIrlRedeemPrepareRequest,
  type PrepareDeliveryRequest,
  type PrepareIrlClaimRequest,
  type PrepareReceiptTransferRequest,
  type RecoverDeliveryOrdersRequest,
  type StripeReceiptClaimRequest,
} from '../contracts.ts';
import {
  parseAdminIrlRedeemFinalizeResult,
  parseAdminIrlRedeemPrepareResponse,
  parseDeliveryPrepareResponse,
  parseIrlClaimPrepareResponse,
  parseIssueReceiptsResult,
  parseReceiptTransferPrepareResponse,
  parseRecoverDeliveryOrdersResult,
  parseRevealDudesResponse,
  parseStripeReceiptClaimResponse,
} from '../commerceResponses.ts';
import { decodeDeliveryRecoveryCursor } from '../deliveryRecoveryPagination.ts';
import { normalizeDropId } from '../deploymentCore.ts';
import {
  STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS,
  STRIPE_RECEIPT_CLAIM_START_PATH,
  STRIPE_RECEIPT_CLAIM_STATUS_PATH,
  parseStripeReceiptClaimPendingResponse,
  type StripeReceiptClaimStatusRequest,
} from '../stripeReceiptClaimWorkflow.ts';
import { checkoutRoute } from './checkout.ts';
import { validatedRoute } from './validatedRoute.ts';

type RevealDudesRequest = { owner: string; boxAssetId: string; dropId: string };
type IssueReceiptsRequest = { owner: string; deliveryId: number; signature: string; dropId: string };
export type AdminIrlRedeemFinalizeRequest = { requestId: string; dropId: string; transferSignature: string };

function decodeDeliveryRecovery(value: unknown, request: RecoverDeliveryOrdersRequest) {
  const result = parseRecoverDeliveryOrdersResult(value);
  if (!result) return null;
  if (request.dropId && result.results.some(item => item.dropId !== request.dropId)) return null;
  if (request.deliveryId !== undefined) {
    if (result.nextCursor !== undefined || result.results.length > 1) return null;
    const [item] = result.results;
    return !item || item.deliveryId === request.deliveryId ? result : null;
  }
  if (result.nextCursor === undefined) return null;
  if (typeof result.nextCursor === 'string') {
    const cursor = decodeDeliveryRecoveryCursor(result.nextCursor);
    if (!cursor || cursor.dropId !== (request.dropId ?? null) || cursor.force !== (request.force === true)) return null;
  }
  return result;
}

function decodeAdminFinalize(value: unknown, request: AdminIrlRedeemFinalizeRequest | AdminIrlRedeemFinalizeStatusRequest) {
  const result = parseAdminIrlRedeemFinalizeResult(value) ?? parseAdminIrlRedeemFinalizePendingResponse(value);
  if (!result) return null;
  // Malformed successes can be retried. A different operation must fail immediately.
  if (('processed' in result && 'requestId' in request &&
    (result.dropId !== request.dropId || result.requestId !== request.requestId)) ||
    ('operationId' in result && 'operationId' in request && result.operationId !== request.operationId)) {
    throw new Error('Invalid Admin IRL redeem finalization response');
  }
  return result;
}

function decodeStripeClaim(value: unknown) {
  return parseStripeReceiptClaimResponse(value) ?? parseStripeReceiptClaimPendingResponse(value);
}

export const commerceRoutes = {
  reveal: validatedRoute('/boxes/reveal', (value, request: RevealDudesRequest) =>
    parseRevealDudesResponse(value, normalizeDropId(request.dropId)), 65_000),
  checkout: checkoutRoute,
  deliveryPrepare: validatedRoute('/delivery/prepare', (value, _request: PrepareDeliveryRequest) =>
    parseDeliveryPrepareResponse(value), 65_000),
  transferPrepare: validatedRoute('/receipts/transfer/prepare', (value, request: PrepareReceiptTransferRequest) => {
    const result = parseReceiptTransferPrepareResponse(value);
    return result && result.dropId === normalizeDropId(request.dropId) &&
      result.certificateId === request.receiptAssetId.trim() ? result : null;
  }, 65_000),
  adminPrepare: validatedRoute('/admin/irl-redeem/prepare', (value, request: AdminIrlRedeemPrepareRequest) => {
    const result = parseAdminIrlRedeemPrepareResponse(value);
    return result && result.dropId === normalizeDropId(request.dropId) &&
      result.itemCount === request.itemIds.length ? result : null;
  }, 65_000),
  adminFinalize: validatedRoute('/admin/irl-redeem/finalize', (value, request: AdminIrlRedeemFinalizeRequest) =>
    decodeAdminFinalize(value, request), ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS),
  adminFinalizeStatus: validatedRoute(ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH, (value, request: AdminIrlRedeemFinalizeStatusRequest) =>
    decodeAdminFinalize(value, request), ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS),
  issue: validatedRoute('/delivery/receipts/issue', (value, request: IssueReceiptsRequest) => {
    const result = parseIssueReceiptsResult(value);
    return result?.deliveryId === request.deliveryId ? result : null;
  }, 65_000),
  recover: validatedRoute('/delivery/receipts/recover', decodeDeliveryRecovery, 65_000),
  claimPrepare: validatedRoute('/claims/irl/prepare', (value, _request: PrepareIrlClaimRequest) =>
    parseIrlClaimPrepareResponse(value), 65_000),
  stripeClaim: validatedRoute(STRIPE_RECEIPT_CLAIM_START_PATH, (value, _request: StripeReceiptClaimRequest) =>
    decodeStripeClaim(value), STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS),
  stripeClaimStatus: validatedRoute(STRIPE_RECEIPT_CLAIM_STATUS_PATH, (value, request: StripeReceiptClaimStatusRequest) => {
    const result = decodeStripeClaim(value);
    return result && 'operationId' in result && result.operationId !== request.operationId ? null : result;
  }, STRIPE_RECEIPT_CLAIM_HTTP_TIMEOUT_MS),
};
