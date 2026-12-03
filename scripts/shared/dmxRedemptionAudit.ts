import { dmxRedemptionReceiptTokenId } from '../../shared/ethereum/dmx.ts';
import { matchesDmxRedemptionAddress } from '../../shared/ethereum/dmxRedemptionAddress.ts';
import { parseDmxRedemptionProof } from '../../shared/ethereum/dmxRedemption.ts';
import { dmxStripeNetwork, DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe.ts';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol.ts';
import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE } from '../../shared/fulfillmentSources.ts';
import { parseProfileAddress } from '../../shared/profileD1.ts';
import { dmxRedemptionTokenIds } from '../../cloud/workers/api/src/dmxRedemptionStore.ts';
import { commerceD1AuditRows, sequentialD1QueryBatch } from './commerceD1Audit.ts';
import { safeInteger, type CommerceD1Row } from './commerceD1Maintenance.ts';

type Query = (sql: string) => CommerceD1Row[];
const DROP_SQL = `CASE redemption.chain_id WHEN 1 THEN '${DMX_MAINNET_STRIPE_DROP_ID}' ELSE '${DMX_STRIPE_DROP_ID}' END`;

export const DMX_REDEMPTION_AUDIT_QUERIES = {
  dmxReservations: `SELECT COUNT(*) AS invalid_count FROM (
    SELECT redemption.chain_id FROM dmx_redemptions AS redemption, json_each(redemption.token_ids_json) AS token
    WHERE redemption.status != 'failed' AND NOT EXISTS (SELECT 1 FROM dmx_redemption_cards AS card
      WHERE card.chain_id = redemption.chain_id AND card.contract_address = redemption.contract_address
        AND card.order_id = redemption.order_id AND card.card_id = CAST(token.value AS INTEGER))
    UNION ALL
    SELECT card.chain_id FROM dmx_redemption_cards AS card
    LEFT JOIN dmx_redemptions AS redemption USING (chain_id, contract_address, order_id)
    WHERE redemption.status IS NULL OR redemption.status = 'failed' OR NOT EXISTS (
      SELECT 1 FROM json_each(redemption.token_ids_json) WHERE CAST(value AS INTEGER) = card.card_id)
  )`,
  dmxOrphanedShipments: `SELECT COUNT(*) AS invalid_count FROM commerce_documents AS document
    WHERE document.document_kind = 'delivery_order' AND document.source = '${DMX_REDEMPTION_DELIVERY_ORDER_SOURCE}'
      AND NOT EXISTS (SELECT 1 FROM dmx_redemptions AS redemption WHERE redemption.status = 'confirmed'
        AND document.drop_id = ${DROP_SQL} AND document.document_id = CAST(redemption.order_id AS TEXT))`,
  dmxDeliveryIdPlan: `EXPLAIN QUERY PLAN SELECT 1 FROM dmx_redemptions AS redemption
    WHERE redemption.chain_id = CASE 'divination_machina_x_testnet' WHEN 'divination_machina_x' THEN 1 ELSE 11155111 END
      AND redemption.order_id = CAST('42' AS INTEGER) AND CAST(redemption.order_id AS TEXT) = '42'
      AND ('stripe_offchain' IS NOT 'dmx_redemption'
        OR json_extract('{}', '$.requestId') IS NOT redemption.request_id OR 'owner' IS NOT redemption.wallet)`,
  dmxReconciliationPlan: `EXPLAIN QUERY PLAN SELECT * FROM dmx_redemptions
    WHERE published_at_ms IS NULL AND status != 'failed' AND checked_at_ms <= 1
    ORDER BY checked_at_ms, chain_id, contract_address, order_id LIMIT 50`,
} as const;

type DmxAuditChecks = Record<keyof typeof DMX_REDEMPTION_AUDIT_QUERIES, CommerceD1Row[]>;

function invalid(): never { throw new Error('Commerce D1 DMX redemption state is invalid.'); }
function equal(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }
function hash(value: unknown): boolean { return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value); }

export function auditDmxRedemptions(query: Query,
  checks: DmxAuditChecks = sequentialD1QueryBatch(query)(DMX_REDEMPTION_AUDIT_QUERIES)): void {
  for (const row of commerceD1AuditRows(query, {
    table: 'dmx_redemptions', alias: 'redemption', keys: ['chain_id', 'contract_address', 'order_id'],
    columns: 'redemption.*, document.document_json AS delivery_json, document.update_time AS delivery_update_time',
    joins: `LEFT JOIN commerce_documents AS document
      ON document.document_path = 'drops/' || ${DROP_SQL} || '/deliveryOrders/' || redemption.order_id`,
  })) {
    if ((row.chain_id !== 1 && row.chain_id !== 11155111) ||
      row.contract_address !== dmxStripeNetwork(row.chain_id).collectionAddress ||
      typeof row.wallet !== 'string' || row.wallet !== normalizeEthereumAddress(row.wallet) || /^0x0{40}$/.test(row.wallet) ||
      typeof row.request_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.request_id) ||
      typeof row.token_ids_json !== 'string' || typeof row.address_json !== 'string' ||
      !['prepared', 'pending', 'confirmed', 'failed'].includes(String(row.status))) invalid();
    const orderId = safeInteger(row.order_id, 'DMX redemption order ID');
    if (orderId < 1 || orderId > 2147483647) invalid();
    let cardIds: number[];
    let originalAddress: unknown;
    try {
      cardIds = dmxRedemptionTokenIds({ token_ids_json: row.token_ids_json }).map(Number);
      originalAddress = JSON.parse(row.address_json);
      if (parseProfileAddress(originalAddress).id !== row.address_id) invalid();
    } catch { invalid(); }
    const createdAtMs = safeInteger(row.created_at_ms, 'DMX redemption creation time');
    const updatedAtMs = safeInteger(row.updated_at_ms, 'DMX redemption update time');
    const createdBlock = safeInteger(row.created_block, 'DMX redemption creation block');
    if (updatedAtMs < createdAtMs || safeInteger(row.next_block, 'DMX redemption scan block') < createdBlock ||
      safeInteger(row.deadline, 'DMX redemption deadline') < 1) invalid();
    safeInteger(row.checked_at_ms, 'DMX redemption check time');
    if (row.transaction_hash !== null && !hash(row.transaction_hash) ||
      (row.block_number === null) !== (row.block_hash === null) || row.block_hash !== null && !hash(row.block_hash)) invalid();
    if (row.block_number !== null && safeInteger(row.block_number, 'DMX redemption block') < createdBlock) invalid();
    if (row.published_at_ms !== null) {
      if (row.status !== 'confirmed' || safeInteger(row.published_at_ms, 'DMX redemption publication time') < createdAtMs ||
        typeof row.delivery_json !== 'string') invalid();
    }
    if (row.status !== 'confirmed') {
      if (row.delivery_json !== null) invalid();
      continue;
    }
    const proof = parseDmxRedemptionProof({ chainId: row.chain_id, collectionAddress: row.contract_address,
      orderId, cardIds, receiptTokenIds: cardIds.map(id => String(dmxRedemptionReceiptTokenId(id))),
      transactionHash: row.transaction_hash, blockNumber: row.block_number, blockHash: row.block_hash });
    if (!proof) invalid();
    if (row.delivery_json !== null) {
      if (typeof row.delivery_json !== 'string') invalid();
      const order: Record<string, unknown> = JSON.parse(row.delivery_json);
      const storedProof = parseDmxRedemptionProof(order.dmxRedemption);
      if (!storedProof || !equal(storedProof, proof) || order.source !== DMX_REDEMPTION_DELIVERY_ORDER_SOURCE ||
        order.fulfillmentMode !== 'dmx_physical' || order.owner !== row.wallet || order.requestId !== row.request_id ||
        order.addressId !== row.address_id || order.receiptsMinted !== cardIds.length ||
        !matchesDmxRedemptionAddress({ originalAddress, order, createdAtMs,
          documentUpdatedAtMs: typeof row.delivery_update_time === 'string' ? Date.parse(row.delivery_update_time) : NaN }) ||
        !equal(order.receiptTokenIds, proof.receiptTokenIds) || !equal(order.receiptTxs, [proof.transactionHash]) ||
        order.deliveryFeeWei !== '0' || order.deliverySignature !== proof.transactionHash ||
        !Array.isArray(order.items) || !equal(order.items.map(item => ({ kind: item?.kind, refId: item?.refId })),
          cardIds.map(refId => ({ kind: 'dude', refId }))) || order.stripeReceiptClaim !== undefined ||
        order.stripeReceiptClaimsByBoxId !== undefined || order.irlClaims !== undefined) invalid();
    }
  }
  const [reservations] = checks.dmxReservations;
  if (!reservations || safeInteger(reservations.invalid_count, 'DMX redemption invalid reservations') !== 0) invalid();
  const [orphaned] = checks.dmxOrphanedShipments;
  if (!orphaned || safeInteger(orphaned.invalid_count, 'DMX redemption invalid shipments') !== 0) invalid();
  const deliveryPlan = checks.dmxDeliveryIdPlan;
  if (!deliveryPlan.some(row => /SEARCH redemption USING INDEX dmx_redemptions_delivery_id.*chain_id=\?.*order_id=\?/.test(String(row.detail))) ||
    deliveryPlan.some(row => /SCAN redemption|USE TEMP B-TREE/.test(String(row.detail)))) {
    throw new Error('Commerce D1 DMX redemption delivery ID query plan is invalid.');
  }
  const plan = checks.dmxReconciliationPlan;
  if (!plan.some(row => String(row.detail).includes('dmx_redemptions_reconcile')) ||
    plan.some(row => String(row.detail).includes('USE TEMP B-TREE'))) {
    throw new Error('Commerce D1 DMX redemption reconciliation query plan is invalid.');
  }
}
