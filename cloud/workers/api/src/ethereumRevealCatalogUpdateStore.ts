import { getOwnerHatchingGrail } from '../../../../shared/ethereum/ownerHatchingCatalog.js';
import { isMainnet111kArtistDeployment } from '../../../../shared/ethereum/mainnet111kArtists.js';
import type { EthereumArtworkCategory } from '../../../../shared/ethereum/reveal.js';
import { EthereumRevealMixedAllocation } from './ethereumRevealMixedAllocation.js';
import { EthereumOwnerHatchingStore } from './ethereumOwnerHatchingStore.js';
import { applyRevealAttributePayload } from './ethereumRevealAttributes.js';
import { buildNewRevealedArtwork, revealRandomInteger } from './ethereumRevealCatalog.js';
import { EthereumRevealCatalogReader, validateCatalogPageSize as limit } from './ethereumRevealCatalogReader.js';
import type {
  RevealCatalogAssignmentRow as Assignment,
  RevealOriginUnit,
} from './ethereumRevealCatalogTypes.js';
import { initializeRevealCatalogSchemaV1 } from './ethereumRevealSchema/catalog.js';
import type { RevealSql } from './ethereumRevealStore.js';

export class EthereumRevealCatalogUpdateStore {
  readonly ownerHatching: EthereumOwnerHatchingStore;
  readonly mixed: EthereumRevealMixedAllocation;
  constructor(protected readonly sql: RevealSql, protected readonly transaction: <T>(action: () => T) => T,
    readonly reader = new EthereumRevealCatalogReader(sql)) {
    this.ownerHatching = new EthereumOwnerHatchingStore(sql, transaction, {
      canonical: tokenId => this.reader.canonicalMetadataBase([tokenId])[0] ?? null,
      originForToken: tokenId => {
        const row = this.sql.exec<Assignment>('SELECT * FROM assignments WHERE token_id=?', tokenId).toArray()[0];
        if (!row) throw new Error('Owner hatch origin is unavailable.');
        return { category: row.category, assetId: row.asset_id };
      },
      build: (tokenId, asset, original) => {
        const { catalog, deployment, support } = this.reader.artworkContext();
        const built = buildNewRevealedArtwork({ templateJson: deployment.templateJson, tokenId,
          crateTokenId: original.artwork.crateTokenId, category: asset.category, assetId: asset.assetId,
          observation: original.artwork.observation, catalog, deployment, ownerHatching: true, artists: support?.artists }, support?.blocks);
        built.artwork.collectionBlock = built.collectionBlock;
        return { artwork: built.artwork,
          metadataJson: asset.attributesJson ? applyRevealAttributePayload(built.metadataJson, asset.attributesJson,
            isMainnet111kArtistDeployment(deployment)).metadataJson : built.metadataJson };
      },
      reservedAttributes: (batchId, asset) => this.reader.mixedAttributes(batchId, asset),
      takeOrdinary: () => {
        const pools = this.reader.pools().filter(pool => pool.category !== 'egg' && pool.available > 0);
        const available = pools.reduce((sum, pool) => sum + pool.available, 0);
        if (!available) return null;
        let selection = revealRandomInteger(available);
        const pool = pools.find(value => { selection -= value.available; return selection < 0; })!;
        const origin = this.takeFree(pool.category, revealRandomInteger(pool.available));
        const effective = this.reader.resolveUnit(origin);
        if (effective.category === 'egg' || getOwnerHatchingGrail(effective.category, effective.assetId)) {
          throw new Error('Ordinary hatch inventory is inconsistent.');
        }
        const attributesJson = this.reader.mixedFutureAttributes(effective);
        return { origin, effective: { category: effective.category, assetId: effective.assetId, ...(attributesJson ? { attributesJson } : {}) } };
      },
      transitionSlot: (origin, before, after) => this.transitionOwnerSlot(origin, before, after),
      releaseReplacement: origin => this.releaseFree(origin),
      freshEggAvailable: eggId => this.reader.freshOwnerEggAvailable(eggId),
      eligibleEgg: (_tokenId, eggId) => Boolean(this.reader.settings()) &&
        !this.sql.exec(`SELECT 1 FROM (SELECT batch_id,egg_id FROM reveal_catalog_egg_claims
          UNION ALL SELECT batch_id,egg_id FROM reveal_catalog_mappings) m JOIN reveal_catalog_generations g ON g.batch_id=m.batch_id
          WHERE m.egg_id=? AND g.phase IN ('mapping','staging','ready') LIMIT 1`, eggId).toArray().length,
    }, revealRandomInteger, this.reader.ownerHatching);
    this.mixed = new EthereumRevealMixedAllocation(sql, transaction, this.reader, this.ownerHatching);
  }

  private candidateProgress(batchId: string | null) {
    if (!batchId) return null;
    const row = this.sql.exec<{ batch_id: string; batch_version: number; seeded: number }>(
      'SELECT batch_id,batch_version,seeded FROM reveal_catalog_generations WHERE batch_id=?', batchId).toArray()[0];
    if (!row) throw new Error('Unknown candidate catalog generation.');
    return row;
  }

  private transitionOwnerSlot(origin: RevealOriginUnit, before: RevealOriginUnit, after: RevealOriginUnit): void {
    if (before.category === after.category) return;
    const saved = this.reader.settings()!;
    if (!saved.active_catalog_generation) throw new Error('Owner hatching requires a canonical inventory generation.');
    for (const generation of [saved.active_catalog_generation, saved.candidate_catalog_generation].filter((value): value is string => Boolean(value))) {
      const candidate = generation === saved.active_catalog_generation ? null : this.candidateProgress(generation);
      const seeded = !candidate || candidate.batch_version === 3 || this.reader.ordinal(origin) <= candidate.seeded;
      this.sql.exec('UPDATE reveal_catalog_pools SET total=total+1,seeded=seeded+? WHERE generation=? AND category=?',
        Number(seeded), generation, after.category);
      this.sql.exec('UPDATE reveal_catalog_pools SET total=total-1,seeded=seeded-? WHERE generation=? AND category=?',
        Number(seeded), generation, before.category);
    }
  }

  initialize(): void {
    initializeRevealCatalogSchemaV1(this.sql, this.transaction);
    this.reader.noteSchemaInitialized();
    this.ownerHatching.initialize();
  }

  protected insertFree(generation: string, unit: RevealOriginUnit): void {
    const effective = this.reader.resolveUnit(unit, 0, generation);
    const pool = this.sql.exec<{ available: number }>('SELECT available FROM reveal_catalog_pools WHERE generation=? AND category=?', generation, effective.category).toArray()[0];
    this.sql.exec(`INSERT INTO reveal_catalog_free(generation,category,slot,origin_category,origin_asset_id,asset_id)
      VALUES(?,?,?,?,?,?)`, generation, effective.category, pool.available, unit.category, unit.assetId, effective.assetId);
    this.sql.exec('UPDATE reveal_catalog_pools SET available=available+1 WHERE generation=? AND category=?', generation, effective.category);
  }

  private removeFree(generation: string, unit: RevealOriginUnit): void {
    const selected = this.sql.exec<{ category: EthereumArtworkCategory; slot: number }>(
      'SELECT category,slot FROM reveal_catalog_free WHERE generation=? AND origin_category=? AND origin_asset_id=?', generation, unit.category, unit.assetId).toArray()[0];
    if (!selected) throw new Error('Catalog free unit is missing.');
    const pool = this.sql.exec<{ available: number }>('SELECT available FROM reveal_catalog_pools WHERE generation=? AND category=?', generation, selected.category).toArray()[0];
    const last = this.sql.exec<{ origin_category: EthereumArtworkCategory; origin_asset_id: number; asset_id: number }>(
      'SELECT origin_category,origin_asset_id,asset_id FROM reveal_catalog_free WHERE generation=? AND category=? AND slot=?', generation, selected.category, pool.available - 1).toArray()[0];
    this.sql.exec('DELETE FROM reveal_catalog_free WHERE generation=? AND category=? AND slot=?', generation, selected.category, pool.available - 1);
    if (selected.slot !== pool.available - 1) this.sql.exec(`UPDATE reveal_catalog_free SET origin_category=?,origin_asset_id=?,asset_id=?
      WHERE generation=? AND category=? AND slot=?`, last.origin_category, last.origin_asset_id, last.asset_id, generation, selected.category, selected.slot);
    this.sql.exec('UPDATE reveal_catalog_pools SET available=available-1 WHERE generation=? AND category=?', generation, selected.category);
  }

  takeFree(category: EthereumArtworkCategory, index: number): RevealOriginUnit {
    return this.transaction(() => {
      const saved = this.reader.settings()!;
      const candidate = this.candidateProgress(saved.candidate_catalog_generation);
      let unit: RevealOriginUnit;
      if (saved.active_catalog_generation) {
        const row = this.sql.exec<{ origin_category: EthereumArtworkCategory; origin_asset_id: number }>(
          'SELECT origin_category,origin_asset_id FROM reveal_catalog_free WHERE generation=? AND category=? AND slot=?',
          saved.active_catalog_generation, category, index).toArray()[0];
        if (!row) throw new Error('Reveal free pool is inconsistent.');
        unit = { category: row.origin_category, assetId: row.origin_asset_id };
        this.removeFree(saved.active_catalog_generation, unit);
      } else {
        const chosen = this.sql.exec<{ asset_id: number }>('SELECT asset_id FROM free_slots WHERE category=? AND slot=?', category, index).toArray()[0];
        const pool = this.sql.exec<{ available: number }>('SELECT available FROM pools WHERE category=?', category).toArray()[0];
        const last = this.sql.exec<{ asset_id: number }>('SELECT asset_id FROM free_slots WHERE category=? AND slot=?', category, pool.available - 1).toArray()[0];
        if (!chosen || !last) throw new Error('Reveal free pool is inconsistent.');
        unit = { category, assetId: chosen.asset_id };
        this.sql.exec('DELETE FROM free_slots WHERE category=? AND slot=?', category, pool.available - 1);
        if (index !== pool.available - 1) this.sql.exec('UPDATE free_slots SET asset_id=? WHERE category=? AND slot=?', last.asset_id, category, index);
        this.sql.exec('UPDATE pools SET available=available-1 WHERE category=?', category);
      }
      if (candidate && this.reader.ordinal(unit) <= candidate.seeded) {
        this.removeFree(candidate.batch_id, unit);
      }
      return unit;
    });
  }

  releaseFree(unit: RevealOriginUnit): void {
    this.transaction(() => {
      const saved = this.reader.settings()!;
      const candidate = this.candidateProgress(saved.candidate_catalog_generation);
      if (saved.active_catalog_generation) this.insertFree(saved.active_catalog_generation, unit);
      else {
        const pool = this.sql.exec<{ available: number }>('SELECT available FROM pools WHERE category=?', unit.category).toArray()[0];
        this.sql.exec('INSERT INTO free_slots(category,slot,asset_id) VALUES(?,?,?)', unit.category, pool.available, unit.assetId);
        this.sql.exec('UPDATE pools SET available=available+1 WHERE category=?', unit.category);
      }
      if (candidate && this.reader.ordinal(unit) <= candidate.seeded) {
        this.insertFree(candidate.batch_id, unit);
      }
    });
  }

  prune(batchId: string, pageSize = 256): { remaining: number } {
    const operation = this.reader.operation(batchId);
    limit(pageSize);
    if (!['complete', 'cancelled'].includes(operation.phase)) throw new Error('Finish or cancel the operation before pruning.');
    const saved = this.reader.settings()!;
    const keep = [saved.active_catalog_generation ?? '', saved.candidate_catalog_generation ?? ''];
    const obsolete = 'generation IN (SELECT generation FROM reveal_catalog_pools WHERE generation!=? AND generation!=?)';
    this.transaction(() => {
      this.sql.exec(`DELETE FROM reveal_catalog_free WHERE rowid IN (
        SELECT rowid FROM reveal_catalog_free WHERE ${obsolete} LIMIT ?)`, ...keep, pageSize);
      this.sql.exec(`DELETE FROM reveal_catalog_pools WHERE generation!=? AND generation!=? AND
        NOT EXISTS(SELECT 1 FROM reveal_catalog_free f WHERE f.generation=reveal_catalog_pools.generation)`, ...keep);
      if (saved.active_catalog_generation) {
        this.sql.exec('DELETE FROM free_slots WHERE rowid IN (SELECT rowid FROM free_slots LIMIT ?)', pageSize);
        if (!this.sql.exec('SELECT 1 FROM free_slots LIMIT 1').toArray().length) this.sql.exec('DELETE FROM pools');
      }
    });
    const count = this.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM reveal_catalog_free WHERE ${obsolete}`, ...keep).toArray()[0].count;
    const legacy = saved.active_catalog_generation ? this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM free_slots').toArray()[0].count : 0;
    let mixed = 0;
    if (operation.batch_version === 3 && operation.phase === 'cancelled') {
      this.sql.exec(`DELETE FROM reveal_mixed_artworks WHERE rowid IN (SELECT rowid FROM reveal_mixed_artworks WHERE batch_id=? LIMIT ?)`,
        batchId, Math.min(pageSize, 8));
      mixed = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM reveal_mixed_artworks WHERE batch_id=?', batchId).toArray()[0].count;
    }
    return { remaining: count + legacy + mixed };
  }

  pruneObsolete(pageSize = 256): { remaining: number } {
    const row = this.sql.exec<{ batch_id: string }>("SELECT batch_id FROM reveal_catalog_generations WHERE phase IN ('complete','cancelled') ORDER BY rowid DESC LIMIT 1").toArray()[0];
    return row ? this.prune(row.batch_id, pageSize) : { remaining: 0 };
  }
}
