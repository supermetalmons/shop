import { dmxRedemptionContext, reconcileDmxRedemption } from './dmxRedemption.js';
import { dueDmxRedemptions } from './dmxRedemptionStore.js';
import { emptyReconciliationResult, recordReconciliationOutcome, reportReconciliationFailure,
  reportReconciliationResult, type ReconciliationOptions } from './reconciliationResult.js';

export async function reconcileDmxRedemptions(env: Env, signal: AbortSignal, options: ReconciliationOptions & {
  fetch?: typeof fetch; nowMs?: () => number;
} = {}) {
  const result = emptyReconciliationResult();
  const nowMs = options.nowMs ?? Date.now;
  const rows = await dueDmxRedemptions(env.COMMERCE_DB, nowMs() - 30_000, 12);
  try {
    for (const row of rows) {
      signal.throwIfAborted();
      try {
        const context = dmxRedemptionContext(env, row.chain_id, signal, options.fetch, nowMs());
        context.providerLane = 'background';
        if (context.config.contractAddress !== row.contract_address) {
          recordReconciliationOutcome(result, 'skipped');
          continue;
        }
        const current = await reconcileDmxRedemption(context, row);
        recordReconciliationOutcome(result, current.published_at_ms !== null || current.status === 'failed' ? 'completed' : 'deferred');
      } catch (error) {
        recordReconciliationOutcome(result, 'failed');
        reportReconciliationFailure('dmxRedemptions', { orderId: String(row.order_id) }, error);
        await env.COMMERCE_DB.prepare(`UPDATE dmx_redemptions SET checked_at_ms = ?
          WHERE chain_id = ? AND contract_address = ? AND order_id = ? AND updated_at_ms = ?`)
          .bind(nowMs(), row.chain_id, row.contract_address, row.order_id, row.updated_at_ms).run();
      }
    }
    return result;
  } finally { reportReconciliationResult(result, options.onResult); }
}
