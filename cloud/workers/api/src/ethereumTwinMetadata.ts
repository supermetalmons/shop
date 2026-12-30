import { createHash } from 'node:crypto';
import { duplicateCorrectionDefinition as definition } from '../../../../shared/ethereum/installedDuplicateCorrection.js';
import { requireDuplicateCorrectionScope } from '../../../../shared/ethereum/duplicateCorrection.js';
import { readEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { ethereumTokenMetadataUri } from '../../../../shared/ethereum/metadataUri.js';
import { twinMetadataCohortHash, type TwinMetadataCohortRow, type TwinMetadataMaintenanceRequest, type TwinMetadataMaintenanceResult } from '../../../../shared/ethereum/twinMetadataMaintenance.js';
import { MAX_REVEAL_METADATA_BYTES } from './ethereumRevealAttributes.js';
import type { RevealCanonicalMetadata } from './ethereumRevealCatalogTypes.js';
import type { RevealSql } from './ethereumRevealStore.js';

const PAGE = 4;
const approvedCohortSha256 = 'b83888dc0cf2251b940548ecd4105f76b704308fb4d679876222cf0b6af9affd';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Entry = { token_id: string; painting_id: number; predecessor_json: string; predecessor_sha256: string;
  target_json: string; target_sha256: string; metadata_revision: number };
type Journal = { operation_id: string; cohort_sha256: string; registry_revision: number; catalog_revision: number; group_count: number; token_count: number };
type Host = { sql: RevealSql; canonical(id: string): RevealCanonicalMetadata | undefined;
  canonicalAfterArtists(id: string): RevealCanonicalMetadata | undefined;
  bucket: Pick<R2Bucket, 'get'>; current(): Promise<EthereumRevealDeployment>; };

export async function currentTwinDeployment(db: D1Database, r: TwinMetadataMaintenanceRequest) {
  if (r.cohortSha256 !== approvedCohortSha256) throw new Error('Unapproved twin metadata cohort digest.');
  const row = await readEthereumRevealDeployment(db, definition);
  requireDuplicateCorrectionScope(row, definition);
  if (row.revision < r.expectedRevision || row.catalogUpdateId != null) throw new Error('Twin annotation registry revision or ownership changed.');
  return row;
}

export class EthereumTwinMetadataOperation {
  constructor(private readonly host: Host) {}

  private journal() {
    if (!this.host.sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reveal_twin_operation'").toArray().length) return;
    const journals = this.host.sql.exec<Journal>('SELECT * FROM reveal_twin_operation LIMIT 2').toArray();
    if (journals.length !== 1) throw new Error('Invalid twin amendment journal.');
    return journals[0];
  }

  private scope(deployment: EthereumRevealDeployment) {
    const row = this.host.sql.exec<{catalog_revision:number;effective_catalog_version:string;effective_catalog_sha256:string;ready:number;
      candidate_catalog_generation:string|null;deployment_json:string}>('SELECT * FROM settings WHERE id=1').toArray()[0];
    if (!row || row.ready !== 1 || row.catalog_revision !== deployment.catalogRevision || row.effective_catalog_version !== deployment.effectiveCatalogVersion ||
      row.effective_catalog_sha256 !== deployment.effectiveCatalogSha256 || row.candidate_catalog_generation) throw new Error('Twin annotation ledger is not at the registered revision.');
    const origin: EthereumRevealDeployment = JSON.parse(row.deployment_json);
    if (origin.chainId !== deployment.chainId || origin.deploymentId !== deployment.deploymentId || origin.contractAddress !== deployment.contractAddress ||
      origin.metadataBaseUri !== deployment.metadataBaseUri || origin.deploymentBlock !== deployment.deploymentBlock || origin.catalogVersion !== definition.originCatalogVersion) {
      throw new Error('Twin annotation ledger identity changed.');
    }
  }

  private async object(deployment: EthereumRevealDeployment, row: Entry) {
    const key = new URL(ethereumTokenMetadataUri(deployment, row.token_id)).pathname.slice(1);
    const current = this.host.canonical(row.token_id);
    if (!current || current.assetId !== row.painting_id || current.category !== 'painting' || current.metadataRevision !== row.metadata_revision ||
      current.targetSha256 !== row.target_sha256 || current.metadataJson !== row.target_json ||
      hash(row.predecessor_json) !== row.predecessor_sha256 || hash(row.target_json) !== row.target_sha256) throw new Error('Twin metadata no longer matches the canonical ledger.');
    const published = this.host.canonicalAfterArtists(row.token_id);
    if (!published) throw new Error('Missing published twin metadata.');
    const object = await this.host.bucket.get(key);
    if (!object || object.size > MAX_REVEAL_METADATA_BYTES || object.httpMetadata?.contentType !== 'application/json; charset=utf-8' ||
      object.httpMetadata.cacheControl !== 'no-store' || object.httpMetadata.contentEncoding) throw new Error('Unexpected twin metadata object or headers.');
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== object.size) throw new Error('Incomplete twin metadata read.');
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const target = json === published.metadataJson && object.etag === createHash('md5').update(published.metadataJson).digest('hex');
    if (target && object.customMetadata?.sha256 === published.targetSha256 &&
      object.customMetadata.revealMetadataRevision === String(published.metadataRevision)) return;
    throw new Error('Twin metadata or storage headers conflict.');
  }

  async run(request: TwinMetadataMaintenanceRequest): Promise<TwinMetadataMaintenanceResult> {
    const deployment = await this.host.current();
    this.scope(deployment);
    const journal = this.journal();
    if (!journal || journal.operation_id !== request.operationId || journal.cohort_sha256 !== request.cohortSha256 ||
      journal.registry_revision !== request.expectedRevision || journal.catalog_revision > deployment.catalogRevision! ||
      journal.catalog_revision === deployment.catalogRevision && (deployment.effectiveCatalogVersion !== definition.catalogVersion ||
        deployment.effectiveCatalogSha256 !== definition.manifestSha256)) throw new Error('Twin metadata journal or catalog changed.');

    const cohort = this.host.sql.exec<TwinMetadataCohortRow & { published: number }>(`SELECT token_id AS tokenId, painting_id AS paintingId,
      role, predecessor_sha256 AS beforeSha256, etag, published FROM reveal_twin_annotations ORDER BY CAST(token_id AS INTEGER)`).toArray();
    const total = cohort.length;
    const good = cohort.filter(row => row.role === 'good twin').length;
    if (total !== journal.token_count || good !== journal.group_count || cohort.some(row => row.published !== 1) ||
      twinMetadataCohortHash(cohort) !== journal.cohort_sha256) {
      throw new Error('Published twin cohort changed.');
    }

    let checked = 0, next: number | null = null;
    if (request.action === 'verify') {
      const offset = request.after ?? 0;
      if (offset >= total) throw new Error('Invalid twin verification cursor.');
      const rows = this.host.sql.exec<Entry>('SELECT * FROM reveal_twin_annotations ORDER BY CAST(token_id AS INTEGER) LIMIT ? OFFSET ?',
        PAGE, offset).toArray();
      for (const row of rows) await this.object(deployment, row);
      checked = rows.length;
      if (offset + checked < total) next = offset + checked;
      await this.host.current();
    }
    return { operationId: request.operationId, cohortSha256: request.cohortSha256, phase: 'complete',
      total, good, evil: total - good, groups: good, published: total,
      registryRevision: deployment.revision, catalogRevision: deployment.catalogRevision!, checked, next };
  }
}
