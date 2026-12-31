import { createHash } from 'node:crypto';
import { sha256Text } from '../../../../shared/sha256.js';
import { ethereumTokenMetadataUri } from '../../../../shared/ethereum/metadataUri.js';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import type { EthereumRevealedArtwork } from '../../../../shared/ethereum/reveal.js';
import { DRIFELLA_V_BLOCK, revealCatalogMedia } from '../../../../shared/ethereum/revealAssetCatalog.js';
import { lookupRevealCollectionBlock } from '../../../../shared/ethereum/revealCollectionBlocks.js';
import { isRevealArtworkTokenId } from '../../../../shared/ethereum/revealMaintenance.js';
import { parseMetadataJson } from './ethereumMetadataJson.js';
import { MAX_REVEAL_METADATA_BYTES, revealMetadataFits } from './ethereumRevealAttributes.js';
import type { EthereumRevealCatalogReader } from './ethereumRevealCatalogReader.js';
import type { RevealCanonicalMetadata } from './ethereumRevealCatalogTypes.js';
import type { RevealSql } from './ethereumRevealStore.js';

type Amendment = {
  token_id: string; asset_id: number; metadata_revision: number;
  predecessor_sha256: string; target_sha256: string; page: string;
};
type Target = { tokenId: string; predecessorSha256: string; targetSha256: string };
const root = 'https://cdn.lil.org/nft/111k/html/';

export function parseDrifellaTargets(input: unknown): Target[] {
  if (!Array.isArray(input) || !input.length || input.length > 16 ||
    input.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 3 || !isRevealArtworkTokenId(row.tokenId) ||
      ![row.predecessorSha256, row.targetSha256].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))) ||
    new Set(input.map(row => row.tokenId)).size !== input.length) throw new Error('Invalid Drifella V metadata targets.');
  return input;
}

function amendment(sql: RevealSql, artwork: EthereumRevealedArtwork): Amendment | undefined {
  if (artwork.category !== 'html' || !sql.exec("SELECT 1 FROM sqlite_schema WHERE name='reveal_drifella_pages'").toArray().length) return;
  return sql.exec<Amendment>('SELECT * FROM reveal_drifella_pages WHERE token_id=?', artwork.tokenId).toArray()[0];
}

function amendments(sql: RevealSql, values: ReadonlyMap<string, EthereumRevealedArtwork | RevealCanonicalMetadata>): Amendment[] {
  const ids: string[] = [];
  for (const [id, value] of values) if (value.category === 'html') ids.push(id);
  return ids.length ? sql.exec<Amendment>(`SELECT p.* FROM json_each(?) ids
    JOIN reveal_drifella_pages p ON p.token_id=ids.value`, JSON.stringify(ids)).toArray() : [];
}

export function applyDrifellaArtworks(sql: RevealSql, values: Map<string, EthereumRevealedArtwork>): void {
  for (const row of amendments(sql, values)) values.set(row.token_id, drifellaArtwork(sql, values.get(row.token_id)!, row));
}

export function applyDrifellaMetadata(sql: RevealSql, values: Map<string, RevealCanonicalMetadata>): void {
  for (const row of amendments(sql, values)) values.set(row.token_id, drifellaMetadata(sql, values.get(row.token_id)!, row));
}

function isDrifellaV(artwork: EthereumRevealedArtwork): boolean {
  if (artwork.category !== 'html') return false;
  const first = artwork.attributes?.[0];
  const block = artwork.collectionBlock ?? (first?.trait_type === 'collection block' ? first.value : null);
  return block === DRIFELLA_V_BLOCK;
}

// Clients have cached the stored revision. Round compact responses up and reserve the following odd revision for full traits.
function compactRevision(revision: number): number {
  return revision + revision % 2;
}

export function compactDrifellaArtwork(artwork: EthereumRevealedArtwork): EthereumRevealedArtwork {
  const revision = artwork.metadataRevision;
  if (revision === undefined || revision % 2 === 0 || !isDrifellaV(artwork)) return artwork;
  return { ...artwork, metadataRevision: compactRevision(revision) };
}

export function drifellaInventoryRevision(item: RevealCanonicalMetadata): number {
  const { metadataRevision, assignmentRevision, artwork } = item;
  if (metadataRevision <= 2 * assignmentRevision + 1 || !isDrifellaV(artwork)) return metadataRevision;
  return compactRevision(metadataRevision) + 1;
}

function applyPage(artwork: EthereumRevealedArtwork, row: Amendment): EthereumRevealedArtwork {
  if (artwork.category !== 'html' || artwork.image !== root + row.asset_id + '.png' ||
    artwork.animation_url !== root + row.asset_id + '.html' || row.page !== root + 'clean/' + row.asset_id + '.html' ||
    (artwork.metadataRevision ?? 0) >= row.metadata_revision) throw new Error('Drifella V artwork changed.');
  return { ...artwork, animation_url: row.page, metadataRevision: row.metadata_revision };
}

export function drifellaArtwork(sql: RevealSql, artwork: EthereumRevealedArtwork, row = amendment(sql, artwork)): EthereumRevealedArtwork {
  return row ? applyPage(artwork, row) : artwork;
}

export function drifellaMetadata(sql: RevealSql, current: RevealCanonicalMetadata, row = amendment(sql, current.artwork)): RevealCanonicalMetadata {
  if (!row) return current;
  const artwork = applyPage(current.artwork, row);
  const body = parseMetadataJson(current.metadataJson) as EthereumRevealedArtwork;
  if (current.category !== 'html' || current.assetId !== row.asset_id || current.metadataRevision + 2 !== row.metadata_revision ||
    current.targetSha256 !== row.predecessor_sha256 || sha256Text(current.metadataJson) !== row.predecessor_sha256 ||
    body.category !== 'html' || body.image !== artwork.image || body.animation_url !== current.artwork.animation_url ||
    body.attributes?.[0]?.trait_type !== 'collection block' || body.attributes[0].value !== DRIFELLA_V_BLOCK) {
    throw new Error('Drifella V metadata predecessor changed.');
  }
  const metadataJson = JSON.stringify({ ...body, animation_url: row.page }) + '\n';
  if (!revealMetadataFits(metadataJson) || sha256Text(metadataJson) !== row.target_sha256) throw new Error('Drifella V metadata checksum changed.');
  return { ...current, artwork, metadataJson, metadataRevision: row.metadata_revision, targetSha256: row.target_sha256,
    expectedJsons: [current.metadataJson], allowMissing: false, migration: true };
}

export async function verifyDrifellaRepairs(sql: RevealSql, targets: Target[], deployment: EthereumRevealDeployment,
  bucket: Pick<R2Bucket, 'get'>): Promise<Set<string>> {
  const verified = new Set<string>();
  if (!sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reveal_drifella_pages'").toArray().length) return verified;
  const conflicts = sql.exec<Amendment>(`SELECT d.* FROM json_each(?) ids
    JOIN reveal_drifella_pages d ON d.token_id=ids.value
    LEFT JOIN owner_hatching_publication h ON h.token_id=d.token_id
    LEFT JOIN publication p ON p.token_id=d.token_id
    WHERE COALESCE(h.status,p.status)='conflict'`, JSON.stringify(targets.map(target => target.tokenId))).toArray();
  for (const row of conflicts) {
    const target = targets.find(entry => entry.tokenId === row.token_id)!;
    if (target.predecessorSha256 !== row.predecessor_sha256 || target.targetSha256 !== row.target_sha256) {
      throw new Error('Drifella V recovery requires the original reviewed hashes.');
    }
    const key = new URL(ethereumTokenMetadataUri(deployment, row.token_id)).pathname.slice(1);
    const object = await bucket.get(key);
    if (!object || object.size > MAX_REVEAL_METADATA_BYTES) {
      await object?.body.cancel();
      throw new Error('Drifella V metadata is missing or oversized.');
    }
    const bytes = await object.arrayBuffer();
    const digest = createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
    if (bytes.byteLength !== object.size || digest !== row.predecessor_sha256 && digest !== row.target_sha256) {
      throw new Error('Drifella V storage still differs from both reviewed versions.');
    }
    verified.add(row.token_id);
  }
  return verified;
}

export function stageDrifellaPages(sql: RevealSql, reader: EthereumRevealCatalogReader, targets: Target[],
  recovery?: { verified: ReadonlySet<string>; replayOnly: boolean }) {
  const { catalog, support } = reader.artworkContext();
  sql.exec(`CREATE TABLE IF NOT EXISTS reveal_drifella_pages (
    token_id TEXT PRIMARY KEY REFERENCES assignments(token_id), asset_id INTEGER NOT NULL UNIQUE,
    metadata_revision INTEGER NOT NULL, predecessor_sha256 TEXT NOT NULL, target_sha256 TEXT NOT NULL, page TEXT NOT NULL)`);
  for (const action of ['UPDATE', 'DELETE']) sql.exec(`CREATE TRIGGER IF NOT EXISTS reveal_drifella_pages_no_${action}
    BEFORE ${action} ON reveal_drifella_pages BEGIN SELECT RAISE(ABORT,'Drifella V amendment is immutable'); END`);
  let queued = 0;
  for (const { tokenId, predecessorSha256, targetSha256 } of targets) {
    const current = reader.canonicalMetadata([tokenId])[0];
    if (!current || current.category !== 'html' || !support ||
      lookupRevealCollectionBlock(support.blocks, 'html', current.assetId) !== DRIFELLA_V_BLOCK) {
      throw new Error('Expected a revealed Drifella V artwork.');
    }
    const previous = amendment(sql, current.artwork);
    const owner = reader.ownerHatching.token(tokenId);
    const table = owner ? 'owner_hatching_publication' : 'publication';
    if (previous && previous.predecessor_sha256 === predecessorSha256 && previous.target_sha256 === targetSha256 &&
      current.targetSha256 === targetSha256) {
      const status = sql.exec<{ status: string }>(`SELECT status FROM ${table} WHERE token_id=?`, tokenId).toArray()[0]?.status;
      if (status === 'published' || status === 'pending') continue;
      const revision = owner?.metadata_revision ?? current.metadataRevision;
      if (status !== 'conflict' || !recovery?.verified.has(tokenId) ||
        owner && (owner.status !== 'hatched' || owner.metadata_revision + 2 !== current.metadataRevision)) {
        throw new Error('Drifella V conflict requires a verified repair.');
      }
      if (!sql.exec(`UPDATE ${table} SET status='pending',next_check_ms=0
        WHERE token_id=? AND status='conflict' AND claim_id IS NULL AND metadata_revision=? RETURNING token_id`,
      tokenId, revision).toArray().length) throw new Error('Drifella V publication changed during recovery.');
      queued++;
      continue;
    }
    if (recovery?.replayOnly) throw new Error('Only existing Drifella V amendments can be retried during a metadata conflict.');
    if (previous || current.targetSha256 !== predecessorSha256) throw new Error('Unexpected Drifella V predecessor.');
    const page = revealCatalogMedia(catalog, 'html', current.assetId, DRIFELLA_V_BLOCK).animation_url!;
    sql.exec(`INSERT INTO reveal_drifella_pages(token_id,asset_id,metadata_revision,predecessor_sha256,target_sha256,page)
      VALUES(?,?,?,?,?,?)`, tokenId, current.assetId, current.metadataRevision + 2, predecessorSha256, targetSha256, page);
    const corrected = reader.canonicalMetadata([tokenId])[0];
    if (corrected?.targetSha256 !== targetSha256 || corrected.metadataRevision !== current.metadataRevision + 2 ||
      corrected.artwork.animation_url !== page) throw new Error('Drifella V metadata amendment was not confirmed.');
    if (owner && owner.status !== 'hatched' || sql.exec(`UPDATE ${table} SET status='pending',attempts=0,next_check_ms=0
      WHERE token_id=? AND status='published' AND claim_id IS NULL AND metadata_revision=? RETURNING token_id`,
      tokenId, current.metadataRevision).toArray().length !== 1) throw new Error('Drifella V publication is not current.');
    queued++;
  }
  return { queued, existing: targets.length - queued };
}
