import { scheduledJobGroups, scheduledJobsForRun, SCHEDULED_COMMERCE_PAUSED_EVENT, SCHEDULED_JOB_EVENT,
  type ScheduledJob } from '../../../../shared/scheduledJobs.js';
import { reconcilePendingShippedNotifications } from './buyerOrderShippedOutbox.js';
import { cleanupExpiredAnonymousAuthSessions } from './anonymousAuth.js';
import { idleCommerceJobs } from './scheduledCommerce.js';
import { reconcilePendingDeliveryPackStatusProjections } from './deliveryPackStatusOutbox.js';
import { reconcilePendingReadyToShipNotifications } from './readyToShipNotificationReconciliation.js';
import { cleanupExpiredReceiptTransferRateLimitBuckets, receiptTransferRateLimitCleanupCutoff } from './receiptTransferRateLimit.js';
import { cleanupExpiredStaffAuthState } from './staffWalletAuth.js';
import { cleanupExpiredMiNoteAuthState } from './miNoteAuth.js';
import { reconcilePasskeyMints, reconcilePasskeyTransfers } from './passkeyWallet.js';
import { cleanupExpiredOpsRecords, dueOpsExpiryTables, type DueOpsExpiryTables } from './opsExpiryCleanup.js';
import { cleanupEthereumAuth } from './ethereumAuth.js';
import { logStripeReconciliationCompletion, reconcileStaleStripeFulfillments } from './stripeCheckoutReconciliation.js';
import { reconcilePendingStripeTerminalNotifications } from './stripeCheckout/notificationReconciliation.js';
import { reconcileReceiptClaimWorkflows } from './stripeReceiptClaimWorkflowDispatch.js';
import { reconcileReceiptClaimFailureNotifications } from './receiptClaimFailureNotifications.js';
import { reconcilePendingPreorders } from './preorders.js';
import { reconcileEthereum111k } from './ethereumReconciliation.js';
import { reconcileDmxRedemptions } from './dmxRedemptionReconciliation.js';
import { reconcileEthereumReveals } from './ethereumRevealReconciliation.js';
import {
  emptyReconciliationResult, recordReconciliationOutcome, reportReconciliationFailure,
  reportReconciliationResult, reconciliationErrorSummary, reconciliationLogger, type ReconciliationOptions, type ReconciliationResult,
} from './reconciliationResult.js';

export const SCHEDULED_RECONCILIATION_TIMEOUT_MS = 60_000;

async function cleanupScheduledOpsState(
  env: Pick<Env, 'OPS_DB' | 'PASSKEY_SAFE_SPONSOR'>,
  signal: AbortSignal,
  options: ReconciliationOptions = {},
): Promise<ReconciliationResult> {
  const summary = emptyReconciliationResult();
  const log = reconciliationLogger((entry) => console.log(entry));
  const errorLog = reconciliationLogger((entry) => console.error(entry));
  const now = Date.now();
  let due: DueOpsExpiryTables | undefined;
  const cleanups = [
    async function cleanupReceiptTransferRateLimits() {
      const result = await cleanupExpiredReceiptTransferRateLimitBuckets(env.OPS_DB, now, due);
      if (result.deletedCount > 0) {
        log({
          event: 'receipt_transfer_rate_limit_cleanup_completed',
          deletedCount: result.deletedCount,
          limitReached: result.limitReached,
          hasMore: result.hasMore,
        });
      }
      if (result.limitReached && result.hasMore) {
        errorLog({
          event: 'receipt_transfer_rate_limit_cleanup_backlog',
          deletedCount: result.deletedCount,
        });
      }
      return result.limitReached && result.hasMore;
    },
    async function cleanupStaffAuth() {
      const staffAuthCleanup = await cleanupExpiredStaffAuthState(env.OPS_DB, now, due);
      if (
        staffAuthCleanup.challengesDeleted > 0 ||
        staffAuthCleanup.sessionsDeleted > 0
      ) {
        log({
          event: 'staff_auth_cleanup_completed',
          ...staffAuthCleanup,
        });
      }
      if (staffAuthCleanup.limitReached && staffAuthCleanup.hasMore) {
        errorLog({ event: 'staff_auth_cleanup_backlog', ...staffAuthCleanup });
      }
      return staffAuthCleanup.limitReached && staffAuthCleanup.hasMore;
    },
    async function cleanupAnonymousAuth() {
      const anonymousAuthCleanup = await cleanupExpiredAnonymousAuthSessions(env.OPS_DB, now, due);
      if (anonymousAuthCleanup.deletedCount > 0) {
        log({ event: 'anonymous_auth_cleanup_completed', ...anonymousAuthCleanup });
      }
      if (anonymousAuthCleanup.limitReached && anonymousAuthCleanup.hasMore) {
        errorLog({ event: 'anonymous_auth_cleanup_backlog', ...anonymousAuthCleanup });
      }
      return anonymousAuthCleanup.limitReached && anonymousAuthCleanup.hasMore;
    },
    async function cleanupMiNoteAuth() {
      const result = await cleanupExpiredMiNoteAuthState(env.OPS_DB, now, due);
      if (result.challengesDeleted > 0 || result.sessionsDeleted > 0) {
        log({ event: 'mi_note_auth_cleanup_completed', ...result });
      }
      if (result.limitReached && result.hasMore) {
        errorLog({ event: 'mi_note_auth_cleanup_backlog', ...result });
      }
      return result.limitReached && result.hasMore;
    },
    async function cleanupPasskeyState() {
      const result = await cleanupExpiredOpsRecords(env.OPS_DB, ['passkeyChallenges', 'passkeySessions', 'passkeyTransfers'], now, due);
      signal.throwIfAborted();
      const backlog = await reconcilePasskeyTransfers(env, Date.now(), signal);
      return backlog || result.limitReached && result.hasMore;
    },
    async function cleanupEthereumAuthState() {
      const result = await cleanupEthereumAuth(env.OPS_DB, now, due);
      if (result.challengesDeleted > 0 || result.sessionsDeleted > 0) {
        log({ event: 'ethereum_auth_cleanup_completed', ...result });
      }
      if (result.limitReached && result.hasMore) {
        errorLog({ event: 'ethereum_auth_cleanup_backlog', ...result });
      }
      return result.limitReached && result.hasMore;
    },
  ];
  try {
    signal.throwIfAborted();
    try {
      due = await dueOpsExpiryTables(env.OPS_DB, now, receiptTransferRateLimitCleanupCutoff(now));
    } catch (error) {
      signal.throwIfAborted();
      errorLog({ event: 'ops_expiry_probe_failed', error: reconciliationErrorSummary(error) });
    }
    signal.throwIfAborted();
    const failures: unknown[] = [];
    for (const cleanup of cleanups) {
      try {
        const backlog = await cleanup();
        recordReconciliationOutcome(summary, backlog ? 'deferred' : 'completed');
      } catch (error) {
        recordReconciliationOutcome(summary, 'failed');
        reportReconciliationFailure('ops', { cleanup: cleanup.name }, error);
        failures.push(error);
      }
      if (signal.aborted) {
        if (!failures.includes(signal.reason)) failures.push(signal.reason);
        break;
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Scheduled OPS cleanup failed');
    return summary;
  } finally {
    reportReconciliationResult(summary, options.onResult);
  }
}

type Reconciler = (env: Env, signal: AbortSignal, options: ReconciliationOptions) => Promise<ReconciliationResult>;

const defaultScheduledReconcilers = {
  stripe: reconcileStaleStripeFulfillments,
  stripeNotifications: reconcilePendingStripeTerminalNotifications,
  shippedNotifications: reconcilePendingShippedNotifications,
  packStatus: reconcilePendingDeliveryPackStatusProjections,
  notifications: reconcilePendingReadyToShipNotifications,
  receiptClaims: reconcileReceiptClaimWorkflows,
  receiptClaimNotifications: reconcileReceiptClaimFailureNotifications,
  preorders: reconcilePendingPreorders,
  ethereum: reconcileEthereum111k,
  dmxRedemptions: reconcileDmxRedemptions,
  passkeyMints: reconcilePasskeyMints,
  ops: cleanupScheduledOpsState,
  ethereumReveal: reconcileEthereumReveals,
} satisfies Record<ScheduledJob, Reconciler>;

export type ScheduledReconcilers = typeof defaultScheduledReconcilers;

const dispatchOrder = Object.keys(defaultScheduledReconcilers) as ScheduledJob[];
const commerceJobs = dispatchOrder.filter(job => scheduledJobGroups[job] === 'commerce');
const independentJobs = scheduledJobsForRun(true);

type ScheduledJobOutcome =
  | { outcome: 'succeeded'; result: ReconciliationResult }
  | { outcome: 'failed'; error: unknown; result: ReconciliationResult };

function reportScheduledJob(
  job: ScheduledJob,
  startedAt: number,
  outcome: ScheduledJobOutcome,
): void {
  try {
    const entry = {
      event: SCHEDULED_JOB_EVENT,
      job,
      outcome: outcome.outcome,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      ...outcome.result,
      ...(outcome.outcome === 'failed'
        ? { errorName: outcome.error instanceof Error ? outcome.error.name : 'UnknownError' }
        : {}),
    };
    if (outcome.outcome === 'failed') console.error(entry);
    else console.log(entry);
  } catch {}
}

function runScheduledJob(
  job: ScheduledJob,
  reconcilers: ScheduledReconcilers,
  env: Env,
  signal: AbortSignal,
): Promise<ReconciliationResult> {
  const startedAt = performance.now();
  let summary: ReconciliationResult = emptyReconciliationResult();
  let result: Promise<ReconciliationResult>;
  try {
    result = reconcilers[job](env, signal, { onResult: (value) => { summary = { ...value }; } });
  } catch (error) {
    reportScheduledJob(job, startedAt, { outcome: 'failed', error, result: summary });
    throw error;
  }
  return result.then((value) => {
    reportScheduledJob(job, startedAt, { outcome: 'succeeded', result: value });
    return value;
  }, (error: unknown) => {
    reportScheduledJob(job, startedAt, { outcome: 'failed', error, result: summary });
    throw error;
  });
}

export async function runScheduledReconciliations(
  env: Env,
  signal: AbortSignal,
  overrides: Partial<ScheduledReconcilers> = {},
): Promise<void> {
  const reconcilers = { ...defaultScheduledReconcilers, ...overrides };
  const run = (job: ScheduledJob) => runScheduledJob(job, reconcilers, env, signal);
  async function runCommerce(): Promise<unknown[]> {
    const startedAt = performance.now();
    const idle = env.COMMERCE_DB && await idleCommerceJobs(env.COMMERCE_DB, signal, Date.now());
    if (idle === 'paused') {
      reconciliationLogger(entry => console.log(entry))({ event: SCHEDULED_COMMERCE_PAUSED_EVENT });
      return [];
    }
    const results = await Promise.allSettled(commerceJobs.map(job => {
      if (!idle?.has(job) || overrides[job]) return run(job);
      const result: ReconciliationResult = job === 'packStatus'
        ? emptyReconciliationResult()
        : { ...emptyReconciliationResult(), inspected: 0, pages: 0, stopReason: 'drained', hasMore: false, oldestDueAgeMs: null };
      if (job === 'stripe') logStripeReconciliationCompletion(result);
      reportScheduledJob(job, startedAt, { outcome: 'succeeded', result });
      return result;
    }));
    return results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  }
  const [commerce, ...independent] = await Promise.allSettled([runCommerce(), ...independentJobs.map(run)]);
  const failures = commerce.status === 'rejected' ? [commerce.reason] : commerce.value;
  for (const result of independent) {
    if (result.status === 'rejected') failures.push(result.reason);
  }
  if (failures.length) throw new AggregateError(failures, 'Scheduled reconciliation failed');
}
