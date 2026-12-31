import type { EthereumRevealedArtwork as Artwork } from '../../../../shared/ethereum/reveal.js';
import { drifellaArtwork, drifellaMetadata, isDrifellaV } from './ethereumDrifellaPages.js';
import { artistArtwork, artistMetadata } from './ethereumRevealArtistAnnotations.js';
import type { RevealCanonicalMetadata as Metadata } from './ethereumRevealCatalogTypes.js';
import type { RevealSql } from './ethereumRevealStore.js';
import { twinArtwork, twinMetadata } from './ethereumRevealTwinAnnotations.js';

type Tables = ReadonlySet<string>;

function correction<Row extends { token_id: string }>(options: {
  table: string;
  columns?: string;
  category?: Artwork['category'];
  artwork: (value: Artwork, row: Row) => Artwork;
  metadata: (value: Metadata, row: Row) => Metadata;
}) {
  const { table, category, columns = 'c.*' } = options;
  const query = `SELECT ${columns} FROM json_each(?) ids JOIN ${table} c ON c.token_id=ids.value`;
  function apply<T extends Artwork | Metadata>(sql: RevealSql, values: Map<string, T>, project: (value: T, row: Row) => T) {
    const ids: string[] = [];
    for (const [id, value] of values) if (!category || value.category === category) ids.push(id);
    if (!ids.length) return;
    for (const row of sql.exec<Row>(query, JSON.stringify(ids)).toArray()) {
      values.set(row.token_id, project(values.get(row.token_id)!, row));
    }
  }
  return {
    table,
    artworks: (sql: RevealSql, values: Map<string, Artwork>) => apply(sql, values, options.artwork),
    metadata: (sql: RevealSql, values: Map<string, Metadata>) => apply(sql, values, options.metadata),
  };
}

const twins = correction({
  table: 'reveal_twin_annotations',
  columns: 'c.token_id,c.painting_id,c.role,c.predecessor_sha256,c.target_sha256,c.metadata_revision',
  artwork: twinArtwork, metadata: twinMetadata,
});
const pages = correction({
  table: 'reveal_drifella_pages', category: 'html', artwork: drifellaArtwork, metadata: drifellaMetadata,
});
const artists = correction({
  table: 'reveal_artist_annotations', artwork: artistArtwork, metadata: artistMetadata,
});
const corrections = [twins, pages, artists];
// Historical twins were published separately after the owner queue completed.
const ownerCorrections = corrections.filter(stage => stage !== twins);
export const REVEAL_CORRECTION_TABLES_SQL = corrections.map(({ table }) => `'${table}'`).join(',');

function installedTables(sql: RevealSql): Tables {
  return new Set(sql.exec<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type='table' AND name IN (${REVEAL_CORRECTION_TABLES_SQL})`)
    .toArray().map(row => row.name));
}

export function correctRevealArtworks(sql: RevealSql, values: Map<string, Artwork>, tables = installedTables(sql)): void {
  for (const stage of corrections) if (tables.has(stage.table)) stage.artworks(sql, values);
}

export function correctRevealMetadata(sql: RevealSql, values: Map<string, Metadata>,
  scope: 'canonical' | 'before-artists' | 'owner-publication', tables = installedTables(sql)): void {
  for (const stage of scope === 'owner-publication' ? ownerCorrections : corrections) {
    if (scope === 'before-artists' && stage === artists) break;
    if (tables.has(stage.table)) stage.metadata(sql, values);
  }
}

export function ownerCorrectionQuery(sql: RevealSql) {
  const tables = installedTables(sql);
  const active = ownerCorrections.filter(stage => tables.has(stage.table));
  const joins = active.map(({ table }) => `LEFT JOIN ${table} ON ${table}.token_id=t.token_id`).join(' ');
  const target = active.reduce((previous, { table }) => `COALESCE(${table}.target_sha256,${previous})`, 'NULL');
  return { joins, target };
}

// Clients have cached the stored revision. Reserve the next odd revision for full Drifella traits.
function compactRevision(revision: number): number {
  return revision + revision % 2;
}

export function compactRevealArtwork(artwork: Artwork): Artwork {
  const revision = artwork.metadataRevision;
  if (revision === undefined || revision % 2 === 0 || !isDrifellaV(artwork)) return artwork;
  return { ...artwork, metadataRevision: compactRevision(revision) };
}

export function inventoryMetadataRevision(item: Metadata): number {
  const { metadataRevision, assignmentRevision, artwork } = item;
  if (metadataRevision <= 2 * assignmentRevision + 1 || !isDrifellaV(artwork)) return metadataRevision;
  return compactRevision(metadataRevision) + 1;
}
