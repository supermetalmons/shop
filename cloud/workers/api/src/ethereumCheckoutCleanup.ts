import type { EthereumContext } from './ethereumRuntime.js';

export async function cleanupExpiredEthereumCheckouts(context: EthereumContext): Promise<number> {
  context.signal.throwIfAborted();
  const result = await context.env.COMMERCE_DB.prepare(`DELETE FROM ethereum_delivery_checkouts
    WHERE checkout_id IN (
      SELECT draft.checkout_id FROM ethereum_checkout_expiry AS draft
      WHERE draft.chain_id = ? AND draft.contract_address = ? AND draft.expires_at_ms <= ?
        AND EXISTS (SELECT 1 FROM ethereum_111k_control AS control WHERE control.singleton = 1
          AND control.paused = 0 AND control.reset_guard_id IS NULL
          AND control.chain_id = draft.chain_id AND control.contract_address = draft.contract_address)
        AND EXISTS (SELECT 1 FROM ethereum_delivery_checkouts AS checkout WHERE checkout.checkout_id = draft.checkout_id
          AND checkout.chain_id = draft.chain_id AND checkout.contract_address = draft.contract_address
          AND checkout.expires_at_ms = draft.expires_at_ms)
        AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_quotes AS quote WHERE quote.checkout_id = draft.checkout_id)
        AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_checkout_attempts AS attempt WHERE attempt.checkout_id = draft.checkout_id)
      ORDER BY draft.expires_at_ms, draft.checkout_id LIMIT 100
    ) RETURNING 1 AS deleted`).bind(context.config.chainId, context.config.contractAddress, context.nowMs).all();
  context.signal.throwIfAborted();
  return result.results.length;
}
