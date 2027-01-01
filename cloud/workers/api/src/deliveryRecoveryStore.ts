import { recoveryOrderData } from './deliveryRecoveryPersistence.js';
import {
  DELIVERY_RECOVERY_PREPARED_CHECK_DELAYS_MS,
  DELIVERY_RECOVERY_PROCESSING_RETRY_DELAY_MS,
  nextPreparedDeliveryRecoveryDelayMs,
  positiveRecoveryTimeMs,
} from '../../../../shared/deliveryRecovery.js';
import {
  advanceDeliveryRecovery,
  type DeliveryRecoveryRecord,
} from '../../../../shared/deliveryRecoveryState.js';
import type {
  DeliveryRecoveryOutcome,
  RecoverDeliveryOrdersItemResult,
  WalletDeliveryRecoveryState,
} from '../../../../shared/contracts.js';
import {
  CommerceWriteConflict,
  type CommerceDocumentData,
  type CommerceUnitOfWork,
} from './commerceRepository.js';
import {
  commerceTimestamp,
  runCommerceTransaction,
  type CommerceRepositoryContext,
} from './commerceTransactions.js';
import {
  updateDeliveryOrder,
  readDeliveryRecovery,
  type DeliveryOrderDocument,
  type DeliveryOrderKey,
  type RecoverySnapshot,
} from './deliveryOrderStore.js';
import {
  parseDeliveryOrderStatus,
  parseDeliveryOrderOwnership,
} from './deliveryOrderReadModel.js';
import { resolveDeliveryRecoveryIdentity } from './deliveryOrderIdentity.js';
import { API_DROPS } from './dropConfig.js';
import { DeliveryReceiptError, mapProviderError } from './deliveryReceiptErrors.js';
import { isSignalCancellationError } from './boundedRequest.js';
import { isRecord } from './dataAccess.js';
import {
  DELIVERY_RECOVERY_PAGE_SIZE,
  DELIVERY_RECOVERY_PHASES,
  encodeDeliveryRecoveryCursor,
  type DeliveryRecoveryCursor,
} from '../../../../shared/deliveryRecoveryPagination.js';

const DELIVERY_RECOVERY_LEASE_MS = 90_000;
const MAX_PREPARED_DELIVERY_RECOVERY_CHECKS = DELIVERY_RECOVERY_PREPARED_CHECK_DELAYS_MS.length;
export const MAX_DELIVERY_RECOVERY_ORDERS_PER_CALL = 2;

export type DeliveryRecoveryLease = {
  parentPath: string;
  generation: string;
  leaseId: string;
  attemptCount: number;
  lastAttemptAtMs: number;
  leaseExpiresAtMs: number;
  previousAttemptCount: number | null;
  previousLastAttemptAtMs: number | null;
};

export type DeliveryRecoveryLeaseResult =
  | { acquired: true; lease: DeliveryRecoveryLease }
  | { acquired: false; result: RecoverDeliveryOrdersItemResult };

type DeliveryRecoveryEligibility =
  | { eligible: true }
  | { eligible: false; outcome: DeliveryRecoveryOutcome; message: string };

export function ownsDeliveryRecoveryLease(snapshot: RecoverySnapshot, lease: DeliveryRecoveryLease): boolean {
  return snapshot.order.key.path === lease.parentPath && snapshot.state.generation === lease.generation &&
    snapshot.state.leaseId === lease.leaseId;
}

export function requireDeliveryRecoveryLease(snapshot: RecoverySnapshot, lease: DeliveryRecoveryLease): void {
  if (!ownsDeliveryRecoveryLease(snapshot, lease)) {
    throw new DeliveryReceiptError('aborted', 'Delivery receipt recovery attempt changed. Retry later.');
  }
}

export function requireSameDeliveryRecoverySnapshot(current: RecoverySnapshot, expected: RecoverySnapshot): void {
  if (current.order.key.path !== expected.order.key.path || current.order.version !== expected.order.version ||
    current.order.updateTime !== expected.order.updateTime || current.pathRevision !== expected.pathRevision ||
    current.state.generation !== expected.state.generation || current.state.revision !== expected.state.revision) {
    throw new CommerceWriteConflict();
  }
}

function hasUnsettledReceiptSubmission(snapshot: RecoverySnapshot): boolean {
  const recovery = snapshot.order.data.receiptRecovery;
  return isRecord(recovery) && recovery.pendingSubmission !== undefined && recovery.pendingSubmission !== null;
}

export async function runDeliveryRecoveryPageQuery(
  context: CommerceRepositoryContext,
  owner: string,
  dropId: string | undefined,
  force: boolean,
  cursor: DeliveryRecoveryCursor | null,
): Promise<Array<{ snapshot: RecoverySnapshot; document: DeliveryOrderDocument; cursor: string }>> {
  const candidates: Array<{ snapshot: RecoverySnapshot; document: DeliveryOrderDocument; cursor: string }> = [];
  const firstPhase = cursor ? DELIVERY_RECOVERY_PHASES.indexOf(cursor.phase) : 0;
  for (let index = firstPhase; index < DELIVERY_RECOVERY_PHASES.length; index += 1) {
    context.signal.throwIfAborted();
    const phase = DELIVERY_RECOVERY_PHASES[index];
    const limit = DELIVERY_RECOVERY_PAGE_SIZE + 1 - candidates.length;
    const snapshots = await context.repository.queryDeliveryRecoveryPage({
      owner,
      dropId,
      phase,
      ...(index === firstPhase && cursor ? { startAfterPath: cursor.path } : {}),
      limit,
    });
    for (const snapshot of snapshots) {
      candidates.push({
        snapshot,
        document: snapshot.order,
        cursor: encodeDeliveryRecoveryCursor({
          version: 1, owner, dropId: dropId ?? null, force, phase, path: snapshot.order.key.path,
        }),
      });
    }
    if (snapshots.length === limit) break;
  }
  return candidates;
}

export function deliveryRecoveryEligibility(
  order: CommerceDocumentData,
  state: DeliveryRecoveryRecord,
  nowMs: number,
  force: boolean,
): DeliveryRecoveryEligibility {
  const status = parseDeliveryOrderStatus(order).status ?? 'unknown';
  if (status === 'processing') {
    if (force) return { eligible: true };
    const retryAt = state.processingRetryAtMs;
    if (retryAt !== null && nowMs < retryAt) {
      return { eligible: false, outcome: 'not_eligible', message: 'processing order retry backoff is active' };
    }
    return { eligible: true };
  }
  if (status === 'prepared') {
    if (force) return { eligible: true };
    if (state.preparedDelayMs === null) {
      return { eligible: false, outcome: 'not_eligible', message: 'prepared order recovery checks are exhausted' };
    }
    const created = positiveRecoveryTimeMs(order.createdAt);
    const nextCheckAt = state.preparedExplicitAtMs ?? (created === null ? nowMs : created + state.preparedDelayMs);
    if (nextCheckAt > nowMs) {
      return { eligible: false, outcome: 'not_eligible', message: 'prepared order is not due for recovery yet' };
    }
    return { eligible: true };
  }
  if (status === 'prepared_abandoned') {
    return force
      ? { eligible: true }
      : { eligible: false, outcome: 'not_eligible', message: 'prepared order recovery checks are exhausted' };
  }
  return {
    eligible: false,
    outcome: 'skipped_status',
    message: `order status \`${status}\` is not recoverable`,
  };
}

export function orderResultBase(document: Pick<DeliveryOrderDocument, 'key' | 'data'>): {
  dropId: string;
  deliveryId: number;
  statusBefore: string;
} | null {
  const identity = resolveDeliveryRecoveryIdentity(document.key, document.data);
  if (!identity || !Object.hasOwn(API_DROPS, identity.dropId)) return null;
  return {
    ...identity,
    statusBefore: parseDeliveryOrderStatus(document.data).status ?? 'unknown',
  };
}

function stageRecoveryLease(
  transaction: CommerceUnitOfWork,
  snapshot: RecoverySnapshot,
  nowMs: number,
): { lease: DeliveryRecoveryLease; snapshot: RecoverySnapshot } {
  const attemptCount = Math.min((snapshot.state.attemptCount ?? 0) + 1, Number.MAX_SAFE_INTEGER);
  const leaseExpiresAtMs = nowMs + DELIVERY_RECOVERY_LEASE_MS;
  const leaseId = crypto.randomUUID();
  const state = advanceDeliveryRecovery(snapshot.state, { leaseId, leaseExpiresAtMs, lastAttemptAtMs: nowMs, attemptCount }, nowMs);
  transaction.stageRecovery(state);
  const order = { ...snapshot.order, data: recoveryOrderData(snapshot.order.data, state) };
  return {
    snapshot: { ...snapshot, state, order },
    lease: {
      parentPath: snapshot.order.key.path, generation: state.generation, leaseId, attemptCount,
      lastAttemptAtMs: nowMs, leaseExpiresAtMs,
      previousAttemptCount: snapshot.state.attemptCount,
      previousLastAttemptAtMs: snapshot.state.lastAttemptAtMs,
    },
  };
}

export async function acquireDeliveryRecoveryLease(
  context: CommerceRepositoryContext,
  key: DeliveryOrderKey,
  ownerWallet: string,
  nowMs: number,
  force: boolean,
): Promise<DeliveryRecoveryLeaseResult> {
  try {
    return await runCommerceTransaction<DeliveryRecoveryLeaseResult>(context, async (transaction) => {
      const snapshot = await readDeliveryRecovery(context, key, transaction);
      if (!snapshot) {
        return { acquired: false, result: {
          dropId: key.dropId ?? '', deliveryId: Number(key.documentId) || 0, statusBefore: 'missing',
          outcome: 'not_found', verification: 'delivery_pda', message: 'delivery order not found',
        } };
      }
      const document = snapshot.order;
      const base = orderResultBase(document);
      if (!base) {
        return { acquired: false, result: {
          dropId: '', deliveryId: Number(document.key.documentId) || 0,
          statusBefore: parseDeliveryOrderStatus(document.data).status ?? 'unknown', outcome: 'failed',
          verification: 'delivery_pda', message: 'delivery order is missing recovery identifiers',
        } };
      }
      const ownership = parseDeliveryOrderOwnership(document.data);
      if (ownership.hasOwner && ownership.owner !== ownerWallet) {
        return { acquired: false, result: {
          ...base, outcome: 'failed', verification: 'delivery_pda',
          message: 'order belongs to a different wallet', errorCode: 'permission-denied',
        } };
      }
      const eligibility = deliveryRecoveryEligibility(document.data, snapshot.state, nowMs, force);
      if (!eligibility.eligible) {
        return { acquired: false, result: {
          ...base, outcome: eligibility.outcome, verification: 'delivery_pda', message: eligibility.message,
        } };
      }
      if ((snapshot.state.leaseExpiresAtMs ?? 0) > nowMs) {
        return { acquired: false, result: {
          ...base, outcome: 'lease_active', verification: 'delivery_pda',
          message: 'another client is already retrying this order',
        } };
      }
      return { acquired: true, lease: stageRecoveryLease(transaction, snapshot, nowMs).lease };
    });
  } catch (error) {
    if (isSignalCancellationError(context.signal, error)) throw context.signal.reason;
    throw mapProviderError(error, 'Delivery recovery data is temporarily unavailable.');
  }
}

export async function acquireVerifiedReceiptIssuanceLease(
  context: CommerceRepositoryContext,
  verifiedSnapshot: RecoverySnapshot,
  ownerWallet: string,
  nowMs: number,
): Promise<{ lease: DeliveryRecoveryLease; snapshot: RecoverySnapshot }> {
  try {
    return await runCommerceTransaction(context, async (transaction) => {
      const current = await readDeliveryRecovery(context, verifiedSnapshot.order.key, transaction);
      if (!current) throw new CommerceWriteConflict();
      requireSameDeliveryRecoverySnapshot(current, verifiedSnapshot);
      const ownership = parseDeliveryOrderOwnership(current.order.data);
      if (ownership.hasOwner && ownership.owner !== ownerWallet) {
        throw new DeliveryReceiptError('permission-denied', 'Order belongs to a different wallet.');
      }
      if (!orderResultBase(current.order)) {
        throw new DeliveryReceiptError('failed-precondition', 'Delivery order is missing recovery identifiers.');
      }
      if ((current.state.leaseExpiresAtMs ?? 0) > nowMs) {
        throw new DeliveryReceiptError('aborted', 'Another client is already retrying this order.');
      }
      return stageRecoveryLease(transaction, current, nowMs);
    }, { shouldRetry: () => false });
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new DeliveryReceiptError('aborted', 'Delivery order changed during verification. Retry later.');
    }
    throw error;
  }
}

export function cancelDeliveryRecoveryAttempt(
  context: CommerceRepositoryContext,
  key: DeliveryOrderKey,
  lease: DeliveryRecoveryLease,
): Promise<void> {
  return runCommerceTransaction(context, async (transaction) => {
    const snapshot = await readDeliveryRecovery(context, key, transaction);
    if (!snapshot || !ownsDeliveryRecoveryLease(snapshot, lease) || hasUnsettledReceiptSubmission(snapshot) ||
      snapshot.state.leaseExpiresAtMs === null) return;
    transaction.stageRecovery(advanceDeliveryRecovery(snapshot.state, {
      leaseId: null, leaseExpiresAtMs: null,
      lastAttemptAtMs: lease.previousLastAttemptAtMs, attemptCount: lease.previousAttemptCount,
    }, context.nowMs));
  });
}

export async function finalizeDeliveryRecoveryAttempt(
  context: CommerceRepositoryContext,
  key: DeliveryOrderKey,
  lease: DeliveryRecoveryLease,
  result: { errorCode?: string; message?: string },
): Promise<void> {
  await runCommerceTransaction(context, async (transaction) => {
    const snapshot = await readDeliveryRecovery(context, key, transaction);
    if (!snapshot || !ownsDeliveryRecoveryLease(snapshot, lease) || hasUnsettledReceiptSubmission(snapshot)) return;
    transaction.stageRecovery(advanceDeliveryRecovery(snapshot.state, {
      leaseId: null, leaseExpiresAtMs: null,
      journal: { lastErrorCode: result.errorCode || null, lastErrorMessage: result.message || null },
    }, context.nowMs));
  }, { shouldRetry: () => false });
}

export async function recordPreparedDeliveryRecoveryMiss(
  context: CommerceRepositoryContext,
  snapshot: RecoverySnapshot,
  nowMs: number,
): Promise<number | null> {
  const nextProbeCount = Math.min((snapshot.state.preparedProbeCount ?? 0) + 1, Number.MAX_SAFE_INTEGER);
  const nextDelayMs = nextPreparedDeliveryRecoveryDelayMs(nextProbeCount);
  await runCommerceTransaction(context, async (transaction) => {
    const current = await readDeliveryRecovery(context, snapshot.order.key, transaction);
    if (!current) throw new CommerceWriteConflict();
    requireSameDeliveryRecoverySnapshot(current, snapshot);
    transaction.stageRecovery(advanceDeliveryRecovery(current.state, {
      preparedProbeCount: nextProbeCount,
      journal: { lastPreparedProbeAt: nowMs },
      preparedExplicitAtMs: nextDelayMs === null ? null : nowMs + nextDelayMs,
    }, context.nowMs));
    if (nextDelayMs === null) {
      await updateDeliveryOrder(transaction, current.order.key, {
        status: 'prepared_abandoned', preparedRecoveryAbandonedAt: commerceTimestamp(nowMs),
      });
    }
  }, { shouldRetry: () => false });
  return nextDelayMs === null ? null : nowMs + nextDelayMs;
}

export async function fetchDeliveryRecoveryState(
  context: CommerceRepositoryContext,
  ownerWallet: string,
  nowMs: number,
): Promise<WalletDeliveryRecoveryState> {
  return context.repository.queryDeliveryRecoveryState({ owner: ownerWallet, nowMs });
}

function isRetryableRecoveryErrorCode(errorCode: string | undefined): boolean {
  return errorCode === 'aborted' || errorCode === 'deadline-exceeded' || errorCode === 'internal' ||
    errorCode === 'resource-exhausted' || errorCode === 'unavailable';
}

export async function handlePreparedRecoveryFailure(
  context: CommerceRepositoryContext,
  key: DeliveryOrderKey,
  lease: DeliveryRecoveryLease,
  outcome: DeliveryRecoveryOutcome,
  errorCode: string | undefined,
  nowMs = Date.now(),
): Promise<void> {
  const snapshot = await readDeliveryRecovery(context, key);
  if (!snapshot || !ownsDeliveryRecoveryLease(snapshot, lease) || snapshot.order.data.status !== 'prepared') return;
  if (outcome === 'missing_delivery') {
    await recordPreparedDeliveryRecoveryMiss(context, snapshot, nowMs);
    return;
  }
  await runCommerceTransaction(context, async (transaction) => {
    const current = await readDeliveryRecovery(context, key, transaction);
    if (!current) throw new CommerceWriteConflict();
    requireSameDeliveryRecoverySnapshot(current, snapshot);
    if (isRetryableRecoveryErrorCode(errorCode)) {
      transaction.stageRecovery(advanceDeliveryRecovery(current.state, {
        preparedExplicitAtMs: Math.max(nowMs + DELIVERY_RECOVERY_PROCESSING_RETRY_DELAY_MS, current.state.leaseExpiresAtMs ?? 0),
      }, context.nowMs));
    } else {
      transaction.stageRecovery(advanceDeliveryRecovery(current.state, {
        preparedProbeCount: Math.max(current.state.preparedProbeCount ?? 0, MAX_PREPARED_DELIVERY_RECOVERY_CHECKS),
        journal: { lastPreparedProbeAt: nowMs },
        preparedExplicitAtMs: null,
      }, context.nowMs));
      await updateDeliveryOrder(transaction, key, { status: 'prepared_abandoned', preparedRecoveryAbandonedAt: commerceTimestamp(nowMs) });
    }
  }, { shouldRetry: () => false });
}
