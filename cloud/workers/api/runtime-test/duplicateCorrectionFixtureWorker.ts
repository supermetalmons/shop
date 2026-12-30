import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { duplicateCorrectionDefinition as definition, duplicateCorrectionIdentity as identity } from '../../../../shared/ethereum/installedDuplicateCorrection.ts';
import { mixedAllocationHash } from '../../../../shared/ethereum/revealMixedAllocation.ts';
import { REVEAL_ASSET_FAMILIES, revealCatalogCategories } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { getRevealCatalog, getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { EthereumRevealStore } from '../src/ethereumRevealStore.ts';
import { readDuplicateCorrectionLedger } from '../src/ethereumDuplicateCorrectionStore.ts';
import { initializeDuplicateReplacementReads } from '../test/historicalDuplicateCorrection.ts';
import artworkTemplate from '../../../../scripts/ethereum-metadata/templates/artwork.json';

const deployment = { ...definition, dropId: '111k', catalogVersion: definition.originCatalogVersion,
  templateJson: JSON.stringify(artworkTemplate), templateSha256: createHash('sha256').update(JSON.stringify(artworkTemplate)).digest('hex'),
  state: 'active', revision: 18, catalogRevision: 4, createdAtMs: 1, updatedAtMs: 2, activatedAtMs: 2,
  provisionedAtMs: 1, lastError: null } satisfies EthereumRevealDeployment;

export class CorrectionFixture extends DurableObject {
  private get sql() { return this.ctx.storage.sql; }

  private seed() {
    const store = new EthereumRevealStore(this.sql, action => this.ctx.storage.transactionSync(action));
    store.configure(deployment);
    const catalog = getRevealCatalog('111k-v11')!;
    const descriptor = getRevealCatalogDescriptor(catalog.catalogVersion)!;
    const digest = identity.definitionSha256;
    const counts = { groups: 1, paintings: 2, revealed: 0, reserved: 0, keptFree: 1, toReplace: 1, replaced: 0, conflicts: 0, extraRevealed: 0 };
    const pools = revealCatalogCategories(catalog).map(category => {
      const total = catalog.categories[REVEAL_ASSET_FAMILIES[category]]!.count;
      return { category, total, available: total };
    });
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO reveal_catalog_generations(batch_id,batch_sha256,predecessor_json,target_json,target_manifest_json,
        source_revision,target_revision,mapping_count,mapping_sha256,phase,started_at_ms,activated_at_ms,seeded,frozen_count,mode)
        VALUES('active',?,?,?,?,3,4,0,?,'complete',1,2,111111,0,'empty-rebuild')`, digest, JSON.stringify(descriptor),
        JSON.stringify(descriptor), JSON.stringify(catalog), digest);
      this.sql.exec(`UPDATE settings SET ready=1,active_catalog_generation='active',allocation_base_generation='active',catalog_revision=4,
        effective_catalog_version=?,effective_catalog_sha256=? WHERE id=1`, catalog.catalogVersion, descriptor.manifestSha256);
      this.sql.exec(`CREATE TABLE reveal_duplicate_corrections(operation_id,definition_sha256,source_revision,
        activated_at_ms,replaced,mappings_sha256,before_json)`);
      this.sql.exec('CREATE TABLE reveal_duplicate_replacements(origin_category,origin_asset_id,egg_id,operation_id)');
      this.sql.exec('INSERT INTO reveal_duplicate_corrections VALUES(?,?,2,100,1,?,?)', identity.operationId, digest,
        mixedAllocationHash([[1, 60000]]), JSON.stringify({ totals: counts, blocks: [{ block: 'fixture', counts }], pools }));
      this.sql.exec("INSERT INTO reveal_duplicate_replacements VALUES('painting',1,60000,?)", identity.operationId);
      initializeDuplicateReplacementReads(this.sql);
      for (const { category, total } of pools) {
        const count = total + (category === 'painting' ? -1 : category === 'egg' ? 1 : 0);
        this.sql.exec("INSERT INTO reveal_catalog_pools(generation,category,total,seeded,available) VALUES('active',?,?,?,?)", category, count, count, count);
        this.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM ids WHERE id<?)
          INSERT INTO reveal_catalog_free SELECT 'active',?,id-1,?,id+?,id+? FROM ids`, total - Number(category === 'painting'), category,
          category, Number(category === 'painting'), Number(category === 'painting'));
        if (category === 'egg') this.sql.exec("INSERT INTO reveal_catalog_free VALUES('active','egg',?,'painting',1,60000)", total);
      }
    });
  }

  fetch(request: Request): Response {
    const command = new URL(request.url).pathname.slice(1);
    try {
      if (command === 'seed') { this.seed(); return Response.json(true); }
      if (command === 'corrupt') this.sql.exec('UPDATE reveal_duplicate_replacements SET egg_id=60001');
      if (command === 'reads') return Response.json(this.sql.exec('SELECT total_changes() AS n').one().n);
      return Response.json(readDuplicateCorrectionLedger(this.sql, definition, { ...identity, action: 'verify' }));
    } catch (e) { return Response.json(String(e), { status: 500 }); }
  }
}

export default {
  fetch(request: Request, env: { POOL: DurableObjectNamespace }) { return env.POOL.getByName('correction').fetch(request); }
};
