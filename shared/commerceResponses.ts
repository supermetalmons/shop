import type {
  AdminIrlRedeemFinalizeResult,
  AdminIrlRedeemPreparedTxResponse,
  IssueReceiptsResult,
  PrepareDeliveryResponse,
  PrepareIrlClaimResponse,
  PrepareReceiptTransferResponse,
  RecoverDeliveryOrdersResult,
  RevealDudesResponse,
  RevealDudesSubmissionUnknownDetails,
  StripeReceiptClaimResult,
} from './contracts.ts';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './api/validation.ts';
import { decodeDeliveryRecoveryCursor } from './deliveryRecoveryPagination.ts';
import { normalizeDropId } from './deploymentCore.ts';
import { getDeploymentDrop } from './deploymentRegistry.ts';
import { resolveDropMaxFigureId } from './dropFigureIds.ts';
import { isPositiveSafeInteger } from './positiveInteger.ts';
import { isBase58Bytes, isNonZeroBase58Bytes } from './solanaRpcProxy.ts';
import { isStripeReceiptClaimCode } from './stripeReceiptClaims.ts';

function responseDrop(dropId: string) {
  return normalizeDropId(dropId) === dropId ? getDeploymentDrop(dropId) : undefined;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isEncodedTransaction(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function packFigureIds(dropId: string, value: unknown): number[] | null {
  const drop = responseDrop(dropId);
  if (!drop || !Array.isArray(value) || value.length !== drop.itemsPerBox) return null;
  const maximum = resolveDropMaxFigureId(drop);
  const ids = new Set<number>();
  for (const id of value) {
    if (!isPositiveSafeInteger(id) || id > maximum || ids.has(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

export function parseRevealDudesResponse(
  value: unknown,
  dropId: string,
): RevealDudesResponse | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['signature', 'dudeIds']) ||
    !isNonZeroBase58Bytes(value.signature, 64)
  ) return null;
  const dudeIds = packFigureIds(dropId, value.dudeIds);
  return dudeIds ? { signature: value.signature, dudeIds } : null;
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

export function parseDeliveryPrepareResponse(response: unknown): PrepareDeliveryResponse | null {
  if (
    !isRecord(response) ||
    !hasExactKeys(response, ['encodedTx', 'blockhashContextSlot', 'deliveryLamports', 'deliveryId']) ||
    !isEncodedTransaction(response.encodedTx) ||
    !isNonNegativeSafeInteger(response.blockhashContextSlot) ||
    !isNonNegativeSafeInteger(response.deliveryLamports) ||
    !isPositiveSafeInteger(response.deliveryId) ||
    response.deliveryId >= 2 ** 31
  ) return null;
  return {
    encodedTx: response.encodedTx,
    blockhashContextSlot: response.blockhashContextSlot,
    deliveryLamports: response.deliveryLamports,
    deliveryId: response.deliveryId,
  };
}

export function parseReceiptTransferPrepareResponse(response: unknown): PrepareReceiptTransferResponse | null {
  if (
    !isRecord(response) ||
    !hasExactKeys(response, ['encodedTx', 'dropId', 'certificateId']) ||
    !isEncodedTransaction(response.encodedTx) ||
    typeof response.dropId !== 'string' ||
    !responseDrop(response.dropId) ||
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
    !isEncodedTransaction(value.encodedTx) ||
    typeof value.requestId !== 'string' ||
    !/^[A-Za-z0-9]{20}$/.test(value.requestId) ||
    typeof value.dropId !== 'string' ||
    !responseDrop(value.dropId) ||
    !isBase58Bytes(value.adminWallet, 32) ||
    !isPositiveSafeInteger(value.itemCount) ||
    value.itemCount > 32 ||
    (value.targetKind !== 'pack' && value.targetKind !== 'card_receipt') ||
    (value.targetKind === 'card_receipt' && value.itemCount !== 1)
  ) return null;
  return {
    encodedTx: value.encodedTx,
    requestId: value.requestId,
    dropId: value.dropId,
    adminWallet: value.adminWallet,
    itemCount: value.itemCount,
    targetKind: value.targetKind,
  };
}

export function isDeliveryId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
}

export function parseIssueReceiptsResult(value: unknown): IssueReceiptsResult | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['processed', 'deliveryId', 'receiptsMinted', 'receiptTxs', 'closeDeliveryTx']) ||
    value.processed !== true ||
    !isDeliveryId(value.deliveryId) ||
    !isNonNegativeSafeInteger(value.receiptsMinted) ||
    !Array.isArray(value.receiptTxs) ||
    !value.receiptTxs.every((signature) => isNonZeroBase58Bytes(signature, 64)) ||
    (value.closeDeliveryTx !== null && !isNonZeroBase58Bytes(value.closeDeliveryTx, 64))
  ) return null;
  return {
    processed: true,
    deliveryId: value.deliveryId,
    receiptsMinted: value.receiptsMinted,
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
    !isNonNegativeSafeInteger(value.attempted) ||
    !isNonNegativeSafeInteger(value.recovered) ||
    !isNonNegativeSafeInteger(value.remainingProcessing) ||
    (value.nextCheckAt !== undefined && (!Number.isFinite(value.nextCheckAt) || Number(value.nextCheckAt) < 0)) ||
    (value.nextCursor !== undefined && value.nextCursor !== null && !decodeDeliveryRecoveryCursor(value.nextCursor)) ||
    !isRecord(value.walletRecovery) ||
    !hasExactKeys(value.walletRecovery, ['remainingProcessing', 'nextCheckAt']) ||
    !isNonNegativeSafeInteger(value.walletRecovery.remainingProcessing) ||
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
      typeof result.dropId !== 'string' ||
      !responseDrop(result.dropId) ||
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
    typeof value.dropId !== 'string' || !responseDrop(value.dropId) ||
    typeof value.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(value.requestId) ||
    (value.deliveryId !== undefined && !isPositiveSafeInteger(value.deliveryId)) ||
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
      !isPositiveSafeInteger(box.boxId) || box.boxId > 0xffff_ffff ||
      (box.receiptAssetId !== undefined && !isBase58Bytes(box.receiptAssetId, 32)) ||
      (box.claimCode !== undefined && !isStripeReceiptClaimCode(box.claimCode)) ||
      (box.dudeIds !== undefined && (
        !Array.isArray(box.dudeIds) ||
        !box.dudeIds.every((id) => isPositiveSafeInteger(id) && id <= 0xffff) ||
        new Set(box.dudeIds).size !== box.dudeIds.length
      ))
    ) return null;
  }
  for (const card of value.cards) {
    if (
      !isRecord(card) ||
      !hasExactRequiredAndOptionalKeys(card, ['figureId', 'receiptAssetId'], ['claimCode']) ||
      !isPositiveSafeInteger(card.figureId) || card.figureId > 0xffff_ffff ||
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
  const certificates = packFigureIds(response.dropId, response.certificates);
  if (
    !isEncodedTransaction(response.encodedTx) ||
    !isNonNegativeSafeInteger(response.blockhashContextSlot) ||
    !certificates?.length ||
    !isBase58Bytes(response.certificateId, 32) ||
    typeof response.message !== 'string' ||
    response.message.length === 0 ||
    response.message.length > 512
  ) {
    return null;
  }
  return {
    encodedTx: response.encodedTx,
    blockhashContextSlot: response.blockhashContextSlot,
    dropId: response.dropId,
    certificates,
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
    !responseDrop(value.dropId) ||
    !isPositiveSafeInteger(value.deliveryId) ||
    !isPositiveSafeInteger(value.receiptsTransferred) ||
    !Array.isArray(value.receiptTxs) ||
    !value.receiptTxs.every((signature) => isBase58Bytes(signature, 64)) ||
    (value.receiptKind !== undefined && value.receiptKind !== 'box' && value.receiptKind !== 'figure') ||
    (value.figureIds !== undefined && (
      !Array.isArray(value.figureIds) ||
      !value.figureIds.every(isPositiveSafeInteger) ||
      new Set(value.figureIds).size !== value.figureIds.length
    )) ||
    (value.receiptAssetIds !== undefined && (
      !Array.isArray(value.receiptAssetIds) ||
      !value.receiptAssetIds.every((assetId) => isBase58Bytes(assetId, 32)) ||
      new Set(value.receiptAssetIds).size !== value.receiptAssetIds.length
    ))
  ) return null;
  return {
    processed: true,
    dropId: value.dropId,
    deliveryId: value.deliveryId,
    receiptsTransferred: value.receiptsTransferred,
    receiptTxs: value.receiptTxs as string[],
    ...(value.receiptKind ? { receiptKind: value.receiptKind as 'box' | 'figure' } : {}),
    ...(value.figureIds ? { figureIds: value.figureIds as number[] } : {}),
    ...(value.receiptAssetIds ? { receiptAssetIds: value.receiptAssetIds as string[] } : {}),
  };
}
