import { resolveDeliveryOrderIdentity } from './deliveryOrderIdentity.js';
import { D1CommerceRepository } from './commerceRepository.js';
import type { ReadyNotificationCandidate } from './commerceDiscoveryCandidates.js';
import type { CommerceRepositoryContext } from './commerceTransactions.js';
import { drainReconciliationCandidates } from './reconciliationPass.js';
import {
  markPendingReadyToShipNotificationsFailed,
  notificationPersistenceContext,
  publishReadyToShipNotificationsDetailed,
} from './readyToShipNotificationOutbox.js';
import {
  reportReconciliationFailure, reconciliationLogger, type ReconciliationOptions, type ReconciliationResult,
} from './reconciliationResult.js';

export async function reconcilePendingReadyToShipNotifications(
  env: Pick<Env, 'COMMERCE_DB' | 'NOTIFICATION_EMAIL_QUEUE'>,
  signal: AbortSignal,
  overrides: {
    log?: (entry: Record<string, unknown>) => void;
    nowMs?: () => number;
    monotonicNowMs?: () => number;
  } & ReconciliationOptions = {},
): Promise<ReconciliationResult> {
  const nowMs = overrides.nowMs || Date.now;
  const repository = new D1CommerceRepository(env.COMMERCE_DB);
  const context: CommerceRepositoryContext = {
    repository,
    nowMs: nowMs(),
    signal,
  };
  const log = reconciliationLogger(overrides.log || ((entry) => console.log(entry)));
  return drainReconciliationCandidates<ReadyNotificationCandidate>({
    signal,
    onResult: overrides.onResult,
    paging: {
      monotonicNowMs: overrides.monotonicNowMs,
      loadPage: (startAfter, limit) => repository.queryDueReadyNotifications({
        dueAtMs: context.nowMs, limit,
        ...(startAfter ? { startAfter: {
          nextAttemptAtMs: startAfter.nextAttemptAtMs, parentPath: startAfter.key.path, family: 'ready',
        } } : {}),
      }),
      candidateKey: (candidate) => candidate.key.path,
      probeBacklog: async () => {
        const [oldest] = await repository.queryDueReadyNotifications({ dueAtMs: context.nowMs, limit: 1 });
        return { hasMore: Boolean(oldest), oldestDueAgeMs: oldest ? Math.max(0, nowMs() - oldest.nextAttemptAtMs) : null };
      },
    },
    failureMessage: 'Ready-notification reconciliation failed',
    processCandidate: async (candidate) => {
      const identity = resolveDeliveryOrderIdentity(candidate.key, candidate.identityFields);
      if (!identity) {
        const changed = await markPendingReadyToShipNotificationsFailed(
          notificationPersistenceContext(context),
          candidate.key.path,
          'invalid-order-identity',
        );
        if (!changed.length) return 'skipped';
        log({
          event: 'ready_to_ship_notifications_invalid_order',
          documentPath: candidate.key.path,
        });
        reportReconciliationFailure('notifications', { parentPath: candidate.key.path },
          undefined, 'invalid-order-identity');
        return 'failed';
      }
      const published = await publishReadyToShipNotificationsDetailed({
        context,
        ...identity,
        key: candidate.key,
        queue: env.NOTIFICATION_EMAIL_QUEUE,
        nowMs,
      });
      if (published.outcome === 'failed') reportReconciliationFailure('notifications', { parentPath: candidate.key.path },
        undefined, published.errorCode || 'notification-outbox-failed');
      return published.outcome;
    },
    onFailure: (candidate, error) => reportReconciliationFailure('notifications', { parentPath: candidate.key.path }, error),
  });
}
