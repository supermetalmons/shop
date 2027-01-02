import { REVEAL_ASSET_FAMILIES } from '../../../../shared/ethereum/revealAssetCatalog.js';
import { initializeRevealBaseSchemaV1 } from './ethereumRevealSchema/base.js';
import { initializeRevealHealth, revealHealthCounts } from './ethereumRevealHealth.js';
import type { EthereumArtworkCategory, EthereumRevealedArtwork, EthereumRevealObservation,
  EthereumRevealTransactionResponse } from '../../../../shared/ethereum/reveal.js';
import { EthereumRevealRecoveryStore, type RevealDispatchState, type RevealReceiptClaim, type RevealScanClaim, type RevealWorkLane } from './ethereumRevealRecoveryStore.js';
import type { EthereumRevealCrateRecovery, EthereumRevealTokenRecovery, EthereumRevealTransactionInspection } from './ethereumRevealChain.js';
export type { RevealDispatchState, RevealReceiptClaim, RevealScanClaim, RevealWorkLane } from './ethereumRevealRecoveryStore.js';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { EthereumRevealEnrichmentStore } from './ethereumRevealEnrichmentStore.js';
import { EthereumRevealCatalogUpdateStore } from './ethereumRevealCatalogUpdateStore.js';
import type { RevealArtworkReadOptions, RevealOriginUnit } from './ethereumRevealCatalogTypes.js';
import { buildNewRevealedArtwork, REVEAL_ARTWORK_COUNT, revealCategoryCounts, revealDeploymentCatalog,
  revealCrateSize, revealRandomInteger } from './ethereumRevealCatalog.js';

type SqlValue = string | number | null | ArrayBuffer;
export type RevealSql = { exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): { toArray(): T[] } };
type PoolRow = { category: EthereumArtworkCategory; available: number; seeded: number; total: number };
type ReservationRow = { category: EthereumArtworkCategory; asset_id: number; crate_token_id: string; slot: number };
type ReservedAsset = { origin: RevealOriginUnit; effective: RevealOriginUnit };
type CrateReservations = {
  crateTokenId: string;
  revision: number;
  slots: Map<number, ReservedAsset>;
  eggs: number;
  eggLimit: number;
  unbackedOrdinary?: number;
};
export type RevealCrate = { crateTokenId: string; tokenIds: string[] };
export type RevealTransactionJob = {
  hash: string; status: 'pending' | 'revealed' | 'reverted' | 'not_unpack'; crates_json: string;
  from_block: number; next_check_ms: number; attempts: number; observation_json: string | null;
  tokens_json: string; revealed_all: number; requested_all: number; replacement_ranges_json: string;
  created_at_ms: number; last_requested_at_ms: number; checked_at_ms: number; lease_until_ms: number; dormant: number;
  tracking_generation: number; receipt_seen: number; failure_json: string | null;
  incarnation: string; transient: number; admission_expires_at_ms: number;
};
export type RevealPublicationJob = {
  token_id: string; metadata_json: string; placeholder_json: string; attempts: number; claim_id?: string;
  metadata_revision?: number; expected_jsons_json?: string; allow_missing?: boolean; migration?: boolean;
};
export type RevealPublicationResult = { job: RevealPublicationJob; status: 'published' | 'conflict' | 'retry' | 'superseded' };
export type RevealSearchRange = { fromBlock: number; toBlock?: number };

const DEFAULT_CRATE_EGG_LIMIT = 6;
// Unary + removes column affinity so SQLite can seek both COALESCE keys in the origin index.
const NORMAL_PUBLICATION = `NOT EXISTS (SELECT 1 FROM reveal_catalog_generations g CROSS JOIN reveal_catalog_mappings m ON g.batch_id=m.batch_id
  WHERE +a.category=COALESCE(m.origin_category,'egg') AND +a.asset_id=COALESCE(m.origin_asset_id,m.egg_id)
    AND g.activated_at_ms IS NOT NULL AND a.assignment_revision<g.target_revision)`;

function immutableDeployment(deployment: EthereumRevealDeployment): string {
  return JSON.stringify({ deploymentId: deployment.deploymentId, dropId: deployment.dropId, chainId: deployment.chainId,
    contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    deploymentBlock: deployment.deploymentBlock, catalogVersion: deployment.catalogVersion,
    templateJson: deployment.templateJson, templateSha256: deployment.templateSha256 });
}

export class EthereumRevealStore {
  readonly enrichment: EthereumRevealEnrichmentStore;
  readonly catalogUpdate: EthereumRevealCatalogUpdateStore;
  protected readonly transaction: <T>(action: () => T) => T;
  private readonly recovery: EthereumRevealRecoveryStore;

  constructor(private readonly sql: RevealSql, transaction: <T>(action: () => T) => T,
    private readonly randomInteger: (maximum: number) => number = revealRandomInteger) {
    let depth = 0;
    const runTransaction = <T>(action: () => T): T => {
      if (depth) return action();
      return transaction(() => {
        depth++;
        try { return action(); } finally { depth--; }
      });
    };
    this.transaction = runTransaction;
    initializeRevealBaseSchemaV1(this.sql, this.transaction);
    this.catalogUpdate = new EthereumRevealCatalogUpdateStore(sql, runTransaction);
    this.catalogUpdate.initialize();
    this.enrichment = new EthereumRevealEnrichmentStore(this.sql, this.transaction);
    this.recovery = new EthereumRevealRecoveryStore(this.sql, action => this.transaction(action), {
      freeze: (deployment, observation, crates, now, allCrates) => this.freezeRecords(deployment, observation, crates, now, allCrates),
      reserve: crates => this.reserve(crates),
      frozen: (ids, options) => this.frozen(ids, options),
    });
    initializeRevealHealth(sql, runTransaction);
  }

  configure(deployment: EthereumRevealDeployment): void {
    const serialized = immutableDeployment(deployment);
    const existing = this.sql.exec<{ deployment_json: string }>('SELECT deployment_json FROM settings WHERE id=1').toArray()[0];
    if (existing && existing.deployment_json !== serialized) throw new Error('Reveal deployment identity cannot change.');
    if (existing) return;
    const categoryCounts = revealCategoryCounts(revealDeploymentCatalog(deployment));
    this.transaction(() => {
      this.sql.exec('INSERT INTO settings(id,deployment_json) VALUES(1,?)', serialized);
      for (const [category, count] of Object.entries(categoryCounts)) this.sql.exec('INSERT INTO pools(category,total) VALUES(?,?)', category, count);
    });
  }

  identity(): { chainId: number; contractAddress: string } | null {
    const row = this.sql.exec<{ deployment_json: string }>('SELECT deployment_json FROM settings WHERE id=1').toArray()[0];
    return row ? JSON.parse(row.deployment_json) : null;
  }

  ready(): boolean {
    return this.sql.exec<{ ready: number }>('SELECT ready FROM settings WHERE id=1').toArray()[0]?.ready === 1;
  }

  initializeChunk(limit = 2_000): boolean {
    if (this.ready()) return true;
    return this.transaction(() => {
      let remaining = limit;
      const catalog = this.catalogUpdate.reader.activeCatalog();
      for (const pool of this.pools()) {
        const count = Math.min(remaining, pool.total - pool.seeded);
        if (!count) continue;
        const ids = catalog.categories[REVEAL_ASSET_FAMILIES[pool.category]]!.assetIds;
        if (ids) this.sql.exec(`INSERT INTO free_slots(category,slot,asset_id) SELECT ?,?+key,value FROM json_each(?)`,
          pool.category, pool.seeded, JSON.stringify(ids.slice(pool.seeded, pool.seeded + count)));
        else this.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT ? UNION ALL SELECT id+1 FROM ids WHERE id < ?)
          INSERT INTO free_slots(category,slot,asset_id) SELECT ?, id-1, id FROM ids`, pool.seeded + 1, pool.seeded + count, pool.category);
        this.sql.exec('UPDATE pools SET seeded=seeded+?, available=available+? WHERE category=?', count, count, pool.category);
        remaining -= count;
        if (!remaining) break;
      }
      const count = this.sql.exec<{ count: number }>('SELECT SUM(seeded) AS count FROM pools').toArray()[0].count;
      if (count === REVEAL_ARTWORK_COUNT) this.sql.exec('UPDATE settings SET ready=1 WHERE id=1');
      return count === REVEAL_ARTWORK_COUNT;
    });
  }

  private pools(): PoolRow[] { return this.catalogUpdate.reader.pools(); }

  private reservedSlots(crateTokenId: string): ReservationRow[] {
    return this.sql.exec<ReservationRow>(`SELECT category,asset_id,crate_token_id,slot FROM assignments
      WHERE crate_token_id=? AND token_id IS NULL ORDER BY slot`, crateTokenId).toArray();
  }

  private crateReservations(crateTokenId: string, rows: ReservationRow[], frozenEggs = 0): CrateReservations {
    const { catalog_revision: revision, deployment_json } = this.catalogUpdate.reader.settings()!;
    const { chainId, dropId, deploymentId } = JSON.parse(deployment_json) as EthereumRevealDeployment;
    const eggLimit = chainId === 1 && dropId === '111k' && deploymentId === 'mainnet-v1' ? 0 : DEFAULT_CRATE_EGG_LIMIT;
    const slots = new Map<number, ReservedAsset>();
    let eggs = frozenEggs;
    for (const row of rows) {
      const origin = { category: row.category, assetId: row.asset_id };
      const effective = this.catalogUpdate.reader.resolveUnit(origin, revision);
      slots.set(row.slot, { origin, effective });
      if (effective.category === 'egg') eggs++;
    }
    return { crateTokenId, revision, slots, eggs, eggLimit };
  }

  private freeReservation(reservation: ReservationRow): void {
    this.sql.exec('DELETE FROM assignments WHERE category=? AND asset_id=? AND token_id IS NULL', reservation.category, reservation.asset_id);
    this.catalogUpdate.releaseFree({ category: reservation.category, assetId: reservation.asset_id });
  }

  private reserveSlot(crate: CrateReservations, slot: number, reclaim: boolean): ReservedAsset | undefined {
    const reserved = crate.slots.get(slot);
    if (reserved) return reserved;
    let pools = this.pools().filter(pool => pool.available > 0);
    if (!pools.length && reclaim) {
      const donor = this.sql.exec<ReservationRow>(`SELECT a.category,a.asset_id,a.crate_token_id,a.slot FROM assignments a
        JOIN crates c ON c.crate_token_id=a.crate_token_id WHERE a.token_id IS NULL
        ORDER BY c.sequence DESC,a.crate_token_id DESC,a.slot DESC LIMIT 1`).toArray()[0];
      if (donor) {
        this.freeReservation(donor);
        if (donor.crate_token_id === crate.crateTokenId) {
          if (crate.slots.get(donor.slot)?.effective.category === 'egg') crate.eggs--;
          crate.slots.delete(donor.slot);
        }
      }
      pools = this.pools().filter(pool => pool.available > 0);
    }
    if (!pools.length) return undefined;
    const nonEggSlots = pools.reduce((n, pool) => n + (pool.category === 'egg' ? 0 : pool.available), 0);
    if (nonEggSlots > 0) crate.unbackedOrdinary ??= this.catalogUpdate.reader.ownerHatching.unbackedOrdinaryCount();
    const unbacked = crate.unbackedOrdinary ?? 0;
    const protect = nonEggSlots > 0 && nonEggSlots <= unbacked;
    if (protect && pools.some(pool => pool.category === 'egg')) pools = pools.filter(pool => pool.category === 'egg');
    if (crate.eggs >= crate.eggLimit && pools.some(pool => pool.category !== 'egg')) {
      pools = pools.filter(pool => pool.category !== 'egg');
    }
    let selection = this.randomInteger(pools.reduce((sum, pool) => sum + pool.total, 0));
    const pool = pools.find(value => { selection -= value.total; return selection < 0; })!;
    const index = this.randomInteger(pool.available);
    const chosen = this.catalogUpdate.takeFree(pool.category, index);
    if (protect && pool.category !== 'egg') {
      const effective = this.catalogUpdate.reader.resolveUnit(chosen, crate.revision);
      if (effective.category === 'egg') throw new Error('Ordinary backing inventory is inconsistent.');
      this.catalogUpdate.ownerHatching.protectOrdinaryReward(chosen, { category: effective.category, assetId: effective.assetId,
        attributesJson: this.catalogUpdate.reader.mixedFutureAttributes(effective) });
      crate.unbackedOrdinary = unbacked - 1;
    }
    this.sql.exec('INSERT INTO assignments(category,asset_id,crate_token_id,slot) VALUES(?,?,?,?)', chosen.category, chosen.assetId, crate.crateTokenId, slot);
    const effective = this.catalogUpdate.reader.resolveUnit(chosen, crate.revision);
    if (effective.category === 'egg') crate.eggs++;
    return { origin: chosen, effective };
  }

  reserve(crateTokenIds: string[]): void {
    if (!this.ready()) throw new Error('Reveal inventory is not provisioned.');
    this.transaction(() => {
      for (const crateTokenId of new Set(crateTokenIds)) {
        const count = revealCrateSize(crateTokenId);
        this.sql.exec('INSERT OR IGNORE INTO crates(crate_token_id) VALUES(?)', crateTokenId);
        const rows = this.reservedSlots(crateTokenId);
        if (rows.length === count && rows.every((row, index) => row.slot === index)) continue;
        const crate = this.crateReservations(crateTokenId, rows);
        for (let slot = 0; slot < count; slot++) {
          if (!this.reserveSlot(crate, slot, false)) break;
        }
      }
    });
  }

  frozen(tokenIds: string[], options?: RevealArtworkReadOptions): EthereumRevealedArtwork[] {
    return this.catalogUpdate.reader.canonicalArtworks(tokenIds, options);
  }

  private freezeRecords(deployment: EthereumRevealDeployment, observation: EthereumRevealObservation, crates: RevealCrate[], now: number,
    allCrates = true): number {
    if (!this.ready()) throw new Error('Reveal inventory is not provisioned.');
    this.configure(deployment);
    const tokens = crates.flatMap(crate => crate.tokenIds);
    if (new Set(tokens).size !== tokens.length || new Set(crates.map(crate => crate.crateTokenId)).size !== crates.length ||
      tokens.some(id => !/^[1-9]\d*$/.test(id) || Number(id) > REVEAL_ARTWORK_COUNT) ||
      crates.some(crate => crate.tokenIds.length !== revealCrateSize(crate.crateTokenId))) throw new Error('Invalid verified reveal ranges.');
    return this.transaction(() => {
      const { catalog, catalogRevision, support } = this.catalogUpdate.reader.artworkContext();
      const existing = new Map(this.frozen(tokens).map(artwork => [artwork.tokenId, artwork]));
      for (const crate of crates) {
        this.sql.exec('INSERT OR IGNORE INTO crates(crate_token_id) VALUES(?)', crate.crateTokenId);
        if (crate.tokenIds.some(id => existing.has(id))) {
          for (const row of this.reservedSlots(crate.crateTokenId)) {
            if (existing.has(crate.tokenIds[row.slot])) this.freeReservation(row);
          }
        }
      }
      for (const crate of crates) {
        const frozenEggs = crate.tokenIds.filter(tokenId => existing.get(tokenId)?.category === 'egg').length;
        const reservations = this.crateReservations(crate.crateTokenId, this.reservedSlots(crate.crateTokenId), frozenEggs);
        for (let slot = 0; slot < crate.tokenIds.length; slot++) {
          const tokenId = crate.tokenIds[slot];
          if (existing.has(tokenId)) continue;
          const reservation = this.reserveSlot(reservations, slot, true);
          if (!reservation) throw new Error('Reveal inventory invariant failed.');
          const { origin, effective } = reservation;
          const value = buildNewRevealedArtwork({ templateJson: deployment.templateJson, tokenId, crateTokenId: crate.crateTokenId,
            category: effective.category, assetId: effective.assetId, observation, catalog, deployment, allocatedEgg: effective.category === 'egg',
            ownerHatching: this.catalogUpdate.ownerHatching.reader.slotOverride(origin) !== null, artists: support?.artists }, support?.blocks);
          this.sql.exec(`UPDATE assignments SET token_id=?,artwork_json=?,metadata_json=?,placeholder_json=?,frozen_at_ms=?,assignment_revision=?
            WHERE category=? AND asset_id=? AND token_id IS NULL`, tokenId, JSON.stringify(value.artwork), value.metadataJson,
            value.placeholderJson, now, catalogRevision, origin.category, origin.assetId);
          this.sql.exec('INSERT INTO publication(token_id) VALUES(?)', tokenId);
        }
        this.sql.exec(`INSERT OR IGNORE INTO observations(transaction_hash,block_hash,crate_token_id,block_number,token_ids_json)
          VALUES(?,?,?,?,?)`, observation.transactionHash, observation.blockHash, crate.crateTokenId, observation.blockNumber, JSON.stringify(crate.tokenIds));
      }
      this.sql.exec(`INSERT OR IGNORE INTO transactions(hash,from_block,created_at_ms,last_requested_at_ms,incarnation,transient)
        VALUES(?,?,?,?,?,0)`, observation.transactionHash, deployment.deploymentBlock, now, now, crypto.randomUUID());
      const mappings = crates.flatMap(crate => crate.tokenIds.map(tokenId => ({ tokenId, crateTokenId: crate.crateTokenId })));
      const previous = this.transactionJob(observation.transactionHash)!;
      const sameObservation = previous.observation_json === JSON.stringify(observation);
      const previousMappings: Array<{ tokenId: string; crateTokenId: string }> = sameObservation ? JSON.parse(previous.tokens_json) : [];
      const merged = new Map([...previousMappings, ...mappings].map(value => [value.tokenId, value]));
      const admitted = [...new Set([...(JSON.parse(previous.crates_json) as string[]), ...crates.map(crate => crate.crateTokenId)])];
      this.sql.exec(`UPDATE transactions SET status='revealed',observation_json=?,tokens_json=?,revealed_all=?,crates_json=?,
        next_check_ms=?,attempts=0,lease_until_ms=0,dormant=0,receipt_seen=1,tracking_generation=tracking_generation+1,
        transient=0,admission_expires_at_ms=0 WHERE hash=?`,
        JSON.stringify(observation), JSON.stringify([...merged.values()]),
        allCrates || sameObservation && previous.revealed_all ? 1 : 0,
        JSON.stringify(admitted), now + 15_000, observation.transactionHash);
      return previous.tracking_generation + 1;
    });
  }

  freeze(deployment: EthereumRevealDeployment, observation: EthereumRevealObservation, crates: RevealCrate[], now: number,
    allCrates = true): number {
    return this.transaction(() => {
      const generation = this.freezeRecords(deployment, observation, crates, now, allCrates);
      this.recovery.seedConfirmed(deployment, observation, crates, now);
      return generation;
    });
  }

  transactionJob(hash: string): RevealTransactionJob | undefined {
    return this.sql.exec<RevealTransactionJob>('SELECT * FROM transactions WHERE hash=?', hash).toArray()[0];
  }

  transactionResponse(deployment: EthereumRevealDeployment, hash: string): EthereumRevealTransactionResponse {
    const job = this.transactionJob(hash);
    const mappings: Array<{ tokenId: string; crateTokenId: string }> = job ? JSON.parse(job.tokens_json) : [];
    const cratesByToken = new Map(mappings.map(value => [value.tokenId, value.crateTokenId]));
    const status = job?.status === 'revealed' && !job.revealed_all ? 'pending' : job?.status || 'pending';
    const artworks = status === 'revealed' ? this.frozen(mappings.map(value => value.tokenId), { includeCollectionBlock: true })
      .map(value => ({ ...value, crateTokenId: cratesByToken.get(value.tokenId)! })) : [];
    const observation: EthereumRevealObservation | null = job?.observation_json ? JSON.parse(job.observation_json) : null;
    return { deploymentId: deployment.deploymentId, dropId: deployment.dropId, chainId: deployment.chainId,
      contractAddress: deployment.contractAddress, catalogRevision: this.catalogUpdate.reader.effectiveCatalog()?.catalogRevision ?? 0, status, artworks,
      retryAfterMs: status === 'pending' ? 2_000 : 0,
      ...(observation ? { observedBlock: { number: observation.blockNumber, hash: observation.blockHash } } : {}) };
  }

  knownTransaction(hash: string): boolean { return this.recovery.knownTransaction(hash); }
  knownTokens(ids: string[], now: number): boolean { return this.recovery.knownTokens(ids, now); }
  recoveringTokenIds(ids: string[]): string[] { return this.recovery.recoveringTokenIds(ids); }
  admitTransaction(hash: string, fromBlock: number, now: number) { return this.recovery.admitTransaction(hash, fromBlock, now); }
  admitTokens(ids: string[], fromBlock: number, now: number): void { this.recovery.admitTokens(ids, fromBlock, now); }
  tokensResponse(deployment: EthereumRevealDeployment, ids: string[]) {
    return { ...this.recovery.tokensResponse(deployment, ids), catalogRevision: this.catalogUpdate.reader.effectiveCatalog()?.catalogRevision ?? 0 };
  }
  opaqueCount(): number { return this.recovery.opaqueCount(); }
  dispatchState(now: number): RevealDispatchState { return this.recovery.dispatchState(now); }
  recordThrottle(now: number, retryAfterMs: number): void { this.recovery.recordThrottle(now, retryAfterMs); }
  claimOverflow(hash: string, now: number, deadlineMs: number): RevealReceiptClaim | null {
    return this.recovery.claimOverflow(hash, now, deadlineMs);
  }
  validOverflow(claim: RevealReceiptClaim, now: number): boolean { return this.recovery.validOverflow(claim, now); }
  releaseOverflow(claim: RevealReceiptClaim): boolean { return this.recovery.releaseOverflow(claim); }
  validReceiptClaim(claim: RevealReceiptClaim, now: number): boolean { return this.recovery.validReceiptClaim(claim, now); }
  claimReceipt(now: number, lane: RevealWorkLane, preferredHash?: string, excludeHashes: string[] = []): RevealReceiptClaim | null {
    return this.recovery.claimReceipt(now, lane, preferredHash, excludeHashes);
  }
  recordReceiptPresence(claim: RevealReceiptClaim, now: number): boolean { return this.recovery.recordReceiptPresence(claim, now); }
  completeReceipt(deployment: EthereumRevealDeployment, claim: RevealReceiptClaim, result: EthereumRevealTransactionInspection, now: number): boolean {
    return this.recovery.completeReceipt(deployment, claim, result, now);
  }
  failReceipt(claim: RevealReceiptClaim, now: number): boolean { return this.recovery.failReceipt(claim, now); }
  acceptVerified(deployment: EthereumRevealDeployment, hash: string, result: EthereumRevealTransactionInspection, startedAtMs: number, now: number): boolean {
    return this.recovery.acceptVerified(deployment, hash, result, startedAtMs, now);
  }
  claimScan(now: number, lane: RevealWorkLane, scope?: { tokenIds?: string[] }): RevealScanClaim | null {
    return this.recovery.claimScan(now, lane, scope);
  }
  completeCrateScan(claim: RevealScanClaim, result: EthereumRevealCrateRecovery, now: number): boolean {
    return this.recovery.completeCrateScan(claim, result, now);
  }
  completeTokenScan(claim: RevealScanClaim, result: EthereumRevealTokenRecovery, now: number): boolean {
    return this.recovery.completeTokenScan(claim, result, now);
  }
  failScan(claim: RevealScanClaim, now: number): boolean { return this.recovery.failScan(claim, now); }

  provenance(tokenIds: string[]): EthereumRevealObservation[] {
    const values = new Map<string, EthereumRevealObservation>();
    for (let offset = 0; offset < tokenIds.length; offset += 100) {
      const ids = tokenIds.slice(offset, offset + 100);
      for (const row of this.sql.exec<{ transaction_hash: string; block_number: number; block_hash: string }>(
        `SELECT transaction_hash,block_number,block_hash FROM provenance WHERE token_id IN (${ids.map(() => '?').join(',')})`, ...ids).toArray()) {
        values.set(row.transaction_hash, { transactionHash: row.transaction_hash, blockNumber: row.block_number, blockHash: row.block_hash });
      }
    }
    return [...values.values()];
  }

  claimPublications(now: number, limit = 8): RevealPublicationJob[] {
    return this.transaction(() => {
      const ownerJobs = this.catalogUpdate.ownerHatching.claimPublications(now, Math.min(2, limit));
      if (ownerJobs.length === limit) return ownerJobs;
      const rows: RevealPublicationJob[] = this.sql.exec<Pick<RevealPublicationJob, 'token_id' | 'metadata_json' | 'placeholder_json' | 'attempts'>>(`SELECT p.token_id,a.metadata_json,a.placeholder_json,p.attempts FROM publication p
        JOIN assignments a ON a.token_id=p.token_id WHERE p.status='pending' AND p.next_check_ms<=? AND ${NORMAL_PUBLICATION}
        AND NOT EXISTS(SELECT 1 FROM owner_hatching_tokens o WHERE o.token_id=p.token_id)
        ORDER BY p.next_check_ms,CAST(p.token_id AS INTEGER) LIMIT ?`, now, limit - ownerJobs.length).toArray();
      if (!rows.length) return ownerJobs;
      const claimId = crypto.randomUUID();
      const canonical = new Map(this.catalogUpdate.reader.canonicalMetadata(rows.map(row => row.token_id)).map(row => [row.tokenId, row]));
      for (const row of rows) {
        const current = canonical.get(row.token_id)!;
        row.claim_id = claimId;
        row.metadata_json = current.metadataJson;
        row.metadata_revision = current.metadataRevision;
        row.expected_jsons_json = JSON.stringify(current.expectedJsons);
        row.allow_missing = current.allowMissing;
        row.migration = false;
        this.sql.exec('UPDATE publication SET next_check_ms=?,attempts=attempts+1,claim_id=?,metadata_revision=? WHERE token_id=?',
          now + 60_000, claimId, current.metadataRevision, row.token_id);
      }
      return [...ownerJobs, ...rows];
    });
  }

  releasePublicationClaims(jobs: RevealPublicationJob[], now: number): void {
    this.transaction(() => {
      this.catalogUpdate.ownerHatching.releasePublicationClaims(jobs, now);
      for (const job of jobs) {
        if (this.catalogUpdate.ownerHatching.reader.canonical(job.token_id)) continue;
        this.sql.exec(`UPDATE publication SET attempts=?,next_check_ms=?,claim_id=NULL
          WHERE token_id=? AND status='pending' AND attempts=? AND claim_id IS ?`,
        job.attempts, now, job.token_id, job.attempts + 1, job.claim_id ?? null);
      }
    });
  }

  completePublications(results: RevealPublicationResult[], now: number): RevealPublicationResult[] {
    return this.transaction(() => {
      const applied = this.catalogUpdate.ownerHatching.completePublications(results, now);
      for (const result of results) {
        const { job, status } = result;
        if (this.catalogUpdate.ownerHatching.reader.canonical(job.token_id)) continue;
        if (status === 'superseded') { this.releasePublicationClaims([job], now); continue; }
        const updated = status === 'published' ? this.publicationComplete(job.token_id, job.attempts + 1, job.claim_id, job.metadata_revision ?? 0)
          : this.publicationFailed(job.token_id, now, job.attempts, status === 'conflict', job.attempts + 1, job.claim_id, job.metadata_revision ?? 0);
        if (updated) applied.push(result);
      }
      return applied;
    });
  }

  validateMetadataWrite(job: Parameters<EthereumRevealCatalogUpdateStore['reader']['validateMetadataWrite']>[0]): boolean {
    return this.catalogUpdate.reader.validateMetadataWrite(job);
  }

  publicationComplete(tokenId: string, expectedAttempts?: number, expectedClaimId?: string, metadataRevision?: number): boolean {
    const current = this.catalogUpdate.reader.canonicalMetadata([tokenId])[0];
    if (!current || metadataRevision !== undefined && current.metadataRevision !== metadataRevision) return false;
    return this.sql.exec(`UPDATE publication SET status='published',last_error=NULL,claim_id=NULL,metadata_revision=? WHERE token_id=?${
      expectedAttempts === undefined ? '' : " AND status='pending' AND attempts=? AND claim_id IS ?"} RETURNING token_id`,
      current.metadataRevision, tokenId, ...(expectedAttempts === undefined ? [] : [expectedAttempts, expectedClaimId ?? null])).toArray().length > 0;
  }

  publicationFailed(tokenId: string, now: number, attempts: number, conflict = false, expectedAttempts?: number, expectedClaimId?: string, metadataRevision?: number): boolean {
    if (metadataRevision !== undefined && this.catalogUpdate.reader.canonicalMetadata([tokenId])[0]?.metadataRevision !== metadataRevision) return false;
    return this.sql.exec(`UPDATE publication SET status=?,last_error=?,next_check_ms=?,claim_id=NULL WHERE token_id=?${
      expectedAttempts === undefined ? '' : " AND status='pending' AND attempts=? AND claim_id IS ?"} RETURNING token_id`,
      conflict ? 'conflict' : 'pending', conflict ? 'metadata-conflict' : 'publication-unavailable',
      now + Math.min(300_000, 1_000 * 2 ** Math.min(attempts + 1, 8)), tokenId,
      ...(expectedAttempts === undefined ? [] : [expectedAttempts, expectedClaimId ?? null])).toArray().length > 0;
  }

  publicationError(): 'metadata-conflict' | 'publication-unavailable' | null {
    const ownerError = this.catalogUpdate.ownerHatching.reader.publicationError();
    if (ownerError) return ownerError;
    if (this.sql.exec<{ found: number }>(`SELECT 1 AS found FROM publication p JOIN assignments a ON a.token_id=p.token_id
      WHERE p.status='conflict' AND ${NORMAL_PUBLICATION}
      AND NOT EXISTS(SELECT 1 FROM owner_hatching_tokens o WHERE o.token_id=p.token_id) LIMIT 1`).toArray().length) return 'metadata-conflict';
    return this.sql.exec<{ found: number }>(`SELECT 1 AS found FROM publication p JOIN assignments a ON a.token_id=p.token_id
      WHERE p.status='pending' AND p.last_error IS NOT NULL AND ${NORMAL_PUBLICATION}
      AND NOT EXISTS(SELECT 1 FROM owner_hatching_tokens o WHERE o.token_id=p.token_id) LIMIT 1`)
      .toArray().length ? 'publication-unavailable' : null;
  }

  nextWake(now: number, busy: { enrichment?: boolean; ownerEnrichment?: boolean } = {}): number | null {
    const recovery = this.recovery.nextWake(now);
    const publication = this.sql.exec<{ due: number | null }>(`SELECT MIN(p.next_check_ms) AS due FROM publication p JOIN assignments a ON a.token_id=p.token_id
      WHERE p.status='pending' AND ${NORMAL_PUBLICATION}
      AND NOT EXISTS(SELECT 1 FROM owner_hatching_tokens o WHERE o.token_id=p.token_id)`).toArray()[0]?.due;
    const times = [recovery, publication, this.enrichment.nextWake(now, busy.enrichment ?? false),
      this.catalogUpdate.ownerHatching.reader.nextWake(now, busy.ownerEnrichment)]
      .filter((value): value is number => value != null);
    return times.length ? Math.max(now + 250, Math.min(...times)) : null;
  }

  poolSummary() {
    const pools = this.pools();
    return { ready: this.ready(), seeded: pools.reduce((sum, pool) => sum + pool.seeded, 0),
      available: pools.reduce((sum, pool) => sum + pool.available, 0) };
  }

  summary() {
    const assignments = revealHealthCounts(this.sql, 'assignments', () =>
      this.sql.exec<{ reserved: number; frozen: number }>(`SELECT COALESCE(SUM(token_id IS NULL),0) AS reserved,
        COALESCE(SUM(token_id IS NOT NULL),0) AS frozen FROM assignments`).toArray()[0]);
    const publication = revealHealthCounts(this.sql, 'publication', () => {
      const rows = this.sql.exec<{ status: string; count: number }>('SELECT status,COUNT(*) AS count FROM publication GROUP BY status').toArray();
      return Object.fromEntries(rows.map(row => [row.status, row.count]));
    });
    return { ...this.poolSummary(), ...assignments, publication, recovery: this.recovery.summary(),
      enrichment: revealHealthCounts(this.sql, 'enrichment', () => this.enrichment.summary()),
      ownerEnrichment: revealHealthCounts(this.sql, 'ownerEnrichment', () => this.catalogUpdate.ownerHatching.reader.enrichmentSummary()) };
  }
}
