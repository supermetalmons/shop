import type { DmxSaleChainId } from '../../../../shared/ethereum/dmxSale.js';
import { DMX_REDEMPTION_MAX_ITEMS, type DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import { isTarotTokenId } from '../../../../shared/ethereum/tarotCard.js';
import { EthereumApiError } from './ethereumError.js';

export type DmxRedemptionRow = {
  chain_id: DmxSaleChainId; contract_address: string; order_id: number; request_id: string; wallet: string;
  address_id: string; address_json: string; token_ids_json: string; deadline: number; created_block: number;
  next_block: number; status: 'prepared' | 'pending' | 'confirmed' | 'failed'; transaction_hash: string | null;
  block_number: number | null; block_hash: string | null; published_at_ms: number | null; checked_at_ms: number;
  created_at_ms: number; updated_at_ms: number;
};

export function dmxRedemptionTokenIds(row: Pick<DmxRedemptionRow, 'token_ids_json'>): string[] {
  const ids: unknown = JSON.parse(row.token_ids_json);
  if (!Array.isArray(ids) || !ids.length || ids.length > DMX_REDEMPTION_MAX_ITEMS ||
    ids.some(id => typeof id !== 'string' || !/^[1-9][0-9]{0,2}$/.test(id) || !isTarotTokenId(Number(id))) ||
    new Set(ids).size !== ids.length || JSON.stringify(ids) !== row.token_ids_json) {
    throw new EthereumApiError('unavailable', 'Stored DMX redemption is invalid.');
  }
  return ids;
}

export function findDmxRedemption(db: D1Database, chainId: DmxSaleChainId, collection: string, orderId: number) {
  return db.prepare('SELECT * FROM dmx_redemptions WHERE chain_id = ? AND contract_address = ? AND order_id = ?')
    .bind(chainId, collection, orderId).first<DmxRedemptionRow>();
}

export function findDmxRedemptionRequest(db: D1Database, chainId: DmxSaleChainId, collection: string, wallet: string, requestId: string) {
  return db.prepare('SELECT * FROM dmx_redemptions WHERE chain_id = ? AND contract_address = ? AND wallet = ? AND request_id = ?')
    .bind(chainId, collection, wallet, requestId).first<DmxRedemptionRow>();
}

export async function blockingDmxRedemptions(db: D1Database, chainId: DmxSaleChainId, collection: string, tokenIds: string[]) {
  const result = await db.prepare(`SELECT DISTINCT redemption.* FROM dmx_redemption_cards AS card
    JOIN dmx_redemptions AS redemption USING (chain_id, contract_address, order_id)
    WHERE card.chain_id = ? AND card.contract_address = ? AND card.card_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`)
    .bind(chainId, collection, JSON.stringify(tokenIds)).all<DmxRedemptionRow>();
  return result.results;
}

export async function insertDmxRedemption(db: D1Database, row: DmxRedemptionRow, dropId: string): Promise<boolean> {
  const result = await db.prepare(`INSERT INTO dmx_redemptions
    (chain_id, contract_address, order_id, request_id, wallet, address_id, address_json, token_ids_json,
      deadline, created_block, next_block, status, created_at_ms, updated_at_ms)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM dmx_redemptions WHERE chain_id = ? AND contract_address = ?
      AND (order_id = ? OR (wallet = ? AND request_id = ?)))
    AND NOT EXISTS (SELECT 1 FROM dmx_redemption_cards WHERE chain_id = ? AND contract_address = ?
      AND card_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM commerce_documents WHERE document_path = ?)`)
    .bind(row.chain_id, row.contract_address, row.order_id, row.request_id, row.wallet, row.address_id,
      row.address_json, row.token_ids_json, row.deadline, row.created_block, row.created_block, row.created_at_ms, row.updated_at_ms,
      row.chain_id, row.contract_address, row.order_id, row.wallet, row.request_id,
      row.chain_id, row.contract_address, row.token_ids_json, `drops/${dropId}/deliveryOrders/${row.order_id}`).run();
  return Number(result.meta.changes) > 0;
}

export async function recordDmxRedemptionProof(db: D1Database, row: DmxRedemptionRow,
  proof: DmxRedemptionProof, finalized: boolean, nowMs: number): Promise<void> {
  await db.prepare(`UPDATE dmx_redemptions SET status = ?, transaction_hash = ?, block_number = ?, block_hash = ?,
    checked_at_ms = ?, updated_at_ms = MAX(updated_at_ms + 1, ?) WHERE chain_id = ? AND contract_address = ? AND order_id = ?
    AND status IN ('prepared', 'pending') AND updated_at_ms = ?`)
    .bind(finalized ? 'confirmed' : 'pending', proof.transactionHash, proof.blockNumber, proof.blockHash, nowMs, nowMs,
      row.chain_id, row.contract_address, row.order_id, row.updated_at_ms).run();
}

export async function recordDmxRedemptionScan(db: D1Database, row: DmxRedemptionRow, nextBlock: number,
  expired: boolean, nowMs: number): Promise<void> {
  await db.prepare(`UPDATE dmx_redemptions SET next_block = ?, checked_at_ms = ?, status = ?,
    transaction_hash = NULL, block_number = NULL, block_hash = NULL, updated_at_ms = MAX(updated_at_ms + 1, ?)
    WHERE chain_id = ? AND contract_address = ? AND order_id = ? AND status IN ('prepared', 'pending') AND updated_at_ms = ?`)
    .bind(nextBlock, nowMs, expired ? 'failed' : 'prepared', nowMs, row.chain_id, row.contract_address, row.order_id, row.updated_at_ms).run();
}

export async function acknowledgeDmxRedemption(db: D1Database, row: DmxRedemptionRow, nowMs: number): Promise<void> {
  await db.prepare(`UPDATE dmx_redemptions SET published_at_ms = ?, checked_at_ms = ?
    WHERE chain_id = ? AND contract_address = ? AND order_id = ? AND status = 'confirmed'
    AND transaction_hash = ? AND block_hash = ? AND updated_at_ms = ? AND published_at_ms IS NULL`)
    .bind(nowMs, nowMs, row.chain_id, row.contract_address, row.order_id, row.transaction_hash, row.block_hash, row.updated_at_ms).run();
}

export async function dueDmxRedemptions(db: D1Database, beforeMs: number, limit: number): Promise<DmxRedemptionRow[]> {
  const rows = await db.prepare(`SELECT * FROM dmx_redemptions WHERE published_at_ms IS NULL AND status != 'failed'
    AND checked_at_ms <= ? ORDER BY checked_at_ms, chain_id, contract_address, order_id LIMIT ?`).bind(beforeMs, limit).all<DmxRedemptionRow>();
  return rows.results;
}
