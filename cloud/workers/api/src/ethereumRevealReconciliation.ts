import { ETHEREUM_REVEAL_DEPLOYMENTS_SQL,
  parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { SCHEDULED_REVEAL_WATCHDOG_EVENT, scheduledRevealWatchdog, sameRevealWatchdog,
  type ScheduledRevealWatchdog } from '../../../../shared/scheduledJobs.js';
import { raceWithSignal } from './boundedRequest.js';
import { emptyReconciliationResult, recordReconciliationOutcome, reconciliationLogger, reportReconciliationResult,
  type ReconciliationOptions, type ReconciliationResult } from './reconciliationResult.js';
import { getSupportedRevealCatalogVersions } from '../../../../shared/ethereum/revealCatalogRegistry.js';
import { bundledRevealOrigin } from './ethereumRevealCollectionBlocks.js';

type RevealReconciliationEnvironment = {
  OPS_DB: { prepare(sql: string): {
    bind(...values: unknown[]): { all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> };
  } };
  ETHEREUM_REVEAL?: { getByName(name: string): { watchdog(deployment: EthereumRevealDeployment): Promise<ScheduledRevealWatchdog | void> } };
};

export async function reconcileEthereumReveals(env: RevealReconciliationEnvironment, signal: AbortSignal,
  options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
  const summary = emptyReconciliationResult();
  try {
    const namespace = env.ETHEREUM_REVEAL;
    if (!namespace) return summary;
    signal.throwIfAborted();
    const log = reconciliationLogger(entry => console.log(entry));
    const catalogs = getSupportedRevealCatalogVersions().map(bundledRevealOrigin);
    const rows = await env.OPS_DB.prepare(`WITH bundled(version, manifest, blocks) AS MATERIALIZED (
        SELECT json_extract(value,'$.catalogVersion'), json_extract(value,'$.manifestSha256'),
          json_extract(value,'$.collectionBlocksSha256') FROM json_each(?)
      ) ${ETHEREUM_REVEAL_DEPLOYMENTS_SQL} WHERE retired_at_ms IS NULL
      AND ((origin_manifest_sha256 IS NULL AND origin_collection_blocks_sha256 IS NULL)
        OR (catalog_version, origin_manifest_sha256, origin_collection_blocks_sha256) IN (SELECT version, manifest, blocks FROM bundled))
      AND CASE
        WHEN effective_package_sha256 IS NOT NULL THEN catalog_version IN (SELECT version FROM bundled)
          AND effective_catalog_version IS NOT NULL AND effective_catalog_sha256 IS NOT NULL AND catalog_revision > 0
        WHEN effective_catalog_version IS NULL THEN effective_catalog_sha256 IS NULL AND catalog_version IN (SELECT version FROM bundled)
        ELSE (effective_catalog_version, effective_catalog_sha256) IN (SELECT version, manifest FROM bundled)
      END
      ORDER BY updated_at_ms ASC LIMIT 100`)
      .bind(JSON.stringify(catalogs)).all<Record<string, unknown>>();
    for (let offset = 0; offset < rows.results.length; offset += 4) {
      signal.throwIfAborted();
      const results = await Promise.allSettled(rows.results.slice(offset, offset + 4).map(async row => {
        const deployment = parseEthereumRevealDeployment(row);
        let proof: ScheduledRevealWatchdog | void;
        try {
          const stub = namespace.getByName(`${deployment.chainId}:${deployment.contractAddress}`);
          proof = await raceWithSignal(stub.watchdog(deployment), signal);
        } finally {
          await env.OPS_DB.prepare(`UPDATE ethereum_reveal_deployments SET updated_at_ms=MAX(updated_at_ms,?)
            WHERE deployment_id=? AND retired_at_ms IS NULL`).bind(Date.now(), deployment.deploymentId).run();
        }
        const expected = scheduledRevealWatchdog(deployment);
        if (expected && proof && sameRevealWatchdog(expected, proof)) {
          log({ event: SCHEDULED_REVEAL_WATCHDOG_EVENT, outcome: 'succeeded', ...expected });
        }
      }));
      for (const result of results) recordReconciliationOutcome(summary, result.status === 'fulfilled' ? 'completed' : 'failed');
    }
    signal.throwIfAborted();
    if (rows.results.length === 100) Object.assign(summary, { hasMore: true, stopReason: 'item-limit' });
    if (summary.failed) throw new Error('Ethereum reveal reconciliation needs retry.');
    return summary;
  } finally { reportReconciliationResult(summary, options.onResult); }
}
