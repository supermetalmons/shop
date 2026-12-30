import type { DuplicateCorrectionDefinition, DuplicateCorrectionRequest } from '../../../../shared/ethereum/duplicateCorrection.js';
import type { DuplicateCorrectionCounts, DuplicateCorrectionLedgerResult } from '../../../../shared/ethereum/duplicateCorrectionLedger.js';
import { mixedAllocationHash } from '../../../../shared/ethereum/revealMixedAllocation.js';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { EthereumRevealCatalogReader } from './ethereumRevealCatalogReader.js';
import type { RevealSql } from './ethereumRevealStore.js';

type Receipt = { operation_id: string; definition_sha256: string; source_revision: number; activated_at_ms: number;
  replaced: number; mappings_sha256: string; before_json: string };
type Aggregate = Pick<DuplicateCorrectionLedgerResult, 'totals' | 'blocks' | 'pools'>;

export function readDuplicateCorrectionLedger(sql: RevealSql, definition: DuplicateCorrectionDefinition,
  request: DuplicateCorrectionRequest): DuplicateCorrectionLedgerResult {
  const reader = new EthereumRevealCatalogReader(sql);
  const settings = reader.settings();
  const { operationId, definitionSha256, sourceCatalogRevision } = request;
  const catalogRevision = sourceCatalogRevision + 1;
  if (!settings?.active_catalog_generation || !settings.allocation_base_generation || settings.catalog_revision < catalogRevision ||
    settings.catalog_revision === catalogRevision && (settings.effective_catalog_version !== definition.catalogVersion ||
      settings.effective_catalog_sha256 !== definition.manifestSha256)) throw new Error('Duplicate correction catalog changed.');
  const scope: EthereumRevealDeployment = JSON.parse(settings.deployment_json);
  if (scope.deploymentId !== definition.deploymentId || scope.chainId !== definition.chainId ||
    scope.contractAddress.toLowerCase() !== definition.contractAddress.toLowerCase() || scope.metadataBaseUri !== definition.metadataBaseUri ||
    scope.deploymentBlock !== definition.deploymentBlock || scope.catalogVersion !== definition.originCatalogVersion) {
    throw new Error('Duplicate correction deployment mismatch.');
  }

  const receipts = sql.exec<Receipt>('SELECT * FROM reveal_duplicate_corrections LIMIT 2').toArray();
  const receipt = receipts[0];
  if (receipts.length !== 1 || receipt.operation_id !== operationId || receipt.definition_sha256 !== definitionSha256 ||
    receipt.source_revision !== sourceCatalogRevision) throw new Error('Duplicate correction receipt missing or changed.');
  const rows = sql.exec<{ painting: number; egg: number }>(`SELECT origin_asset_id AS painting,egg_id AS egg FROM reveal_duplicate_replacements
    WHERE operation_id=? ORDER BY origin_asset_id`, operationId).toArray();
  const before = JSON.parse(receipt.before_json) as Aggregate;
  if (rows.length !== receipt.replaced || before.totals.toReplace !== receipt.replaced ||
    mixedAllocationHash(rows.map(row => [row.painting, row.egg])) !== receipt.mappings_sha256) {
    throw new Error('Duplicate correction mapping proof failed.');
  }
  reader.verifyGeneration(settings.active_catalog_generation);

  const finish = (counts: DuplicateCorrectionCounts) => ({ ...counts, toReplace: 0, replaced: counts.toReplace });
  const pools = before.pools.map(pool => {
    const delta = pool.category === 'egg' ? receipt.replaced : pool.category === 'painting' ? -receipt.replaced : 0;
    return { category: pool.category, total: pool.total + delta, available: pool.available + delta };
  });
  return { operationId, definitionSha256, applied: true, catalogRevision, appliedAtMs: receipt.activated_at_ms,
    ...(settings.catalog_revision > catalogRevision && { historical: true }),
    totals: finish(before.totals), blocks: before.blocks.map(({ block, counts }) => ({ block, counts: finish(counts) })), pools };
}
