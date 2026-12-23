import {
  activeDirectCardReceiptClaimSignatures,
  directCardReceiptClaimHasRecipientLock,
  type DirectCardReceiptClaimSubmission,
} from './adminIrlCardReceipt.js';
import { isSignalCancellationError } from './boundedRequest.js';
import { getApiDrop } from './dropConfig.js';
import { isRecord } from './dataAccess.js';
import {
  commerceFieldValue,
  commerceKeys,
  type CommerceDocumentRecord,
  type CommerceDocumentData,
  type CommerceUnitOfWork,
} from './commerceRepository.js';
import { deliveryOrderKey, readDeliveryOrder, updateDeliveryOrder } from './deliveryOrderStore.js';
import type {
  DeliveryReceiptClaimFields,
  DeliveryReceiptClaimUpdates,
  DeliveryReceiptClaimValues,
} from './deliveryOrderUpdates.js';
import {
  readCommerceRecord,
  runCommerceTransaction,
  type CommerceRepositoryContext,
} from './commerceTransactions.js';
import { StripeReceiptClaimError } from './stripeReceiptClaimErrors.js';
import { resolveReceiptClaimTarget } from './stripeReceiptClaimTarget.js';
import {
  parseReceiptClaimWorkflowState,
  RECEIPT_CLAIM_WORKFLOW_FIELD,
  RECEIPT_CLAIM_WORKFLOW_WINDOW_MS,
  receiptClaimWorkflowAttemptId,
  type ReceiptClaimWorkflowSnapshot,
  type ReceiptClaimWorkflowState,
} from './stripeReceiptClaimWorkflowState.js';
import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import { parsePositiveDecimalInteger } from '../../../../shared/positiveInteger.js';
import { isBase58Bytes } from '../../../../shared/solanaRpcProxy.js';
import {
  STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE,
  normalizeStripeReceiptClaimCode,
  normalizeStripeReceiptClaimStatus,
  stripeAssignedIrlClaimForBox,
  stripeReceiptClaimBoxMapKey,
  type StripeAssignedIrlClaim,
} from '../../../../shared/stripeReceiptClaims.js';

const CLEANUP_TIMEOUT_MS = 5_000;

export type ReceiptKind = 'box' | 'figure';
type StoredResult = {
  receiptKind?: ReceiptKind;
  receiptsTransferred?: number;
  figureIds?: number[];
  receiptAssetIds?: string[];
};
export type StartedClaim = {
  status: 'started';
  dropId: string;
  deliveryId: number;
  boxId: number;
  attemptId: string;
  orderPath: string;
  orderIrlClaims: unknown[];
  orderItemBinding?: 'reference' | 'asset';
  legacyBoxAssetId?: string;
  resumingPreviousProcessingClaim: boolean;
  hasPreviousClaimFailure: boolean;
  updatePluralOrderClaim: boolean;
  updateSingularOrderClaim: boolean;
  directFigureReceipt?: { receiptAssetId: string; figureId: number };
  receiptTxs: string[];
  receiptTxSubmissions: DirectCardReceiptClaimSubmission[];
};
type ClaimStart = (StartedClaim & { workflow: ReceiptClaimWorkflowState }) | ({ status: 'already_claimed'; dropId: string; deliveryId: number; boxId: number; receiptTxs: string[] } & StoredResult);

function positiveInteger(value: unknown, label: string): number {
  const normalized = parsePositiveDecimalInteger(value);
  if (normalized === null || normalized > 0xffff_ffff) {
    throw new StripeReceiptClaimError('failed-precondition', `Claim code is missing a valid ${label}.`);
  }
  return normalized;
}

export function normalizeReceiptTxs(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim())).map((entry) => entry.trim())))
    : [];
}

function directReceiptAssetId(value: Record<string, unknown>): string {
  return value.receiptKind === 'figure' && typeof value.receiptAssetId === 'string'
    ? value.receiptAssetId.trim()
    : '';
}

function normalizeSubmissions(value: unknown): DirectCardReceiptClaimSubmission[] {
  if (!Array.isArray(value)) return [];
  const bySignature = new Map<string, DirectCardReceiptClaimSubmission>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const signature = typeof entry.signature === 'string' ? entry.signature.trim() : '';
    const lastValidBlockHeight = Math.floor(Number(entry.lastValidBlockHeight));
    const submittedAtMs = Number(entry.submittedAtMs);
    const status = entry.status === 'not_landed' ? 'not_landed' : 'submitted';
    if (!signature || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1 || !Number.isFinite(submittedAtMs) || submittedAtMs <= 0) continue;
    bySignature.set(signature, { signature, lastValidBlockHeight, submittedAtMs, status });
  }
  return [...bySignature.values()];
}

export function receiptClaimWorkflowIdentity(document: CommerceDocumentRecord): ReceiptClaimWorkflowSnapshot | null {
  const { code } = document.data;
  if (code != null && (typeof code !== 'string' || normalizeStripeReceiptClaimCode(code) !== document.key.documentId)) {
    throw new StripeReceiptClaimError('failed-precondition', 'Claim code record is inconsistent.');
  }
  const operation = parseReceiptClaimWorkflowState(document.data[RECEIPT_CLAIM_WORKFLOW_FIELD]);
  if (!operation) return null;
  if (document.key.kind !== 'claim_code' || document.data.namespace !== STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE ||
    document.data.recipient !== operation.recipient || typeof document.data.dropId !== 'string' ||
    normalizeDropId(document.data.dropId) !== operation.claim.dropId ||
    parsePositiveDecimalInteger(document.data.deliveryId) !== operation.claim.deliveryId ||
    parsePositiveDecimalInteger(document.data.boxId) !== operation.claim.boxId ||
    document.data.status !== (operation.phase === 'complete' ? 'claimed' : 'processing') ||
    (operation.phase === 'pending' && document.data.processingAttemptId !== receiptClaimWorkflowAttemptId(operation))) {
    throw new StripeReceiptClaimError('failed-precondition', 'Receipt claim Workflow identity is inconsistent.');
  }
  return {
    code: document.key.documentId,
    operation,
    started: {
      ...operation.claim,
      attemptId: receiptClaimWorkflowAttemptId(operation),
      receiptTxs: normalizeReceiptTxs(document.data.receiptTxs),
      receiptTxSubmissions: normalizeSubmissions(document.data.receiptTxSubmissions),
    },
  };
}

export function receiptClaimWorkflowSnapshot(
  document: CommerceDocumentRecord,
  order?: Record<string, unknown>,
): ReceiptClaimWorkflowSnapshot | null {
  const snapshot = receiptClaimWorkflowIdentity(document);
  if (!snapshot || snapshot.operation.phase === 'manual_review') return snapshot;
  const { operation, code } = snapshot;
  const { claim } = resolveReceiptClaimTarget({ ...operation, claim: snapshot.started }, document.data,
    order && operation.phase === 'pending' ? { order, code } : undefined);
  return { ...snapshot, started: claim };
}

export async function validateReceiptClaimRetry(
  transaction: CommerceUnitOfWork, document: CommerceDocumentRecord, operation: ReceiptClaimWorkflowState,
) {
  const { dropId, deliveryId } = operation.claim;
  const order = await transaction.get(commerceKeys.deliveryOrder(dropId, String(deliveryId)));
  if (!order) throw new StripeReceiptClaimError('not-found', 'Receipt claim order not found.');
  resolveReceiptClaimTarget(operation, document.data, { order: order.data, code: document.key.documentId });
}

export function receiptClaimWorkflowFields(operation: ReceiptClaimWorkflowState) {
  return {
    dropId: operation.claim.dropId,
    deliveryId: operation.claim.deliveryId,
    boxId: operation.claim.boxId,
    [RECEIPT_CLAIM_WORKFLOW_FIELD]: JSON.parse(JSON.stringify(operation)) as CommerceDocumentData,
    updatedAt: commerceFieldValue.serverTimestamp(),
  };
}

function normalizePositiveIntegerArray(value: unknown): number[] {
  return Array.isArray(value)
    ? value.map(Number).filter((entry) => Number.isSafeInteger(entry) && entry > 0 && entry <= 0xffff_ffff)
    : [];
}

function normalizeStoredResult(value: Record<string, unknown>): StoredResult {
  const receiptKind = value.receiptKind === 'box' || value.receiptKind === 'figure' ? value.receiptKind : undefined;
  const receiptsTransferred = positiveStoredInteger(value.receiptsTransferred);
  const figureIds = normalizePositiveIntegerArray(value.figureIds);
  const receiptAssetId = receiptKind === 'figure' && typeof value.receiptAssetId === 'string' ? value.receiptAssetId.trim() : '';
  return {
    ...(receiptKind ? { receiptKind } : {}),
    ...(receiptsTransferred ? { receiptsTransferred } : {}),
    ...(figureIds.length ? { figureIds } : {}),
    ...(receiptAssetId ? { receiptAssetIds: [receiptAssetId] } : {}),
  };
}

function positiveStoredInteger(value: unknown): number | undefined {
  const normalized = Math.floor(Number(value));
  return Number.isSafeInteger(normalized) && normalized > 0 ? normalized : undefined;
}

function orderClaimValues(args: {
  code: string;
  boxId: number;
  status: 'processing' | 'unclaimed' | 'claimed';
  values: DeliveryReceiptClaimValues;
  updatePluralOrderClaim: boolean;
  updateSingularOrderClaim: boolean;
}): DeliveryReceiptClaimUpdates {
  const entries: Array<[string, DeliveryReceiptClaimFields[keyof DeliveryReceiptClaimFields]]> = [];
  const claim = {
    namespace: STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE,
    code: args.code,
    boxId: args.boxId,
    status: args.status,
    ...args.values,
  } satisfies DeliveryReceiptClaimFields;
  const assign = (prefix: 'stripeReceiptClaim' | `stripeReceiptClaimsByBoxId.box_${number}`) => {
    for (const [key, value] of Object.entries(claim)) entries.push([`${prefix}.${key}`, value]);
  };
  if (args.updatePluralOrderClaim) assign(`stripeReceiptClaimsByBoxId.${stripeReceiptClaimBoxMapKey(args.boxId) as `box_${number}`}`);
  if (args.updateSingularOrderClaim) assign('stripeReceiptClaim');
  return Object.fromEntries(entries) as DeliveryReceiptClaimUpdates;
}

export async function startClaim(
  context: CommerceRepositoryContext,
  code: string,
  recipientWallet: string,
  attemptId: string,
  nowMs: number,
  workflow: { operationId: string; requestId: string; allowNew?: boolean },
): Promise<ClaimStart> {
  const claimKey = commerceKeys.claimCode(code);
  let attemptedStart: StartedClaim | undefined;
  try {
    return await runCommerceTransaction<ClaimStart>(context, async (transaction) => {
      const claimDocument = await readCommerceRecord(context, claimKey, transaction);
      if (!claimDocument) throw new StripeReceiptClaimError('not-found', 'Invalid receipt claim code.');
      const claim = claimDocument.data;
      if (claim.namespace !== STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE) {
        throw new StripeReceiptClaimError('not-found', 'Invalid receipt claim code.');
      }
      const existing = receiptClaimWorkflowSnapshot(claimDocument);
      const rawDropId = typeof claim.dropId === 'string' ? claim.dropId : '';
      const dropId = normalizeDropId(rawDropId);
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(dropId) || !getApiDrop(dropId)) {
        throw new StripeReceiptClaimError('failed-precondition', 'Claim code has an invalid drop id.');
      }
      const deliveryId = positiveInteger(claim.deliveryId, 'delivery id');
      const boxId = positiveInteger(claim.boxId, 'box id');
      const directAssetId = directReceiptAssetId(claim);
      const completedDirect = existing?.operation.phase === 'complete' ? existing.started.directFigureReceipt : undefined;
      if (directAssetId && parsePositiveDecimalInteger(claim.figureId ?? completedDirect?.figureId) !== boxId) {
        throw new StripeReceiptClaimError('failed-precondition', 'Direct card receipt claim target is invalid.');
      }
      const directFigureReceipt = directAssetId ? { receiptAssetId: directAssetId, figureId: boxId } : undefined;
      const status = normalizeStripeReceiptClaimStatus(claim.status) || 'unclaimed';
      const inProgress = status === 'processing' || status === 'pending';
      const claimedRecipient = typeof claim.recipient === 'string' ? claim.recipient : '';
      if (inProgress && !isBase58Bytes(claimedRecipient, 32)) {
        throw new StripeReceiptClaimError('failed-precondition', 'Previous receipt claim receiver is invalid. Contact support.');
      }
      if (existing) {
        let existingWorkflow = existing.operation;
        if (existingWorkflow.recipient !== recipientWallet) {
          throw new StripeReceiptClaimError('failed-precondition', 'This receipt claim is locked to its original receiver.');
        }
        const replay = existingWorkflow.requestIds.includes(workflow.requestId);
        const retry = existingWorkflow.phase !== 'complete' && !replay && existingWorkflow.error?.retryable;
        if (existingWorkflow.phase === 'pending' || retry) {
          if (!replay && existingWorkflow.requestIds.length >= 64) throw new StripeReceiptClaimError('resource-exhausted', 'Too many receipt claim attempts. Contact support.');
          await validateReceiptClaimRetry(transaction, claimDocument, existingWorkflow);
          if (replay || existingWorkflow.phase !== 'pending') return { ...existing.started, workflow: existingWorkflow };
          existingWorkflow = { ...existingWorkflow, requestIds: [...existingWorkflow.requestIds, workflow.requestId] };
          parseReceiptClaimWorkflowState(existingWorkflow);
          await transaction.update(claimKey, receiptClaimWorkflowFields(existingWorkflow));
        }
        return { ...existing.started, workflow: existingWorkflow };
      }
      const receiptTxSubmissions = normalizeSubmissions(claim.receiptTxSubmissions);
      const storedReceiptTxs = normalizeReceiptTxs(claim.receiptTxs);
      const receiptTxs = directFigureReceipt
        ? activeDirectCardReceiptClaimSignatures({ receiptTxs: storedReceiptTxs, submissions: receiptTxSubmissions })
        : storedReceiptTxs;
      const storedResult = normalizeStoredResult(claim);
      const directRecipientLock = Boolean(directFigureReceipt && directCardReceiptClaimHasRecipientLock({
        hasRecipient: Boolean(claimedRecipient),
        receiptTxCount: receiptTxs.length,
      }));
      const recipientLock = inProgress || directRecipientLock;
      if (status === 'claimed') {
        if (claimedRecipient === recipientWallet) {
          return { status: 'already_claimed' as const, dropId, deliveryId, boxId, receiptTxs, ...storedResult };
        }
        throw new StripeReceiptClaimError('failed-precondition', 'This receipt claim code has already been used.');
      }
      if (workflow.allowNew === false) {
        throw new StripeReceiptClaimError('unavailable', 'New receipt claims are temporarily paused.');
      }
      const leaseExpiresAt = Number(claim.processingLeaseExpiresAt || 0);
      if (inProgress && Math.max(leaseExpiresAt, Number(claim.processingStartedAt || 0) + 180_000) > nowMs) {
        throw new StripeReceiptClaimError('aborted', 'The previous receipt claim request is still finishing. Retry shortly.');
      }
      if (inProgress && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > nowMs) {
        throw new StripeReceiptClaimError('aborted', 'This receipt claim code is already being processed.');
      }
      if (recipientLock && claimedRecipient && claimedRecipient !== recipientWallet) {
        throw new StripeReceiptClaimError(
          'failed-precondition',
          'This receipt claim code is locked to the receiver address from the previous attempt. Retry with that same address.',
        );
      }
      const orderKey = commerceKeys.deliveryOrder(dropId, String(deliveryId));
      const orderDocument = await readDeliveryOrder(context, orderKey, transaction);
      if (!orderDocument) throw new StripeReceiptClaimError('not-found', 'Receipt claim order not found.');
      const order = orderDocument.data;
      attemptedStart = resolveReceiptClaimTarget({ code, order, recipient: recipientWallet, claim: {
        status: 'started',
        dropId,
        deliveryId,
        boxId,
        attemptId,
        orderPath: orderKey.path,
        orderIrlClaims: Array.isArray(order.irlClaims) ? order.irlClaims : [],
        receiptTxs,
        receiptTxSubmissions,
        resumingPreviousProcessingClaim: recipientLock && claimedRecipient === recipientWallet,
        hasPreviousClaimFailure: Boolean(claim.lastClaimError || claim.lastClaimErrorAt),
        ...(directFigureReceipt ? { directFigureReceipt } : {}),
      } }, claim).claim;
      const reservedWorkflow: ReceiptClaimWorkflowState = {
        version: 1, operationId: workflow.operationId, requestId: workflow.requestId, requestIds: [workflow.requestId], generation: 1, recipient: recipientWallet,
        phase: 'pending', createdAtMs: nowMs, deadlineAtMs: nowMs + RECEIPT_CLAIM_WORKFLOW_WINDOW_MS,
        nextAttemptAtMs: nowMs, dispatchLeaseUntilMs: null, claim: attemptedStart, submissionHistory: [],
      };
      parseReceiptClaimWorkflowState(reservedWorkflow);
      await transaction.getMany([claimKey, orderKey]);
      await transaction.update(claimKey, {
        status: 'processing',
        recipient: recipientWallet,
        processingAttemptId: attemptId,
        processingLeaseExpiresAt: commerceFieldValue.delete(),
        processingStartedAt: commerceFieldValue.serverTimestamp(),
        ...receiptClaimWorkflowFields(reservedWorkflow),
      });
      await updateDeliveryOrder(transaction, orderKey, {
        dropId,
        ...orderClaimValues({
          ...attemptedStart, code, status: 'processing',
          values: {
            recipient: recipientWallet,
            processingLeaseExpiresAt: commerceFieldValue.delete(),
            processingStartedAt: commerceFieldValue.serverTimestamp(),
          },
        }),
      });
      return { ...attemptedStart, workflow: reservedWorkflow };
    });
  } catch (error) {
    const cancellation = isSignalCancellationError(context.signal, error);
    if (!attemptedStart || (error instanceof StripeReceiptClaimError && !cancellation)) {
      if (cancellation) throw context.signal.reason;
      throw error;
    }
    try {
      const cleanup = cleanupContext(context);
      const claim = await readCommerceRecord(cleanup, claimKey);
      if (
        claim?.data.status === 'processing' &&
        claim.data.processingAttemptId === attemptId &&
        claim.data.recipient === recipientWallet
      ) {
        const order = await readDeliveryOrder(cleanup, deliveryOrderKey(attemptedStart.orderPath));
        const reserved = order && receiptClaimWorkflowSnapshot(claim, order.data);
        if (reserved) return { ...reserved.started, workflow: reserved.operation };
      }
    } catch {}
    if (cancellation) throw context.signal.reason;
    throw error;
  }
}

function cleanupContext(context: CommerceRepositoryContext): CommerceRepositoryContext {
  return {
    ...context,
    nowMs: Date.now(),
    signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
  };
}

export async function finalizeClaim(
  context: CommerceRepositoryContext,
  expected: StartedClaim,
  code: string,
  recipientWallet: string,
  receiptTx: string | null,
  receiptKind: ReceiptKind,
  receiptsTransferred: number,
  figureIds: number[] | undefined,
  workflow: { operationId: string; generation: number; result: import('../../../../shared/contracts.js').StripeReceiptClaimResult },
): Promise<string[]> {
  const safeContext = context.signal.aborted ? cleanupContext(context) : context;
  return runCommerceTransaction(safeContext, async (transaction) => {
    const claimKey = commerceKeys.claimCode(code);
    const orderKey = commerceKeys.deliveryOrder(expected.dropId, String(expected.deliveryId));
    const [claim, order] = await transaction.getMany([claimKey, orderKey]);
    if (!claim) throw new StripeReceiptClaimError('not-found', 'Receipt claim code not found.');
    const snapshot = receiptClaimWorkflowSnapshot(claim, order?.data);
    if (!snapshot || snapshot.started.orderPath !== orderKey.path || snapshot.operation.operationId !== workflow.operationId ||
      snapshot.operation.generation !== workflow.generation || snapshot.operation.recipient !== recipientWallet) {
      throw new StripeReceiptClaimError('aborted', 'Receipt claim Workflow execution changed.');
    }
    const { operation, started } = snapshot;
    if (operation.phase !== 'pending' && operation.phase !== 'complete') throw new StripeReceiptClaimError('aborted', 'Receipt claim Workflow is no longer pending.');
    const existingTxs = started.directFigureReceipt && started.receiptTxSubmissions.length
      ? activeDirectCardReceiptClaimSignatures({ receiptTxs: started.receiptTxs, submissions: started.receiptTxSubmissions })
      : started.receiptTxs;
    if (operation.phase === 'complete') return existingTxs;
    if (started.attemptId !== expected.attemptId) {
      throw new StripeReceiptClaimError('aborted', 'Receipt claim processing lease changed.');
    }
    const receiptTxs = receiptTx ? Array.from(new Set([...existingTxs, receiptTx])) : existingTxs;
    const orderValues = {
      dropId: started.dropId,
      ...orderClaimValues({
        code,
        boxId: started.boxId,
        status: 'claimed',
        values: {
          recipient: recipientWallet,
          receiptTxs,
          receiptKind,
          receiptsTransferred,
          figureIds: figureIds?.length ? figureIds : commerceFieldValue.delete(),
          processingStartedAt: commerceFieldValue.delete(),
          processingLeaseExpiresAt: commerceFieldValue.delete(),
          claimedAt: commerceFieldValue.serverTimestamp(),
        },
        updatePluralOrderClaim: started.updatePluralOrderClaim,
        updateSingularOrderClaim: started.updateSingularOrderClaim,
      }),
    };
    const completed: ReceiptClaimWorkflowState = {
      ...operation, phase: 'complete', result: workflow.result, error: undefined,
      nextAttemptAtMs: null, dispatchLeaseUntilMs: null,
    };
    parseReceiptClaimWorkflowState(completed);
    resolveReceiptClaimTarget(completed, claim.data);
    await transaction.update(claimKey, {
      status: 'claimed',
      recipient: recipientWallet,
      receiptTxs,
      receiptKind,
      receiptsTransferred,
      figureIds: figureIds?.length ? figureIds : commerceFieldValue.delete(),
      processingAttemptId: commerceFieldValue.delete(),
      processingStartedAt: commerceFieldValue.delete(),
      processingLeaseExpiresAt: commerceFieldValue.delete(),
      claimedAt: commerceFieldValue.serverTimestamp(),
      ...receiptClaimWorkflowFields(completed),
    });
    await updateDeliveryOrder(transaction, orderKey, orderValues);
    return receiptTxs;
  });
}

export async function loadClaimAssignment(
  context: CommerceRepositoryContext,
  args: {
    dropId: string;
    deliveryId: number;
    boxId: number;
    itemsPerBox: number;
    maxDudeId: number;
  },
): Promise<StripeAssignedIrlClaim | null> {
  const order = await readCommerceRecord(context, commerceKeys.deliveryOrder(args.dropId, String(args.deliveryId)));
  return order
    ? stripeAssignedIrlClaimForBox(order.data, args.boxId, {
        itemsPerBox: args.itemsPerBox,
        maxDudeId: args.maxDudeId,
      })
    : null;
}
