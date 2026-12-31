import { createMainnet111kArtists, mainnet111kArtists, type Mainnet111kArtistLookup } from '../../../../shared/ethereum/mainnet111kArtists.js';
import type { MixedReleasePredecessor, StageMixedReleaseRequest, StageMixedReleaseReceipt } from '../../../../shared/ethereum/mixedAllocationMaintenance.js';
import { decodeRevealCatalogPackage, requireRevealCatalogHistory, revealCatalogPackageHash, validateRevealCatalogPackage } from '../../../../shared/ethereum/revealCatalogPackage.js';
import { freezeRevealCatalogData } from '../../../../shared/ethereum/revealCatalogHistory.js';
import { getRevealCatalogDescriptor, registeredRevealCatalog } from '../../../../shared/ethereum/revealCatalogRegistry.js';
import { sameRevealCatalog, validateRevealAssetCatalog, type RevealAssetCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.js';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { mixedAllocationHash, mixedReleaseBlockHash } from '../../../../shared/ethereum/revealMixedAllocation.js';
import { revealCollectionBlocks, bundledRevealOrigin, bundledCollectionBlocks } from './ethereumRevealCollectionBlocks.js';
import type { EthereumRevealCatalogReader } from './ethereumRevealCatalogReader.js';
import type { RevealSql } from './ethereumRevealStore.js';

type Stored = ReturnType<typeof decodeRevealCatalogPackage> & { packageSha256: string; expectedRevision: number; sourceRevision: number };
type Row = { expected_revision: number; source_revision: number; package_sha256: string; package_json: string; definition_sha256: string; catalog_version: string; manifest_sha256: string };

function requireSupportedOrigin(version: string) {
  if (!getRevealCatalogDescriptor(version)) throw new Error('The release requires a supported origin catalog.');
}

function requireBundledIdentity({ target, collectionBlocksSha256 }: Stored['definition']) {
  const installed = bundledRevealOrigin(target.catalogVersion);
  if (installed && (!sameRevealCatalog(installed, target) || installed.collectionBlocksSha256 !== collectionBlocksSha256)) {
    throw new Error('The release conflicts with a bundled catalog.');
  }
}

const versionMatch = 'SELECT 1 FROM ethereum_reveal_catalog_versions WHERE catalog_version=? AND manifest_sha256=? AND collection_blocks_sha256=?';

export async function requireCompletedReleaseProof(db: D1Database, deployment: Pick<EthereumRevealDeployment, 'deploymentId'>) {
  const pending = await db.prepare(`SELECT batch_id FROM ethereum_reveal_release_proofs
    WHERE deployment_id=? AND checkpoint_sha256 IS NULL`).bind(deployment.deploymentId).first<{ batch_id: string }>();
  if (pending) throw new Error(`Resume verification for batch ${pending.batch_id} before starting another catalog operation.`);
}

async function reserveVersion(db: D1Database, deployment: EthereumRevealDeployment, target: RevealAssetCatalogDescriptor, blocksSha256: string) {
  const identity = [target.catalogVersion, target.manifestSha256, blocksSha256];
  const idle = `SELECT 1 FROM ethereum_reveal_deployments WHERE deployment_id=? AND revision=? AND state=?
    AND retired_at_ms IS NULL AND catalog_update_id IS NULL AND last_error IS ?`;
  const scope = [deployment.deploymentId, deployment.revision, deployment.state, deployment.lastError];
  const reserve = db.prepare(`INSERT INTO ethereum_reveal_catalog_versions(catalog_version,manifest_sha256,collection_blocks_sha256)
    SELECT ?,?,? WHERE EXISTS (${idle}) ON CONFLICT(catalog_version) DO NOTHING`).bind(...identity, ...scope);
  const check = db.prepare(`${versionMatch} AND EXISTS (${idle})`).bind(...identity, ...scope);
  const [, result] = await db.batch([reserve, check]);
  if (!result.results.length) throw new Error('Could not register the catalog version at the reviewed deployment revision.');
}

export async function reserveBundledCatalog(db: D1Database, deployment: EthereumRevealDeployment,
  target: RevealAssetCatalogDescriptor, expectedBlocksSha256?: string) {
  const blocksSha256 = mixedReleaseBlockHash(bundledCollectionBlocks, target);
  if (expectedBlocksSha256 !== undefined && expectedBlocksSha256 !== blocksSha256) {
    throw new Error('The release conflicts with the bundled collection blocks.');
  }
  await reserveVersion(db, deployment, target, blocksSha256);
}

export class RevealPackages {
  private readonly cache = new Map<string, Stored>();
  private initialized = false;
  private bundledGeneration?: string;
  private correction?: { id: number; packageSha256: string; artists: Mainnet111kArtistLookup };

  constructor(private readonly sql: RevealSql, private readonly reader: EthereumRevealCatalogReader) {}

  get(batchId: string | null | undefined): Stored | undefined {
    if (!batchId || batchId === this.bundledGeneration) return;
    const cached = this.cache.get(batchId);
    if (cached) return cached;
    if (!this.initialized) {
      this.initialized = this.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='reveal_catalog_packages' AND type='table'").toArray().length > 0;
      if (!this.initialized) return;
    }
    const row = this.sql.exec<Row>('SELECT * FROM reveal_catalog_packages WHERE batch_id=?', batchId).toArray()[0];
    if (!row) {
      if (this.sql.exec('SELECT 1 FROM reveal_catalog_generations WHERE batch_id=? AND activated_at_ms IS NOT NULL', batchId).toArray().length) {
        this.bundledGeneration = batchId;
      }
      return;
    }
    const decoded = decodeRevealCatalogPackage(JSON.parse(row.package_json), row.package_sha256);
    const { definition } = decoded;
    if (definition.batchId !== batchId || row.definition_sha256 !== mixedAllocationHash(definition) ||
      row.catalog_version !== definition.target.catalogVersion || row.manifest_sha256 !== definition.target.manifestSha256) {
      throw new Error('Stored reveal package identity changed.');
    }
    const result = freezeRevealCatalogData({ ...decoded, packageSha256: row.package_sha256,
      expectedRevision: row.expected_revision, sourceRevision: row.source_revision });
    const oldest = this.cache.keys().next().value;
    if (oldest && this.cache.size >= 2) this.cache.delete(oldest);
    this.cache.set(batchId, result);
    return result;
  }

  artwork(batchId: string | null | undefined) {
    const stored = this.get(batchId);
    if (stored?.definition.chainId !== 1) return stored;
    const { blocks, packageSha256 } = stored;
    const head = this.sql.exec<{ id: number; mapping_sha256: string }>(
      'SELECT id,mapping_sha256 FROM reveal_artist_corrections WHERE package_sha256=? ORDER BY id DESC LIMIT 1',
      packageSha256).toArray()[0];
    if (!head) return stored;
    if (this.correction?.id !== head.id || this.correction.packageSha256 !== packageSha256) {
      const row = this.sql.exec<{ mapping_json: string }>('SELECT mapping_json FROM reveal_artist_corrections WHERE id=?', head.id).toArray()[0];
      const corrected = createMainnet111kArtists(JSON.parse(row.mapping_json));
      if (corrected.sha256 !== head.mapping_sha256) throw new Error('Stored artist correction checksum changed.');
      corrected.requireCoverage(blocks, stored.ownerBlocks);
      this.correction = { id: head.id, packageSha256, artists: corrected };
    }
    return { blocks, artists: this.correction.artists, packageSha256 };
  }

  private idlePredecessor(deployment: EthereumRevealDeployment) {
    const settings = this.reader.settings();
    const active = this.reader.effectiveCatalog(settings);
    const blocks = this.blocks(active);
    const prior = this.artwork(active?.generation);
    if (!active || !blocks || deployment.catalogUpdateId != null || active.catalogRevision !== deployment.catalogRevision ||
      !sameRevealCatalog(registeredRevealCatalog(deployment), active) || settings?.candidate_catalog_generation ||
      prior?.packageSha256 !== deployment.effectivePackageSha256) {
      throw new Error('A mixed release requires the registered idle predecessor.');
    }
    return { active, blocks, artists: prior?.artists ?? mainnet111kArtists, settings };
  }

  predecessor(deployment: EthereumRevealDeployment): MixedReleasePredecessor {
    requireSupportedOrigin(deployment.catalogVersion);
    const { active, artists, settings } = this.idlePredecessor(deployment);
    const { catalogVersion, manifestSha256, catalogRevision } = active;
    validateRevealAssetCatalog(this.reader.activeCatalog(settings), { catalogVersion, manifestSha256 });
    const blocks = this.get(active.generation)?.pkg.collectionBlocks ?? bundledCollectionBlocks;
    return {
      deploymentId: deployment.deploymentId, expectedRevision: deployment.revision,
      chainId: deployment.chainId, contractAddress: deployment.contractAddress, catalogVersion, manifestSha256, catalogRevision,
      collectionBlocksSha256: mixedReleaseBlockHash(blocks, active), artistsSha256: artists.sha256, artistsJson: JSON.stringify(artists.mapping),
    };
  }

  async checkBeforeClaim(batchId: string, db: D1Database) {
    const release = this.get(batchId);
    if (!release) throw new Error('The staged catalog package is missing.');
    requireSupportedOrigin(release.definition.originCatalogVersion);
    requireBundledIdentity(release.definition);
    const { target, collectionBlocksSha256, predecessor, chainId } = release.definition;
    if (chainId === 1) {
      const active = this.reader.effectiveCatalog();
      const blocks = this.blocks(active);
      if (!active || !blocks || !sameRevealCatalog(active, predecessor)) throw new Error('Staged catalog predecessor changed.');
      const artists = this.artwork(active.generation)?.artists ?? mainnet111kArtists;
      requireRevealCatalogHistory({ blocks, artists }, release);
    }
    if (!await db.prepare(versionMatch).bind(target.catalogVersion, target.manifestSha256, collectionBlocksSha256).first()) {
      throw new Error('The staged release does not match the registered catalog version.');
    }
  }

  async stage(request: StageMixedReleaseRequest, deployment: EthereumRevealDeployment,
    db: D1Database, assertAvailable?: () => void): Promise<StageMixedReleaseReceipt> {
    const { pkg, ...receipt } = request;
    const { batchId, deploymentId, expectedRevision, definitionSha256, packageSha256 } = receipt;
    requireSupportedOrigin(deployment.catalogVersion);
    const existing = this.get(batchId);
    if (existing) {
      if (expectedRevision < existing.expectedRevision || existing.packageSha256 !== packageSha256 ||
        mixedAllocationHash(existing.definition) !== definitionSha256 || revealCatalogPackageHash(pkg) !== packageSha256) {
        throw new Error('This batch already has a different catalog package.');
      }
      if (expectedRevision === existing.expectedRevision && deployment.revision !== expectedRevision) return receipt;
    }
    const { active, blocks, artists, settings } = this.idlePredecessor(deployment);
    if (deployment.deploymentId !== deploymentId || deployment.revision !== expectedRevision ||
      existing && existing.sourceRevision !== active.catalogRevision ||
      this.sql.exec('SELECT 1 FROM reveal_catalog_generations WHERE batch_id=?', batchId).toArray().length) {
      throw new Error('Package staging requires the registered idle predecessor and original revision.');
    }
    if (existing) {
      await this.checkBeforeClaim(batchId, db);
      return receipt;
    }
    const { definition } = validateRevealCatalogPackage(pkg, packageSha256,
      { targetCatalog: this.reader.activeCatalog(settings), blocks, artists });
    if (definition.batchId !== batchId || definition.deploymentId !== deploymentId ||
      mixedAllocationHash(definition) !== definitionSha256 || !sameRevealCatalog(active, definition.predecessor)) {
      throw new Error('The reviewed package differs from the release or its predecessor.');
    }
    const { catalogVersion, manifestSha256 } = definition.target;
    requireBundledIdentity(definition);
    const json = JSON.stringify(pkg);
    await reserveVersion(db, deployment, definition.target, definition.collectionBlocksSha256);
    assertAvailable?.();
    if (this.sql.exec('SELECT 1 FROM reveal_catalog_generations WHERE batch_id=?', batchId).toArray().length) {
      throw new Error('This batch ID already belongs to a catalog generation.');
    }
    this.sql.exec(`INSERT INTO reveal_catalog_packages(batch_id,expected_revision,source_revision,
      package_sha256,definition_sha256,catalog_version,manifest_sha256,package_json)
      VALUES(?,?,?,?,?,?,?,?)`, batchId, expectedRevision, active.catalogRevision, packageSha256, definitionSha256, catalogVersion, manifestSha256, json);
    return receipt;
  }

  blocks(descriptor: (RevealAssetCatalogDescriptor & { generation?: string | null }) | null | undefined) {
    const stored = this.get(descriptor?.generation);
    if (!stored) return revealCollectionBlocks(descriptor);
    return sameRevealCatalog(descriptor, stored.definition.target) ? stored.blocks : null;
  }
}
