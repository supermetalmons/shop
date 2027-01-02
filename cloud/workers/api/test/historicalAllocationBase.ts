import { sha256Text } from '../../../../shared/sha256.ts';
import { REVEAL_ASSET_FAMILIES, revealCatalogCategories, type RevealAssetCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { getRevealCatalog } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import type { EthereumArtworkCategory } from '../../../../shared/ethereum/reveal.ts';
import type { EthereumRevealStore, RevealSql } from '../src/ethereumRevealStore.ts';

export function seedHistoricalReservation(sql: RevealSql, store: EthereumRevealStore, crateTokenId: string,
  slot: number, category: EthereumArtworkCategory, index = 0) {
  if (slot === 0) sql.exec('INSERT INTO crates(crate_token_id) VALUES(?)', crateTokenId);
  const origin = store.catalogUpdate.takeFree(category, index);
  sql.exec('INSERT INTO assignments(category,asset_id,crate_token_id,slot) VALUES(?,?,?,?)',
    origin.category, origin.assetId, crateTokenId, slot);
}

export function seedHistoricalAllocationBase(sql: RevealSql, predecessor: RevealAssetCatalogDescriptor,
  target: RevealAssetCatalogDescriptor, sourceRevision = 0) {
  const catalog = getRevealCatalog(target.catalogVersion, target.manifestSha256)!;
  sql.exec(`INSERT INTO reveal_catalog_generations(batch_id,batch_sha256,predecessor_json,target_json,target_manifest_json,
    source_revision,target_revision,mapping_count,mapping_sha256,phase,started_at_ms,activated_at_ms,seeded,frozen_count,mode)
    VALUES('local-base',?,?,?,?,?,?,0,?,'complete',1,2,111111,0,'empty-rebuild')`, 'a'.repeat(64),
    JSON.stringify(predecessor), JSON.stringify(target), JSON.stringify(catalog), sourceRevision, sourceRevision + 1, sha256Text('[]'));
  for (const category of revealCatalogCategories(catalog)) {
    const { count, assetIds } = catalog.categories[REVEAL_ASSET_FAMILIES[category]]!;
    sql.exec("INSERT INTO reveal_catalog_pools(generation,category,total,seeded,available) VALUES('local-base',?,?,?,?)", category, count, count, count);
    if (!count) continue;
    if (assetIds) sql.exec(`INSERT INTO reveal_catalog_free(generation,category,slot,origin_category,origin_asset_id,asset_id)
      SELECT 'local-base',?,key,?,value,value FROM json_each(?)`, category, category, JSON.stringify(assetIds));
    else sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM ids WHERE id<?)
      INSERT INTO reveal_catalog_free(generation,category,slot,origin_category,origin_asset_id,asset_id)
      SELECT 'local-base',?,id-1,?,id,id FROM ids`, count, category, category);
  }
  sql.exec(`UPDATE settings SET active_catalog_generation='local-base',allocation_base_generation='local-base',catalog_revision=?,
    effective_catalog_version=?,effective_catalog_sha256=? WHERE id=1`, sourceRevision + 1, target.catalogVersion, target.manifestSha256);
}
