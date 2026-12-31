import { sha256Text } from '../../../../shared/sha256.js';
import { readEthereumRevealDeployment, sameRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { mixedAllocationCounts, mixedAllocationHash, type MixedAllocationDefinition } from '../../../../shared/ethereum/revealMixedAllocation.js';
import { mixedAllocationScope, type MixedAllocationMaintenanceRequest, type MixedAllocationMaintenanceResult } from '../../../../shared/ethereum/mixedAllocationMaintenance.js';
import { registeredRevealCatalog } from '../../../../shared/ethereum/revealCatalogRegistry.js';
import { sameRevealCatalog } from '../../../../shared/ethereum/revealAssetCatalog.js';
import type { OwnerHatchingMaintenanceResult } from '../../../../shared/ethereum/ownerHatchingMaintenance.js';
import type { MixedAllocationInput } from './ethereumRevealMixedAllocation.js';
import { EthereumRevealCatalogReader } from './ethereumRevealCatalogReader.js';
import { requireCompletedReleaseProof, reserveBundledCatalog } from './ethereumRevealPackages.js';
import { ownerHatchingProgress, type Preparation, type EthereumOwnerHatchingOperations } from './ethereumOwnerHatchingOperations.js';
import { hasHatchVerificationPass } from './ethereumMixedHatchVerification.js';
import type { RevealSql } from './ethereumRevealStore.js';

type Journal = { revision: number; sourceRevision: number; releaseHash: string; cancelled?: true };
type Host = {
  db: D1Database;
  storage: Pick<DurableObjectStorage, 'get' | 'put'>;
  sql: RevealSql;
  assertAvailable?(): void;
  operations(deployment: EthereumRevealDeployment, requireCurrent: (expected?: number) => Promise<void>): EthereumOwnerHatchingOperations;
};
type RegistryPhase = 'initial' | 'claimed' | 'mirrored' | 'released' | 'cancelled';

export function requireMixedDeployment(row: EthereumRevealDeployment | null, definition: MixedAllocationDefinition,
  recovery: 'metadata-conflict' | null = null): asserts row is EthereumRevealDeployment {
  const scope = mixedAllocationScope(definition);
  if (!row || !sameRevealDeployment(row, scope) || row.dropId !== (scope.chainId === 1 ? '111k' : '111k_devnet') || row.state !== 'active' ||
    row.retiredAtMs != null || row.provisionedAtMs === null || (row.lastError !== null && row.lastError !== recovery) ||
    definition.version === 2 && row.catalogVersion !== definition.originCatalogVersion ||
    definition.version === 1 && (row.catalogVersion !== '111k-v8' ||
      row.templateSha256 !== '07608824a33f42b56858a32cb675067fc633239cad9be461de01c62a2f2df9e9')) {
    throw new Error('The active mixed allocation deployment does not match its release.');
  }
}

export class EthereumMixedAllocationOperation {
  private readonly reader: EthereumRevealCatalogReader;
  private readonly releaseHash: string;
  private readonly journalKey: string;

  constructor(private readonly host: Host, private readonly release: MixedAllocationInput) {
    this.reader = new EthereumRevealCatalogReader(host.sql);
    this.releaseHash = mixedAllocationHash(release.definition);
    this.journalKey = `${release.definition.version === 1 ? 'mixed-mainnet' : 'mixed'}:${release.batchId}`;
  }

  run(request: MixedAllocationMaintenanceRequest): Promise<MixedAllocationMaintenanceResult> {
    const scope = mixedAllocationScope(this.release.definition);
    if (request.batchId !== scope.batchId || request.deploymentId !== scope.deploymentId ||
      (request.action !== 'status' || request.packageSha256 !== undefined) && request.packageSha256 !== this.release.packageSha256 ||
      (this.release.definition.version !== 1 || request.definitionSha256 !== undefined) && request.definitionSha256 !== this.releaseHash) {
      throw new Error('Mixed allocation request does not match the installed release.');
    }
    return this.advance(request);
  }

  private async current() {
    const row = await readEthereumRevealDeployment(this.host.db, mixedAllocationScope(this.release.definition));
    this.host.assertAvailable?.();
    requireMixedDeployment(row, this.release.definition);
    return row;
  }

  private saveJournal(journal: Journal) {
    this.host.assertAvailable?.();
    return this.host.storage.put(this.journalKey, journal);
  }

  private registryPhase(row: EthereumRevealDeployment, journal: Journal): RegistryPhase {
    const { predecessor, target } = this.release.definition;
    const effective = registeredRevealCatalog(row);
    const old = sameRevealCatalog(effective, predecessor) && row.catalogRevision === journal.sourceRevision;
    const next = sameRevealCatalog(effective, target) &&
      row.catalogRevision === journal.sourceRevision + 1 && row.effectivePackageSha256 === this.release.packageSha256;
    if (row.catalogUpdateId == null) {
      if (old && row.revision === journal.revision) return 'initial';
      if (old && journal.cancelled && row.revision === journal.revision + 2) return 'cancelled';
      if (next && row.revision >= journal.revision + 3) return 'released';
    } else if (row.catalogUpdateId === this.release.batchId) {
      if (old && row.revision === journal.revision + 1) return 'claimed';
      if (next && row.revision === journal.revision + 2) return 'mirrored';
    }
    throw new Error('Mixed allocation registry owner, catalog, or revision changed.');
  }

  private async transition(from: 'initial' | 'claimed' | 'mirrored', journal: Journal, cancel = false) {
    this.host.assertAvailable?.();
    const { predecessor, target } = this.release.definition;
    const old = from === 'mirrored' ? target : predecessor;
    const packageHash = this.release.packageSha256;
    const packageColumn = packageHash ? 'effective_package_sha256=?,' : '';
    const set = from === 'initial' ? 'catalog_update_id=?,catalog_update_started_at_ms=?' :
      from === 'claimed' && !cancel ? `effective_catalog_version=?,effective_catalog_sha256=?,${packageColumn}catalog_revision=catalog_revision+1` :
        'catalog_update_id=NULL,catalog_update_started_at_ms=NULL';
    const now = Date.now();
    const bindings = from === 'initial' ? [this.release.batchId, now] :
      from === 'claimed' && !cancel ? [target.catalogVersion, target.manifestSha256, ...(packageHash ? [packageHash] : [])] : [];
    const step = from === 'initial' ? 0 : from === 'claimed' ? 1 : 2;
    const scope = mixedAllocationScope(this.release.definition);
    const result = await this.host.db.prepare(`UPDATE ethereum_reveal_deployments SET ${set},revision=revision+1,updated_at_ms=?
      WHERE deployment_id=? AND chain_id=? AND contract_address=? AND revision=? AND catalog_update_id IS ?
      AND state='active' AND retired_at_ms IS NULL AND last_error IS NULL AND
      ((effective_catalog_version=? AND effective_catalog_sha256=?) OR
       (effective_catalog_version IS NULL AND effective_catalog_sha256 IS NULL AND catalog_revision=0 AND catalog_version=?))
      AND catalog_revision=? RETURNING deployment_id`).bind(...bindings, now, scope.deploymentId, scope.chainId, scope.contractAddress, journal.revision + step,
        from === 'initial' ? null : this.release.batchId, old.catalogVersion, old.manifestSha256, old.catalogVersion,
        journal.sourceRevision + Number(from === 'mirrored')).first();
    if (!result) throw new Error('Mixed allocation registry transition needs retry with its original revision.');
    return this.current();
  }

  private preparation(request: MixedAllocationMaintenanceRequest) {
    if (!this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='owner_hatching_preparations' AND type='table'").toArray().length) return;
    const row = this.host.sql.exec<Preparation>('SELECT * FROM owner_hatching_preparations WHERE batch_id=?', request.batchId).toArray()[0];
    if (row) {
      const saved = JSON.parse(row.request_json) as Record<string, unknown>;
      if (saved.expectedRevision !== request.expectedRevision || saved.deploymentId !== request.deploymentId ||
        saved.batchId !== request.batchId || saved.mixedReleaseSha256 !== this.releaseHash) throw new Error('Mixed preparation identity changed.');
    }
    return row;
  }

  private describe(request: MixedAllocationMaintenanceRequest, registry: EthereumRevealDeployment, journal: Journal, remainingCleanup?: number): MixedAllocationMaintenanceResult {
    const row = this.preparation(request);
    const { target, sourceSha256 } = this.release.definition;
    const { readyCount, futureCount, preassignedCount } = mixedAllocationCounts(this.release.definition);
    const work = row && this.host.sql.exec<{ seeded: number }>('SELECT seeded FROM reveal_catalog_generations WHERE batch_id=?', request.batchId).toArray()[0];
    let progress: OwnerHatchingMaintenanceResult | undefined;
    if (row) {
      const activation = this.host.sql.exec<{ selected:number; checked:number }>(
        'SELECT selected,checked FROM owner_hatching_activation WHERE batch_id=?', request.batchId).toArray()[0];
      const staged = this.host.sql.exec<{ n:number }>('SELECT COUNT(*) AS n FROM reveal_mixed_artworks WHERE batch_id=? AND attributes_sha256 IS NOT NULL', request.batchId).toArray()[0].n;
      progress = ownerHatchingProgress(request.deploymentId, row, this.reader.ownerHatching, activation, staged);
    }
    const { verificationCursor, ...safe } = progress ?? { deploymentId: request.deploymentId, batchId: request.batchId,
      phase: journal.cancelled ? 'cancelled' as const : 'unstarted' as const, readyCount, grailCount: preassignedCount, candidates: 0, scanned: 0,
      total: 0, staged: 0, activationChecked: 0, activationSelected: 0, published: 0, hatched: 0, retrying: 0, conflicts: 0,
      pendingEnrichment: 0, failedEnrichment: 0, retryAfterMs: 0, verificationCursor: null, observationUntilMs: null, complete: false };
    if (safe.complete && this.release.packageSha256 && registry.catalogUpdateId == null && registry.catalogRevision === journal.sourceRevision + 1) {
      remainingCleanup = this.host.sql.exec<{ n: number }>(`SELECT
        (SELECT COUNT(*) FROM reveal_mixed_fresh_eggs WHERE batch_id=?) +
        (SELECT COUNT(*) FROM owner_hatching_candidates WHERE batch_id=?) +
        (SELECT COUNT(*) FROM owner_hatching_activation_candidates WHERE batch_id=?) +
        (SELECT COUNT(*) FROM reveal_catalog_free WHERE generation IN (SELECT generation FROM reveal_catalog_pools WHERE generation<>?)) +
        (SELECT COUNT(*) FROM reveal_catalog_pools WHERE generation<>?) +
        (SELECT COUNT(*) FROM pools) +
        (SELECT COUNT(*) FROM free_slots) AS n`, ...Array<string>(5).fill(request.batchId)).toArray()[0].n;
    }
    let readyListMatched: boolean | undefined;
    if (request.readyListSha256 !== undefined) {
      if (request.action !== 'status' || remainingCleanup !== 0 || !safe.complete || !this.release.packageSha256 ||
        this.registryPhase(registry, journal) !== 'released' || !this.localCommitted(journal)) {
        throw new Error('Ready-list comparison requires the completed active release.');
      }
      const snapshot = this.host.sql.exec<{ ids: string; batch_ready: number }>(`SELECT json_group_array(token_id) AS ids,
        COUNT(CASE WHEN batch_id=? THEN 1 END) AS batch_ready FROM (
          SELECT token_id,batch_id FROM owner_hatching_tokens WHERE status='ready' ORDER BY CAST(token_id AS INTEGER)
        )`, request.batchId).toArray()[0];
      if (snapshot.batch_ready !== readyCount - safe.hatched) throw new Error('Mixed batch ready count is inconsistent.');
      readyListMatched = sha256Text(snapshot.ids) === request.readyListSha256;
    }
    const complete = safe.complete && registry.catalogUpdateId !== this.release.batchId;
    const retainedPass = complete && row !== undefined &&
      this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='owner_hatching_verification'").toArray().length > 0 &&
      hasHatchVerificationPass(this.host.sql, row.batch_id, row.verification_passes);
    return { ...safe, complete,
      ...(readyListMatched === undefined ? {} : { readyListMatched }),
      verificationInProgress: retainedPass || verificationCursor !== null || row?.verification_hatched != null && row.verification_hatched !== safe.hatched,
      verificationPasses: row?.verification_passes ?? 0, generationSeeded: work?.seeded ?? 0,
      futureCount, registryRevision: registry.revision, catalogRevision: registry.catalogRevision!, catalogUpdateId: registry.catalogUpdateId ?? null,
      targetVersion: target.catalogVersion, targetSha256: target.manifestSha256, sourceSha256, ...(remainingCleanup === undefined ? {} : { remainingCleanup }) };
  }

  private localCommitted(journal: Journal) {
    const local = this.reader.effectiveCatalog();
    const { predecessor, target } = this.release.definition;
    if (local?.catalogRevision === journal.sourceRevision + 1 && local.generation === this.release.batchId && sameRevealCatalog(local, target)) return true;
    if (local?.catalogRevision === journal.sourceRevision && sameRevealCatalog(local, predecessor)) return false;
    throw new Error('Mixed allocation ledger catalog does not match its operation.');
  }

  private async advance(request: MixedAllocationMaintenanceRequest) {
    let registry = await this.current();
    let saved = await this.host.storage.get<Journal>(this.journalKey);
    this.host.assertAvailable?.();
    if (saved && !saved.cancelled && saved.releaseHash === this.releaseHash && registry.revision > saved.revision &&
      registry.catalogUpdateId == null && registry.catalogRevision! >= saved.sourceRevision &&
      !this.preparation(request) && !this.reader.status(request.batchId)) {
      const currentJournal = { ...saved, revision: registry.revision, sourceRevision: registry.catalogRevision! };
      if (this.registryPhase(registry, currentJournal) !== 'initial' || this.localCommitted(currentJournal)) {
        throw new Error('The ledger and registry must still agree on the unclaimed predecessor.');
      }
      if (request.expectedRevision !== registry.revision) throw new Error('Initial mixed claim lost. Use the current registry revision and a new --journal path.');
      saved = undefined;
    }
    const hasJournal = !!saved;
    let journal: Journal = saved ?? { revision: request.expectedRevision, sourceRevision: registry.catalogRevision!, releaseHash: this.releaseHash };
    if (journal.revision !== request.expectedRevision || journal.releaseHash !== this.releaseHash ||
      this.release.packageSha256 && journal.sourceRevision !== this.release.sourceRevision) {
      throw new Error('Resume the original mixed allocation journal.');
    }
    if (saved && !saved.cancelled && (request.action === 'status' || request.action === 'verify') &&
      registry.catalogUpdateId !== request.batchId && this.preparation(request)?.phase === 'complete') {
      const targetRevision = journal.sourceRevision + 1;
      const record = this.host.sql.exec(`SELECT 1 FROM reveal_catalog_generations WHERE batch_id=? AND batch_sha256=?
        AND phase='complete' AND activated_at_ms IS NOT NULL AND source_revision=? AND target_revision=?`,
        request.batchId, this.releaseHash, journal.sourceRevision, targetRevision).toArray();
      if (!record.length) throw new Error('Mixed allocation completion evidence is missing.');
      const { target } = this.release.definition;
      const requireReleased = (current: EthereumRevealDeployment) => {
        const revision = current.catalogRevision ?? 0;
        if (current.catalogUpdateId === request.batchId || current.revision < journal.revision + 3 || revision < targetRevision ||
          revision === targetRevision && (current.effectiveCatalogVersion !== target.catalogVersion ||
            current.effectiveCatalogSha256 !== target.manifestSha256 || current.effectivePackageSha256 !== this.release.packageSha256)) throw new Error('Mixed allocation release history does not match the registry.');
      };
      requireReleased(registry);
      if (request.action === 'verify') {
        const operations = this.host.operations(registry, async () => {
          registry = await this.current();
          requireReleased(registry);
        });
        await operations.run(registry, { ...request, action: 'verify' });
      }
      return this.describe(request, registry, journal);
    }
    let phase = this.registryPhase(registry, journal);
    const committed = this.localCommitted(journal);
    if (phase === 'initial' && committed || (phase === 'released' || phase === 'mirrored') && !committed ||
      !hasJournal && (phase !== 'initial' || this.preparation(request))) throw new Error('Mixed allocation registry and ledger do not agree.');
    if (request.action === 'status') return this.describe(request, registry, journal);
    if (request.action === 'cancel' && phase === 'initial' && hasJournal && !journal.cancelled) {
      journal = { ...journal, cancelled: true };
      await this.saveJournal(journal);
    }
    if (phase === 'initial' && !journal.cancelled) {
      if (registry.effectivePackageSha256 && !this.release.packageSha256) {
        throw new Error('This deployment requires a staged package for the next release.');
      }
      if (request.action !== 'begin') throw new Error('Begin the mixed allocation first.');
      const settings = this.reader.settings();
      if (settings?.candidate_catalog_generation ||
        this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='reveal_catalog_generations'").toArray().length &&
        this.host.sql.exec("SELECT 1 FROM reveal_catalog_generations WHERE phase='active' LIMIT 1").toArray().length ||
        this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='owner_hatching_preparations'").toArray().length &&
        this.host.sql.exec("SELECT 1 FROM owner_hatching_preparations WHERE phase NOT IN ('complete','cancelled') LIMIT 1").toArray().length) {
        throw new Error('A catalog or owner operation is already running.');
      }
      if (this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reveal_drifella_pages'").toArray().length &&
        this.host.sql.exec(`SELECT 1 FROM reveal_drifella_pages d
          LEFT JOIN owner_hatching_tokens t ON t.token_id=d.token_id
          LEFT JOIN owner_hatching_publication h ON h.token_id=d.token_id
          LEFT JOIN publication p ON p.token_id=d.token_id
          WHERE CASE WHEN t.token_id IS NULL THEN p.status='published' AND p.metadata_revision>=d.metadata_revision
            ELSE t.status='hatched' AND h.status='published' AND h.metadata_revision=t.metadata_revision
              AND h.metadata_revision+2=d.metadata_revision END IS NOT 1 LIMIT 1`).toArray().length) {
        throw new Error('Finish Drifella V publication before claiming the next catalog.');
      }
      const { futureCount, ordinaryCount } = mixedAllocationCounts(this.release.definition);
      this.reader.requireMixedCapacity(futureCount, ordinaryCount);
      if (ordinaryCount) this.reader.requireFreshEggInventory(ordinaryCount);
      if (this.release.packageSha256) {
        await this.reader.packages.checkBeforeClaim(this.release.batchId, this.host.db);
        await requireCompletedReleaseProof(this.host.db, registry);
      } else if (this.release.definition.version === 2) {
        await reserveBundledCatalog(this.host.db, registry, this.release.definition.target, this.release.definition.collectionBlocksSha256);
      }
      if (!hasJournal) await this.saveJournal(journal);
      registry = await this.transition('initial', journal);
      phase = this.registryPhase(registry, journal);
    }
    if (phase === 'claimed' && committed) {
      registry = await this.transition('claimed', journal);
      phase = this.registryPhase(registry, journal);
    }
    if (phase === 'cancelled' || journal.cancelled) {
      if (request.action !== 'cancel') throw new Error('This mixed allocation was cancelled.');
      if (phase === 'claimed') registry = await this.transition('claimed', journal, true);
      return this.describe(request, registry, journal, 0);
    }
    const requireCurrent = async (expected?: number) => {
      const state = this.registryPhase(await this.current(), journal);
      if (expected !== undefined && expected !== journal.revision || state !== 'claimed' && state !== 'mirrored' &&
        !(state === 'released' && this.preparation(request)?.phase === 'complete')) throw new Error('Mixed allocation does not own the registry.');
    };
    await requireCurrent();
    const operations = this.host.operations(registry, requireCurrent);
    if (request.action === 'cancel') {
      if (phase !== 'claimed' || committed) throw new Error('An activated mixed allocation must resume forward.');
      const cleanup = this.preparation(request) ? await operations.cancelMixed(registry, request) : { remaining: 0 };
      if (!cleanup.remaining) {
        journal = { ...journal, cancelled: true };
        await this.saveJournal(journal);
        registry = await this.transition('claimed', journal, true);
      }
      return this.describe(request, registry, journal, cleanup.remaining);
    }
    const { deploymentId, batchId, expectedRevision, action } = request;
    const result = await operations.run(registry, { deploymentId, batchId, expectedRevision, action });
    if (phase === 'claimed' && this.localCommitted(journal)) {
      registry = await this.transition('claimed', journal);
      phase = this.registryPhase(registry, journal);
    }
    if (result.complete && phase === 'mirrored' && result.verificationCursor === null && !result.retrying && !result.pendingEnrichment) {
      registry = await this.transition('mirrored', journal);
      if (this.registryPhase(registry, journal) !== 'released') throw new Error('Mixed registry release is unconfirmed.');
      operations.confirmMixedRelease(registry);
    }
    return this.describe(request, registry, journal);
  }
}
