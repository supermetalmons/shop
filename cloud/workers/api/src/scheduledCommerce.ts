import { PACK_STATUS_SUPPORTED_DROP_IDS } from '../../../../shared/packStatus.js';
import type { ScheduledJob } from '../../../../shared/scheduledJobs.js';
import {
  dueReadyNotificationsQuery, dueStripeTerminalNotificationsQuery, notificationOutboxDueQuery,
  packStatusOutboxDueQuery, staleStripeFulfillmentsQuery, type CommerceSqlQuery,
} from './commerceQueries.js';
import { loadCommerceAuthorityControl, parseAuthorityControl } from './commerceRepositorySupport.js';
import { reconciliationErrorSummary, reconciliationLogger } from './reconciliationResult.js';
import { STRIPE_FULFILLMENT_REQUEUE_AFTER_MS } from './stripeCheckoutReconciliation.js';

export async function idleCommerceJobs(
  db: D1Database, signal: AbortSignal, nowMs: number,
): Promise<ReadonlySet<ScheduledJob> | 'paused'> {
  signal.throwIfAborted();
  const due = { dueAtMs: nowMs, limit: 1 };
  const probes: [ScheduledJob, ...CommerceSqlQuery[]][] = [
    ['stripe', staleStripeFulfillmentsQuery(nowMs - STRIPE_FULFILLMENT_REQUEUE_AFTER_MS, 1)],
    ['stripeNotifications', dueStripeTerminalNotificationsQuery(due)],
    ['shippedNotifications', notificationOutboxDueQuery({ ...due, family: 'shipped' })],
    ['notifications', dueReadyNotificationsQuery(due)],
    ['packStatus', ...PACK_STATUS_SUPPORTED_DROP_IDS.map(dropId => packStatusOutboxDueQuery({ ...due, dropId }))],
  ];
  const flags = probes.map(([job, ...queries]) => {
    const checks = queries.map(query => `WHEN EXISTS (${query.sql}) THEN 1`).join(' ');
    return `CASE WHEN authority_state <> 'd1' THEN NULL ${checks} ELSE 0 END AS ${job}`;
  });
  let row: Record<string, unknown> | null;
  try {
    row = await db.prepare(`SELECT authority_state, revision, documents_revision,
      (SELECT storage_mode FROM commerce_stripe_checkout_state_control WHERE singleton = 1) AS checkout_mode,
      (SELECT storage_mode FROM commerce_notification_outbox_control WHERE singleton = 1) AS notification_mode,
      (SELECT storage_mode FROM commerce_pack_status_outbox_control WHERE singleton = 1) AS pack_mode,
      ${flags.join(',\n      ')}
      FROM commerce_authority_control WHERE singleton = 1`)
      .bind(...probes.flatMap(([, ...queries]) => queries.flatMap(query => query.bindings)))
      .first<Record<string, unknown>>();
  } catch (error) {
    signal.throwIfAborted();
    const control = await loadCommerceAuthorityControl(db);
    signal.throwIfAborted();
    reconciliationLogger(entry => console.error(entry))({
      event: 'commerce_scheduler_probe_failed', error: reconciliationErrorSummary(error),
    });
    return control.state === 'paused' ? 'paused' : new Set();
  }
  signal.throwIfAborted();
  if (parseAuthorityControl(row).state === 'paused') return 'paused';
  const idle = new Set<ScheduledJob>();
  if (row?.checkout_mode !== 'table' || row.notification_mode !== 'table' || row.pack_mode !== 'table') return idle;
  for (const [job] of probes) {
    if (row[job] === 0) idle.add(job);
  }
  return idle;
}
