import { ETHEREUM_EVENT_TOPICS, encodeAbi, encodeCall, type EthereumLog } from '../../shared/ethereum/abi';
import { dmxSalePaths, DMX_MAINNET_COLLECTION, DMX_SALE_MAX_REMAINING, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, validDmxUnitPrice, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DMX_TIER_COUNT, type DmxDiscountQuote } from '../../shared/ethereum/dmxDiscounts';
import { ethereumHexQuantity, normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { unpadLegacyDmxNonceFloor, validDmxNonce, validDmxSubmissionAnchor, validHash, type DmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { ethereumTransactionMatchesIntent, readTransaction, type WalletTransaction } from './recovery';
import type { EthereumTransaction } from './wallet';
import { requestEthereumJson } from './request';
import { ethereumStorageKeys, readEthereumStorage, writeEthereumStorage } from './state';
import { ethereumChainId } from './wallet';

const purchaseTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const discountTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('DiscountApplied(address,uint256,uint256,uint256,uint256,bytes32)')));
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const address = (value: unknown) => normalizeEthereumAddress(value)?.replace(/^0x0{40}$/, '') || null;

export const dmxSaleConfigKey = (chainId: DmxSaleChainId | null) => ['dmx-sale', 'config', chainId] as const;
export const dmxInventoryKey = (scope: string | null) => ['dmx-sale', 'inventory', scope] as const;
export const dmxReceiptsKey = (scope: string | null) => ['dmx-sale', 'receipts', scope] as const;
export const dmxControllerScope = (sale: DmxSaleConfig) => `dmx-sale:${sale.chainId}:${sale.collectionAddress}:${sale.controllerAddress}`;

export class DmxInvalidConfig extends Error {}
class DmxInvalidPurchase extends Error {
  constructor() { super('Invalid DMX purchase record. Check wallet activity before trying again.'); }
}

export async function fetchDmxSaleConfig(signal: AbortSignal, chainId: DmxSaleChainId = 11155111): Promise<DmxSaleConfig> {
  const {response, value} = await requestEthereumJson(dmxSalePaths(chainId).config, {signal});
  if (response.status === 404 || response.status === 410) throw new DmxInvalidConfig('DMX card sale not configured.');
  if (chainId === 1 && response.status === 409 && record(value) && record(value.error) && value.error.code === 'failed-precondition') {
    throw new DmxInvalidConfig('DMX card sale does not match the deployment.');
  }
  if (!response.ok) throw new Error('Couldn’t load the DMX card sale. Please try again.');
  if (!record(value)) throw new DmxInvalidConfig('Invalid DMX card sale configuration.');
  const collectionAddress = address(value.collectionAddress);
  const controllerAddress = address(value.controllerAddress);
  const hasPurchases = chainId === 1 ? value.hasPurchases : undefined;
  const storefrontVisible = chainId === 1 ? value.storefrontVisible : undefined;
  if (value.chainId !== chainId || !collectionAddress || chainId === 1 && collectionAddress !== DMX_MAINNET_COLLECTION || value.controllerAddress !== null && !controllerAddress ||
    typeof value.saleOpen !== 'boolean' || !validDmxUnitPrice(value.priceWei, value.saleOpen) ||
    value.v3 !== undefined && (chainId !== 1 || value.v3 !== true || !controllerAddress) ||
    storefrontVisible !== undefined && typeof storefrontVisible !== 'boolean' ||
    hasPurchases !== undefined && (typeof hasPurchases !== 'boolean' || hasPurchases && (!controllerAddress || value.priceWei === '0')) ||
    value.maxQuantity !== DMX_SALE_MAX_QUANTITY || value.saleOpen && !controllerAddress ||
    typeof value.remaining !== 'number' || !Number.isInteger(value.remaining) || value.remaining < 0 || value.remaining > DMX_SALE_MAX_REMAINING) {
    throw new DmxInvalidConfig('Invalid DMX card sale configuration.');
  }
  const stripe = value.stripeCheckout;
  if (stripe !== undefined && (!record(stripe) || typeof stripe.enabled !== 'boolean' ||
    typeof stripe.unitAmountCents !== 'number' || !Number.isInteger(stripe.unitAmountCents) || stripe.unitAmountCents < 50 ||
    stripe.unitAmountCents > 99_999_999)) throw new DmxInvalidConfig('Invalid DMX payment configuration.');
  return { chainId, collectionAddress, controllerAddress, priceWei: value.priceWei,
    ...(value.v3 === true && { v3: true as const }),
    maxQuantity: value.maxQuantity, remaining: value.remaining, saleOpen: value.saleOpen, ...(hasPurchases !== undefined && {hasPurchases}),
    ...(typeof storefrontVisible === 'boolean' && {storefrontVisible}),
    ...(record(stripe) && { stripeCheckout: { enabled: stripe.enabled as boolean, unitAmountCents: stripe.unitAmountCents as number } }) };
}

export async function fetchDmxInventory(owner: string, expected: number[], signal: AbortSignal, chainId: DmxSaleChainId = 11155111) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const snapshot = await fetchInventoryPages(owner, expected, signal, chainId);
    if (snapshot) return snapshot;
  }
  throw new Error('The card inventory changed while loading. Please try again.');
}

async function fetchInventoryPages(owner: string, expected: number[], signal: AbortSignal, chainId: DmxSaleChainId) {
  let anchor: {number: number; hash: string | undefined} | undefined;
  const ids = new Set<number>();
  const cursors = new Set<string>();
  const unchecked = new Set(expected);
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const expectedIds = [...unchecked].slice(0, DMX_SALE_MAX_QUANTITY);
    const params = new URLSearchParams({ wallet: owner });
    if (cursor) params.set('cursor', cursor);
    if (expectedIds.length) params.set('expectedIds', expectedIds.join(','));
    if (anchor?.hash) {
      params.set('blockNumber', String(anchor.number));
      params.set('blockHash', anchor.hash);
      if (!cursor) params.set('expectedOnly', 'true');
    }
    const {response, value} = await requestEthereumJson(`${dmxSalePaths(chainId).inventory}?${params}`, {signal});
    if (!response.ok || !record(value)) {
      const code = record(value) && record(value.error) ? value.error.code : undefined;
      if ((response.status === 409 && code === 'aborted') || (anchor?.hash && response.status === 400 && code === 'invalid-argument')) return null;
      throw new Error('Couldn’t load the DMX card sale. Please try again.');
    }
    const hash = value.observedBlockHash;
    if (typeof value.observedBlock !== 'number' || !Number.isSafeInteger(value.observedBlock) || value.observedBlock < 0 ||
      hash !== undefined && !validHash(hash) ||
      !Array.isArray(value.items) || !value.items.every(item => record(item) && isTarotTokenId(item.tokenId)) ||
      !(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && value.nextCursor.length <= 4096)) {
      throw new Error('Invalid DMX card inventory.');
    }
    const pageHash = typeof hash === 'string' ? hash.toLowerCase() : undefined;
    if (anchor && (anchor.number !== value.observedBlock || anchor.hash !== pageHash)) return null;
    for (const id of expectedIds) unchecked.delete(id);
    for (const {tokenId} of value.items) {
      ids.add(tokenId);
      unchecked.delete(tokenId);
    }
    const expectedOnly: boolean = anchor !== undefined && cursor === null;
    anchor = {number: value.observedBlock, hash: pageHash};
    cursor = expectedOnly ? null : value.nextCursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error('Invalid DMX inventory pagination.');
      cursors.add(cursor);
    }
  } while (cursor || unchecked.size);
  return {ids: [...ids], observedBlock: anchor.number};
}

export type DmxDiscount = {tierId: number; revision: string; proof: string[]; unitPriceWei: string};
export type DmxPurchaseQuote = {quantity: number; unitPriceWei?: string; transaction?: EthereumTransaction; discount?: DmxDiscount};

export function dmxSavedUnitPrice({quantity, unitPriceWei, transaction, discount}: DmxPurchaseQuote): string {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > DMX_SALE_MAX_QUANTITY ||
    transaction && (typeof transaction.value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(transaction.value))) {
    throw new Error('Invalid saved DMX purchase terms.');
  }
  const total = transaction ? BigInt(transaction.value) : undefined;
  const count = BigInt(quantity);
  const price = unitPriceWei ?? (total === undefined ? DMX_SALE_PRICE_WEI : (total / count).toString());
  if (!validDmxUnitPrice(price, true) || total !== undefined && BigInt(price) * count !== total ||
    discount !== undefined && (!discount || discount.unitPriceWei !== price ||
      !Number.isInteger(discount.tierId) || discount.tierId < 0 || discount.tierId >= DMX_TIER_COUNT ||
      typeof discount.revision !== 'string' || !/^[1-9][0-9]{0,77}$/.test(discount.revision) ||
      BigInt(discount.revision) >= 1n << 256n || !Array.isArray(discount.proof) || discount.proof.length > 32 || !discount.proof.every(validHash))) {
    throw new Error('Invalid saved DMX purchase price.');
  }
  return price;
}

export function dmxPurchaseTransaction(config: DmxSaleConfig, order: DmxPurchaseQuote): EthereumTransaction {
  const unitPriceWei = dmxSavedUnitPrice(order);
  const {discount} = order;
  if (discount && !config.v3) throw new Error('This sale does not support mint discounts.');
  const data = discount
    ? encodeCall('buyDiscounted(uint256,uint256,uint256,bytes32[])', ['uint256', 'uint256', 'uint256', 'bytes32[]'],
      [order.quantity, discount.tierId, discount.revision, discount.proof])
    : encodeCall('buy(uint256)', ['uint256'], [order.quantity]);
  const expected = {to: config.controllerAddress!, chainId: config.chainId, data,
    value: ethereumHexQuantity(BigInt(unitPriceWei) * BigInt(order.quantity))};
  if (order.transaction && (order.transaction.chainId !== config.chainId || !ethereumTransactionMatchesIntent(order.transaction, expected))) {
    throw new Error('The saved DMX purchase terms have changed.');
  }
  return expected;
}

export function dmxBuy(config: DmxSaleConfig, quantity: number, discount?: DmxDiscount) {
  if (!config.controllerAddress || !config.saleOpen || !validDmxUnitPrice(config.priceWei, true) || !Number.isInteger(quantity) ||
    quantity < 1 || quantity > Math.min(config.maxQuantity, config.remaining)) throw new Error('This quantity is unavailable.');
  if (discount && BigInt(discount.unitPriceWei) >= BigInt(config.priceWei)) throw new Error('Invalid mint discount.');
  return dmxPurchaseTransaction(config, {quantity, unitPriceWei: discount?.unitPriceWei ?? config.priceWei, discount});
}

export function dmxPurchaseGas(estimate: bigint): bigint {
  const cap = 16_777_216n;
  if (estimate > cap) throw new Error('This purchase exceeds the transaction gas limit.');
  const padded = estimate + estimate / 4n + 100_000n;
  return padded < cap ? padded : cap;
}

export type DmxPurchase = DmxPurchaseQuote & {
  hash: string; submittedAt: number; cardIds: number[]; settled: boolean;
  blockNumber?: number; blockHash?: string; nonce?: string; replacementHash?: string; failed?: boolean;
  replacementEnvelopeHash?: string; consumedBy?: string;
  eventOrdinal?: number; journalEvent?: number;
  walletHash?: string;
  submissionBlock?: number; submissionBlockHash?: string; submissionNonceFloor?: string; requestId?: string; sender?: string; envelopeHash?: string; manualPaymentFor?: string;
};
export const dmxTrackingLifetime = 24 * 60 * 60_000;

export function dmxReceiptConflictsWithQuote(receipt: Pick<DmxPurchase, 'blockNumber' | 'blockHash'>,
  quote: Pick<DmxDiscountQuote, 'blockNumber' | 'blockHash'>): boolean {
  return receipt.blockNumber !== undefined && (receipt.blockNumber > quote.blockNumber ||
    receipt.blockNumber === quote.blockNumber && receipt.blockHash !== quote.blockHash);
}

type OwnedSnapshot = { ids: number[]; observedBlock: number; receiptCheck?: { ids: number[]; block: number } };

export function readDmxOwned(scope: string): OwnedSnapshot | undefined {
  const saved = readEthereumStorage<OwnedSnapshot>(`${scope}:owned`);
  return saved && Array.isArray(saved.ids) && saved.ids.every(isTarotTokenId) &&
    Number.isSafeInteger(saved.observedBlock) && saved.observedBlock >= 0 &&
    (saved.receiptCheck === undefined || Array.isArray(saved.receiptCheck?.ids) && saved.receiptCheck.ids.every(isTarotTokenId) &&
      Number.isSafeInteger(saved.receiptCheck.block) && saved.receiptCheck.block >= 0) ? saved : undefined;
}

export function reconcileDmxOwnership(owned: OwnedSnapshot, purchases: DmxPurchase[], previous?: OwnedSnapshot): OwnedSnapshot {
  if (previous && previous.observedBlock > owned.observedBlock) return previous;
  const newer = purchases.filter(p => p.blockNumber !== undefined && p.blockNumber > owned.observedBlock).flatMap(p => p.cardIds);
  return { ids: dmxInventoryOrder([...newer, ...owned.ids], purchases.flatMap(p => p.cardIds)), observedBlock: owned.observedBlock };
}

export function dmxPurchaseKey(row: Pick<DmxPurchase, 'hash' | 'journalEvent'>): string {
  return row.journalEvent ? `${row.hash}#${row.journalEvent}` : row.hash;
}

export function saveDmxPurchase(scope: string, key: string, purchase: DmxPurchase | null, requirePersistence = false) {
  writeEthereumStorage(`${scope}:purchase:${purchase ? dmxPurchaseKey(purchase) : key}`, purchase, requirePersistence);
}

export function persistDmxReceipt(scope: string, previous: DmxPurchase | undefined, next: DmxPurchase, requirePersistence = false) {
  if (!validDmxPurchase(next)) throw new DmxInvalidPurchase();
  const priorIds = previous?.cardIds ?? [];
  if (priorIds.join(',') !== next.cardIds.join(',') || next.settled && !previous?.settled && next.cardIds.length) {
    const owned = readDmxOwned(scope) ?? {ids: [], observedBlock: 0};
    const receiptBlock = next.blockNumber ?? previous?.blockNumber ?? 0;
    const ids = receiptBlock > owned.observedBlock
      ? [...new Set([...next.cardIds, ...owned.ids.filter(id => !priorIds.includes(id))])] : owned.ids;
    const receiptCheck = {ids: [...new Set([...(owned.receiptCheck?.ids ?? []), ...priorIds, ...next.cardIds])],
      block: Math.max(owned.receiptCheck?.block ?? 0, receiptBlock)};
    writeEthereumStorage(`${scope}:owned`, {...owned, ids, receiptCheck}, requirePersistence);
  }
  saveDmxPurchase(scope, next.hash, next, requirePersistence);
}

export type DmxPaymentIdentity = { sender: string; nonce: string; envelopeHash: string;
  delivery?: {blockHash: string; blockNumber: number; ordinal: number; groups: number[][]; order?: DmxPurchaseQuote} };
type PaymentIdentity = DmxPaymentIdentity;

function normalizeRelayerReplacement(order: DmxPurchase, buyer: string): DmxPurchase {
  if (!order.sender || order.sender === buyer || !order.replacementHash || order.replacementHash === order.hash ||
    order.replacementEnvelopeHash && order.replacementEnvelopeHash === order.envelopeHash) return order;
  if (order.settled && order.blockHash && !order.failed && !order.cardIds.length) {
    return { ...order, consumedBy: order.replacementHash, replacementHash: undefined };
  }
  return { ...order, cardIds: [], settled: false, failed: false, replacementHash: undefined, blockNumber: undefined, blockHash: undefined };
}

function sameSenderNonce(order: DmxPurchase, buyer: string, identity?: PaymentIdentity): boolean {
  return identity !== undefined && order.nonce !== undefined && (order.sender ?? buyer) === identity.sender &&
    BigInt(order.nonce) === BigInt(identity.nonce);
}

type DmxTransport = Partial<Pick<DmxPaymentIdentity, 'sender' | 'nonce' | 'envelopeHash'>>;

export function dmxSameEnvelope(original: DmxTransport, candidate: DmxTransport): boolean {
  return !!original.sender && original.sender === candidate.sender && !!original.nonce && !!candidate.nonce &&
    BigInt(original.nonce) === BigInt(candidate.nonce) && !!original.envelopeHash && original.envelopeHash === candidate.envelopeHash;
}

export type DmxEventEvidence = {blockHash: string; groups?: number[][]; cardIds?: number[]};

export function dmxMatchesEvent(row: DmxPurchase, hash: string, ordinal?: number, evidence?: DmxEventEvidence): boolean | undefined {
  if ((row.replacementHash ?? row.hash) !== hash) return false;
  if (evidence && (!row.blockHash || row.blockHash !== evidence.blockHash)) return undefined;
  const sameCards = (cards: number[]) => cards.length === row.cardIds.length && cards.every((id, i) => row.cardIds[i] === id);
  let recorded = row.eventOrdinal;
  if (!row.failed && row.cardIds.length === row.quantity) {
    if (evidence?.groups) {
      const index = evidence.groups.findIndex(sameCards);
      if (index < 0 || recorded !== undefined && recorded !== index + 1) return undefined;
      recorded = index + 1;
    }
    if (evidence?.cardIds) {
      const matches = sameCards(evidence.cardIds);
      if (recorded && ordinal && matches !== (recorded === ordinal)) return undefined;
      return matches;
    }
  }
  if (!ordinal) return true;
  return recorded === undefined ? undefined : ordinal === recorded;
}

function discountTerms({discount, quantity}: DmxPurchaseQuote) {
  return discount && encodeAbi(['uint256', 'uint256', 'uint256', 'uint256'],
    [discount.tierId, discount.revision, quantity, discount.unitPriceWei]);
}

export function dmxOwnsPayment(order: DmxPurchase, hash: string, buyer: string, identity?: PaymentIdentity, event?: DmxEventEvidence & {ordinal?: number}): boolean {
  const prior = normalizeRelayerReplacement(order, buyer);
  const delivery = identity?.delivery ?? event;
  if (delivery && (prior.replacementHash ?? prior.hash) === hash) {
    if (prior.settled && !prior.failed && prior.blockHash === delivery.blockHash && prior.cardIds.length === prior.quantity) {
      const same = dmxMatchesEvent(prior, hash, delivery.ordinal, delivery);
      if (same !== undefined) return same;
    }
    const selected = identity?.delivery?.order;
    if (selected && (!prior.settled || prior.failed) &&
      (prior.quantity !== selected.quantity || discountTerms(prior) !== discountTerms(selected))) return false;
    const groups = delivery.groups;
    if (!prior.settled && groups && delivery.ordinal && groups[delivery.ordinal - 1]?.length !== prior.quantity &&
      groups.filter(g => g.length === prior.quantity).length === 1) return false;
  }
  if (order.hash === hash || order.walletHash === hash) return true;
  if (prior.consumedBy) return false;
  if (prior.replacementHash === hash) return true;
  return !!identity && (dmxSameEnvelope(prior, identity) || sameSenderNonce(prior, buyer, identity) && (!prior.sender || prior.sender === buyer));
}

export function dmxUnattributedRelayer(order: DmxPurchase, buyer: string, identity?: PaymentIdentity, candidateHash?: string): boolean {
  if (!order.sender || order.sender === buyer) return false;
  const prior = normalizeRelayerReplacement(order, buyer);
  if (!identity) return !!prior.consumedBy || !prior.settled;
  if (!sameSenderNonce(prior, buyer, identity)) return false;
  if (prior.consumedBy) return candidateHash === undefined || prior.consumedBy === candidateHash;
  return !prior.settled && prior.envelopeHash !== identity.envelopeHash;
}

export function validDmxJournalEntry({submittedAt, quantity, walletHash}: Pick<DmxPurchase, 'submittedAt' | 'quantity' | 'walletHash'>) {
  return Number.isSafeInteger(submittedAt) && Number.isInteger(quantity) && quantity >= 1 && quantity <= DMX_SALE_MAX_QUANTITY &&
    (walletHash === undefined || validHash(walletHash));
}

export function dmxPurchaseAnchor(row: DmxPurchase): DmxSubmissionAnchor | undefined {
  if (row.submissionBlock === undefined) return;
  return {firstBlock: row.submissionBlock, firstBlockHash: row.submissionBlockHash, nonceFloor: row.submissionNonceFloor};
}

function validDmxPurchase(row: DmxPurchase) {
  const anchor = dmxPurchaseAnchor(row);
  return validHash(row.hash) && validDmxJournalEntry(row) &&
    (row.unitPriceWei === undefined || validDmxUnitPrice(row.unitPriceWei, true)) &&
    (row.eventOrdinal === undefined || Number.isSafeInteger(row.eventOrdinal) && row.eventOrdinal > 0) &&
    (row.journalEvent === undefined || row.journalEvent === row.eventOrdinal) &&
    typeof row.settled === 'boolean' && Array.isArray(row.cardIds) && row.cardIds.length <= row.quantity &&
    row.cardIds.every(isTarotTokenId) &&
    (anchor ? validDmxSubmissionAnchor(anchor) : row.submissionBlockHash === undefined && row.submissionNonceFloor === undefined) &&
    (row.nonce === undefined || validDmxNonce(row.nonce) && row.nonce === row.nonce.toLowerCase()) &&
    (row.sender === undefined || address(row.sender) === row.sender) &&
    (row.envelopeHash === undefined || validHash(row.envelopeHash)) &&
    (row.replacementEnvelopeHash === undefined || validHash(row.replacementEnvelopeHash)) &&
    (row.consumedBy === undefined || validHash(row.consumedBy)) &&
    (row.manualPaymentFor === undefined || validHash(row.manualPaymentFor) && row.manualPaymentFor.toLowerCase() !== row.hash.toLowerCase()) &&
    (row.blockNumber === undefined || Number.isSafeInteger(row.blockNumber) && row.blockNumber >= 0 && validHash(row.blockHash));
}

export function readDmxPurchase(scope: string, key: string): DmxPurchase | undefined {
  const saved = readEthereumStorage<DmxPurchase>(`${scope}:purchase:${key}`);
  if (!saved) return;
  const submissionNonceFloor = unpadLegacyDmxNonceFloor(saved.submissionNonceFloor);
  const row = submissionNonceFloor ? {...saved, submissionNonceFloor} : saved;
  if (validDmxPurchase(row) && dmxPurchaseKey(row) === key) {
    const buyer = address(scope.slice(scope.lastIndexOf(':') + 1));
    return buyer ? normalizeRelayerReplacement(row, buyer) : row;
  }
}

export function dmxPurchases(scope: string): DmxPurchase[] {
  const prefix = `${scope}:purchase:`;
  const result: DmxPurchase[] = [];
  for (const key of ethereumStorageKeys(prefix)) {
    const purchase = readDmxPurchase(scope, key.slice(prefix.length));
    if (purchase) result.push(purchase);
  }
  return result.sort((a, b) => b.submittedAt - a.submittedAt);
}

function dmxInventoryOrder(ids: number[], recent: number[]): number[] {
  const owned = new Set(ids);
  return [...new Set([...recent.filter(id => owned.has(id)), ...ids])];
}

type ReceiptObservation = Pick<DmxPurchase, 'cardIds' | 'settled' | 'blockNumber' | 'blockHash' | 'nonce' | 'eventOrdinal' |
  'replacementHash' | 'replacementEnvelopeHash' | 'consumedBy' | 'failed' | 'sender' | 'envelopeHash'>;

function hexNumber(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
  const number = Number(BigInt(value));
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

async function finalizedHeight(provider: EIP1193Provider) {
  const block = await provider.request({ method: 'eth_getBlockByNumber', params: ['finalized', false] }).catch(() => null);
  return record(block) ? hexNumber(block.number) : null;
}

function validLog(log: unknown): log is EthereumLog {
  return record(log) && !log.removed && typeof log.address === 'string' && /^0x[0-9a-f]{40}$/i.test(log.address) &&
    typeof log.data === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(log.data) &&
    Array.isArray(log.topics) && log.topics.length <= 4 && log.topics.every(validHash);
}

function purchaseGroups(config: DmxSaleConfig, buyer: string, receipt: Record<string, unknown>, order?: DmxPurchaseQuote): number[][] | null {
  if (!config.controllerAddress || !Array.isArray(receipt.logs) || !receipt.logs.every(validLog) || receipt.logs.some(log =>
    log.transactionHash !== undefined && log.transactionHash !== receipt.transactionHash ||
    log.blockHash !== undefined && log.blockHash !== receipt.blockHash)) return null;
  if (receipt.status === '0x0') return receipt.logs.length ? null : [];
  if (receipt.status !== '0x1') return null;
  const buyerTopic = encodeAbi(['address'], [buyer]);
  const controllerTopic = encodeAbi(['address'], [config.controllerAddress]);
  const addressTopic = /^0x0{24}[0-9a-f]{40}$/i;
  let transfers: number[] = [];
  const delivered = new Set<number>();
  const groups: number[][] = [];
  const expected = order && discountTerms(order);
  const isDiscount = (log: EthereumLog | undefined) => log && address(log.address) === config.controllerAddress &&
    log.topics[0]?.toLowerCase() === discountTopic;
  for (const [index, log] of receipt.logs.entries()) {
    if (address(log.address) === config.collectionAddress && log.topics[0]?.toLowerCase() === ETHEREUM_EVENT_TOPICS.Transfer) {
      if (log.topics.length !== 4 || log.data !== '0x' || !addressTopic.test(log.topics[1]) || !addressTopic.test(log.topics[2])) return null;
      const id = Number(BigInt(log.topics[3]));
      if (log.topics[1].toLowerCase() === controllerTopic && log.topics[2].toLowerCase() === buyerTopic && isTarotTokenId(id)) {
        if (delivered.has(id)) return null;
        delivered.add(id);
        transfers.push(id);
      }
    } else if (address(log.address) === config.controllerAddress && log.topics[0]?.toLowerCase() === purchaseTopic) {
      if (log.topics.length !== 2 || !addressTopic.test(log.topics[1])) return null;
      if (log.topics[1].toLowerCase() === buyerTopic) {
        if (!transfers.length || log.data.toLowerCase() !== encodeAbi(['uint256[]'], [transfers])) return null;
        const next = receipt.logs[index + 1];
        const discount = isDiscount(next) ? next.data.slice(0, -64).toLowerCase() : undefined;
        // Keep receipt ordinals stable when one smart wallet batches different prices.
        groups.push(!order || discount === expected ? transfers : []);
      } else if (transfers.length) return null;
      transfers = [];
    } else if (isDiscount(log)) {
      const previous = receipt.logs[index - 1];
      if (!config.v3 || !previous || address(previous.address) !== config.controllerAddress ||
        previous.topics[0]?.toLowerCase() !== purchaseTopic || log.topics.length !== 2 ||
        log.topics[1].toLowerCase() !== previous.topics[1].toLowerCase() || log.data.length !== 322 ||
        log.data.slice(-64).toLowerCase() !== bytesToHex(keccak_256(hexToBytes(previous.data.slice(2))))) return null;
    }
  }
  return transfers.length ? null : groups;
}

export function dmxReceiptGroups(config: DmxSaleConfig, buyer: string, receipt: unknown, order?: DmxPurchaseQuote): number[][] | null {
  return record(receipt) ? purchaseGroups(config, buyer, receipt, order) : null;
}

export function dmxEnvelopeHash(to: string | null, data: string, value: string): string {
  return '0x' + bytesToHex(keccak_256(utf8ToBytes(JSON.stringify([to?.toLowerCase() ?? null, data.toLowerCase(), ethereumHexQuantity(value)]))));
}

export function dmxPaymentIdentity(tx: WalletTransaction, expectedNonce?: string): DmxPaymentIdentity {
  if (!validDmxNonce(tx.nonce, expectedNonce)) throw new DmxInvalidPurchase();
  return {sender: tx.from, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value)};
}

export function verifyDmxPurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  order: number | DmxPurchaseQuote, hash: string, receipt: unknown, requirePurchase = true, ordinal?: number): Promise<ReceiptObservation | undefined> {
  return observePurchaseReceipt(provider, config, buyer, typeof order === 'number' ? {quantity: order} : order,
    hash, receipt, requirePurchase ? 'required' : 'candidate', ordinal);
}

export async function verifyDmxNoDelivery(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  order: DmxPurchaseQuote & {walletHash?: string}, hash: string, receipt: unknown, history?: DmxPurchase[]) {
  const credited = config.v3 && order.walletHash ? history?.filter(row =>
    row.settled && !row.failed && !row.consumedBy && (row.replacementHash ?? row.hash) === hash &&
    row.quantity === order.quantity && row.cardIds.length === row.quantity && discountTerms(row) === discountTerms(order)) : undefined;
  if (!credited && dmxReceiptGroups(config, buyer, receipt)?.length !== 0) return;
  const proof = await observePurchaseReceipt(provider, config, buyer, order, hash, receipt, 'wallet', undefined, credited);
  return proof?.settled && proof.failed ? proof : undefined;
}

async function observePurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  order: DmxPurchaseQuote, hash: string, receipt: unknown, mode: 'required' | 'candidate' | 'wallet', ordinal?: number,
  credited?: DmxPurchase[]): Promise<ReceiptObservation | undefined> {
  const {quantity} = order;
  if (!record(receipt) || receipt.transactionHash !== hash || !validHash(receipt.blockHash) ||
    typeof receipt.blockNumber !== 'string' || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) || !Array.isArray(receipt.logs)) {
    throw new Error('Invalid Ethereum transaction receipt.');
  }
  const finalized = await finalizedHeight(provider);
  const canonical = await provider.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] });
  if (!record(canonical) || !validHash(canonical.hash)) return;
  if (canonical.hash !== receipt.blockHash) return { cardIds: [], settled: false, failed: false, blockNumber: undefined, blockHash: undefined };
  if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new Error('Invalid transaction status.');
  const groups = purchaseGroups(config, buyer, receipt, order);
  if (ordinal !== undefined && groups?.[ordinal - 1]?.length !== quantity) return;
  const blockHash = receipt.blockHash.toLowerCase();
  const matches = groups?.filter((cardIds, i) => cardIds.length === quantity &&
    !credited?.some(row => dmxMatchesEvent(row, hash, i + 1, {blockHash, cardIds})));
  const cardIds = ordinal !== undefined ? groups![ordinal - 1] : matches && matches.length <= 1 ? matches[0] ?? [] : null;
  if (mode === 'required' && receipt.status === '0x1' && !cardIds?.length) throw new Error('Couldn’t verify the purchased cards.');
  if (!cardIds) return;
  const blockNumber = hexNumber(receipt.blockNumber);
  if (blockNumber === null) throw new Error('Invalid Ethereum purchase block.');
  const settled = finalized !== null && finalized >= blockNumber;
  let failed = receipt.status === '0x0' && mode !== 'candidate';
  if (mode === 'wallet' && receipt.status === '0x1' && !cardIds.length) {
    if (!settled || !await confirmPurchaseLogs(provider, config, buyer, hash, receipt)) return;
    failed = true;
  }
  const batched = groups && (groups.length > 1 || config.v3 && mode !== 'required');
  return { cardIds, settled, failed, ...(batched && cardIds.length ? {eventOrdinal: groups.indexOf(cardIds) + 1} : {}),
    blockNumber, blockHash };
}

function rpcNonce(value: unknown): bigint {
  if (!validDmxNonce(value)) throw new Error('Invalid Ethereum account nonce.');
  return BigInt(value);
}

async function confirmPurchaseLogs(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  hash: string, receipt: Record<string, unknown>): Promise<boolean> {
  const logs = receipt.logs;
  if (!Array.isArray(logs) || !logs.every(validLog)) return false;
  if (receipt.logsBloom !== undefined) {
    if (typeof receipt.logsBloom !== 'string' || !/^0x[0-9a-f]{512}$/i.test(receipt.logsBloom)) return false;
    const emptyBloom = /^0x0{512}$/.test(receipt.logsBloom);
    if (emptyBloom || !logs.length) return emptyBloom && !logs.length;
  }
  const buyerTopic = encodeAbi(['address'], [buyer]);
  const topics = [config.v3 ? [purchaseTopic, discountTopic] : purchaseTopic, buyerTopic];
  const isBuyerEvent = (log: EthereumLog) => address(log.address) === config.controllerAddress && log.topics.length === 2 &&
    (log.topics[0].toLowerCase() === purchaseTopic || config.v3 && log.topics[0].toLowerCase() === discountTopic) &&
    log.topics[1].toLowerCase() === buyerTopic;
  const indexed = await provider.request({method: 'eth_getLogs', params: [{
    blockHash: receipt.blockHash, address: config.controllerAddress, topics,
  }]}).catch(() => null);
  if (!Array.isArray(indexed) || !indexed.every(validLog) || indexed.some(log =>
    !isBuyerEvent(log) || !validHash(log.transactionHash) || log.blockHash !== receipt.blockHash)) return false;
  const actual = indexed.filter(log => log.transactionHash === hash);
  const reported = logs.filter(isBuyerEvent);
  return actual.length === reported.length && actual.every((log, i) =>
    log.topics[0].toLowerCase() === reported[i].topics[0].toLowerCase() && log.data.toLowerCase() === reported[i].data.toLowerCase());
}

async function finalizedReplacement(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  purchase: DmxPurchase, nonce: string): Promise<ReceiptObservation | undefined> {
  const height = await finalizedHeight(provider);
  if (height === null) return;
  const sequence = rpcNonce(nonce);
  const sender = purchase.sender ?? buyer;
  const countAt = async (block: number) => rpcNonce(await provider.request({
    method: 'eth_getTransactionCount', params: [sender, ethereumHexQuantity(block)],
  }));
  if (await countAt(height) <= sequence) return;
  let first = Math.min(purchase.submissionBlock ?? 0, height);
  if (first && await countAt(first) > sequence) first = 0;
  let last = height;
  while (first < last) {
    const middle = first + Math.floor((last - first) / 2);
    if (await countAt(middle) > sequence) last = middle;
    else first = middle + 1;
  }
  const block = await provider.request({ method: 'eth_getBlockByNumber', params: [ethereumHexQuantity(first), true] });
  if (!record(block) || !validHash(block.hash) || hexNumber(block.number) !== first || !Array.isArray(block.transactions)) return;
  const actual = block.transactions.find(tx => record(tx) && address(tx.from) === sender && rpcNonce(tx.nonce) === sequence);
  if (!record(actual) || !validHash(actual.hash)) return;
  const hash = actual.hash.toLowerCase();
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
  if (!record(receipt) || receipt.blockHash !== block.hash || receipt.transactionHash !== hash || hexNumber(receipt.blockNumber) !== first) return;
  const intent = dmxPurchaseTransaction(config, purchase);
  if (actual.to !== null && !address(actual.to) || typeof actual.input !== 'string' || typeof actual.value !== 'string' ||
    !/^0x[0-9a-f]+$/i.test(actual.value)) throw new Error('Invalid Ethereum replacement transaction.');
  const direct = sender === buyer && address(actual.to) === address(intent.to) && actual.input.toLowerCase() === intent.data && BigInt(actual.value) === BigInt(intent.value);
  const envelopeHash = dmxEnvelopeHash(address(actual.to), actual.input, actual.value);
  const knownPayment = hash === purchase.hash || purchase.envelopeHash === envelopeHash;
  const repricedBuy = sender === buyer && address(actual.to) === address(intent.to) &&
    (config.v3 || actual.input.toLowerCase() === intent.data) && !direct;
  if (sender !== buyer && !knownPayment || repricedBuy) {
    if (receipt.status !== '0x0' && receipt.status !== '0x1') return;
    const canonical = await provider.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] });
    if (!record(canonical) || canonical.hash !== block.hash) return;
    return { cardIds: [], settled: true, failed: false, consumedBy: hash, replacementHash: undefined,
      replacementEnvelopeHash: undefined, nonce, sender, blockNumber: first, blockHash: block.hash };
  }
  const mode = direct ? 'required' : knownPayment ? 'wallet' : 'candidate';
  const verified = await observePurchaseReceipt(provider, config, buyer, purchase, hash, receipt, mode);
  if (!verified?.settled) return;
  return { ...verified, replacementHash: hash, replacementEnvelopeHash: envelopeHash, nonce, sender };
}

export async function dmxPurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  purchase: DmxPurchase): Promise<ReceiptObservation | undefined> {
  purchase = normalizeRelayerReplacement(purchase, buyer);
  if (purchase.settled && purchase.consumedBy) return purchase;
  if (ethereumChainId(await provider.request({ method: 'eth_chainId' })) !== config.chainId) return;
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [purchase.hash] });
  if (receipt !== null) {
    const intent = dmxPurchaseTransaction(config, purchase);
    const expectedHash = dmxEnvelopeHash(intent.to, intent.data, intent.value);
    const cached = purchase.envelopeHash && purchase.sender && (!config.v3 || purchase.sender === buyer && purchase.envelopeHash === expectedHash);
    const tx = cached ? null : await readTransaction(provider, purchase.hash, config.chainId).catch(() => null);
    const identity = tx ? dmxPaymentIdentity(tx, purchase.nonce) : undefined;
    const { sender, envelopeHash } = identity ?? purchase;
    const wrapped = sender && envelopeHash && (sender !== buyer || envelopeHash !== expectedHash);
    if (config.v3 && !cached) {
      if (!tx || !identity || tx.to === intent.to && wrapped) return;
      if (purchase.envelopeHash && !dmxSameEnvelope(purchase, identity)) return;
    }
    const verified = await observePurchaseReceipt(provider, config, buyer, purchase, purchase.hash, receipt, wrapped ? 'wallet' : 'required');
    return verified?.blockHash && identity ? { ...verified, ...identity } : verified;
  }
  if (purchase.blockNumber !== undefined && purchase.blockHash) {
    const block = await provider.request({ method: 'eth_getBlockByNumber', params: [ethereumHexQuantity(purchase.blockNumber), false] });
    if (!record(block) || !validHash(block.hash) || block.hash.toLowerCase() === purchase.blockHash) return;
    return { cardIds: [], settled: false, failed: false, blockHash: undefined, blockNumber: undefined };
  }
  const nonce = purchase.nonce;
  if (!purchase.envelopeHash) {
    const original = readTransaction(provider, purchase.hash, config.chainId);
    const tx = nonce ? await original.catch(() => null) : await original;
    if (config.v3 && tx?.to === config.controllerAddress &&
      (tx.from !== buyer || !ethereumTransactionMatchesIntent(tx, dmxPurchaseTransaction(config, purchase)))) return;
    if (tx) return { cardIds: [], settled: false, failed: false, ...dmxPaymentIdentity(tx, nonce),
      blockNumber: undefined, blockHash: undefined };
  }
  if (nonce) {
    const replacement = await finalizedReplacement(provider, config, buyer, purchase, nonce);
    if (replacement) return replacement;
  }
  return { cardIds: [], settled: false, failed: false, nonce, blockNumber: undefined, blockHash: undefined };
}
