import { isNotificationEmailJobV1, type NotificationEmailJobV1 } from '../../../../shared/notificationEmailJob.js';
import {
  withoutNotificationPayload, type NotificationOutboxFamily, type NotificationOutboxRecord, type NotificationOutboxMutation,
} from '../../../../shared/notificationOutbox.js';
import type { D1CommerceRepository } from './commerceRepository.js';
import { planNotificationPublicationClaim } from './notificationOutboxPublication.js';

type OutboxRepository = Pick<D1CommerceRepository, 'notificationOutbox'>;
type ClaimedOutboxOptions = {
  repository: OutboxRepository;
  claim: NotificationOutboxRecord;
  nowMs: () => number;
  parentVersion?: number;
};

export async function claimNotificationOutbox(args: {
  repository: OutboxRepository;
  parentPath: string;
  family: NotificationOutboxFamily;
  nowMs: () => number;
  signal?: AbortSignal;
  parentVersion?: number;
  initialRecord?: NotificationOutboxRecord;
}): Promise<
  | { outcome: 'claimed'; claim: NotificationOutboxRecord; previousAttemptCount: number }
  | { outcome: 'none' | 'busy' | 'failed'; record: NotificationOutboxRecord | null }
> {
  args.signal?.throwIfAborted();
  if (args.initialRecord && (args.initialRecord.parentPath !== args.parentPath || args.initialRecord.family !== args.family)) {
    throw new Error('notification_publication_snapshot_identity_invalid');
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    args.signal?.throwIfAborted();
    const record = attempt === 0 && args.initialRecord
      ? args.initialRecord
      : await args.repository.notificationOutbox.get(args.parentPath, args.family);
    if (!record || record.state !== 'pending') {
      return { outcome: record?.state === 'failed' ? 'failed' : 'none', record };
    }
    const nowMs = args.nowMs();
    const plan = planNotificationPublicationClaim({
      nowMs, attemptCount: record.attemptCount, retryUntilMs: record.retryUntilMs,
      activeUntilMs: record.claimExpiresAtMs ?? record.nextAttemptAtMs,
    });
    if (plan.outcome === 'busy') return { outcome: 'busy', record };
    const changes: NotificationOutboxMutation = plan.outcome === 'exhausted'
      ? {
          state: 'failed', nextAttemptAtMs: null, claimId: null, claimExpiresAtMs: null,
          lastErrorCode: 'manual-review-required',
          entries: record.entries.map((entry) => {
            if (entry.state !== 'pending') return entry;
            const failed = record.family === 'stripe_terminal' ? entry : withoutNotificationPayload(entry);
            return { ...failed, state: 'failed' as const, errorCode: 'manual-review-required' };
          }),
        }
      : {
          claimId: crypto.randomUUID(), attemptCount: plan.attemptCount,
          retryUntilMs: plan.retryUntilMs, claimExpiresAtMs: plan.expiresAtMs,
          nextAttemptAtMs: plan.expiresAtMs,
        };
    args.signal?.throwIfAborted();
    const updated = await args.repository.notificationOutbox.compareAndSet({
      expected: record, changes, nowMs, parentVersion: args.parentVersion,
    });
    if (!updated) continue;
    return plan.outcome === 'exhausted'
      ? { outcome: 'failed', record: updated }
      : { outcome: 'claimed', claim: updated, previousAttemptCount: record.attemptCount };
  }
  return { outcome: 'busy', record: await args.repository.notificationOutbox.get(args.parentPath, args.family) };
}

export async function updateClaimedNotificationOutbox(args: ClaimedOutboxOptions & {
  update: (record: NotificationOutboxRecord) => NotificationOutboxMutation;
}): Promise<NotificationOutboxRecord | null> {
  const { parentPath, family, generation, claimId, claimExpiresAtMs } = args.claim;
  if (!claimId || claimExpiresAtMs === null) return null;
  let record: NotificationOutboxRecord | null = args.claim;
  let hasReloaded = false;
  for (let attempt = 0; attempt < 6;) {
    if (!record || record.state !== 'pending' || record.generation !== generation ||
      record.claimId !== claimId) return null;
    let changes: NotificationOutboxMutation;
    try {
      changes = args.update(record);
    } catch (error) {
      if (hasReloaded) throw error;
      record = await args.repository.notificationOutbox.get(parentPath, family);
      hasReloaded = true;
      continue;
    }
    const updated = await args.repository.notificationOutbox.compareAndSet({
      expected: record, changes, nowMs: args.nowMs(), parentVersion: args.parentVersion,
    });
    attempt += 1;
    if (updated) return updated;
    if (attempt < 6) {
      record = await args.repository.notificationOutbox.get(parentPath, family);
      hasReloaded = true;
    }
  }
  return null;
}

export function persistClaimedNotificationJobs(args: ClaimedOutboxOptions & {
  jobs: readonly NotificationEmailJobV1[];
  trackingUrl?: string;
  completeMissing?: boolean;
}): Promise<NotificationOutboxRecord | null> {
  return updateClaimedNotificationOutbox({
    ...args,
    update: (record) => {
      const nowMs = args.nowMs();
      if (nowMs >= (record.claimExpiresAtMs ?? 0) || nowMs >= record.retryUntilMs) {
        throw new Error('notification_publication_claim_expired');
      }
      if (new Set(args.jobs.map((job) => job.jobId)).size !== args.jobs.length) throw new Error('notification_publication_duplicate_job');
      for (const job of args.jobs) {
        const saved = record.entries.find((entry) => entry.jobId === job.jobId);
        if (!isNotificationEmailJobV1(job) || saved?.state !== 'pending' ||
          saved.kind !== job.kind || saved.idempotencyKey !== job.idempotencyKey) {
          throw new Error('notification_publication_job_identity_invalid');
        }
        if (saved.payload && (JSON.stringify(saved.payload) !== JSON.stringify(job) || saved.trackingUrl !== args.trackingUrl)) {
          throw new Error('notification_publication_payload_changed');
        }
        if (!saved.payload && job.kind === 'buyer_order_shipped' && !args.trackingUrl) {
          throw new Error('notification_publication_tracking_missing');
        }
      }
      const entries = record.entries.map((entry) => {
        if (entry.state !== 'pending') return entry;
        const job = args.jobs.find((candidate) => candidate.jobId === entry.jobId);
        if (job) {
          if (entry.payload) return entry;
          return { ...entry, payload: job, ...(args.trackingUrl && { trackingUrl: args.trackingUrl }) };
        }
        if (!args.completeMissing) return entry;
        if (entry.payload) throw new Error('notification_publication_payload_omitted');
        return { ...entry, state: 'queued' as const, queuedAtMs: nowMs };
      });
      const pending = entries.some((entry) => entry.state === 'pending');
      return { entries, ...(!pending ? {
        state: entries.some((entry) => entry.state === 'failed') ? 'failed' as const : 'queued' as const,
        claimId: null, claimExpiresAtMs: null, nextAttemptAtMs: null,
      } : {}) };
    },
  });
}

export function markClaimedNotificationQueued(args: ClaimedOutboxOptions & {
  jobs: readonly NotificationEmailJobV1[];
}): Promise<NotificationOutboxRecord | null> {
  return updateClaimedNotificationOutbox({
    ...args,
    update: (record) => {
      if (new Set(args.jobs.map((job) => job.jobId)).size !== args.jobs.length) throw new Error('notification_publication_duplicate_job');
      for (const job of args.jobs) {
        const saved = record.entries.find((entry) => entry.state === 'pending' && entry.jobId === job.jobId && entry.idempotencyKey === job.idempotencyKey)?.payload;
        if (!saved || JSON.stringify(saved) !== JSON.stringify(job)) throw new Error('notification_publication_snapshot_missing');
      }
      const entries = record.entries.map((entry) => {
        if (entry.state !== 'pending' || !args.jobs.some((job) =>
          job.jobId === entry.jobId && job.idempotencyKey === entry.idempotencyKey)) return entry;
        return { ...withoutNotificationPayload(entry), state: 'queued' as const, queuedAtMs: args.nowMs() };
      });
      const pending = entries.some((entry) => entry.state === 'pending');
      return {
        entries,
        state: pending ? 'pending' : entries.some((entry) => entry.state === 'failed') ? 'failed' : 'queued',
        ...(!pending ? { claimId: null, claimExpiresAtMs: null, nextAttemptAtMs: null } : {}),
      };
    },
  });
}

export function releaseNotificationOutboxClaim(args: ClaimedOutboxOptions): Promise<NotificationOutboxRecord | null> {
  return updateClaimedNotificationOutbox({
    ...args,
    update: (record) => ({
      attemptCount: Math.max(0, record.attemptCount - 1), claimId: null,
      claimExpiresAtMs: null, nextAttemptAtMs: args.nowMs(),
    }),
  });
}
