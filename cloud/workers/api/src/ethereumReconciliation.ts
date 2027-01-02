import { decodeEventLogs, ETHEREUM_EVENT_TOPICS, type EthereumDecodedEvent } from '../../../../shared/ethereum/abi.js';
import * as nft from '../../../../shared/ethereum/nft111k.generated.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import {
  confirmEthereumClaim, confirmEthereumDelivery, EthereumOrderIdentityConflict, projectEthereumClaim, retireEthereumDelivery,
} from './ethereumCommerce.js';
import { claimWithOrderColumns, type EthereumClaimRow, type EthereumClaimWithOrder, type EthereumDeliveryRow } from './ethereumCommerceStore.js';
import {
  ethereumCall, ethereumConfig, ethereumRpc, rpcInteger,
  type EthereumContext, type EthereumEnvironment,
} from './ethereumRuntime.js';
import { ethereumReceipt, ethereumTokenInfos, parseEthereumLog } from './ethereumRead.js';
import { EthereumApiError } from './ethereumError.js';
import { reconcileEthereumCheckoutAttempt } from './ethereumCheckout.js';
import type { EthereumCheckoutAttemptRow } from './ethereumCheckoutStore.js';
import { cleanupExpiredEthereumCheckouts } from './ethereumCheckoutCleanup.js';
import { ethereum111kWritesAllowed } from './ethereumControl.js';
import { CommerceWriteConflict } from './commerceRepository.js';
import { createTimedAbortScope, isSignalCancellationError, raceWithSignal } from './boundedRequest.js';
import { emptyReconciliationResult, recordReconciliationOutcome, reportReconciliationFailure, reportReconciliationResult,
  type ReconciliationOptions, type ReconciliationResult } from './reconciliationResult.js';

const REORG_WINDOW_BLOCKS = 64;
const RECENT_RECONCILIATION_TIMEOUT_MS = 30_000;

function reportOrderConflict(error: unknown): error is EthereumOrderIdentityConflict {
  if (!(error instanceof EthereumOrderIdentityConflict)) return false;
  reportReconciliationFailure('ethereum', { orderId: String(error.orderId) }, error, 'invalid-order-identity');
  return true;
}

type QueryBudget = { remaining: number; exhausted: boolean; limited: boolean };

function budgetedDatabase(db: D1Database, budget: QueryBudget): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const reserve = (count: number) => {
    if (count > budget.remaining) {
      budget.exhausted = true;
      budget.limited = true;
      throw new Error('Ethereum reconciliation query limit reached');
    }
    budget.remaining -= count;
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
        if (['first', 'all', 'run', 'raw'].includes(String(property))) return (...args: unknown[]) => {
          reserve(1);
          return Reflect.apply(Reflect.get(target, property), target, args);
        };
        return Reflect.get(target, property, target);
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      if (property === 'batch') return (statements: D1PreparedStatement[]) => {
        reserve(statements.length);
        return target.batch(statements.map((statement) => originals.get(statement) || statement));
      };
      return Reflect.get(target, property, target);
    },
  });
}

async function recoverableReceipt(context: EthereumContext, transactionHash: string) {
  try { return await ethereumReceipt(context, transactionHash); }
  catch (error) {
    if (error instanceof EthereumApiError && error.details && typeof error.details === 'object' &&
      'kind' in error.details && error.details.kind === 'transaction-reverted') return { receipt: null, confirmations: 0 };
    throw error;
  }
}

type RecentReceipt = (EthereumDeliveryRow | EthereumClaimRow) & {
  resume_check: number; transaction_hash: string;
};

// A newer page can select the same business version while an earlier lookup is still running.
const recentReceiptQueries = {
  deliveries: `UPDATE ethereum_delivery_quotes SET check_version_ms = updated_at_ms, selection_revision = selection_revision + 1
    WHERE rowid IN (
      SELECT rowid FROM ethereum_delivery_quotes
      WHERE chain_id = ? AND contract_address = ? AND transaction_hash IS NOT NULL AND
        (check_version_ms = updated_at_ms OR status = 'pending' OR published_at_ms IS NULL OR
         verified_at_block IS NULL OR verified_at_block < block_number + ${REORG_WINDOW_BLOCKS})
      ORDER BY resume_check DESC, MAX(updated_at_ms, checked_at_ms), order_id LIMIT 20
    ) RETURNING *`,
  claims: `UPDATE ethereum_crate_claims SET check_version_ms = updated_at_ms, selection_revision = selection_revision + 1
    WHERE rowid IN (
      SELECT rowid FROM ethereum_crate_claims
      WHERE chain_id = ? AND contract_address = ? AND transaction_hash IS NOT NULL AND
        (check_version_ms = updated_at_ms OR status IN ('pending', 'available') OR
         verified_at_block IS NULL OR verified_at_block < block_number + ${REORG_WINDOW_BLOCKS})
      ORDER BY resume_check DESC, MAX(updated_at_ms, checked_at_ms), receipt_id LIMIT 20
    ) RETURNING *`,
};

// SQLite does not preserve the subquery's order in RETURNING.
function receiptOrder(a: RecentReceipt, b: RecentReceipt) {
  const left = 'receipt_id' in a ? a.receipt_id : a.order_id;
  const right = 'receipt_id' in b ? b.receipt_id : b.order_id;
  return b.resume_check - a.resume_check ||
    Math.max(a.updated_at_ms, a.checked_at_ms) - Math.max(b.updated_at_ms, b.checked_at_ms) ||
    (left < right ? -1 : left > right ? 1 : 0);
}

function receiptAdmission(db: D1Database, row: RecentReceipt, checkedAtMs: number, interrupted = false) {
  const snapshot = [checkedAtMs, row.chain_id, row.contract_address, row.order_id, row.status, row.transaction_hash,
    row.block_number, row.block_hash, row.updated_at_ms, row.checked_at_ms, row.resume_check];
  // A failed admission can commit before or after this retry. Fence the late write in either order.
  if (interrupted) snapshot.push(checkedAtMs);
  const guard = `SET checked_at_ms = ?, resume_check = ${interrupted ? 1 : 0}
    WHERE chain_id = ? AND contract_address = ? AND order_id = ? AND status = ?
      AND transaction_hash = ? AND block_number IS ? AND block_hash IS ?
      AND updated_at_ms = ? AND ((checked_at_ms = ? AND resume_check = ?)${interrupted ? ' OR checked_at_ms = ?' : ''})`;
  return 'receipt_id' in row
    ? db.prepare(`UPDATE ethereum_crate_claims ${guard} AND receipt_id = ? AND claim_id = ?`)
      .bind(...snapshot, row.receipt_id, row.claim_id)
    : db.prepare(`UPDATE ethereum_delivery_quotes ${guard} AND request_id = ?`)
      .bind(...snapshot, row.request_id);
}

function requestReceiptRecheck(db: D1Database, row: RecentReceipt, interruptedAtMs?: number) {
  const identity = 'WHERE chain_id = ? AND contract_address = ? AND order_id = ? AND transaction_hash = ?';
  const snapshot: (string | number | null)[] = [row.chain_id, row.contract_address, row.order_id, row.transaction_hash];
  let guard: string;
  if (interruptedAtMs === undefined) {
    // Overlap requests another check without moving the receipt ahead of untouched work.
    guard = `SET check_version_ms = updated_at_ms, selection_revision = selection_revision + 1 ${identity}
      AND block_number IS ? AND block_hash IS ? AND check_version_ms = ?
      AND (checked_at_ms > ? OR updated_at_ms > check_version_ms)`;
    snapshot.push(row.block_number, row.block_hash, row.updated_at_ms, row.checked_at_ms);
  } else {
    // Partial recovery can advance updated_at_ms. Only this attempt may prioritize the same transaction.
    guard = `SET resume_check = 1 ${identity} AND checked_at_ms = ?`;
    snapshot.push(interruptedAtMs);
  }
  return 'receipt_id' in row
    ? db.prepare(`UPDATE ethereum_crate_claims ${guard} AND receipt_id = ? AND claim_id = ?`)
      .bind(...snapshot, row.receipt_id, row.claim_id)
    : db.prepare(`UPDATE ethereum_delivery_quotes ${guard} AND request_id = ?`)
      .bind(...snapshot, row.request_id);
}

type ReceiptStep = 'admission' | 'overlap' | 'lookup';

async function rescheduleInterruptedCheck(parent: EthereumContext, row: RecentReceipt, checkedAtMs: number,
  step: ReceiptStep, prioritize: boolean) {
  parent.signal.throwIfAborted();
  const db = parent.env.COMMERCE_DB;
  const statement = step === 'admission' ? receiptAdmission(db, row, checkedAtMs, prioritize)
    : requestReceiptRecheck(db, row, step === 'lookup' ? checkedAtMs : undefined);
  const scope = createTimedAbortScope(parent.signal, { timeoutMs: 1_000, timeoutMessage: 'Receipt rescheduling timed out' });
  try { await raceWithSignal(statement.run(), scope.signal); }
  finally { scope.dispose(); }
}

async function retireEthereumClaim(context: EthereumContext, row: EthereumClaimRow): Promise<boolean> {
  const [usedResult, [info]] = await Promise.all([
    ethereumCall(context, nft.usedClaims.encode(row.claim_id)),
    ethereumTokenInfos(context, [row.receipt_id]),
  ]);
  const [used] = nft.usedClaims.decodeResult(usedResult);
  const retire = !used && info?.kind === 'crate_receipt' && info.displayId === row.crate_id;
  // A retry may have inherited a final height from an acknowledgement of the orphaned block.
  const verifiedAtBlock = !retire && row.verified_at_block !== null && row.block_number !== null &&
    row.verified_at_block < row.block_number + REORG_WINDOW_BLOCKS ? row.verified_at_block : null;
  const update = context.env.COMMERCE_DB.prepare(`UPDATE ethereum_crate_claims SET updated_at_ms = MAX(updated_at_ms + 1, ?),
    status = ?, verified_at_block = ?
    WHERE chain_id = ? AND contract_address = ? AND receipt_id = ? AND order_id = ? AND claim_id = ?
      AND status = ? AND transaction_hash IS ? AND block_number IS ? AND block_hash IS ? AND updated_at_ms = ? AND checked_at_ms = ?
    RETURNING ${claimWithOrderColumns}`)
    .bind(context.nowMs, retire ? 'available' : row.status, verifiedAtBlock,
      row.chain_id, row.contract_address, row.receipt_id, row.order_id, row.claim_id,
      row.status, row.transaction_hash, row.block_number, row.block_hash, row.updated_at_ms, row.checked_at_ms);
  context.signal.throwIfAborted();
  const updated = await raceWithSignal(update.first<EthereumClaimWithOrder>(), context.signal);
  if (!retire || !updated || await projectEthereumClaim(context, updated) !== 'applied') return false;
  const acknowledged = await context.env.COMMERCE_DB.prepare(`UPDATE ethereum_crate_claims SET transaction_hash = NULL,
    block_number = NULL, block_hash = NULL WHERE chain_id = ? AND contract_address = ? AND receipt_id = ?
      AND order_id = ? AND claim_id = ? AND status = 'available' AND transaction_hash IS ?
      AND block_number IS ? AND block_hash IS ? AND updated_at_ms = ? AND check_version_ms IS NOT updated_at_ms`)
    .bind(row.chain_id, row.contract_address, row.receipt_id, row.order_id, row.claim_id,
      row.transaction_hash, row.block_number, row.block_hash, updated.updated_at_ms).run();
  return acknowledged.meta.changes === 1;
}

async function reconcileRecentReceipt(context: EthereumContext, row: RecentReceipt): Promise<boolean> {
  context.signal.throwIfAborted();
  const result = await recoverableReceipt(context, row.transaction_hash);
  const events = result.receipt ? decodeEventLogs(result.receipt.logs, row.contract_address) : [];
  if ('receipt_id' in row) {
    if (!events.some(event => event.name === 'CrateReceiptClaimed' && event.claimId === row.claim_id)) {
      return retireEthereumClaim(context, row);
    }
    const outcome = await confirmEthereumClaim(context, row.claim_id, row.transaction_hash, { ...result, row, scheduledCheck: true });
    return outcome.status === 'confirmed';
  }
  if (!events.some(event => event.name === 'DeliveryRedeemed' && event.orderId === row.order_id)) {
    return retireEthereumDelivery(context, row);
  }
  const outcome = await confirmEthereumDelivery(context, row.order_id, row.transaction_hash, { ...result, row, scheduledCheck: true });
  return outcome.status === 'confirmed';
}

function recentReceiptPhase(kind: keyof typeof recentReceiptQueries, parent: EthereumContext) {
  return async (context: EthereumContext, summary: ReconciliationResult, failures: unknown[], budget: QueryBudget) => {
    context.signal.throwIfAborted();
    const page = context.env.COMMERCE_DB.prepare(recentReceiptQueries[kind])
      .bind(context.config.chainId, context.config.contractAddress);
    const rows = await raceWithSignal(page.all<RecentReceipt>(), context.signal);
    let first = true;
    for (const row of rows.results.sort(receiptOrder)) {
      context.signal.throwIfAborted();
      const checkedAtMs = Math.max(context.nowMs, row.checked_at_ms + 1, row.updated_at_ms + 1);
      const canResume = !first;
      let step: ReceiptStep = 'admission';
      try {
        const admission = receiptAdmission(context.env.COMMERCE_DB, row, checkedAtMs);
        if ((await raceWithSignal(admission.run(), context.signal)).meta.changes !== 1) {
          step = 'overlap';
          await raceWithSignal(requestReceiptRecheck(context.env.COMMERCE_DB, row).run(), context.signal);
          recordReconciliationOutcome(summary, 'deferred');
          continue;
        }
        step = 'lookup';
        first = false;
        const completed = await reconcileRecentReceipt(context, { ...row, checked_at_ms: checkedAtMs });
        recordReconciliationOutcome(summary, completed ? 'completed' : 'deferred');
      } catch (error) {
        const reschedule = step === 'lookup'
          ? canResume && (budget.exhausted || context.signal.aborted)
          : step === 'overlap' || !budget.exhausted;
        if (reschedule) {
          try { await rescheduleInterruptedCheck(parent, row, checkedAtMs, step, canResume); }
          catch (failure) {
            parent.signal.throwIfAborted();
            recordReconciliationOutcome(summary, 'failed');
            failures.push(failure);
            context.signal.throwIfAborted();
            break;
          }
        }
        context.signal.throwIfAborted();
        if (budget.exhausted) { recordReconciliationOutcome(summary, 'deferred'); break; }
        if (step === 'lookup' && (error instanceof CommerceWriteConflict || reportOrderConflict(error))) {
          recordReconciliationOutcome(summary, 'deferred');
          continue;
        }
        recordReconciliationOutcome(summary, 'failed');
        failures.push(error);
        if (step !== 'lookup') break;
      }
    }
  };
}

async function reconcileCheckoutAttempts(context: EthereumContext, summary: ReconciliationResult, failures: unknown[], budget: QueryBudget): Promise<void> {
  const attempts = await context.env.COMMERCE_DB.prepare(`SELECT attempt.* FROM ethereum_delivery_checkout_attempts AS attempt
    JOIN ethereum_delivery_quotes AS quote ON quote.order_id = attempt.order_id
    WHERE quote.chain_id = ? AND quote.contract_address = ? AND quote.checkout_id IS NOT NULL
      AND (quote.status != 'confirmed' OR quote.published_at_ms IS NULL)
      AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_checkout_attempts AS terminal
        WHERE terminal.checkout_id = attempt.checkout_id AND terminal.status = 'expired')
      AND (attempt.status IN ('started', 'submitted') OR attempt.status IN ('reverted', 'failed') AND
        (attempt.verified_at_block IS NULL OR attempt.verified_at_block < attempt.block_number + ${REORG_WINDOW_BLOCKS}))
    ORDER BY attempt.checked_at_ms ASC, attempt.rowid ASC LIMIT 20`)
    .bind(context.config.chainId, context.config.contractAddress).all<EthereumCheckoutAttemptRow>();
  for (const attempt of attempts.results) {
    context.signal.throwIfAborted();
    try {
      await context.env.COMMERCE_DB.prepare(`UPDATE ethereum_delivery_checkout_attempts SET checked_at_ms = MAX(checked_at_ms + 1, ?)
        WHERE attempt_id = ?`).bind(context.nowMs, attempt.attempt_id).run();
      await reconcileEthereumCheckoutAttempt(context, attempt);
      recordReconciliationOutcome(summary, 'completed');
    } catch (error) {
      context.signal.throwIfAborted();
      if (budget.exhausted) { recordReconciliationOutcome(summary, 'deferred'); break; }
      if (error instanceof CommerceWriteConflict || reportOrderConflict(error) || error instanceof EthereumApiError && error.code === 'failed-precondition') {
        recordReconciliationOutcome(summary, 'deferred');
        continue;
      }
      recordReconciliationOutcome(summary, 'failed');
      failures.push(error);
    }
  }
}

type ReconciliationEvent = Extract<EthereumDecodedEvent, { name: 'DeliveryRedeemed' | 'CrateReceiptClaimed' }>;

function eventKey(event: ReconciliationEvent): string {
  return `${event.name}:${event.name === 'DeliveryRedeemed' ? event.orderId : event.claimId}:${event.log.transactionHash}:${event.log.blockHash}`;
}

async function trackedEvents(context: EthereumContext, events: ReconciliationEvent[]): Promise<Set<string>> {
  const statements: D1PreparedStatement[] = [];
  for (const name of ['DeliveryRedeemed', 'CrateReceiptClaimed'] as const) {
    const ids = [...new Set(events.flatMap((event) => event.name === name
      ? [String(event.name === 'DeliveryRedeemed' ? event.orderId : event.claimId)] : []))];
    for (let offset = 0; offset < ids.length; offset += 90) {
      const page = ids.slice(offset, offset + 90);
      const placeholders = page.map(() => '?').join(',');
      statements.push(name === 'DeliveryRedeemed'
        ? context.env.COMMERCE_DB.prepare(`SELECT 'DeliveryRedeemed' AS name, order_id AS id, transaction_hash, block_hash
            FROM ethereum_delivery_quotes AS delivery WHERE chain_id = ? AND contract_address = ? AND status = 'confirmed'
              AND order_id IN (${placeholders}) AND (published_at_ms IS NOT NULL OR NOT EXISTS (
                SELECT json_extract(item.value, '$.displayId') FROM json_each(delivery.items_json) AS item
                WHERE json_extract(item.value, '$.kind') = 'crate'
                EXCEPT SELECT crate_id FROM ethereum_crate_claims AS claim WHERE claim.chain_id = delivery.chain_id
                  AND claim.contract_address = delivery.contract_address AND claim.order_id = delivery.order_id))`)
          .bind(context.config.chainId, context.config.contractAddress, ...page)
        : context.env.COMMERCE_DB.prepare(`SELECT 'CrateReceiptClaimed' AS name, claim_id AS id, transaction_hash, block_hash
            FROM (SELECT ${claimWithOrderColumns} FROM ethereum_crate_claims) AS claim
            WHERE chain_id = ? AND contract_address = ? AND status = 'claimed'
              AND claim_id IN (${placeholders}) AND (verified_at_block IS NULL OR (
                SELECT COUNT(decision) = 1 AND MIN(decision) = 'match' FROM (
                  SELECT CASE
                    WHEN item.type <> 'object' THEN 'invalid'
                    WHEN json_type(item.value, '$.boxId') IS NOT 'integer'
                      OR json_extract(item.value, '$.boxId') NOT BETWEEN -9007199254740991 AND 9007199254740991
                      OR json_type(item.value, '$.code') IS NOT 'text'
                      OR COALESCE(json_type(item.value, '$.receiptTokenId'), 'text') <> 'text'
                      OR COALESCE(json_extract(item.value, '$.status'), '') NOT IN ('claimed', 'available', 'pending') THEN 'invalid'
                    WHEN json_extract(item.value, '$.boxId') = claim.crate_id AND json_extract(item.value, '$.code') = claim.code
                      AND COALESCE(json_extract(item.value, '$.receiptTokenId'), claim.receipt_id) = claim.receipt_id
                      AND json_extract(item.value, '$.status') = 'claimed' THEN 'match'
                    WHEN json_extract(item.value, '$.boxId') = claim.crate_id
                      OR json_extract(item.value, '$.receiptTokenId') = claim.receipt_id THEN 'conflict'
                  END AS decision
                  FROM commerce_documents AS document, json_each(document.document_json, '$.irlClaims') AS item
                  WHERE document.document_path = ? || CAST(claim.order_id AS TEXT)
                    AND json_extract(document.document_json, '$.source') = 'ethereum'
                    AND json_type(document.document_json, '$.chainId') = 'integer'
                    AND json_extract(document.document_json, '$.chainId') = claim.chain_id
                    AND json_extract(document.document_json, '$.contractAddress') = claim.contract_address
                    AND document.owner = claim.wallet
                    AND json_type(document.document_json, '$.irlClaims') = 'array')))`)
          .bind(context.config.chainId, context.config.contractAddress, ...page, `drops/${context.config.dropId}/deliveryOrders/`));
    }
  }
  if (!statements.length) return new Set();
  const results = await context.env.COMMERCE_DB.batch<{ name: string; id: string | number; transaction_hash: string; block_hash: string }>(statements);
  return new Set(results.flatMap((result) => result.results.map((row) => `${row.name}:${row.id}:${row.transaction_hash}:${row.block_hash}`)));
}

async function scanEthereumEvents(context: EthereumContext, start: number, finish: number, scanEnd: number, summary: ReconciliationResult, budget: QueryBudget): Promise<void> {
  const ranges = [{ start, finish }];
  let requests = 0;
  let confirmations = 0;
  let savedNextBlock = start;
  const checkpoint = async (nextBlock: number) => {
    const result = await context.env.COMMERCE_DB.prepare(`UPDATE ethereum_reconciliation_cursor
      SET next_block = ?, scan_end_block = CASE WHEN ? > scan_end_block THEN NULL ELSE scan_end_block END
      WHERE chain_id = ? AND contract_address = ? AND next_block = ? AND scan_end_block = ?`)
      .bind(nextBlock, nextBlock, context.config.chainId, context.config.contractAddress, savedNextBlock, scanEnd).run();
    if (result.meta.changes !== 1) {
      recordReconciliationOutcome(summary, 'deferred');
      return false;
    }
    savedNextBlock = nextBlock;
    return true;
  };
  while (ranges.length && requests < 64) {
    context.signal.throwIfAborted();
    const range = ranges.shift()!;
    const split = () => {
      const middle = Math.floor((range.start + range.finish) / 2);
      ranges.unshift({ start: range.start, finish: middle }, { start: middle + 1, finish: range.finish });
    };
    let raw: unknown;
    requests++;
    try {
      raw = await ethereumRpc(context, 'eth_getLogs', [{ address: context.config.contractAddress,
        fromBlock: ethereumHexQuantity(range.start), toBlock: ethereumHexQuantity(range.finish),
        topics: [[ETHEREUM_EVENT_TOPICS.DeliveryRedeemed, ETHEREUM_EVENT_TOPICS.CrateReceiptClaimed]] }]);
    } catch (error) {
      context.signal.throwIfAborted();
      if (range.start === range.finish) throw error;
      split();
      continue;
    }
    if (!Array.isArray(raw)) throw new Error('Invalid Ethereum reconciliation event page');
    if (raw.length > 1000 && range.start < range.finish) { split(); continue; }
    const events = decodeEventLogs(raw.map(parseEthereumLog), context.config.contractAddress!)
      .filter((event): event is ReconciliationEvent => event.name === 'DeliveryRedeemed' || event.name === 'CrateReceiptClaimed')
      .sort((left, right) => rpcInteger(left.log.blockNumber) - rpcInteger(right.log.blockNumber) ||
        rpcInteger(left.log.logIndex) - rpcInteger(right.log.logIndex));
    const tracked = await trackedEvents(context, events);
    const replayedReceipts = new Set<string>();
    for (let index = 0; index < events.length; index++) {
      context.signal.throwIfAborted();
      const event = events[index];
      const block = rpcInteger(event.log.blockNumber);
      if (block < range.start || block > range.finish) throw new Error('Ethereum reconciliation event is outside its block range');
      if (!tracked.has(eventKey(event)) || event.name === 'CrateReceiptClaimed' && replayedReceipts.has(event.receiptId)) {
        if (confirmations >= 40) { budget.limited = true; await checkpoint(block); return; }
        const hash = event.log.transactionHash;
        if (!hash) throw new Error('Ethereum reconciliation event is missing its transaction');
        let result;
        confirmations++;
        if (event.name === 'DeliveryRedeemed') for (const id of event.receiptIds) replayedReceipts.add(id);
        try {
          result = event.name === 'DeliveryRedeemed' ? await confirmEthereumDelivery(context, event.orderId, hash) :
            await confirmEthereumClaim(context, event.claimId, hash);
        } catch (error) {
          context.signal.throwIfAborted();
          if (reportOrderConflict(error)) {
            recordReconciliationOutcome(summary, 'deferred');
            if (event.name === 'DeliveryRedeemed' && error.orderId !== event.orderId) {
              await checkpoint(block);
              return;
            }
            continue;
          }
          if (!budget.exhausted) throw error;
          recordReconciliationOutcome(summary, 'deferred');
          return;
        }
        recordReconciliationOutcome(summary, result.status === 'confirmed' ? 'completed' : 'deferred');
        if (result.status === 'pending' && result.confirmations === 0) { await checkpoint(block); return; }
      }
    }
    if (!await checkpoint(range.finish + 1)) return;
  }
  if (ranges.length || finish < scanEnd) budget.limited = true;
}

export async function reconcileEthereum111k(env: EthereumEnvironment, signal: AbortSignal, options: ReconciliationOptions & {
  fetch?: typeof fetch; nowMs?: () => number;
} = {}): Promise<ReconciliationResult> {
  const summary = emptyReconciliationResult();
  const failures: unknown[] = [];
  try {
    const config = ethereumConfig(env);
    const budget: QueryBudget = { remaining: 400, exhausted: false, limited: false };
    const context: EthereumContext = { env: { ...env, COMMERCE_DB: budgetedDatabase(env.COMMERCE_DB, budget) },
      config, signal, providerLane: 'background', fetch: options.fetch || ((input, init) => fetch(input, init)), nowMs: (options.nowMs || Date.now)() };
    if (!config.enabled || !config.contractAddress) return summary;
    if (!await ethereum111kWritesAllowed(context.env.COMMERCE_DB, config, signal)) return summary;
    await cleanupExpiredEthereumCheckouts(context);
    const recentScope = createTimedAbortScope(signal, {
      timeoutMs: RECENT_RECONCILIATION_TIMEOUT_MS, timeoutMessage: 'Recent Ethereum reconciliation timed out',
    });
    const recentContext = { ...context, signal: recentScope.signal };
    const recentPhases = [recentReceiptPhase('deliveries', context), recentReceiptPhase('claims', context), reconcileCheckoutAttempts];
    const recentBudgets = recentPhases.map(phase => {
      // A receipt phase can use one statement from the parent to resume an interrupted check.
      const limit = phase === reconcileCheckoutAttempts ? 100 : 99;
      return { limit, remaining: limit, exhausted: false, limited: false };
    });
    let head: number | undefined;
    let recentTimedOut = false;
    try {
      const headRequest = ethereumRpc(recentContext, 'eth_blockNumber', []).then((value) => { head = rpcInteger(value); });
      const results = await Promise.allSettled([
        headRequest,
        ...recentPhases.map((reconcile, index) => {
          const phaseBudget = recentBudgets[index];
          return reconcile({ ...recentContext, env: { ...env, COMMERCE_DB: budgetedDatabase(env.COMMERCE_DB, phaseBudget) } },
            summary, failures, phaseBudget);
        }),
      ]);
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      const failure = rejected.find((result) => !isSignalCancellationError(recentScope.signal, result.reason)) ?? rejected[0];
      if (failure) throw failure.reason;
    } catch (error) {
      signal.throwIfAborted();
      recentTimedOut = recentScope.timedOut() && isSignalCancellationError(recentScope.signal, error);
      if (!recentTimedOut) throw error;
      recordReconciliationOutcome(summary, 'deferred');
    } finally {
      recentScope.dispose();
      for (const phaseBudget of recentBudgets) {
        budget.remaining -= phaseBudget.limit - phaseBudget.remaining;
        budget.limited ||= phaseBudget.limited;
      }
    }
    if (head !== undefined) context.chainCheck = recentContext.chainCheck;
    head ??= rpcInteger(await ethereumRpc(context, 'eth_blockNumber', []));
    const saved = await context.env.COMMERCE_DB.prepare(`SELECT next_block, scan_end_block FROM ethereum_reconciliation_cursor WHERE chain_id = ? AND contract_address = ?`)
      .bind(config.chainId, config.contractAddress).first<{ next_block: number; scan_end_block: number | null }>();
    signal.throwIfAborted();
    const activeScan = saved?.scan_end_block != null && saved.next_block <= saved.scan_end_block;
    const lastScannedBlock = (saved?.next_block ?? config.deploymentBlock) - 1;
    const start = activeScan ? saved.next_block : Math.max(config.deploymentBlock, lastScannedBlock - REORG_WINDOW_BLOCKS);
    const scanEnd = activeScan ? saved.scan_end_block! : Math.min(head, start + 1999);
    const finish = Math.min(head, scanEnd);
    if (finish >= start) {
      try {
        const begun = activeScan || (await context.env.COMMERCE_DB.prepare(`
          INSERT INTO ethereum_reconciliation_cursor (chain_id, contract_address, next_block, scan_end_block)
          VALUES (?, ?, ?, ?) ON CONFLICT(chain_id, contract_address) DO UPDATE
          SET next_block = excluded.next_block, scan_end_block = excluded.scan_end_block
          WHERE ethereum_reconciliation_cursor.next_block = ? AND ethereum_reconciliation_cursor.scan_end_block IS ?`)
          .bind(config.chainId, config.contractAddress, start, scanEnd, saved?.next_block ?? start, saved?.scan_end_block ?? null).run()).meta.changes === 1;
        if (begun) await scanEthereumEvents(context, start, finish, scanEnd, summary, budget);
        else recordReconciliationOutcome(summary, 'deferred');
      } catch (error) {
        context.signal.throwIfAborted();
        if (!budget.exhausted) throw error;
        recordReconciliationOutcome(summary, 'deferred');
      }
    }
    if (recentTimedOut || budget.limited) Object.assign(summary, {
      stopReason: recentTimedOut ? 'time-limit' : 'item-limit', hasMore: true,
    });
    if (failures.length) throw failures[0];
    return summary;
  } catch (error) {
    if (!failures.includes(error)) recordReconciliationOutcome(summary, 'failed');
    throw error;
  } finally { reportReconciliationResult(summary, options.onResult); }
}
