import { z } from 'zod';
import { parseProfileAddress } from '../../../../shared/profileD1.js';
import { ethereumCommerceRoutes as routes } from '../../../../shared/api/ethereumCommerce.js';
import { validatedResult } from './httpResponse.js';
import { decodeEventLogs, type EthereumDecodedEvent } from '../../../../shared/ethereum/abi.js';
import * as nft from '../../../../shared/ethereum/nft111k.generated.js';
import { crateClaimDigest, deliveryDigest, ethereumReceiptIdsHash, ethereumSignerAddress, signDigest } from '../../../../shared/ethereum/crypto.js';
import {
  ETHEREUM_AUTHORIZATION_TTL_SECONDS, physicalCrateArtworkIds, ethereumAssetId, ethereumMetadataTokenId,
  ethereumHexQuantity, ethereumReceiptTokenId, isEthereumDeliveryKind, normalizeEthereumTokenId, type EthereumDeliveryKind,
} from '../../../../shared/ethereum/protocol.js';
import type { EthereumDeliveryPrepareResponse, EthereumClaimPrepareResponse } from '../../../../shared/ethereum/api.js';
import { EthereumApiError, readEthereumBody } from './ethereumError.js';
import { requireEthereum111kWrites } from './ethereumControl.js';
import { limitEthereumRequest, verifyEthereumSession } from './ethereumAuth.js';
import { loadEthereumAddress } from './ethereumProfile.js';
import {
  ethereumCall, ethereumRpc, ethereumTransactionHash, requireEthereumContract, rpcInteger, type EthereumContext,
} from './ethereumRuntime.js';
import {
  ethereumReceipt, ethereumTokenInfos, type EthereumTokenInfo,
} from './ethereumRead.js';
import { matchesSha256Hex, sha256Hex } from './sessionSecrets.js';
import { CommerceWriteConflict, D1CommerceRepository, commerceFieldValue, commerceKeys, type CommerceUnitOfWork } from './commerceRepository.js';
import { createDeliveryOrder, readDeliveryOrder, updateDeliveryOrder, type DeliveryOrderDocument, type DeliveryOrderKey } from './deliveryOrderStore.js';
import { commerceTimestamp } from './commerceTransactions.js';
import { isObject } from './commerceRepositorySupport.js';
import type { EthereumOrderClaim } from './deliveryOrderUpdates.js';
import { blockingEthereumCheckout, inspectEthereumCheckoutFailures, requireResolvedEthereumCheckoutFailures } from './ethereumCheckoutAttempts.js';
import { requireEthereumDeliveryConfigId, resolveEthereumDeliveryConfig } from './ethereumDeliveryConfig.js';
import {
  acknowledgeEthereumClaim, acknowledgePublishedEthereumDelivery, acknowledgeRetiredEthereumDelivery,
  deleteRetiredEthereumClaims, findEthereumCheckoutQuote, findEthereumClaim, findEthereumDelivery,
  findEthereumDeliveryRequest, findEthereumOrderClaims, findEthereumReceiptClaim, findEthereumReceiptClaims,
  insertEthereumClaims, insertEthereumDeliveryQuote, recordEthereumClaimConfirmation,
  recordEthereumDeliveryConfirmation, recheckEthereumClaimOrder, renewEthereumDeliveryQuote, retireEthereumDeliveryState,
  type EthereumClaimInput, type EthereumClaimRow, type EthereumClaimWithOrder, type EthereumDeliveryRow,
} from './ethereumCommerceStore.js';
import { hasExpiredEthereumCheckout, isEthereumCheckoutAvailable } from './ethereumCheckoutStore.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decimalId = z.string().regex(/^[1-9][0-9]{0,77}$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export async function loadEthereumDelivery(context: EthereumContext, orderId: number): Promise<EthereumDeliveryRow> {
  const row = await findEthereumDelivery(context.env.COMMERCE_DB, context.config.chainId, requireEthereumContract(context), orderId);
  if (!row) throw new EthereumApiError('not-found', 'Delivery order not found.');
  return row;
}

export async function ethereumDeliveryOrderUsed(context: EthereumContext, orderId: number): Promise<boolean> {
  const result = await ethereumCall(context, nft.usedDeliveryOrders.encode(orderId));
  return nft.usedDeliveryOrders.decodeResult(result)[0];
}

export async function retireEthereumDelivery(context: EthereumContext, row: EthereumDeliveryRow, replacement?: EthereumDeliveryRow): Promise<boolean> {
  const used = await ethereumDeliveryOrderUsed(context, row.order_id);
  const status = used ? 'pending' : 'prepared';
  if (!await retireEthereumDeliveryState(context.env.COMMERCE_DB, row, status, context.nowMs, replacement)) return false;
  const retiredAtMs = Math.max(context.nowMs, row.updated_at_ms + 1);
  const projection = await projectPendingEthereumDelivery(context, { ...row, status,
    published_at_ms: null, updated_at_ms: retiredAtMs });
  if (used || projection === 'superseded') return false;
  return acknowledgeRetiredEthereumDelivery(context.env.COMMERCE_DB, row, retiredAtMs);
}

type OrderRow = EthereumDeliveryRow | EthereumClaimRow;

function expectEthereumRow(unit: CommerceUnitOfWork, row: OrderRow) {
  unit.expectEthereumState({
    chainId: row.chain_id, contractAddress: row.contract_address, status: row.status, transactionHash: row.transaction_hash,
    blockNumber: row.block_number, blockHash: row.block_hash, updatedAtMs: row.updated_at_ms,
    ...('receipt_id' in row ? { kind: 'claim' as const, id: row.receipt_id, orderId: row.order_id, claimId: row.claim_id }
      : { kind: 'delivery' as const, id: String(row.order_id) }),
  });
}

export class EthereumOrderIdentityConflict extends EthereumApiError {
  constructor(readonly orderId: number) {
    super('failed-precondition', 'Delivery order identity conflict.');
  }
}

async function withEthereumOrder(context: EthereumContext, row: EthereumDeliveryRow | EthereumClaimWithOrder,
  project: (unit: CommerceUnitOfWork, key: DeliveryOrderKey, order: DeliveryOrderDocument | null) => Promise<void | 'missing'>) {
  const db = context.env.COMMERCE_DB;
  const repository = new D1CommerceRepository(db);
  const key = commerceKeys.deliveryOrder(context.config.dropId, String(row.order_id));
  const apply = () => repository.run(context.nowMs, async unit => {
    const order = await readDeliveryOrder({ repository, signal: context.signal }, key, unit);
    if (order && (order.data.source !== 'ethereum' || order.data.chainId !== row.chain_id ||
      order.data.contractAddress !== row.contract_address || !row.wallet || order.data.owner !== row.wallet)) {
      throw new EthereumOrderIdentityConflict(row.order_id);
    }
    expectEthereumRow(unit, row);
    return project(unit, key, order);
  });
  for (let attempt = 0; ; attempt++) {
    try {
      return await apply() ?? 'applied';
    } catch (error) {
      if (!(error instanceof CommerceWriteConflict)) throw error;
      context.signal.throwIfAborted();
      const current = 'receipt_id' in row
        ? await findEthereumReceiptClaim(db, row.chain_id, row.contract_address, row.receipt_id)
        : await findEthereumDelivery(db, row.chain_id, row.contract_address, row.order_id);
      if (!current || current.updated_at_ms !== row.updated_at_ms || current.order_id !== row.order_id ||
        current.status !== row.status || current.transaction_hash !== row.transaction_hash ||
        current.block_number !== row.block_number || current.block_hash !== row.block_hash ||
        'claim_id' in row && (!('claim_id' in current) || current.claim_id !== row.claim_id)) return 'superseded';
      if (attempt > 0) throw error;
    }
  }
}

function projectPendingEthereumDelivery(context: EthereumContext, row: EthereumDeliveryRow) {
  return withEthereumOrder(context, row, async (unit, key, existing) => {
    if (!existing) return;
    const { status, irlClaims } = existing.data;
    if (status === 'processing' && Array.isArray(irlClaims) && !irlClaims.length) return;
    await updateDeliveryOrder(unit, key, { status: 'processing', irlClaims: [] });
  });
}

async function authorizationDeadline(context: EthereumContext): Promise<number> {
  const block = await ethereumRpc(context, 'eth_getBlockByNumber', ['latest', false]);
  if (!block || typeof block !== 'object' || !('timestamp' in block)) throw new EthereumApiError('unavailable', 'Ethereum block time is unavailable.');
  const chainTime = rpcInteger(block.timestamp);
  const now = Math.floor(context.nowMs / 1000);
  const deadline = Math.min(now, chainTime) + ETHEREUM_AUTHORIZATION_TTL_SECONDS;
  if (deadline <= now || deadline <= chainTime) throw new EthereumApiError('unavailable', 'Ethereum block time is stale. Try again when the chain is advancing.');
  return deadline;
}

function requireRedemptionSigning(context: EthereumContext): void {
  if (context.env.ETHEREUM_111K_REDEMPTION_SIGNING_ENABLED !== 'true') {
    throw new EthereumApiError('unavailable', '111k Ethereum redemptions are temporarily paused.');
  }
}

async function signerSecret(context: EthereumContext): Promise<string> {
  const secret = context.env.ETHEREUM_111K_SIGNER_SECRET?.trim();
  if (!secret) throw new EthereumApiError('unavailable', 'Ethereum delivery signing is not configured.');
  let address: string;
  try { address = ethereumSignerAddress(secret); } catch { throw new EthereumApiError('unavailable', 'Ethereum delivery signing is not configured.'); }
  const [expected] = nft.quoteSigner.decodeResult(await ethereumCall(context, nft.quoteSigner.encode()));
  if (address !== expected) throw new EthereumApiError('unavailable', 'Ethereum delivery signing is not configured for this collection.');
  return secret;
}

type EthereumDeliveryItem = EthereumTokenInfo & { kind: EthereumDeliveryKind };

function deliveryItems(row: EthereumDeliveryRow): EthereumDeliveryItem[] {
  const value: unknown = JSON.parse(row.items_json);
  if (!Array.isArray(value) || !value.length || value.length > 50 || value.some((item) =>
    !item || typeof item.tokenId !== 'string' || !isEthereumDeliveryKind(item.kind) ||
    !Number.isSafeInteger(item.displayId) || item.displayId < 1 || item.owner !== row.wallet)) {
    throw new EthereumApiError('unavailable', 'Stored delivery data is invalid.');
  }
  return value as EthereumDeliveryItem[];
}

function deliveryReceiptIds(items: EthereumDeliveryItem[]): string[] {
  return items.map((item) => ethereumReceiptTokenId(item.kind, item.displayId));
}

async function prepareEthereumDelivery(request: Request, context: EthereumContext): Promise<EthereumDeliveryPrepareResponse> {
  const session = await verifyEthereumSession(request, context);
  await limitEthereumRequest(request, context, `delivery:${session.wallet}`, context.env.STAFF_AUTH_SESSION_RATE_LIMITER);
  const body = await readEthereumBody(request, context.signal, z.object({
    tokenIds: z.array(decimalId).min(1).max(50), addressId: z.string().regex(/^[A-Za-z0-9]{20}$/), requestId: z.string().regex(UUID),
  }).strict());
  return validatedResult(routes.deliveryPrepare, {
    ...body, wallet: session.wallet, chainId: context.config.chainId, contractAddress: requireEthereumContract(context),
  }, await prepareEthereumDeliveryQuote(context, session.wallet, body));
}

export async function prepareEthereumDeliveryQuote(context: EthereumContext, wallet: string,
  body: { tokenIds: string[]; addressId: string; requestId: string },
  checkout?: { checkoutId: string; items: readonly Pick<EthereumTokenInfo, 'tokenId' | 'kind' | 'displayId'>[] }): Promise<EthereumDeliveryPrepareResponse> {
  requireRedemptionSigning(context);
  const ids = body.tokenIds.map(normalizeEthereumTokenId);
  if (ids.some((id) => id === null) || new Set(ids).size !== ids.length) throw new EthereumApiError('invalid-argument', 'Choose distinct owned artworks, crates or relics.');
  const tokenIds = ids as string[];
  const contractAddress = requireEthereumContract(context);
  const secret = await signerSecret(context);
  const loadPrepared = () => checkout
    ? findEthereumCheckoutQuote(context.env.COMMERCE_DB, checkout.checkoutId)
    : findEthereumDeliveryRequest(context.env.COMMERCE_DB, context.config.chainId, contractAddress, wallet, body.requestId);
  let row = await loadPrepared();
  if (row && (row.wallet !== wallet || row.chain_id !== context.config.chainId || row.contract_address !== contractAddress)) {
    throw new EthereumApiError('permission-denied', 'This checkout belongs to a different wallet or collection.');
  }
  if (row) requireEthereumDeliveryConfigId(row.config_id);
  const failures = await inspectEthereumCheckoutFailures(context, { wallet, tokenIdsJson: JSON.stringify(tokenIds) });
  requireResolvedEthereumCheckoutFailures(failures);
  const assertCheckoutAvailable = async (prepared: EthereumDeliveryRow | null) => {
    if (!await isEthereumCheckoutAvailable(context.env.COMMERCE_DB, prepared?.checkout_id ?? null, failures)) {
      const expired = prepared?.checkout_id && await hasExpiredEthereumCheckout(context.env.COMMERCE_DB, prepared.checkout_id);
      const blockingCheckoutId = expired ? null : await blockingEthereumCheckout(context, { wallet, tokenIdsJson: JSON.stringify(tokenIds) });
      throw new EthereumApiError('failed-precondition', blockingCheckoutId
        ? 'Some selected items already have a pending redemption. Return to that checkout to track or recover it.'
        : 'This checkout is already being checked or has expired. Return to it before starting again.',
      blockingCheckoutId ? { blockingCheckoutId } : undefined);
    }
  };
  await assertCheckoutAvailable(row);
  if (row && (row.address_id !== body.addressId || row.token_ids_json !== JSON.stringify(tokenIds))) {
    throw new EthereumApiError('failed-precondition', 'This delivery request was already used for a different selection.');
  }
  if (row?.status === 'confirmed') throw new EthereumApiError('failed-precondition', 'This delivery was already completed.');
  if (row && await ethereumDeliveryOrderUsed(context, row.order_id)) {
    throw new EthereumApiError('failed-precondition', 'This delivery is already onchain. Wait for its confirmation.');
  }
  const items = await ethereumTokenInfos(context, tokenIds);
  if (items.length !== tokenIds.length || items.some((item) => item.owner !== wallet || !isEthereumDeliveryKind(item.kind))) {
    throw new EthereumApiError('permission-denied', 'Only owned artworks, crates and relics can be delivered.');
  }
  if (checkout && (checkout.items.length !== items.length || checkout.items.some((item, index) =>
    item.tokenId !== items[index].tokenId || item.kind !== items[index].kind || item.displayId !== items[index].displayId))) {
    throw new EthereumApiError('failed-precondition', 'The selected items changed onchain. Start a new checkout.');
  }
  const address = await loadEthereumAddress(context, wallet, body.addressId);
  const deadline = await authorizationDeadline(context);
  if (!row) {
    const configId = await resolveEthereumDeliveryConfig(context);
    for (let attempt = 0; attempt < 16; attempt++) {
      const orderId = (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fff_ffff) || 1;
      const existing = await new D1CommerceRepository(context.env.COMMERCE_DB).get(commerceKeys.deliveryOrder(context.config.dropId, String(orderId)));
      if (existing) continue;
      const inserted = await insertEthereumDeliveryQuote(context.env.COMMERCE_DB, {
        chain_id: context.config.chainId, contract_address: contractAddress, order_id: orderId, request_id: body.requestId,
        wallet, address_id: body.addressId, address_json: JSON.stringify(address), token_ids_json: JSON.stringify(tokenIds),
        items_json: JSON.stringify(items), fee_wei: context.config.deliveryFeeWei, deadline,
        created_at_ms: context.nowMs, updated_at_ms: context.nowMs, checkout_id: checkout?.checkoutId ?? null, config_id: configId,
      }, failures);
      row = await loadPrepared();
      if (row) break;
      await assertCheckoutAvailable(row);
      if (inserted) throw new EthereumApiError('unavailable', 'Delivery preparation is temporarily unavailable.');
    }
    if (!row) throw new EthereumApiError('unavailable', 'Delivery preparation is temporarily unavailable.');
    if (row.wallet !== wallet || row.address_id !== body.addressId || row.token_ids_json !== JSON.stringify(tokenIds)) {
      throw new EthereumApiError('failed-precondition', 'This delivery request was already used for a different selection.');
    }
  } else if (row.deadline <= Math.floor(context.nowMs / 1000)) {
    await renewEthereumDeliveryQuote(context.env.COMMERCE_DB, row, deadline, context.nowMs, failures);
    row = await loadEthereumDelivery(context, row.order_id);
  }
  const storedItems = deliveryItems(row);
  if (storedItems.length !== items.length || storedItems.some((item, index) =>
    item.tokenId !== items[index].tokenId || item.kind !== items[index].kind || item.displayId !== items[index].displayId)) {
    throw new EthereumApiError('failed-precondition', 'The selected items changed onchain. Refresh your inventory and start a new delivery.');
  }
  const quote = { orderId: row.order_id, wallet: row.wallet, fee: row.fee_wei, deadline: row.deadline,
    configId: requireEthereumDeliveryConfigId(row.config_id),
    receiptIdsHash: ethereumReceiptIdsHash(deliveryReceiptIds(storedItems)) };
  await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  await assertCheckoutAvailable(row);
  const signature = signDigest(secret, deliveryDigest({ ...quote, chainId: context.config.chainId, contractAddress, tokenIds }));
  return { orderId: row.order_id, expiresAtMs: row.deadline * 1000, quote, signature,
    transaction: { to: contractAddress, chainId: context.config.chainId, value: ethereumHexQuantity(row.fee_wei),
      data: nft.redeemForDelivery.encode(tokenIds, quote, signature) } };
}

function randomClaimCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => (byte & 15).toString(16)).join('').toUpperCase();
}

async function ensureCrateClaims(context: EthereumContext, row: EthereumDeliveryRow, items: EthereumDeliveryItem[]) {
  const db = context.env.COMMERCE_DB;
  const crates = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== 'crate') continue;
    const id = ethereumReceiptTokenId(item.kind, item.displayId);
    if (crates.has(id)) throw new EthereumApiError('unavailable', 'Duplicate crate in delivery.');
    crates.set(id, item.displayId);
  }
  const existing = crates.size ? await findEthereumReceiptClaims(db, row.chain_id, row.contract_address, [...crates.keys()]) : [];
  const assigned = new Set(existing.map(claim => claim.receipt_id));
  const conflictingOrders = new Set(existing.filter(claim => claim.order_id !== row.order_id).map(claim => claim.order_id));
  for (const orderId of conflictingOrders) {
    const previous = await loadEthereumDelivery(context, orderId);
    if (!await retireEthereumDelivery(context, previous, row)) continue;
    const conflicts = existing.filter((claim) => claim.order_id === orderId);
    const deleted = await deleteRetiredEthereumClaims(db, conflicts, previous, row,
      Math.max(context.nowMs, previous.updated_at_ms + 1));
    deleted.forEach((changed, index) => { if (changed) assigned.delete(conflicts[index].receipt_id); });
  }
  const inserts: EthereumClaimInput[] = [];
  for (const [receiptId, crateId] of crates) {
    if (assigned.has(receiptId)) continue;
    const code = randomClaimCode();
    const claimId = `0x${await sha256Hex(crypto.randomUUID())}`;
    inserts.push({ receiptId, crateId, codeHash: await sha256Hex(code), code, claimId });
  }
  if (inserts.length) await insertEthereumClaims(db, row, inserts, context.nowMs);
  return crates;
}

async function publishEthereumOrder(context: EthereumContext, row: EthereumDeliveryRow, items: EthereumDeliveryItem[], receiptIds: string[]) {
  const signature = row.transaction_hash;
  if (!signature) throw new EthereumApiError('unavailable', 'Missing delivery transaction.');
  const crates = await ensureCrateClaims(context, row, items);
  const projection = await withEthereumOrder(context, row, async (unit, key, existing) => {
    const claims = await findEthereumOrderClaims(context.env.COMMERCE_DB, row);
    if (claims.length !== crates.size || claims.some(claim => crates.get(claim.receipt_id) !== claim.crate_id)) return 'missing';
    const irlClaims = claims.map((claim) => ({ code: claim.code, boxId: claim.crate_id,
      boxAssetId: ethereumAssetId(row.chain_id, row.contract_address, ethereumMetadataTokenId('crate', claim.crate_id)),
      receiptTokenId: claim.receipt_id, dudeIds: physicalCrateArtworkIds(claim.crate_id), status: claim.status }));
    for (const claim of claims) expectEthereumRow(unit, claim);
    const confirmation = { irlClaims, deliverySignature: signature, receiptTxs: [signature] };
    if (existing) {
      if (existing.data.status === 'processing' || JSON.stringify(existing.data.irlClaims) !== JSON.stringify(irlClaims) ||
        existing.data.deliverySignature !== row.transaction_hash) {
        await updateDeliveryOrder(unit, key, { ...confirmation,
          ...(existing.data.status === 'processing' ? { status: 'ready_to_ship', processedAt: commerceFieldValue.serverTimestamp() } : {}) });
      }
      return;
    }
    const addressSnapshot = parseProfileAddress(JSON.parse(row.address_json));
    if (addressSnapshot.id !== row.address_id) throw new EthereumApiError('unavailable', 'Delivery address identity conflict.');
    const kinds = { crate: 'box', relic: 'relic', artwork: 'dude' } as const;
    const orderItems = items.map(item => ({
      assetId: ethereumAssetId(row.chain_id, row.contract_address, item.tokenId), tokenId: item.tokenId,
      kind: kinds[item.kind], refId: item.displayId,
    }));
    await createDeliveryOrder(unit, key, {
      dropId: context.config.dropId, source: 'ethereum', testnet: true,
      chainId: row.chain_id, contractAddress: row.contract_address,
      deliveryId: row.order_id, owner: row.wallet, receiptOwner: row.wallet,
      status: 'ready_to_ship', addressId: row.address_id, addressSnapshot,
      itemIds: orderItems.map(item => item.assetId), items: orderItems, deliveryFeeWei: row.fee_wei,
      ...confirmation, receiptsMinted: receiptIds.length, receiptTokenIds: receiptIds,
      createdAt: commerceTimestamp(row.created_at_ms),
      processedAt: commerceFieldValue.serverTimestamp(),
    });
  });
  if (projection === 'missing') throw new EthereumApiError('failed-precondition', 'Physical crate records conflict. Contact support.');
  return projection;
}

export function requireMatchingDelivery(event: Extract<EthereumDecodedEvent, { name: 'DeliveryRedeemed' }>, row: EthereumDeliveryRow) {
  const items = deliveryItems(row);
  const expectedReceipts = deliveryReceiptIds(items);
  if (event.wallet !== row.wallet || event.fee !== row.fee_wei || JSON.stringify(event.tokenIds) !== row.token_ids_json ||
    JSON.stringify(event.receiptIds) !== JSON.stringify(expectedReceipts) || event.configId !== row.config_id) {
    throw new EthereumApiError('permission-denied', 'The transaction does not match this delivery order.');
  }
  return items;
}

type VerifiedReceipt<Row> = Awaited<ReturnType<typeof ethereumReceipt>> & { row: Row; scheduledCheck?: true };

function confirmationVersions(row: OrderRow, nowMs: number, scheduledCheck = false) {
  const updatedAtMs = Math.max(nowMs, row.updated_at_ms + 1);
  // Only the scheduled lookup can consume a check still waiting on the selected page.
  const keepCheck = !scheduledCheck && row.check_version_ms === row.updated_at_ms;
  return { updated_at_ms: updatedAtMs, check_version_ms: keepCheck ? updatedAtMs : row.check_version_ms };
}

export async function confirmEthereumDelivery(context: EthereumContext, orderId: number, transactionHash: string,
  verified?: VerifiedReceipt<EthereumDeliveryRow>): Promise<{ status: 'pending' | 'confirmed'; confirmations: number; orderId: number }> {
  const row = verified?.row ?? await loadEthereumDelivery(context, orderId);
  const { receipt, confirmations } = verified ?? await ethereumReceipt(context, transactionHash);
  if (!receipt) return { status: 'pending', confirmations, orderId };
  const events = decodeEventLogs(receipt.logs, row.contract_address).filter((event) => event.name === 'DeliveryRedeemed' && event.orderId === orderId);
  if (events.length !== 1 || events[0].name !== 'DeliveryRedeemed') throw new EthereumApiError('permission-denied', 'The transaction does not contain this delivery order.');
  const event = events[0];
  const items = requireMatchingDelivery(event, row);
  const ready = confirmations >= context.config.confirmationBlocks;
  const blockNumber = rpcInteger(receipt.blockNumber);
  const current: EthereumDeliveryRow = { ...row, status: ready ? 'confirmed' : 'pending', transaction_hash: transactionHash,
    block_number: blockNumber, block_hash: receipt.blockHash, verified_at_block: null,
    published_at_ms: null, ...confirmationVersions(row, context.nowMs, verified?.scheduledCheck) };
  if (!await recordEthereumDeliveryConfirmation(context.env.COMMERCE_DB, row, current)) {
    return { status: 'pending', confirmations: 0, orderId };
  }
  const projection = ready ? await publishEthereumOrder(context, current, items, event.receiptIds)
    : await projectPendingEthereumDelivery(context, current);
  if (projection === 'superseded') return { status: 'pending', confirmations: 0, orderId };
  if (ready) {
    const acknowledged = await acknowledgePublishedEthereumDelivery(context.env.COMMERCE_DB, current,
      context.nowMs, blockNumber + confirmations - 1);
    if (!acknowledged) return { status: 'pending', confirmations: 0, orderId };
  }
  return { status: ready ? 'confirmed' : 'pending', confirmations, orderId };
}

async function prepareEthereumClaim(request: Request, context: EthereumContext): Promise<EthereumClaimPrepareResponse> {
  const session = await verifyEthereumSession(request, context);
  await limitEthereumRequest(request, context, `claim:${session.wallet}`, context.env.STAFF_AUTH_SESSION_RATE_LIMITER);
  const body = await readEthereumBody(request, context.signal, z.object({ code: z.string().min(1).max(64), receiptId: decimalId }).strict());
  requireRedemptionSigning(context);
  const contractAddress = requireEthereumContract(context);
  const claim = await findEthereumReceiptClaim(context.env.COMMERCE_DB, context.config.chainId, contractAddress, body.receiptId);
  const code = body.code.replace(/[\s-]/g, '').toUpperCase();
  if (!claim || !await matchesSha256Hex(code, claim.code_hash)) throw new EthereumApiError('invalid-argument', 'This code does not match the selected crate receipt.');
  if (claim.status === 'claimed') throw new EthereumApiError('failed-precondition', 'This crate receipt has already been claimed.');
  const [info] = await ethereumTokenInfos(context, [body.receiptId]);
  if (!info || info.kind !== 'crate_receipt' || info.displayId !== claim.crate_id || info.owner !== session.wallet) {
    throw new EthereumApiError('permission-denied', 'You must own the matching crate receipt.');
  }
  const delivery = await loadEthereumDelivery(context, claim.order_id);
  if (!delivery.transaction_hash || (await confirmEthereumDelivery(context, claim.order_id, delivery.transaction_hash)).status !== 'confirmed') {
    throw new EthereumApiError('failed-precondition', 'The physical order is still confirming.');
  }
  const deadline = await authorizationDeadline(context);
  const secret = await signerSecret(context);
  await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  const signature = signDigest(secret, crateClaimDigest({ chainId: context.config.chainId,
    contractAddress, wallet: session.wallet, receiptId: body.receiptId, claimId: claim.claim_id, deadline }));
  return validatedResult(routes.claimPrepare, { ...body, wallet: session.wallet, chainId: context.config.chainId, contractAddress }, {
    claimId: claim.claim_id, receiptId: body.receiptId, deadline, expiresAtMs: deadline * 1000, signature,
    transaction: { to: contractAddress, chainId: context.config.chainId, value: '0x0',
      data: nft.claimCrateReceipt.encode(body.receiptId, claim.claim_id, deadline, signature) },
  });
}

function isOrderClaim(value: unknown): value is EthereumOrderClaim {
  return isObject(value) && Number.isSafeInteger(value.boxId) && typeof value.code === 'string' &&
    (value.receiptTokenId === undefined || typeof value.receiptTokenId === 'string') &&
    (value.status === 'available' || value.status === 'pending' || value.status === 'claimed');
}

export async function projectEthereumClaim(context: EthereumContext, row: EthereumClaimWithOrder) {
  const projection = await withEthereumOrder(context, row, async (unit, key, order) => {
    const claims = order?.data.irlClaims;
    if (!Array.isArray(claims) || !claims.every(isOrderClaim)) return 'missing';
    const matches = claims.filter(claim => claim.boxId === row.crate_id || claim.receiptTokenId === row.receipt_id);
    const claim = matches[0];
    if (matches.length !== 1 || claim.boxId !== row.crate_id || claim.code !== row.code ||
      claim.receiptTokenId !== undefined && claim.receiptTokenId !== row.receipt_id) return 'missing';
    if (claim.status !== row.status) {
      await updateDeliveryOrder(unit, key, { irlClaims: claims.map(item => item === claim ? { ...claim, status: row.status } : item) });
    }
  });
  if (projection === 'missing') await recheckEthereumClaimOrder(context.env.COMMERCE_DB, row);
  return projection;
}

export async function confirmEthereumClaim(context: EthereumContext, claimId: string, transactionHash: string,
  verified?: VerifiedReceipt<EthereumClaimRow>): Promise<{ status: 'pending' | 'confirmed'; confirmations: number }> {
  const contract = requireEthereumContract(context);
  let row = verified?.row ?? await findEthereumClaim(context.env.COMMERCE_DB, context.config.chainId, contract, claimId);
  const { receipt, confirmations } = verified ?? await ethereumReceipt(context, transactionHash);
  if (!receipt) {
    if (!row) throw new EthereumApiError('not-found', 'Crate claim not found.');
    return { status: 'pending', confirmations };
  }
  const events = decodeEventLogs(receipt.logs, contract).filter((event) => event.name === 'CrateReceiptClaimed' && event.claimId === claimId);
  const event = events[0];
  if (events.length !== 1 || event.name !== 'CrateReceiptClaimed') {
    throw new EthereumApiError('permission-denied', 'The transaction does not match this crate claim.');
  }
  row ??= await findEthereumReceiptClaim(context.env.COMMERCE_DB, context.config.chainId, contract, event.receiptId);
  if (!row) throw new EthereumApiError('not-found', 'Crate claim not found.');
  const expectedIds = physicalCrateArtworkIds(row.crate_id).map((id) => ethereumMetadataTokenId('artwork_receipt', id));
  if (event.receiptId !== row.receipt_id ||
    JSON.stringify(event.receiptIds) !== JSON.stringify(expectedIds)) throw new EthereumApiError('permission-denied', 'The transaction does not match this crate claim.');
  const ready = confirmations >= context.config.confirmationBlocks;
  const blockNumber = rpcInteger(receipt.blockNumber);
  const currentClaim = await recordEthereumClaimConfirmation(context.env.COMMERCE_DB, row, {
    ...row, contract_address: contract, claim_id: claimId, status: ready ? 'claimed' : 'pending',
    transaction_hash: transactionHash, block_number: blockNumber, block_hash: receipt.blockHash,
    ...confirmationVersions(row, context.nowMs, verified?.scheduledCheck),
  });
  if (!currentClaim) return { status: 'pending', confirmations: 0 };
  const projection = await projectEthereumClaim(context, currentClaim);
  if (projection !== 'applied') return { status: 'pending', confirmations: projection === 'missing' ? confirmations : 0 };
  if (ready) {
    const acknowledged = await acknowledgeEthereumClaim(context.env.COMMERCE_DB, currentClaim, blockNumber + confirmations - 1);
    if (!acknowledged) return { status: 'pending', confirmations: 0 };
  }
  return { status: ready ? 'confirmed' : 'pending', confirmations };
}

export async function ethereumCommerce(request: Request, context: EthereumContext, path: string) {
  if (path === routes.deliveryPrepare.path || path === routes.deliveryConfirm.path ||
    path === routes.claimPrepare.path || path === routes.claimConfirm.path) {
    await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  }
  if (path === routes.deliveryPrepare.path) return prepareEthereumDelivery(request, context);
  if (path === routes.claimPrepare.path) return prepareEthereumClaim(request, context);
  const session = await verifyEthereumSession(request, context);
  if (path === routes.deliveryConfirm.path) {
    const body = await readEthereumBody(request, context.signal, z.object({ orderId: z.number().int().positive().max(2147483647), transactionHash: hash }).strict());
    const row = await loadEthereumDelivery(context, body.orderId);
    if (row.wallet !== session.wallet) throw new EthereumApiError('permission-denied', 'This delivery belongs to a different wallet.');
    return validatedResult(routes.deliveryConfirm, body,
      await confirmEthereumDelivery(context, body.orderId, ethereumTransactionHash(body.transactionHash)));
  }
  const body = await readEthereumBody(request, context.signal, z.object({ claimId: hash, transactionHash: hash }).strict());
  return validatedResult(routes.claimConfirm, body,
    await confirmEthereumClaim(context, body.claimId.toLowerCase(), ethereumTransactionHash(body.transactionHash)));
}
