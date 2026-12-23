import type { StripeReceiptClaimResult } from '../../../../shared/contracts.js';
import { stripeAssignedIrlClaimForBox } from '../../../../shared/stripeReceiptClaims.js';
import type { ApiErrorCode } from './dataAccess.js';
import type { StartedClaim } from './stripeReceiptClaimStore.js';
import { StripeReceiptClaimError } from './stripeReceiptClaimErrors.js';
import { dropDeliveryOrderPath } from './dropPaths.js';

export const RECEIPT_CLAIM_WORKFLOW_FIELD = 'receiptClaimWorkflowV1';
export const RECEIPT_CLAIM_WORKFLOW_WINDOW_MS = 15 * 60_000;
export const RECEIPT_CLAIM_WORKFLOW_DISPATCH_LEASE_MS = 30_000;

export type ReceiptClaimWorkflowError = { code: ApiErrorCode; message: string; retryable: boolean };
export type ReceiptClaimWorkflowSubmission = {
  signature: string;
  signedTransactionBase64: string;
  blockhash: string;
  lastValidBlockHeight: number;
  preparedAtMs: number;
  target: {
    flow: 'direct_figure' | 'openable_pack' | 'legacy_pack';
    receiptAssetId: string;
    figureIds: number[];
    dropId: string;
    network: 'mainnet-beta' | 'devnet';
    programId: string;
    collectionMint: string;
    receiptsMerkleTree: string;
    adminWallet: string;
  };
  status: 'prepared' | 'confirmed' | 'not_landed';
};

export type ReceiptClaimWorkflowState = {
  version: 1;
  operationId: string;
  requestId: string;
  requestIds: string[];
  generation: number;
  recipient: string;
  phase: 'pending' | 'complete' | 'failed' | 'manual_review';
  createdAtMs: number;
  deadlineAtMs: number;
  nextAttemptAtMs: number | null;
  dispatchLeaseUntilMs: number | null;
  claim: StartedClaim;
  submission?: ReceiptClaimWorkflowSubmission;
  submissionHistory: ReceiptClaimWorkflowSubmission[];
  result?: Omit<StripeReceiptClaimResult, 'receiptTxs'> & { receiptTxs?: string[] };
  error?: ReceiptClaimWorkflowError;
};

export type ReceiptClaimWorkflowSnapshot = { code: string; started: StartedClaim; operation: ReceiptClaimWorkflowState };
export type ReceiptClaimWorkflowPayload = { version: 1; operationId: string; generation: number };

export function receiptClaimSignatures({ started, operation }: ReceiptClaimWorkflowSnapshot, signature?: string): string[] {
  const rejected = new Set([
    ...operation.submissionHistory.filter((entry) => entry.status === 'not_landed').map((entry) => entry.signature),
    ...started.receiptTxSubmissions.filter((entry) => entry.status === 'not_landed').map((entry) => entry.signature),
  ]);
  return Array.from(new Set([...started.receiptTxs, ...(signature ? [signature] : [])])).filter((entry) => !rejected.has(entry));
}

function sameReceiptIds(actual: unknown, expected: number[]): boolean {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((id, index) => (typeof id === 'number' || typeof id === 'string') && Number(id) === expected[index]);
}

export class StripeReceiptClaimTargetError extends StripeReceiptClaimError {
  constructor() {
    super('failed-precondition', 'Receipt claim target is inconsistent.');
  }
}

function inconsistentTarget(): never {
  throw new StripeReceiptClaimTargetError();
}

export function receiptClaimTarget(started: StartedClaim) {
  const direct = started.directFigureReceipt;
  if (direct) {
    if (direct.figureId !== started.boxId) inconsistentTarget();
    return { flow: 'direct_figure', assetId: direct.receiptAssetId, figureIds: [direct.figureId] };
  }
  let assetId = started.legacyBoxAssetId;
  for (const entry of started.orderIrlClaims) {
    if (!record(entry) || Number(entry.boxId) !== started.boxId) continue;
    if (Array.isArray(entry.dudeIds) && entry.dudeIds.length) {
      try {
        const assignment = stripeAssignedIrlClaimForBox({ irlClaims: started.orderIrlClaims }, started.boxId, {
          itemsPerBox: entry.dudeIds.length, maxDudeId: Number.MAX_SAFE_INTEGER,
        });
        if (assignment) return { flow: 'openable_pack', assetId: assignment.boxAssetId, figureIds: assignment.dudeIds };
      } catch {
        inconsistentTarget();
      }
    }
    if (typeof entry.boxAssetId !== 'string') continue;
    const stored = entry.boxAssetId.trim();
    if (assetId !== undefined && assetId !== stored) inconsistentTarget();
    assetId = stored;
  }
  return { flow: 'legacy_pack', assetId, figureIds: [] };
}

export function requireReceiptClaimTarget(
  { claim: started, submission, result }: ReceiptClaimWorkflowState,
  fields: Record<string, unknown> = {},
  order?: Record<string, unknown>,
): string | undefined {
  if (started.orderPath !== dropDeliveryOrderPath(started.dropId, started.deliveryId)) inconsistentTarget();
  const { flow, assetId, figureIds } = receiptClaimTarget(started);
  const receiptKind = flow === 'legacy_pack' ? 'box' : 'figure';
  const target = submission?.target;
  let receiptAssetId = assetId ?? target?.receiptAssetId;
  const direct = started.directFigureReceipt;
  const matchAsset = (value: unknown) => {
    if (value == null) return;
    if (typeof value !== 'string' || !value.trim() ||
      (receiptAssetId !== undefined && value.trim() !== receiptAssetId)) inconsistentTarget();
    receiptAssetId = value.trim();
  };
  matchAsset(fields.boxAssetId);
  if (!direct && Array.isArray(order?.items)) {
    for (const item of order.items) {
      if (record(item) && item.kind === 'box' && Number(item.refId) === started.boxId) matchAsset(item.assetId);
    }
  }
  if (order && direct) {
    const claim = order.stripeReceiptClaim;
    if (!record(claim) || claim.receiptKind !== 'figure' ||
      claim.receiptAssetId !== direct.receiptAssetId || Number(claim.figureId) !== direct.figureId) inconsistentTarget();
  } else if (order) {
    const current = receiptClaimTarget({ ...started, orderIrlClaims: Array.isArray(order.irlClaims) ? order.irlClaims : [] });
    if (current.assetId !== assetId || !sameReceiptIds(current.figureIds, figureIds)) inconsistentTarget();
  }
  if ((fields.receiptKind != null && fields.receiptKind !== receiptKind) ||
    (fields.receiptAssetId != null && (typeof fields.receiptAssetId !== 'string' || fields.receiptAssetId.trim() !== direct?.receiptAssetId)) ||
    (direct && fields.figureId != null && Number(fields.figureId) !== direct.figureId) ||
    (!direct && fields.dudeIds != null && !sameReceiptIds(fields.dudeIds, figureIds)) ||
    (fields.figureIds != null && !sameReceiptIds(fields.figureIds, figureIds))) inconsistentTarget();
  if (target && (target.dropId !== started.dropId || target.flow !== flow ||
    target.receiptAssetId !== receiptAssetId || !sameReceiptIds(target.figureIds, figureIds))) inconsistentTarget();
  if (result && (result.dropId !== started.dropId || result.deliveryId !== started.deliveryId ||
    result.receiptKind !== receiptKind || result.receiptsTransferred !== (figureIds.length || 1) ||
    (result.figureIds && !sameReceiptIds(result.figureIds, figureIds)) ||
    (result.receiptAssetIds && (flow === 'openable_pack' ? result.receiptAssetIds.length > 0 :
      result.receiptAssetIds.length !== 1 || result.receiptAssetIds[0] !== receiptAssetId)))) inconsistentTarget();
  return flow === 'legacy_pack' ? receiptAssetId : undefined;
}

export function completedReceiptClaimResult(snapshot: ReceiptClaimWorkflowSnapshot): StripeReceiptClaimResult | null {
  const { phase, result, submission } = snapshot.operation;
  if (phase !== 'complete' || !result) return null;
  requireReceiptClaimTarget({ ...snapshot.operation, claim: snapshot.started });
  let receiptTxs = result.receiptTxs;
  if (receiptTxs === undefined) {
    receiptTxs = receiptClaimSignatures(snapshot, submission?.status === 'confirmed' ? submission.signature : undefined);
    if (submission?.status === 'not_landed') receiptTxs = receiptTxs.filter((entry) => entry !== submission.signature);
  }
  return { ...result, receiptTxs };
}

export function isReceiptClaimWorkflowOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^src-v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function receiptClaimWorkflowInstanceId(operation: Pick<ReceiptClaimWorkflowState, 'operationId' | 'generation'>): string {
  return `${operation.operationId}-g${operation.generation}`;
}

export function receiptClaimWorkflowAttemptId(operation: Pick<ReceiptClaimWorkflowState, 'operationId' | 'generation'>): string {
  return receiptClaimWorkflowInstanceId(operation);
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}

function positiveIntegers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => time(item) && item > 0);
}

function validClaim(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.status !== 'started' || typeof value.dropId !== 'string' || !value.dropId ||
    !time(value.deliveryId) || !value.deliveryId || !time(value.boxId) || !value.boxId ||
    typeof value.orderPath !== 'string' || !value.orderPath || typeof value.attemptId !== 'string' || !value.attemptId ||
    !Array.isArray(value.orderIrlClaims) || !strings(value.receiptTxs) || !Array.isArray(value.receiptTxSubmissions) ||
    (value.legacyBoxAssetId !== undefined && (typeof value.legacyBoxAssetId !== 'string' || !value.legacyBoxAssetId.trim())) ||
    ['resumingPreviousProcessingClaim', 'hasPreviousClaimFailure', 'updatePluralOrderClaim', 'updateSingularOrderClaim']
      .some((key) => typeof value[key] !== 'boolean')) return false;
  if (value.directFigureReceipt !== undefined && (!record(value.directFigureReceipt) ||
    typeof value.directFigureReceipt.receiptAssetId !== 'string' || !value.directFigureReceipt.receiptAssetId ||
    !time(value.directFigureReceipt.figureId) || !value.directFigureReceipt.figureId)) return false;
  return value.receiptTxSubmissions.every((item) => record(item) && typeof item.signature === 'string' && Boolean(item.signature) &&
    time(item.lastValidBlockHeight) && item.lastValidBlockHeight > 0 && time(item.submittedAtMs) &&
    (item.status === 'submitted' || item.status === 'not_landed'));
}

function validError(value: unknown): boolean {
  return record(value) && typeof value.message === 'string' && value.message.length > 0 && value.message.length <= 2048 &&
    typeof value.retryable === 'boolean' && ['invalid-argument', 'unauthenticated', 'permission-denied', 'not-found',
      'aborted', 'failed-precondition', 'resource-exhausted', 'deadline-exceeded', 'unavailable', 'internal'].includes(String(value.code));
}

function validResult(value: unknown): boolean {
  return record(value) && value.processed === true && typeof value.dropId === 'string' && Boolean(value.dropId) &&
    time(value.deliveryId) && value.deliveryId > 0 && time(value.receiptsTransferred) && value.receiptsTransferred > 0 &&
    (value.receiptKind === 'box' || value.receiptKind === 'figure') &&
    (value.receiptTxs === undefined || strings(value.receiptTxs)) &&
    (value.figureIds === undefined || positiveIntegers(value.figureIds)) &&
    (value.receiptAssetIds === undefined || strings(value.receiptAssetIds));
}

export function parseReceiptClaimWorkflowSubmission(value: unknown): ReceiptClaimWorkflowSubmission {
  if (!record(value) || typeof value.signature !== 'string' || !value.signature ||
    typeof value.signedTransactionBase64 !== 'string' || !value.signedTransactionBase64 || value.signedTransactionBase64.length > 4096 ||
    typeof value.blockhash !== 'string' || !value.blockhash || !time(value.lastValidBlockHeight) || !value.lastValidBlockHeight ||
    !time(value.preparedAtMs) || !['prepared', 'confirmed', 'not_landed'].includes(String(value.status)) ||
    !record(value.target) || !['direct_figure', 'openable_pack', 'legacy_pack'].includes(String(value.target.flow)) ||
    !['mainnet-beta', 'devnet'].includes(String(value.target.network)) ||
    ['receiptAssetId', 'dropId', 'programId', 'collectionMint', 'receiptsMerkleTree', 'adminWallet'].some((key) => !record(value.target) || typeof value.target[key] !== 'string' || !value.target[key]) ||
    !positiveIntegers(value.target.figureIds)) {
    throw new StripeReceiptClaimError('failed-precondition', 'Stored receipt claim submission is invalid.');
  }
  return structuredClone(value) as ReceiptClaimWorkflowSubmission;
}

export function parseReceiptClaimWorkflowState(value: unknown): ReceiptClaimWorkflowState | null {
  if (value === undefined) return null;
  if (!record(value) || value.version !== 1 || !isReceiptClaimWorkflowOperationId(value.operationId) ||
    typeof value.requestId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.requestId) ||
    !strings(value.requestIds) || value.requestIds.length > 64 || !value.requestIds.includes(value.requestId) ||
    new Set(value.requestIds).size !== value.requestIds.length || value.requestIds.some((id) => !/^[0-9a-f-]{36}$/.test(id)) ||
    !time(value.generation) || value.generation < 1 || typeof value.recipient !== 'string' || !value.recipient ||
    !['pending', 'complete', 'failed', 'manual_review'].includes(String(value.phase)) ||
    !time(value.createdAtMs) || !time(value.deadlineAtMs) || value.deadlineAtMs < value.createdAtMs ||
    (value.nextAttemptAtMs !== null && !time(value.nextAttemptAtMs)) ||
    (value.dispatchLeaseUntilMs !== null && !time(value.dispatchLeaseUntilMs)) ||
    !validClaim(value.claim) || !Array.isArray(value.submissionHistory) ||
    (value.error !== undefined && !validError(value.error)) ||
    (value.phase === 'complete' && !validResult(value.result)) ||
    ((value.phase === 'failed' || value.phase === 'manual_review') && !validError(value.error))) {
    throw new StripeReceiptClaimError('failed-precondition', 'Stored receipt claim Workflow is invalid.');
  }
  const result = structuredClone(value) as ReceiptClaimWorkflowState;
  result.submissionHistory = value.submissionHistory.map(parseReceiptClaimWorkflowSubmission);
  if (value.submission !== undefined) result.submission = parseReceiptClaimWorkflowSubmission(value.submission);
  return result;
}
