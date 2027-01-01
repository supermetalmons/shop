import { unstable_splitSqlQuery } from 'wrangler';
import { readCommerceMigrations } from './commerceMigrationReplay.ts';

const now = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";

export async function initializeLocalCommerce(db: D1Database) {
  for (const { sql } of readCommerceMigrations()) {
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  await activateLocalCommerce(db);
}

export async function activateLocalCommerce(db: D1Database) {
  const existing = await db.prepare('SELECT COUNT(*) AS count FROM commerce_documents').first<{ count: number }>();
  const authority = await db.prepare('SELECT authority_state FROM commerce_runtime_authority WHERE singleton = 1')
    .first<{ authority_state: string }>();
  if (existing?.count !== 0 || authority?.authority_state !== 'paused') throw new Error('Local API initialization requires an empty, freshly migrated in-memory database.');
  const leaseToken = crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO commerce_authority_control_lease (singleton, lease_token, acquired_at_ms, expires_at_ms)
      VALUES (1, ?, ${now}, ${now} + 60000)`).bind(leaseToken),
    db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = ${now},
      updated_at_ms = ${now} WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL`),
    db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
      paused_at_ms = NULL, updated_at_ms = ${now} WHERE singleton = 1 AND authority_state = 'paused'`),
    db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1 AND lease_token = ?').bind(leaseToken),
  ]);
}
