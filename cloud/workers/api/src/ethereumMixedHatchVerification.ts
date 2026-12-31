import type { RevealSql } from './ethereumRevealStore.js';

export type HatchVerificationRow = {
  token_id: string;
  metadata_revision: number;
  annotation_sha256: string | null;
};

export function hasHatchVerificationPass(sql: RevealSql, batchId: string, pass: number) {
  return sql.exec('SELECT 1 FROM owner_hatching_verification WHERE batch_id=? AND pass=? LIMIT 1', batchId, pass).toArray().length > 0;
}

export class MixedHatchVerification {
  constructor(private readonly sql: RevealSql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS owner_hatching_verification (
      batch_id TEXT NOT NULL,token_id TEXT NOT NULL,pass INTEGER NOT NULL,
      metadata_revision INTEGER NOT NULL,annotation_sha256 TEXT,PRIMARY KEY(batch_id,token_id))`);
  }

  page(batchId: string, pass: number, publishedOnly = true) {
    const tables = this.sql.exec<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('reveal_artist_annotations','reveal_drifella_pages')`).toArray();
    const artists = tables.some(row => row.name === 'reveal_artist_annotations');
    const pages = tables.some(row => row.name === 'reveal_drifella_pages');
    const annotation = `COALESCE(${artists ? 'a.target_sha256' : 'NULL'},${pages ? 'd.target_sha256' : 'NULL'})`;
    const rows = this.sql.exec<HatchVerificationRow & { stale: number }>(`SELECT t.token_id,t.metadata_revision,${annotation} AS annotation_sha256,
      p.status='published' AND p.metadata_revision IS NOT t.metadata_revision AS stale
      FROM owner_hatching_tokens t
      ${artists ? 'LEFT JOIN reveal_artist_annotations a ON a.token_id=t.token_id' : ''}
      ${pages ? 'LEFT JOIN reveal_drifella_pages d ON d.token_id=t.token_id' : ''}
      LEFT JOIN owner_hatching_verification v ON v.batch_id=t.batch_id AND v.token_id=t.token_id
      LEFT JOIN owner_hatching_publication p ON p.token_id=t.token_id
      LEFT JOIN owner_hatching_enrichment e ON e.token_id=t.token_id
      WHERE t.batch_id=? AND (v.pass IS NOT ? OR v.metadata_revision IS NOT t.metadata_revision
        OR v.annotation_sha256 IS NOT ${annotation} OR p.metadata_revision IS NOT t.metadata_revision)
      ${publishedOnly ? `AND p.status='published'
        AND e.status IS NOT 'pending' ORDER BY CAST(t.token_id AS INTEGER) LIMIT 16` : 'LIMIT 1'}`, batchId, pass).toArray();
    if (rows.some(row => row.stale)) throw new Error('Mixed owner publication revision differs from its token.');
    return rows;
  }

  record(batchId: string, pass: number, rows: HatchVerificationRow[]) {
    for (const row of rows) this.sql.exec(`INSERT INTO owner_hatching_verification
      (batch_id,token_id,pass,metadata_revision,annotation_sha256) VALUES(?,?,?,?,?)
      ON CONFLICT(batch_id,token_id) DO UPDATE SET pass=excluded.pass,
        metadata_revision=excluded.metadata_revision,annotation_sha256=excluded.annotation_sha256`,
    batchId, row.token_id, pass, row.metadata_revision, row.annotation_sha256);
  }

  clear(batchId: string) {
    this.sql.exec('DELETE FROM owner_hatching_verification WHERE batch_id=?', batchId);
  }
}
