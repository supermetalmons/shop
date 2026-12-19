import {
  DUE_OPS_EXPIRY_SQL,
  OPS_EXPIRY_CLEANUP_KEYS,
  OPS_EXPIRY_CLEANUP_STATEMENTS,
  type OpsExpiryCleanupKey,
} from '../../../../shared/opsExpiryCleanupSql.js';

export type DueOpsExpiryTables = ReadonlySet<OpsExpiryCleanupKey>;

export async function dueOpsExpiryTables(
  db: Pick<D1Database, 'prepare'>,
  nowMs: number,
  rateLimitCutoffMs: number,
): Promise<DueOpsExpiryTables> {
  const row = await db.prepare(DUE_OPS_EXPIRY_SQL).bind(nowMs, rateLimitCutoffMs).first<Record<string, unknown>>();
  const due = new Set<OpsExpiryCleanupKey>();
  for (const key of OPS_EXPIRY_CLEANUP_KEYS) {
    const value = row?.[key];
    if (value === 1 || value === true) due.add(key);
    else if (value !== 0 && value !== false) throw new Error('Invalid OPS expiry probe result.');
  }
  return due;
}

export async function cleanupExpiredOpsRecords(
  db: Pick<D1Database, 'prepare' | 'batch'>,
  keys: readonly OpsExpiryCleanupKey[],
  cutoffMs: number,
  due?: DueOpsExpiryTables,
): Promise<{ deletedCounts: number[]; limitReached: boolean; hasMore: boolean }> {
  if (keys.length === 0) return { deletedCounts: [], limitReached: false, hasMore: false };
  if (new Set(keys).size !== keys.length) {
    throw new Error('OPS expiry cleanup contains duplicate tables.');
  }
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) {
    throw new RangeError('OPS expiry cleanup cutoff must be a non-negative safe integer.');
  }
  const definitions = keys.flatMap((key, position) =>
    due && !due.has(key) ? [] : [{ ...OPS_EXPIRY_CLEANUP_STATEMENTS[key], position }]);
  const deletedCounts = keys.map(() => 0);
  if (!definitions.length) return { deletedCounts, limitReached: false, hasMore: false };
  const results = await db.batch<{ has_more?: unknown }>([
    ...definitions.map(({ sql, limit }) => db.prepare(sql).bind(cutoffMs, limit)),
    db.prepare(`SELECT (${definitions.map(({ tableName }) =>
      `EXISTS(SELECT 1 FROM ${tableName} WHERE expires_at_ms <= ?)`
    ).join(' OR ')}) AS has_more`).bind(...definitions.map(() => cutoffMs)),
  ]);
  if (!Array.isArray(results) || results.length !== definitions.length + 1) {
    throw new Error('OPS expiry cleanup returned an invalid result.');
  }
  for (const result of results) {
    if (result?.success !== true) throw new Error('OPS expiry cleanup returned an invalid result.');
  }
  let limitReached = false;
  definitions.forEach(({ limit, position }, index) => {
    const count = results[index]?.meta?.changes;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > limit) {
      throw new Error('OPS expiry cleanup returned an invalid result.');
    }
    deletedCounts[position] = count;
    if (count === limit) limitReached = true;
  });
  const backlog = results[definitions.length].results;
  const hasMoreValue = backlog?.[0]?.has_more;
  if (!Array.isArray(backlog) || backlog.length !== 1 ||
    (hasMoreValue !== 0 && hasMoreValue !== 1 && hasMoreValue !== false && hasMoreValue !== true)) {
    throw new Error('OPS expiry cleanup returned an invalid result.');
  }
  return {
    deletedCounts,
    limitReached,
    hasMore: hasMoreValue === 1 || hasMoreValue === true,
  };
}
