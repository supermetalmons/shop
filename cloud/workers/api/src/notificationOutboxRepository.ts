import {
  parseNotificationOutboxRecord,
  parseNotificationOutboxRow,
  type NotificationOutboxFamily,
  type NotificationOutboxMutation,
  type NotificationOutboxRecord,
} from '../../../../shared/notificationOutbox.js';
import { CommerceRepositoryError } from './commerceRepositoryTypes.js';
import { NOTIFICATION_OUTBOX_COLUMNS, notificationOutboxDueQuery } from './commerceQueries.js';
import { authorityStatement, requireCommerceAuthority } from './commerceRepositorySupport.js';
import { executeCommerceD1Batch } from './commerceD1Batch.js';
import { parseNotificationOutboxCandidate, validateNotificationDueCursor, type NotificationDueCursor, type NotificationOutboxCandidate } from './commerceDiscoveryCandidates.js';

export function notificationOutboxWriteStatement(db: D1Database, value: NotificationOutboxRecord): D1PreparedStatement {
  const row = parseNotificationOutboxRecord(value);
  return db.prepare(`INSERT INTO commerce_notification_outbox (${NOTIFICATION_OUTBOX_COLUMNS})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(parent_path, family) DO UPDATE SET
      generation = excluded.generation, outcome = excluded.outcome, state = excluded.state,
      entries_json = excluded.entries_json, revision = excluded.revision, attempt_count = excluded.attempt_count,
      next_attempt_at_ms = excluded.next_attempt_at_ms, claim_id = excluded.claim_id,
      claim_expires_at_ms = excluded.claim_expires_at_ms, retry_until_ms = excluded.retry_until_ms,
      created_at_ms = excluded.created_at_ms, updated_at_ms = excluded.updated_at_ms,
      last_error_code = excluded.last_error_code`).bind(
    row.parentPath, row.family, row.dropId, row.generation, row.outcome, row.state, JSON.stringify(row.entries),
    row.revision, row.attemptCount, row.nextAttemptAtMs, row.claimId, row.claimExpiresAtMs, row.retryUntilMs,
    row.createdAtMs, row.updatedAtMs, row.lastErrorCode,
  );
}

function limitValue(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new CommerceRepositoryError('invalid-argument', 'Invalid notification outbox query limit.');
  }
  return limit;
}

export class NotificationOutboxRepository {
  constructor(private readonly db: D1Database) {}

  async get(parentPath: string, family: NotificationOutboxFamily): Promise<NotificationOutboxRecord | null> {
    const rows = await this.readBatch([this.db.prepare(`SELECT ${NOTIFICATION_OUTBOX_COLUMNS}
      FROM commerce_notification_outbox WHERE parent_path = ? AND family = ?`).bind(parentPath, family)], parseNotificationOutboxRow);
    return rows[0] ?? null;
  }

  async getMany(parentPaths: readonly string[], family: NotificationOutboxFamily): Promise<NotificationOutboxRecord[]> {
    const paths = [...new Set(parentPaths)];
    const statements: D1PreparedStatement[] = [];
    for (let offset = 0; offset < paths.length; offset += 50) {
      const batch = paths.slice(offset, offset + 50);
      statements.push(this.db.prepare(`SELECT ${NOTIFICATION_OUTBOX_COLUMNS}
        FROM commerce_notification_outbox WHERE family = ? AND parent_path IN (${batch.map(() => '?').join(', ')})`)
        .bind(family, ...batch));
    }
    return this.readBatch(statements, parseNotificationOutboxRow);
  }

  async queryDue(args: { family?: NotificationOutboxFamily; dueAtMs: number; limit: number; startAfter?: NotificationDueCursor }): Promise<NotificationOutboxCandidate[]> {
    limitValue(args.limit);
    validateNotificationDueCursor(args.startAfter, args.family);
    if (!Number.isSafeInteger(args.dueAtMs) || args.dueAtMs < 0) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid notification outbox cutoff.');
    }
    const query = notificationOutboxDueQuery(args);
    return this.readBatch([this.db.prepare(query.sql).bind(...query.bindings)], parseNotificationOutboxCandidate);
  }

  async compareAndSet(args: {
    expected: NotificationOutboxRecord;
    changes: NotificationOutboxMutation;
    nowMs: number;
    parentVersion?: number;
  }): Promise<NotificationOutboxRecord | null> {
    const expected = parseNotificationOutboxRecord(args.expected);
    const next = parseNotificationOutboxRecord({
      ...expected, ...args.changes, revision: expected.revision + 1,
      updatedAtMs: Math.max(expected.updatedAtMs, args.nowMs),
    });
    const rows = await this.readBatch([this.db.prepare(`UPDATE commerce_notification_outbox SET
      state = ?, entries_json = ?, revision = ?, attempt_count = ?, next_attempt_at_ms = ?,
      claim_id = ?, claim_expires_at_ms = ?, retry_until_ms = ?, updated_at_ms = ?, last_error_code = ?
      WHERE parent_path = ? AND family = ? AND generation = ? AND revision = ? AND claim_id IS ?
        AND EXISTS (SELECT 1 FROM commerce_runtime_authority WHERE singleton = 1 AND authority_state = 'd1')
        ${args.parentVersion === undefined ? '' : `AND EXISTS (
          SELECT 1 FROM commerce_documents WHERE document_path = parent_path AND version = ?
        )`}
      RETURNING ${NOTIFICATION_OUTBOX_COLUMNS}`).bind(
      next.state, JSON.stringify(next.entries), next.revision, next.attemptCount, next.nextAttemptAtMs,
      next.claimId, next.claimExpiresAtMs, next.retryUntilMs, next.updatedAtMs, next.lastErrorCode,
      expected.parentPath, expected.family, expected.generation, expected.revision, expected.claimId,
      ...(args.parentVersion === undefined ? [] : [args.parentVersion]),
    )], parseNotificationOutboxRow);
    return rows[0] ?? null;
  }

  private async readBatch<T>(
    statements: D1PreparedStatement[],
    parse: (row: Record<string, unknown>) => T,
  ): Promise<T[]> {
    if (statements.length === 0) return [];
    const results = await executeCommerceD1Batch(this.db, () => [
      authorityStatement(this.db), ...statements,
    ], {
      invalidResult: () => new CommerceRepositoryError('unavailable', 'Notification outbox is unavailable.'),
      mapBatchError: (error) => error instanceof Error && /notification outbox is unavailable|authority is not d1|no such table: (?:main\.)?commerce_runtime_authority/i.test(error.message)
        ? new CommerceRepositoryError('unavailable', 'Notification outbox is unavailable.')
        : error,
    });
    requireCommerceAuthority(results[0]);
    return results.slice(1).flatMap((result) => result.results.map(parse));
  }
}
