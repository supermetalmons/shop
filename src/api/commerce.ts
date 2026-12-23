import { commerceRoutes, type AdminIrlRedeemFinalizeRequest } from '../../shared/api/commerce.ts';
import { resolveDropMaxFigureId } from '../../shared/dropFigureIds';
import { DMX_CHECKOUT_GUEST_HEADER, DMX_STRIPE_QUOTE_HEADER, isDmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import type {
  AdminIrlRedeemFinalizeResult,
  AdminIrlRedeemPreparedTxResponse,
  DeliverySelection,
  IssueReceiptsResult,
  PrepareDeliveryResponse,
  PrepareIrlClaimResponse,
  PrepareReceiptTransferRequest,
  PrepareReceiptTransferResponse,
  RecoverDeliveryOrdersArgs,
  RecoverDeliveryOrdersResult,
  RevealDudesResponse,
  RevealDudesSubmissionUnknownDetails,
  StripeCheckoutSessionRequest,
  StripeCheckoutSessionResponse,
  StripeReceiptClaimResult,
} from '../types';
import {
  FRONTEND_DROPS,
  normalizeDropId,
} from '../config/deployment';
import { isStripeReceiptClaimCode, requireStripeReceiptClaimCode } from '../../shared/stripeReceiptClaims.ts';
import {
  STRIPE_RECEIPT_CLAIM_OVERALL_TIMEOUT_MS,
  STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS,
  STRIPE_RECEIPT_CLAIM_REQUEST_HEADER,
  parseStripeReceiptClaimPendingResponse,
  type StripeReceiptClaimOperationId,
} from '../../shared/stripeReceiptClaimWorkflow.ts';
import {
  ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
  createAdminIrlRedeemFinalizeOperationId,
  parseAdminIrlRedeemFinalizePendingResponse,
  STRIPE_CHECKOUT_OPERATION_HEADER,
  type AdminIrlRedeemFinalizeOperationId,
  type AdminIrlRedeemFinalizeStatusRequest,
  type AdminIrlRedeemPrepareRequest,
  type StripeReceiptClaimRequest,
} from '../../shared/contracts.ts';
import { canonicalWalletAddress } from '../../shared/walletLifecycle.ts';
import { decodeDeliveryRecoveryCursor } from '../../shared/deliveryRecoveryPagination.ts';
import {
  isBase58Bytes,
  isNonZeroBase58Bytes,
} from '../../shared/solanaRpcProxy.ts';
import { endpoint } from './endpoint';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
  type AuthenticatedApiCallOptions,
} from './transport';
import {
  hasExactKeys,
  hasExactRequiredAndOptionalKeys,
  isRecord,
} from './validation';

export function parseRevealDudesResponse(
  value: unknown,
  dropId: string,
): RevealDudesResponse | null {
  const drop = FRONTEND_DROPS[dropId];
  if (
    !drop ||
    !isRecord(value) ||
    !hasExactKeys(value, ['signature', 'dudeIds']) ||
    typeof value.signature !== 'string' ||
    !isNonZeroBase58Bytes(value.signature, 64) ||
    !Array.isArray(value.dudeIds) ||
    value.dudeIds.length !== drop.itemsPerBox
  ) return null;
  const maxDudeId = resolveDropMaxFigureId(drop);
  const dudeIds: number[] = [];
  for (const id of value.dudeIds) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > maxDudeId) return null;
    dudeIds.push(id);
  }
  if (new Set(dudeIds).size !== dudeIds.length) return null;
  return { signature: value.signature, dudeIds };
}

export function parseRevealDudesSubmissionUnknownDetails(
  value: unknown,
  dropId: string,
): RevealDudesSubmissionUnknownDetails | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, ['kind', 'submission']) ||
    value.kind !== 'reveal-submission-unknown' ||
    !isRecord(value.submission) ||
    !hasExactKeys(value.submission, ['signature', 'recentBlockhash', 'dudeIds']) ||
    typeof value.submission.recentBlockhash !== 'string' ||
    !isNonZeroBase58Bytes(value.submission.recentBlockhash, 32)
  ) return null;
  const parsed = parseRevealDudesResponse({
    signature: value.submission.signature,
    dudeIds: value.submission.dudeIds,
  }, dropId);
  if (!parsed) return null;
  return {
    kind: 'reveal-submission-unknown',
    submission: {
      signature: parsed.signature,
      recentBlockhash: value.submission.recentBlockhash,
      dudeIds: parsed.dudeIds,
    },
  };
}

export function revealDudesSubmissionUnknownDetails(
  error: unknown,
  dropId: string,
): RevealDudesSubmissionUnknownDetails | null {
  if (!(error instanceof ProfileApiError)) return null;
  return parseRevealDudesSubmissionUnknownDetails(error.details, dropId);
}

function stripeCheckoutRequestQuantity(quantity: StripeCheckoutSessionRequest['quantity']): number | undefined {
  if (quantity === undefined) return undefined;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error('Stripe checkout quantity must be a positive integer');
  }
  return quantity;
}

type CheckoutIntent = StripeCheckoutSessionRequest & { expectedUnitAmountCents?: number };

function stripeCheckoutSessionPayload(args: StripeCheckoutSessionRequest): StripeCheckoutSessionRequest {
  const payload: StripeCheckoutSessionRequest = {
    dropId: args.dropId,
  };
  if (typeof args.variantKey === 'string' && args.variantKey.trim()) {
    payload.variantKey = args.variantKey.trim();
  }
  const quantity = stripeCheckoutRequestQuantity(args.quantity);
  if (quantity !== undefined) {
    payload.quantity = quantity;
  }
  if (typeof args.returnUrl === 'string' && args.returnUrl.trim()) {
    payload.returnUrl = args.returnUrl.trim();
  }
  return payload;
}

export type StripeCheckoutOperationState = {
  authSubject: string | null;
  key: string;
  operationId: string;
  request: CheckoutIntent;
};

export function stripeCheckoutOperationState(
  current: StripeCheckoutOperationState | null,
  args: CheckoutIntent,
  authSubject: string | null,
  createOperationId: () => string = () => crypto.randomUUID(),
): StripeCheckoutOperationState {
  const payload = stripeCheckoutSessionPayload(args);
  const normalizedAuthSubject = authSubject?.trim() || null;
  const key = JSON.stringify([
    payload.dropId,
    payload.variantKey ?? null,
    payload.quantity ?? null,
    payload.returnUrl?.split('#', 1)[0] ?? null,
    ...(args.expectedUnitAmountCents === undefined ? [] : [args.expectedUnitAmountCents]),
  ]);
  if (current?.key === key) {
    if (current.authSubject === normalizedAuthSubject) return current;
    if (current.authSubject === null && normalizedAuthSubject !== null) {
      return { ...current, authSubject: normalizedAuthSubject };
    }
  }
  return { authSubject: normalizedAuthSubject, key, operationId: createOperationId(), request: { ...args } };
}

export function stripeCheckoutOperationAfterFailure(
  current: StripeCheckoutOperationState | null,
  error: unknown,
): StripeCheckoutOperationState | null {
  if (!current) return null;
  return error instanceof ProfileApiError && !error.retrySameOperation ? null : current;
}

export function stripeCheckoutOperationWithCredential(
  current: StripeCheckoutOperationState,
  authSubject: string,
): StripeCheckoutOperationState {
  const subject = authSubject.trim();
  if (!subject || (current.authSubject !== null && current.authSubject !== subject)) {
    throw new ProfileApiError({
      code: 'auth-subject-changed',
      message: 'Your checkout session changed. Choose Checkout again.',
    });
  }
  return { ...current, authSubject: subject };
}

export function parseStripeCheckoutSessionResponse(value: unknown): StripeCheckoutSessionResponse | null {
  if (!isRecord(value) || !hasExactKeys(value, ['id', 'url', 'livemode'])) return null;
  if (
    typeof value.id !== 'string' || !/^cs_(?:test|live)_[A-Za-z0-9_]+$/.test(value.id) ||
    typeof value.url !== 'string' || !value.url ||
    typeof value.livemode !== 'boolean'
  ) return null;
  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  return { id: value.id, url: value.url, livemode: value.livemode };
}

export function parseDeliveryPrepareResponse(response: unknown): PrepareDeliveryResponse | null {
  if (
    !isRecord(response) ||
    !hasExactKeys(response, ['encodedTx', 'blockhashContextSlot', 'deliveryLamports', 'deliveryId']) ||
    typeof response.encodedTx !== 'string' ||
    response.encodedTx.length === 0 ||
    response.encodedTx.length > 16 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(response.encodedTx) ||
    !Number.isSafeInteger(response.blockhashContextSlot) ||
    Number(response.blockhashContextSlot) < 0 ||
    !Number.isSafeInteger(response.deliveryLamports) ||
    Number(response.deliveryLamports) < 0 ||
    !Number.isSafeInteger(response.deliveryId) ||
    Number(response.deliveryId) < 1 ||
    Number(response.deliveryId) >= 2 ** 31
  ) return null;
  return {
    encodedTx: response.encodedTx,
    blockhashContextSlot: Number(response.blockhashContextSlot),
    deliveryLamports: Number(response.deliveryLamports),
    deliveryId: Number(response.deliveryId),
  };
}

export function parseReceiptTransferPrepareResponse(response: unknown): PrepareReceiptTransferResponse | null {
  if (
    !isRecord(response) ||
    !hasExactKeys(response, ['encodedTx', 'dropId', 'certificateId']) ||
    typeof response.encodedTx !== 'string' ||
    response.encodedTx.length === 0 ||
    response.encodedTx.length > 16 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(response.encodedTx) ||
    typeof response.dropId !== 'string' ||
    normalizeDropId(response.dropId) !== response.dropId ||
    !FRONTEND_DROPS[response.dropId] ||
    typeof response.certificateId !== 'string' ||
    !isBase58Bytes(response.certificateId, 32)
  ) {
    return null;
  }
  return {
    encodedTx: response.encodedTx,
    dropId: response.dropId,
    certificateId: response.certificateId,
  };
}

export function parseAdminIrlRedeemPrepareResponse(value: unknown): AdminIrlRedeemPreparedTxResponse | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['encodedTx', 'requestId', 'dropId', 'adminWallet', 'itemCount', 'targetKind']) ||
    typeof value.encodedTx !== 'string' ||
    value.encodedTx.length === 0 ||
    value.encodedTx.length > 16 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value.encodedTx) ||
    typeof value.requestId !== 'string' ||
    !/^[A-Za-z0-9]{20}$/.test(value.requestId) ||
    typeof value.dropId !== 'string' ||
    normalizeDropId(value.dropId) !== value.dropId ||
    !FRONTEND_DROPS[value.dropId] ||
    typeof value.adminWallet !== 'string' ||
    !isBase58Bytes(value.adminWallet, 32) ||
    !Number.isSafeInteger(value.itemCount) ||
    Number(value.itemCount) < 1 ||
    Number(value.itemCount) > 32 ||
    (value.targetKind !== 'pack' && value.targetKind !== 'card_receipt') ||
    (value.targetKind === 'card_receipt' && value.itemCount !== 1)
  ) return null;
  return {
    encodedTx: value.encodedTx,
    requestId: value.requestId,
    dropId: value.dropId,
    adminWallet: value.adminWallet,
    itemCount: Number(value.itemCount),
    targetKind: value.targetKind,
  };
}

function isDeliveryId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
}

export function parseIssueReceiptsResult(value: unknown): IssueReceiptsResult | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['processed', 'deliveryId', 'receiptsMinted', 'receiptTxs', 'closeDeliveryTx']) ||
    value.processed !== true ||
    !isDeliveryId(value.deliveryId) ||
    !Number.isSafeInteger(value.receiptsMinted) ||
    Number(value.receiptsMinted) < 0 ||
    !Array.isArray(value.receiptTxs) ||
    !value.receiptTxs.every((signature) => typeof signature === 'string' && isNonZeroBase58Bytes(signature, 64)) ||
    (value.closeDeliveryTx !== null && (
      typeof value.closeDeliveryTx !== 'string' ||
      !isNonZeroBase58Bytes(value.closeDeliveryTx, 64)
    ))
  ) return null;
  return {
    processed: true,
    deliveryId: value.deliveryId,
    receiptsMinted: Number(value.receiptsMinted),
    receiptTxs: value.receiptTxs as string[],
    closeDeliveryTx: value.closeDeliveryTx as string | null,
  };
}

const DELIVERY_RECOVERY_OUTCOMES = new Set([
  'recovered',
  'failed',
  'lease_active',
  'attempt_capped',
  'not_eligible',
  'missing_delivery',
  'not_found',
  'skipped_status',
]);

export function parseRecoverDeliveryOrdersResult(value: unknown): RecoverDeliveryOrdersResult | null {
  if (
    !isRecord(value) ||
    !hasExactRequiredAndOptionalKeys(
      value,
      ['attempted', 'recovered', 'remainingProcessing', 'walletRecovery', 'results'],
      ['nextCheckAt', 'nextCursor'],
    ) ||
    !Number.isSafeInteger(value.attempted) || Number(value.attempted) < 0 ||
    !Number.isSafeInteger(value.recovered) || Number(value.recovered) < 0 ||
    !Number.isSafeInteger(value.remainingProcessing) || Number(value.remainingProcessing) < 0 ||
    (value.nextCheckAt !== undefined && (!Number.isFinite(value.nextCheckAt) || Number(value.nextCheckAt) < 0)) ||
    (value.nextCursor !== undefined && value.nextCursor !== null && !decodeDeliveryRecoveryCursor(value.nextCursor)) ||
    !isRecord(value.walletRecovery) ||
    !hasExactKeys(value.walletRecovery, ['remainingProcessing', 'nextCheckAt']) ||
    !Number.isSafeInteger(value.walletRecovery.remainingProcessing) ||
    Number(value.walletRecovery.remainingProcessing) < 0 ||
    (value.walletRecovery.nextCheckAt !== null && (
      !Number.isFinite(value.walletRecovery.nextCheckAt) ||
      Number(value.walletRecovery.nextCheckAt) < 0
    )) ||
    !Array.isArray(value.results)
  ) return null;
  for (const result of value.results) {
    if (
      !isRecord(result) ||
      !hasExactRequiredAndOptionalKeys(
        result,
        ['dropId', 'deliveryId', 'statusBefore', 'outcome', 'verification'],
        ['message', 'errorCode'],
      ) ||
      typeof result.dropId !== 'string' || normalizeDropId(result.dropId) !== result.dropId ||
      !FRONTEND_DROPS[result.dropId] ||
      !isDeliveryId(result.deliveryId) ||
      typeof result.statusBefore !== 'string' || !result.statusBefore || result.statusBefore.length > 64 ||
      typeof result.outcome !== 'string' || !DELIVERY_RECOVERY_OUTCOMES.has(result.outcome) ||
      result.verification !== 'delivery_pda' ||
      (result.message !== undefined && (typeof result.message !== 'string' || result.message.length > 300)) ||
      (result.errorCode !== undefined && (typeof result.errorCode !== 'string' || result.errorCode.length > 64))
    ) return null;
  }
  if (
    value.remainingProcessing !== value.walletRecovery.remainingProcessing ||
    (value.nextCheckAt === undefined
      ? value.walletRecovery.nextCheckAt !== null
      : value.nextCheckAt !== value.walletRecovery.nextCheckAt)
  ) return null;
  return value as RecoverDeliveryOrdersResult;
}

export function parseAdminIrlRedeemFinalizeResult(value: unknown): AdminIrlRedeemFinalizeResult | null {
  if (
    !isRecord(value) ||
    !hasExactRequiredAndOptionalKeys(
      value,
      ['processed', 'dropId', 'requestId', 'receiptTxs', 'claimCodes', 'boxes', 'cards'],
      ['deliveryId'],
    ) ||
    value.processed !== true ||
    typeof value.dropId !== 'string' || normalizeDropId(value.dropId) !== value.dropId || !FRONTEND_DROPS[value.dropId] ||
    typeof value.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(value.requestId) ||
    (value.deliveryId !== undefined && (!Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) < 1)) ||
    !Array.isArray(value.receiptTxs) ||
    !value.receiptTxs.every((signature) => isNonZeroBase58Bytes(signature, 64)) ||
    new Set(value.receiptTxs).size !== value.receiptTxs.length ||
    !Array.isArray(value.claimCodes) ||
    !value.claimCodes.every(isStripeReceiptClaimCode) ||
    new Set(value.claimCodes).size !== value.claimCodes.length ||
    !Array.isArray(value.boxes) ||
    !Array.isArray(value.cards)
  ) return null;
  for (const box of value.boxes) {
    if (
      !isRecord(box) ||
      !hasExactRequiredAndOptionalKeys(box, ['boxId'], ['receiptAssetId', 'claimCode', 'dudeIds']) ||
      !Number.isSafeInteger(box.boxId) || Number(box.boxId) < 1 || Number(box.boxId) > 0xffff_ffff ||
      (box.receiptAssetId !== undefined && !isBase58Bytes(box.receiptAssetId, 32)) ||
      (box.claimCode !== undefined && !isStripeReceiptClaimCode(box.claimCode)) ||
      (box.dudeIds !== undefined && (
        !Array.isArray(box.dudeIds) ||
        !box.dudeIds.every((id) => Number.isSafeInteger(id) && Number(id) > 0 && Number(id) <= 0xffff) ||
        new Set(box.dudeIds).size !== box.dudeIds.length
      ))
    ) return null;
  }
  for (const card of value.cards) {
    if (
      !isRecord(card) ||
      !hasExactRequiredAndOptionalKeys(card, ['figureId', 'receiptAssetId'], ['claimCode']) ||
      !Number.isSafeInteger(card.figureId) || Number(card.figureId) < 1 || Number(card.figureId) > 0xffff_ffff ||
      !isBase58Bytes(card.receiptAssetId, 32) ||
      (card.claimCode !== undefined && !isStripeReceiptClaimCode(card.claimCode))
    ) return null;
  }
  return value as AdminIrlRedeemFinalizeResult;
}

export function parseIrlClaimPrepareResponse(response: unknown): PrepareIrlClaimResponse | null {
  if (
    !isRecord(response) ||
    !hasExactKeys(response, [
      'encodedTx',
      'blockhashContextSlot',
      'dropId',
      'certificates',
      'certificateId',
      'message',
    ]) ||
    typeof response.dropId !== 'string'
  ) {
    return null;
  }
  const drop = FRONTEND_DROPS[response.dropId];
  if (
    typeof response.encodedTx !== 'string' ||
    response.encodedTx.length === 0 ||
    response.encodedTx.length > 16 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(response.encodedTx) ||
    !Number.isSafeInteger(response.blockhashContextSlot) ||
    Number(response.blockhashContextSlot) < 0 ||
    normalizeDropId(response.dropId) !== response.dropId ||
    !drop ||
    !Array.isArray(response.certificates) ||
    response.certificates.length === 0 ||
    response.certificates.length !== drop.itemsPerBox ||
    !response.certificates.every((id) =>
      Number.isSafeInteger(id) &&
      Number(id) > 0 &&
      Number(id) <= resolveDropMaxFigureId(drop)
    ) ||
    new Set(response.certificates).size !== response.certificates.length ||
    typeof response.certificateId !== 'string' ||
    !isBase58Bytes(response.certificateId, 32) ||
    typeof response.message !== 'string' ||
    response.message.length === 0 ||
    response.message.length > 512
  ) {
    return null;
  }
  return {
    encodedTx: response.encodedTx,
    blockhashContextSlot: Number(response.blockhashContextSlot),
    dropId: response.dropId,
    certificates: response.certificates as number[],
    certificateId: response.certificateId,
    message: response.message,
  };
}

export function parseStripeReceiptClaimResponse(value: unknown): StripeReceiptClaimResult | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(
    value,
    ['processed', 'dropId', 'deliveryId', 'receiptsTransferred', 'receiptTxs'],
    ['receiptKind', 'figureIds', 'receiptAssetIds'],
  )) return null;
  if (
    value.processed !== true ||
    typeof value.dropId !== 'string' ||
    normalizeDropId(value.dropId) !== value.dropId ||
    !FRONTEND_DROPS[value.dropId] ||
    !Number.isSafeInteger(value.deliveryId) ||
    Number(value.deliveryId) < 1 ||
    !Number.isSafeInteger(value.receiptsTransferred) ||
    Number(value.receiptsTransferred) < 1 ||
    !Array.isArray(value.receiptTxs) ||
    !value.receiptTxs.every((signature) => typeof signature === 'string' && isBase58Bytes(signature, 64)) ||
    (value.receiptKind !== undefined && value.receiptKind !== 'box' && value.receiptKind !== 'figure') ||
    (value.figureIds !== undefined && (
      !Array.isArray(value.figureIds) ||
      !value.figureIds.every((figureId) => Number.isSafeInteger(figureId) && Number(figureId) > 0) ||
      new Set(value.figureIds).size !== value.figureIds.length
    )) ||
    (value.receiptAssetIds !== undefined && (
      !Array.isArray(value.receiptAssetIds) ||
      !value.receiptAssetIds.every((assetId) => typeof assetId === 'string' && isBase58Bytes(assetId, 32)) ||
      new Set(value.receiptAssetIds).size !== value.receiptAssetIds.length
    ))
  ) return null;
  return {
    processed: true,
    dropId: value.dropId,
    deliveryId: Number(value.deliveryId),
    receiptsTransferred: Number(value.receiptsTransferred),
    receiptTxs: value.receiptTxs as string[],
    ...(value.receiptKind ? { receiptKind: value.receiptKind as 'box' | 'figure' } : {}),
    ...(value.figureIds ? { figureIds: value.figureIds as number[] } : {}),
    ...(value.receiptAssetIds ? { receiptAssetIds: value.receiptAssetIds as string[] } : {}),
  };
}

const reveal = endpoint(commerceRoutes.reveal, (value, request) =>
  parseRevealDudesResponse(value, request.dropId), 'Invalid reveal response');
const checkout = endpoint(commerceRoutes.checkout, parseStripeCheckoutSessionResponse, 'Invalid Stripe checkout session response');
const deliveryPrepare = endpoint(commerceRoutes.deliveryPrepare, parseDeliveryPrepareResponse, 'Invalid delivery preparation response');
const transferPrepare = endpoint(commerceRoutes.transferPrepare, (value, request) => {
  const result = parseReceiptTransferPrepareResponse(value);
  return result && result.dropId === normalizeDropId(request.dropId) &&
    result.certificateId === request.receiptAssetId.trim() ? result : null;
}, 'Invalid receipt transfer transaction response');
const claimPrepare = endpoint(commerceRoutes.claimPrepare, parseIrlClaimPrepareResponse, 'Invalid IRL claim transaction response');

const adminPrepare = endpoint(commerceRoutes.adminPrepare, (value, request) => {
  const result = parseAdminIrlRedeemPrepareResponse(value);
  return result && result.dropId === request.dropId && result.itemCount === request.itemIds.length ? result : null;
}, 'Invalid Admin IRL redeem preparation response');

const issue = endpoint(commerceRoutes.issue, (value, request) => {
  const result = parseIssueReceiptsResult(value);
  return result?.deliveryId === request.deliveryId ? result : null;
}, 'Invalid receipt issuance response');

const recover = endpoint(commerceRoutes.recover, (value, request) => {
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
}, 'Invalid delivery recovery response');

class InvalidFinalizeResponse extends Error {}

function parseAdminFinalize(value: unknown) {
  const response = parseAdminIrlRedeemFinalizeResult(value) ?? parseAdminIrlRedeemFinalizePendingResponse(value);
  if (!response) throw new InvalidFinalizeResponse('Invalid Admin IRL redeem finalization response');
  return response;
}

function parseStripeClaim(value: unknown) {
  return parseStripeReceiptClaimResponse(value) ?? parseStripeReceiptClaimPendingResponse(value);
}

const adminFinalize = endpoint(commerceRoutes.adminFinalize, parseAdminFinalize);
const adminFinalizeStatus = endpoint(commerceRoutes.adminFinalizeStatus, parseAdminFinalize);
const stripeClaim = endpoint(commerceRoutes.stripeClaim, parseStripeClaim, 'Invalid Stripe receipt claim response');
const stripeClaimStatus = endpoint(commerceRoutes.stripeClaimStatus, parseStripeClaim, 'Invalid Stripe receipt claim response');

type WorkflowPollingDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  overallTimeoutMs: number;
};

const defaultAdminIrlRedeemFinalizePollingDependencies: WorkflowPollingDependencies = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  overallTimeoutMs: ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS,
};

function isRawWorkflowTransportError(error: unknown): boolean {
  if (
    error instanceof ProfileApiError &&
    error.code === 'deadline-exceeded' &&
    error.status === undefined
  ) return error.retrySameOperation;
  if (error instanceof TypeError) return true;
  return error instanceof DOMException && (
    error.name === 'AbortError' ||
    error.name === 'NetworkError' ||
    error.name === 'TimeoutError'
  );
}

function adminIrlRedeemFinalizeRetryTarget(
  error: unknown,
): 'same-request' | 'start-request' | null {
  if (
    error instanceof ProfileApiError &&
    error.recovery === ADMIN_IRL_REDEEM_FINALIZE_RECOVERY
  ) return 'start-request';
  if (isRawWorkflowTransportError(error)) return 'same-request';
  if (error instanceof ProfileApiError) return error.retrySameOperation ? 'same-request' : null;
  return error instanceof Error && (error as Error & { code?: unknown }).code === 'unavailable'
    ? 'same-request'
    : null;
}

function adminIrlRedeemFinalizeDeadlineError(): ProfileApiError {
  return new ProfileApiError({
    code: 'deadline-exceeded',
    message: 'Profile API request timed out.',
    retrySameOperation: true,
  });
}

function adminIrlRedeemFinalizeRemainingMs(
  deadlineAt: number,
  dependencies: WorkflowPollingDependencies,
): number {
  const remainingMs = Math.ceil(deadlineAt - dependencies.now());
  if (remainingMs <= 0) throw adminIrlRedeemFinalizeDeadlineError();
  return remainingMs;
}

async function waitForAdminIrlRedeemFinalizePoll(
  deadlineAt: number,
  dependencies: WorkflowPollingDependencies,
  retryAfterMs = ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
): Promise<void> {
  const remainingMs = adminIrlRedeemFinalizeRemainingMs(deadlineAt, dependencies);
  const delayMs = Number.isFinite(retryAfterMs)
    ? Math.max(
        ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
        Math.min(60_000, Math.floor(retryAfterMs)),
      )
    : ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS;
  if (remainingMs <= delayMs) {
    await dependencies.sleep(remainingMs);
    throw adminIrlRedeemFinalizeDeadlineError();
  }
  await dependencies.sleep(delayMs);
}

export function createCommerceApiClient(
  callProfileApi: AuthenticatedApiCall = defaultCallProfileApi,
  adminIrlRedeemFinalizePollingOverrides: Partial<WorkflowPollingDependencies> = {},
  stripeReceiptClaimPollingOverrides: Partial<WorkflowPollingDependencies> = {},
) {
  const adminIrlRedeemFinalizePolling = {
    ...defaultAdminIrlRedeemFinalizePollingDependencies,
    ...adminIrlRedeemFinalizePollingOverrides,
  };
  const stripeReceiptClaimPolling = {
    ...defaultAdminIrlRedeemFinalizePollingDependencies,
    overallTimeoutMs: STRIPE_RECEIPT_CLAIM_OVERALL_TIMEOUT_MS,
    ...stripeReceiptClaimPollingOverrides,
  };
  async function revealDudes(
    owner: string,
    boxAssetId: string,
    dropId: string,
  ): Promise<RevealDudesResponse> {
    return reveal(callProfileApi, { owner, boxAssetId, dropId: normalizeDropId(dropId) });
  }
  async function createStripeCheckoutSession(
    args: CheckoutIntent,
    operationId: string,
    onCredential?: (authSubject: string) => void,
  ): Promise<StripeCheckoutSessionResponse & { authSubject: string }> {
    const credential: { authSubject?: string } = {};
    const session = await checkout(
      callProfileApi,
      stripeCheckoutSessionPayload(args),
      credential,
      {
        headers: { [STRIPE_CHECKOUT_OPERATION_HEADER]: operationId,
          ...(args.expectedUnitAmountCents !== undefined && { [DMX_STRIPE_QUOTE_HEADER]: String(args.expectedUnitAmountCents) }) },
        ...(isDmxStripeDropId(args.dropId) && { dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER }),
        ...(onCredential ? { onCredential } : {}),
        replaySafe: true,
      },
    );
    if (!credential.authSubject) throw new Error('Invalid Stripe checkout session response');
    return { ...session, authSubject: credential.authSubject };
  }
  async function requestDeliveryTx(
    owner: string,
    selection: DeliverySelection,
    dropId: string,
  ): Promise<PrepareDeliveryResponse> {
    return deliveryPrepare(callProfileApi, {
      owner,
      dropId,
      itemIds: selection.itemIds,
      addressId: selection.addressId,
    });
  }

  async function prepareReceiptTransferTx(args: PrepareReceiptTransferRequest): Promise<PrepareReceiptTransferResponse> {
    return transferPrepare(callProfileApi, { ...args });
  }

  async function prepareAdminIrlRedeemTx(args: AdminIrlRedeemPrepareRequest): Promise<AdminIrlRedeemPreparedTxResponse> {
    return adminPrepare(callProfileApi, { ...args, dropId: normalizeDropId(args.dropId) });
  }

  async function finalizeAdminIrlRedeem(args: AdminIrlRedeemFinalizeRequest): Promise<AdminIrlRedeemFinalizeResult> {
    const startRequest = { ...args };
    const deadlineAt = adminIrlRedeemFinalizePolling.now() + adminIrlRedeemFinalizePolling.overallTimeoutMs;
    let operationId: AdminIrlRedeemFinalizeOperationId | undefined;
    let statusRequest: AdminIrlRedeemFinalizeStatusRequest | undefined;
    let authSubject: string | undefined;
    const onCredential = (nextAuthSubject: string) => {
      if (authSubject === undefined) {
        authSubject = nextAuthSubject;
      } else if (authSubject !== nextAuthSubject) {
        throw new ProfileApiError({
          code: 'auth-subject-changed',
          message: 'Authentication changed. Please retry.',
        });
      }
    };

    for (;;) {
      let response: Awaited<ReturnType<typeof adminFinalize>>;
      let responseStatus: number | undefined;
      try {
        const options: AuthenticatedApiCallOptions = {
          onCredential,
          onResponseStatus: (status) => { responseStatus = status; },
          replaySafe: true,
          timeoutMs: Math.min(
            commerceRoutes.adminFinalize.timeoutMs,
            adminIrlRedeemFinalizeRemainingMs(deadlineAt, adminIrlRedeemFinalizePolling),
          ),
        };
        response = statusRequest
          ? await adminFinalizeStatus(callProfileApi, statusRequest, undefined, options)
          : await adminFinalize(callProfileApi, startRequest, undefined, options);
      } catch (error) {
        if (error instanceof InvalidFinalizeResponse && (responseStatus === 200 || responseStatus === 202)) {
          await waitForAdminIrlRedeemFinalizePoll(deadlineAt, adminIrlRedeemFinalizePolling);
          continue;
        }
        const retryTarget = adminIrlRedeemFinalizeRetryTarget(error);
        if (!retryTarget) throw error;
        if (retryTarget === 'start-request') statusRequest = undefined;
        await waitForAdminIrlRedeemFinalizePoll(
          deadlineAt,
          adminIrlRedeemFinalizePolling,
          error instanceof ProfileApiError ? error.retryAfterMs : undefined,
        );
        continue;
      }

      if ('processed' in response) {
        if (
          responseStatus !== 200 ||
          response.dropId !== startRequest.dropId ||
          response.requestId !== startRequest.requestId
        ) {
          throw new Error('Invalid Admin IRL redeem finalization response');
        }
        return response;
      }

      if (responseStatus !== 202) {
        throw new Error('Invalid Admin IRL redeem finalization response');
      }
      if (operationId === undefined) {
        const staffWallet = canonicalWalletAddress(authSubject);
        const expectedOperationId = staffWallet
          ? await createAdminIrlRedeemFinalizeOperationId([
              startRequest.dropId,
              startRequest.requestId,
              startRequest.transferSignature,
              staffWallet,
            ])
          : undefined;
        if (response.operationId !== expectedOperationId) {
          throw new Error('Invalid Admin IRL redeem finalization response');
        }
      } else if (operationId !== response.operationId) {
        throw new Error('Invalid Admin IRL redeem finalization response');
      }
      operationId = response.operationId;
      statusRequest = { operationId };
      await waitForAdminIrlRedeemFinalizePoll(deadlineAt, adminIrlRedeemFinalizePolling);
    }
  }

  async function issueReceipts(
    owner: string,
    deliveryId: number,
    signature: string,
    dropId: string,
  ): Promise<IssueReceiptsResult> {
    return issue(callProfileApi, { owner, deliveryId, signature, dropId });
  }

  async function recoverMyDeliveryOrders(args: RecoverDeliveryOrdersArgs = {}): Promise<RecoverDeliveryOrdersResult> {
    const dropId = args.dropId?.trim().toLowerCase();
    const force = args.force === true ? { force: true } : {};
    if (args.deliveryId !== undefined) {
      if (!dropId || args.cursor !== undefined || !isDeliveryId(args.deliveryId)) {
        throw new Error('Invalid targeted delivery recovery request');
      }
      return recover(callProfileApi, { dropId, deliveryId: args.deliveryId, ...force });
    }
    return recover(callProfileApi, { ...(dropId ? { dropId } : {}), ...force, cursor: args.cursor ?? null });
  }

  async function requestClaimTx(
    owner: string,
    code: string,
  ): Promise<PrepareIrlClaimResponse> {
    return claimPrepare(callProfileApi, { owner, code });
  }

  async function claimStripeReceipt(args: StripeReceiptClaimRequest): Promise<StripeReceiptClaimResult> {
    const recipient = canonicalWalletAddress(args.recipient.trim());
    if (!recipient) throw new Error('Invalid receiver address');
    const startRequest = Object.freeze({ code: requireStripeReceiptClaimCode(args.code), recipient });
    const startHeaders = Object.freeze({ [STRIPE_RECEIPT_CLAIM_REQUEST_HEADER]: crypto.randomUUID() });
    const deadlineAt = stripeReceiptClaimPolling.now() + stripeReceiptClaimPolling.overallTimeoutMs;
    let operationId: StripeReceiptClaimOperationId | undefined;
    let credentialRetryDelayMs: number = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
    const remainingMs = () => {
      const remaining = Math.ceil(deadlineAt - stripeReceiptClaimPolling.now());
      if (remaining <= 0) {
        throw new ProfileApiError({
          code: 'deadline-exceeded',
          message: 'Claim is still processing. Retry with the same code and receiver.',
          retrySameOperation: true,
        });
      }
      return remaining;
    };
    const waitForPoll = async (retryAfterMs = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS) => {
      const delayMs = Number.isFinite(retryAfterMs)
        ? Math.max(STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS, Math.floor(retryAfterMs))
        : STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
      await stripeReceiptClaimPolling.sleep(Math.min(delayMs, remainingMs()));
      remainingMs();
    };

    for (;;) {
      let response: Awaited<ReturnType<typeof stripeClaim>>;
      let responseStatus: number | undefined;
      const timeoutMs = Math.min(commerceRoutes.stripeClaim.timeoutMs, remainingMs());
      try {
        const options: AuthenticatedApiCallOptions = {
          onResponseStatus: (status) => { responseStatus = status; },
          replaySafe: true,
          timeoutMs,
        };
        response = operationId
          ? await stripeClaimStatus(callProfileApi, { ...startRequest, operationId }, undefined, options)
          : await stripeClaim(callProfileApi, startRequest, undefined, { ...options, headers: startHeaders });
      } catch (error) {
        const credentialError = error instanceof Error && !(error instanceof ProfileApiError)
          ? error as Error & { code?: string; retryAfterMs?: number } : undefined;
        const retryableCredential = credentialError?.code === 'unavailable' || credentialError?.code === 'resource-exhausted';
        const retryable = isRawWorkflowTransportError(error) || (error instanceof ProfileApiError
          ? error.retrySameOperation || (error.code === 'auth-subject-changed' && error.status === undefined)
          : retryableCredential);
        if (!retryable) throw error;
        const retryAfterMs = retryableCredential
          ? Math.max(credentialRetryDelayMs, credentialError?.retryAfterMs ?? 0)
          : error instanceof ProfileApiError ? error.retryAfterMs : undefined;
        if (retryableCredential) credentialRetryDelayMs = Math.min(60_000, credentialRetryDelayMs * 2);
        await waitForPoll(retryAfterMs);
        continue;
      }
      credentialRetryDelayMs = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
      if ('processed' in response) {
        if (responseStatus !== 200) throw new Error('Invalid Stripe receipt claim response');
        return response;
      }
      if (responseStatus !== 202 || (operationId !== undefined && response.operationId !== operationId)) {
        throw new Error('Invalid Stripe receipt claim response');
      }
      operationId = response.operationId;
      await waitForPoll(response.retryAfterMs);
    }
  }


  return {
    claimStripeReceipt,
    createStripeCheckoutSession,
    finalizeAdminIrlRedeem,
    issueReceipts,
    prepareAdminIrlRedeemTx,
    prepareReceiptTransferTx,
    recoverMyDeliveryOrders,
    requestClaimTx,
    requestDeliveryTx,
    revealDudes,
  };
}

const commerceApiClient = createCommerceApiClient();

export const {
  claimStripeReceipt,
  createStripeCheckoutSession,
  finalizeAdminIrlRedeem,
  issueReceipts,
  prepareAdminIrlRedeemTx,
  prepareReceiptTransferTx,
  recoverMyDeliveryOrders,
  requestClaimTx,
  requestDeliveryTx,
  revealDudes,
} = commerceApiClient;
