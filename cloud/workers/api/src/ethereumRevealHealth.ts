import { REVEAL_ENRICHMENT_VERSION } from '../../../../shared/ethereum/reveal.js';
import type { RevealSql } from './ethereumRevealStore.js';
import { revealSlotOverrideTable } from './ethereumRevealSlotOverrides.js';
import { hasTwinAnnotations } from './ethereumRevealTwinAnnotations.js';

const sources = [
  ['assignments', 'assignments', ['token_id']],
  ['publication', 'publication', ['status']],
  ['crates', 'crate_recovery_jobs', ['mode']],
  ['enrichment', 'reveal_enrichment', ['token_id', 'version', 'status', 'last_error']],
  ['enrichment', 'owner_hatching_slot_overrides', ['origin_category', 'origin_asset_id']],
  ['ownerEnrichment', 'owner_hatching_enrichment', ['status', 'last_error']],
] as const;

type Section = typeof sources[number][0];

export function initializeRevealHealth(sql: RevealSql, transaction: <T>(action: () => T) => T): void {
  transaction(() => {
    sql.exec(`CREATE TABLE IF NOT EXISTS reveal_health_cache (
      section TEXT PRIMARY KEY, version TEXT NOT NULL, counts_json TEXT NOT NULL)`);
    for (const [section, table, columns] of sources) {
      const changed = columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ');
      for (const event of ['INSERT', 'DELETE', 'UPDATE']) {
        const update = event === 'UPDATE';
        sql.exec(`CREATE TRIGGER IF NOT EXISTS reveal_health_${table}_${event.toLowerCase()}
          AFTER ${event}${update ? ' OF ' + columns.join(',') : ''} ON ${table}
          ${update ? 'WHEN ' + changed : ''}
          BEGIN DELETE FROM reveal_health_cache WHERE section='${section}'; END`);
      }
    }
  });
}

export function revealHealthCounts<T>(sql: RevealSql, section: Section, compute: () => T): T {
  // Twin and duplicate-correction exclusions are installed atomically after ledger creation.
  const version = section === 'enrichment'
    ? JSON.stringify([REVEAL_ENRICHMENT_VERSION, revealSlotOverrideTable(sql), hasTwinAnnotations(sql)]) : '';
  const cached = sql.exec<{ counts_json: string }>(
    'SELECT counts_json FROM reveal_health_cache WHERE section=? AND version=?', section, version).toArray()[0];
  if (cached) return JSON.parse(cached.counts_json) as T;
  const counts = compute();
  sql.exec(`INSERT INTO reveal_health_cache(section,version,counts_json) VALUES(?,?,?)
    ON CONFLICT(section) DO UPDATE SET version=excluded.version,counts_json=excluded.counts_json`,
  section, version, JSON.stringify(counts));
  return counts;
}
