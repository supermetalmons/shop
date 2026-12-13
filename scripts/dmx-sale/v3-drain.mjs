import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {keccak256, parseEventLogs} from 'viem';
import release from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {dmxAllocationOrderId} from '../../cloud/workers/api/src/dmxStripeAllocation.ts';
import {mainnetSaleRevokedAtMs} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import {DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE, isDmxStripeSessionId} from '../../shared/ethereum/dmxStripe.ts';
import {createD1MaintenanceRunner} from '../shared/d1MaintenanceRunner.ts';
import {withDmxMainnetMaintenance} from '../shared/dmxMainnetFeeCommitments.ts';
import {mainnetProvider, reservedIds, sameBlock} from './mainnet-state.mjs';
import {idsHash, saleAbi} from './v3-inventory.mjs';

const {controller, collection, allocationOperator} = release;
const scope = {chainId: 1, collectionAddress: collection, controllerAddress: controller};
const dropId = DMX_MAINNET_STRIPE_DROP_ID;
const project = fields => fields.map(field => `json_extract(d.document_json,'$.${field}') AS "${field}"`).join(',');
const common = ['dropId', 'fulfillmentMode', 'quantity', 'deliveryId', 'dmx', 'metadataIds'];
const commerceQueries = {
  authority: `SELECT a.authority_state, c.storage_mode FROM commerce_authority_control a
    JOIN commerce_stripe_checkout_state_control c ON c.singleton=a.singleton WHERE a.singleton=1`,
  checkouts: `SELECT d.document_id, s.status, s.processing_attempt_id, ${project([...common, 'sessionId', 'livemode', 'currency',
    'paymentStatus', 'unitAmountCents', 'manualRefundReviewRequired', 'dmxAllocationAttention'])}
    FROM commerce_documents d LEFT JOIN commerce_stripe_checkout_state s
      ON s.document_path=d.document_path AND s.document_version=d.version
    WHERE d.document_kind='stripe_checkout' AND d.drop_id='${dropId}'`,
  deliveries: `SELECT d.document_kind, d.document_id, ${project([...common, 'stripeCheckoutSessionId', 'offchainOrderHash'])}
    FROM commerce_documents d WHERE d.document_kind IN ('offchain_order','delivery_order') AND d.drop_id='${dropId}'
    AND (json_extract(d.document_json,'$.stripeCheckoutSessionId') IS NOT NULL OR
      json_extract(d.document_json,'$.fulfillmentMode')='${DMX_STRIPE_FULFILLMENT_MODE}')`,
};
const opsQueries = {
  allocations: `SELECT chain_id, contract_address, controller_address, stripe_session_id, order_id, quantity, card_ids_json,
    transaction_hash, block_number, block_hash, finalized FROM dmx_mainnet_paid_claim_allocations`,
  credentials: `SELECT c.token_id, c.revoked_at_ms, a.order_id, a.controller_address, a.original_revoked_at_ms,
    a.card_index, (a.code_hash=c.code_hash AND a.credential_created_at_ms=c.created_at_ms) AS matched
    FROM dmx_mainnet_bound_claim_codes c JOIN dmx_mainnet_claim_batches b ON b.batch_id=c.batch_id
      AND b.collection_key='dmx-mainnet-v1' AND b.chain_id=1 AND b.status='bound' AND b.credential_count=777
      AND b.contract_address=c.contract_address AND b.verified_at_ms IS NOT NULL AND b.bound_at_ms>=b.verified_at_ms
    LEFT JOIN dmx_mainnet_paid_claim_activations a ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address
      AND c.batch_id=a.batch_id AND c.token_id=a.token_id
    WHERE c.chain_id=1 AND c.contract_address='${collection}'`,
  activationCount: 'SELECT COUNT(*) AS n FROM dmx_mainnet_paid_claim_activations',
};

class DrainError extends Error {}
function requireDrain(ok, reason) {
  if (!ok) throw new DrainError(reason);
}

async function providerSessions(binding) {
  const sessions = new Map();
  const seen = new Set();
  let cursor = null;
  do {
    requireDrain(!seen.has(cursor), 'Stripe pagination stalled.');
    seen.add(cursor);
    const page = await binding.v2DrainSessions(cursor);
    for (const item of page.sessions) {
      requireDrain(isDmxStripeSessionId(item.sessionId, 1) && !sessions.has(item.sessionId), 'Invalid or repeated Stripe session.');
      sessions.set(item.sessionId, item);
    }
    cursor = page.nextCursor;
    requireDrain(cursor === null || isDmxStripeSessionId(cursor, 1), 'Invalid Stripe pagination.');
  } while (cursor);
  const pending = [...sessions.values()].filter(item => !(item.status === 'complete' && item.paymentStatus === 'paid' ||
    item.status === 'expired' && item.paymentStatus === 'unpaid'));
  requireDrain(!pending.length, `Stripe still has ${pending.length} open or unsettled DMX sessions covering ${pending.reduce((n, s) => n + s.quantity, 0)} cards.`);
  return sessions;
}

function indexBy(rows, key) {
  const map = new Map(rows.map(row => [row[key], row]));
  requireDrain(map.size === rows.length, 'Duplicate DMX payment or allocation record.');
  return map;
}

function verifyRecords(sessions, journal, commerce, ops) {
  requireDrain(commerce.authority.length === 1 && commerce.authority[0].authority_state === 'd1' &&
    commerce.authority[0].storage_mode === 'table', 'Commerce checkout state is unavailable.');
  const checkouts = indexBy(commerce.checkouts, 'sessionId');
  const orders = indexBy(journal.orders, 'sessionId');
  const deliveries = indexBy(commerce.deliveries.filter(row => row.document_kind === 'delivery_order'), 'stripeCheckoutSessionId');
  const markers = indexBy(commerce.deliveries.filter(row => row.document_kind === 'offchain_order'), 'stripeCheckoutSessionId');
  const allocations = indexBy(ops.allocations, 'stripe_session_id');
  const credentials = indexBy(ops.credentials, 'token_id');
  const assigned = new Set();
  let paidOrders = 0;
  for (const [sessionId, session] of sessions) {
    const checkout = checkouts.get(sessionId);
    if (!checkout && session.status === 'expired') continue;
    requireDrain(checkout && checkout.document_id === sessionId && checkout.dropId === dropId && checkout.livemode === 1 &&
      checkout.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE && isDeepStrictEqual(JSON.parse(checkout.dmx), scope) &&
      !checkout.manualRefundReviewRequired && !checkout.dmxAllocationAttention && !checkout.processing_attempt_id &&
      checkout.currency === 'usd' && checkout.quantity === session.quantity && Number.isSafeInteger(checkout.unitAmountCents) &&
      checkout.unitAmountCents > 0 && checkout.unitAmountCents * checkout.quantity === session.subtotal,
    'Stripe and Commerce checkout identities, amounts or review states disagree.');
    checkouts.delete(sessionId);
    if (session.status === 'expired') {
      requireDrain(checkout.status === 'created' && checkout.paymentStatus !== 'paid' && !checkout.deliveryId, 'Expired checkout has a payment or fulfillment.');
      continue;
    }
    paidOrders++;
    const row = allocations.get(sessionId);
    const {quantity, deliveryId} = checkout;
    requireDrain(checkout.status === 'fulfilled' && checkout.paymentStatus === 'paid' && Number.isSafeInteger(deliveryId) &&
      row?.finalized === 1 && row.chain_id === 1 && row.controller_address === controller && row.contract_address === collection &&
      row.quantity === quantity && row.order_id === dmxAllocationOrderId({...scope, sessionId, quantity}),
    'A paid DMX checkout is missing its completed V2 fulfillment or finalized allocation.');
    const cardIds = JSON.parse(row.card_ids_json);
    const proof = {...scope, orderId: row.order_id, cardIds, transactionHash: row.transaction_hash,
      blockNumber: row.block_number, blockHash: row.block_hash};
    requireDrain(cardIds.length === quantity && isDeepStrictEqual(JSON.parse(checkout.metadataIds), cardIds) &&
      isDeepStrictEqual(orders.get(sessionId), {...proof, sessionId}), 'Allocator proof differs from OPS or checkout.');
    const orderHash = createHash('sha256').update(`stripe:true:${sessionId}`).digest('hex');
    for (const [record, id] of [[deliveries.get(sessionId), String(deliveryId)], [markers.get(sessionId), orderHash]]) {
      requireDrain(record?.document_id === id && record.deliveryId === deliveryId && record.dropId === dropId &&
        record.offchainOrderHash === orderHash && record.quantity === quantity && record.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE &&
        isDeepStrictEqual(JSON.parse(record.dmx), proof) && isDeepStrictEqual(JSON.parse(record.metadataIds), cardIds),
      'Missing or inconsistent DMX physical order or delivery marker.');
    }
    for (const [index, tokenId] of cardIds.entries()) {
      const credential = credentials.get(tokenId);
      requireDrain(!assigned.has(tokenId) && mainnetSaleRevokedAtMs(tokenId) !== null && credential?.matched === 1 &&
        credential.controller_address === controller && credential.order_id === proof.orderId && credential.card_index === index &&
        credential.revoked_at_ms === null && credential.original_revoked_at_ms === mainnetSaleRevokedAtMs(tokenId),
      'Paid DMX NFC activation is missing, duplicated or inconsistent.');
      assigned.add(tokenId);
    }
  }
  requireDrain(!checkouts.size && [allocations, orders, deliveries, markers].every(map => map.size === paidOrders) &&
    ops.activationCount[0]?.n === assigned.size, 'Stripe, Commerce, allocator and activation totals disagree.');
  requireDrain(credentials.size === 777 && reservedIds.every(id => assigned.has(id) ||
    credentials.get(id)?.revoked_at_ms === mainnetSaleRevokedAtMs(id)), 'Original DMX credential batch or sale fence changed.');
  return {paidOrders, expiredOrders: sessions.size - paidOrders, allocatedCount: assigned.size,
    allocatedIdsHash: idsHash([...assigned].sort((a, b) => a - b))};
}

async function verifyChain(client, journal, count) {
  const block = await client.getBlock({blockTag: 'finalized'});
  const [chainId, deployment, code, nonces, values] = await Promise.all([
    client.getChainId(), client.getBlock({blockNumber: BigInt(release.deploymentBlock)}),
    client.getCode({address: controller, blockNumber: block.number}),
    Promise.all(['latest', 'pending', 'finalized'].map(blockTag => client.getTransactionCount({address: allocationOperator, blockTag}))),
    client.multicall({allowFailure: false, blockNumber: block.number, batchSize: 6000, contracts: [
      {address: controller, abi: saleAbi, functionName: 'allocatedCount'},
      ...journal.orders.map(order => ({address: controller, abi: saleAbi, functionName: 'allocatedCards', args: [order.orderId]})),
    ]}),
  ]);
  requireDrain(chainId === 1 && deployment.hash === release.deploymentBlockHash && keccak256(code) === release.runtimeKeccak256,
    'V2 deployment identity changed.');
  requireDrain(journal.allocatorAddress === allocationOperator && nonces.every(nonce => nonce === nonces[0]) &&
    (journal.nextNonce === null ? !journal.orders.length : journal.nextNonce === String(nonces[0])), 'Allocator nonce or account needs reconciliation.');
  requireDrain(values[0] === BigInt(count), 'V2 allocated count does not match paid orders.');
  for (const [i, order] of journal.orders.entries()) {
    const receipt = await client.getTransactionReceipt({hash: order.transactionHash});
    const events = parseEventLogs({abi: saleAbi, eventName: 'PaidOrderAllocated', logs: receipt.logs.filter(log => log.address.toLowerCase() === controller)});
    requireDrain(receipt.status === 'success' && receipt.transactionHash === order.transactionHash &&
      receipt.blockNumber <= block.number && receipt.blockNumber === BigInt(order.blockNumber) && receipt.blockHash === order.blockHash &&
      events.length === 1 && events[0].args.orderId === order.orderId && isDeepStrictEqual(events[0].args.cardIds, values[i + 1]) &&
      isDeepStrictEqual(values[i + 1], order.cardIds.map(BigInt)), 'V2 transaction or allocation proof is inconsistent.');
  }
  await sameBlock(client, block);
}

export async function checkV2Drain({client = mainnetProvider(), maintenance = withDmxMainnetMaintenance,
  commerce = createD1MaintenanceRunner('commerce'), ops = createD1MaintenanceRunner('ops')} = {}) {
  try {
    return await maintenance(async binding => {
      const before = await binding.v2DrainSnapshot();
      requireDrain(before.unresolved === 0, `V2 still has ${before.unresolved} unresolved allocator jobs.`);
      const sessions = await providerSessions(binding);
      const totals = verifyRecords(sessions, before, commerce.queryBatch(commerceQueries), ops.queryBatch(opsQueries));
      await verifyChain(client, before, totals.allocatedCount);
      requireDrain(isDeepStrictEqual(before, await binding.v2DrainSnapshot()), 'Allocator changed during drain verification.');
      return {controller, ...totals, unresolved: 0, observedAtMs: Date.now()};
    });
  } catch (error) {
    if (error instanceof DrainError) throw error;
    throw new DrainError('V2 drain verification unavailable. Check the compatible Worker, disabled Stripe admission, live provider access, D1 and Ethereum.');
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await checkV2Drain()));
  } catch (error) {
    console.error(error instanceof DrainError ? error.message : 'V2 drain configuration unavailable.');
    process.exitCode = 1;
  }
}
