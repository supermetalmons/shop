import { ETHEREUM_REVEAL_DEPLOYMENTS_SQL,
  parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { raceWithSignal } from './boundedRequest.js';
import { emptyReconciliationResult, recordReconciliationOutcome, reportReconciliationResult,
  type ReconciliationOptions, type ReconciliationResult } from './reconciliationResult.js';
import { getSupportedRevealCatalogVersions } from '../../../../shared/ethereum/revealCatalogRegistry.js';

type RevealReconciliationEnvironment = {
  OPS_DB: { prepare(sql: string): {
    bind(...values: unknown[]): { all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> };
  } };
  ETHEREUM_REVEAL?: { getByName(name: string): { watchdog(deployment: EthereumRevealDeployment): Promise<void> } };
};

export async function reconcileEthereumReveals(env: RevealReconciliationEnvironment, signal: AbortSignal,
  options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
  const summary = emptyReconciliationResult();
  try {
    const namespace = env.ETHEREUM_REVEAL;
    if (!namespace) return summary;
    signal.throwIfAborted();
    const versions = getSupportedRevealCatalogVersions();
    const rows = await env.OPS_DB.prepare(`${ETHEREUM_REVEAL_DEPLOYMENTS_SQL} WHERE COALESCE(effective_catalog_version,catalog_version)
      IN (${versions.map(() => '?').join(',')}) AND retired_at_ms IS NULL ORDER BY updated_at_ms ASC LIMIT 100`)
      .bind(...versions).all<Record<string, unknown>>();
    for (let offset = 0; offset < rows.results.length; offset += 4) {
      signal.throwIfAborted();
      const results = await Promise.allSettled(rows.results.slice(offset, offset + 4).map(async row => {
        const deployment = parseEthereumRevealDeployment(row);
        try {
          const stub = namespace.getByName(`${deployment.chainId}:${deployment.contractAddress}`);
          await raceWithSignal(stub.watchdog(deployment), signal);
        } finally {
          await env.OPS_DB.prepare(`UPDATE ethereum_reveal_deployments SET updated_at_ms=MAX(updated_at_ms,?)
            WHERE deployment_id=? AND retired_at_ms IS NULL`).bind(Date.now(), deployment.deploymentId).run();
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
