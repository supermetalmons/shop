import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { getInstalledMixedAllocation } from '../../../../shared/ethereum/installedMixedAllocation.js';
import { requireMixedDeployment } from './ethereumMixedAllocationOperation.js';
import type { EthereumRevealStore, RevealSql } from './ethereumRevealStore.js';

const generation = 'mainnet-alien-triptych-v26-20261231';
const batch = 'owner-drowee-20261113';
const count = 18;

export function requireDroweeScope(deployment: EthereumRevealDeployment, revision: number, action: unknown) {
  const { definition } = getInstalledMixedAllocation(generation);
  requireMixedDeployment(deployment, definition);
  if ((action !== 'inspect' && action !== 'apply') || revision !== 63 || deployment.revision !== revision ||
    deployment.catalogUpdateId != null || deployment.catalogRevision !== 19 ||
    deployment.effectiveCatalogVersion !== definition.target.catalogVersion ||
    deployment.effectiveCatalogSha256 !== definition.target.manifestSha256 ||
    deployment.effectivePackageSha256 !== '96e678133d0185a0ce2cf1daa3790cf6d68cdacaed6fd46755d8bf9c1ac08aa9') {
    throw new Error('Expected the reviewed mainnet v26 deployment for DROWEE preassignment.');
  }
  return action;
}

function counts(sql: RevealSql, store: EthereumRevealStore) {
  const pools = store.catalogUpdate.reader.pools();
  const eggs = pools.find(pool => pool.category === 'egg')!;
  const { ready, reserved, pending, fixed, claimed, assignedAtMs } = sql.exec<{
    ready: number; reserved: number; pending: number; fixed: number; claimed: number; assignedAtMs: number | null;
  }>(`SELECT
    (SELECT COUNT(*) FROM owner_hatching_tokens WHERE status='ready') AS ready,
    (SELECT COUNT(*) FROM assignments WHERE token_id IS NULL) AS reserved,
    COUNT(CASE WHEN t.status='ready' AND r.egg_id IS NULL THEN 1 END) AS pending,
    COUNT(r.egg_id) AS fixed, COUNT(r.egg_id) FILTER (WHERE t.status='hatched') AS claimed,
    MIN(r.assigned_at_ms) AS assignedAtMs
    FROM owner_hatching_tokens t LEFT JOIN owner_hatching_ordinary_backing b ON b.sponsor=t.token_id
    LEFT JOIN owner_hatching_fixed_rewards r ON r.egg_id=b.egg_id
    WHERE t.batch_id=? AND t.grail_asset_id IS NULL`, batch).toArray()[0];
  const freeEggs = eggs.available;
  const freeArtworks = pools.reduce((n, pool) => n + pool.available, 0) - freeEggs;
  const unbacked = store.catalogUpdate.ownerHatching.reader.unbackedOrdinaryCount();
  return { pending, fixed, claimed, assignedAtMs, unbacked, ready, reserved, freeEggs, freeArtworks, totalEggs: eggs.total };
}

function verifyFixed(sql: RevealSql, returnedNow: boolean) {
  const { valid } = sql.exec<{ valid: number }>(`SELECT COUNT(*) AS valid
    FROM owner_hatching_fixed_rewards r
    JOIN owner_hatching_ordinary_backing b ON b.egg_id=r.egg_id
    JOIN owner_hatching_tokens t ON t.token_id=b.sponsor
    JOIN owner_hatching_fresh_eggs f ON f.egg_id=b.egg_id AND f.batch_id=t.batch_id
    LEFT JOIN owner_hatching_artwork_claims c ON c.category=b.category AND c.asset_id=b.asset_id
    WHERE t.batch_id=? AND t.grail_asset_id IS NULL AND b.category!='egg'
      AND b.claimed_by IS c.token_id AND b.claimed_by IS f.token_id
      AND ((t.status='ready' AND b.claimed_by IS NULL) OR (t.status='hatched' AND b.claimed_by=t.token_id))
      AND NOT EXISTS (SELECT 1 FROM reveal_catalog_free w WHERE w.generation=? AND w.category=b.category AND w.asset_id=b.asset_id)
      AND (?=0 OR EXISTS (SELECT 1 FROM reveal_catalog_free e WHERE e.generation=? AND e.category='egg' AND e.asset_id=f.egg_id))`,
    batch, generation, Number(returnedNow), generation).toArray()[0];
  if (valid !== count) throw new Error('DROWEE fixed rewards failed reconciliation.');
}

export function runDroweePreassignment(sql: RevealSql, store: EthereumRevealStore, action: 'inspect' | 'apply') {
  const { reader, ownerHatching } = store.catalogUpdate;
  const saved = reader.settings();
  const original = ownerHatching.reader.batchStatus(batch);
  if ((action !== 'inspect' && action !== 'apply') || saved?.active_catalog_generation !== generation ||
    saved.candidate_catalog_generation != null || saved.catalog_revision !== 19 ||
    original?.sourceSha256 !== 'd72eef0c264fb1e985f8a761308bacb1c8e69a5f2bc93dcf9d5160df838c8ddd' ||
    original.readyCount !== 350 || original.ready + original.hatched !== 350 ||
    original.freshEggCount !== 175 || original.grailCount !== 175 ||
    sql.exec("SELECT 1 FROM owner_hatching_preparations WHERE phase NOT IN ('complete','cancelled') LIMIT 1").toArray().length ||
    sql.exec("SELECT 1 FROM reveal_catalog_generations WHERE phase NOT IN ('complete','cancelled') LIMIT 1").toArray().length) {
    throw new Error('DROWEE batch or active catalog changed.');
  }
  const before = counts(sql, store);
  if (before.fixed) {
    if (before.fixed !== count || before.pending || before.unbacked) throw new Error('Incomplete DROWEE preassignment.');
    verifyFixed(sql, false);
    reader.verifyGeneration(generation);
    return { applied: false, ...before };
  }
  if (before.pending !== count || before.unbacked !== count || before.freeArtworks < count ||
    sql.exec(`SELECT 1 FROM owner_hatching_tokens t LEFT JOIN assignments a ON a.token_id=t.token_id
      WHERE t.batch_id=? AND t.status='ready' AND t.grail_asset_id IS NULL AND
        (a.frozen_at_ms IS NULL OR json_extract(t.canonical_json,'$.artwork.readyToHatch') IS NOT 1
        OR json_extract(t.canonical_json,'$.category') IS NOT 'egg' OR json_extract(t.canonical_json,'$.assetId') IS NOT t.egg_id)
      LIMIT 1`, batch).toArray().length ||
    sql.exec(`SELECT 1 FROM owner_hatching_fresh_eggs f WHERE f.batch_id=? AND f.token_id IS NULL AND
      (f.egg_id<=55303 OR f.egg_id>62510 OR EXISTS(SELECT 1 FROM reveal_duplicate_replacements d WHERE d.egg_id=f.egg_id)
      OR EXISTS(SELECT 1 FROM owner_hatching_retired_eggs h WHERE h.egg_id=f.egg_id)) LIMIT 1`, batch).toArray().length) {
    throw new Error('Expected exactly 18 outstanding DROWEE claims and unused replacements.');
  }
  if (action === 'inspect') {
    reader.verifyGeneration(generation);
    return { applied: false, ...before };
  }
  ownerHatching.preassignOrdinary(batch, count);
  const after = counts(sql, store);
  if (after.fixed !== count || after.claimed || after.pending || after.unbacked ||
    after.ready !== before.ready || after.reserved !== before.reserved || after.freeEggs !== before.freeEggs + count ||
    after.totalEggs !== before.totalEggs + count || after.freeArtworks !== before.freeArtworks - count) {
    throw new Error('DROWEE inventory changed unexpectedly.');
  }
  verifyFixed(sql, true);
  reader.verifyGeneration(generation);
  return { applied: true, ...after };
}
