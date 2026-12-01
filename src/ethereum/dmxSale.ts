import { ETHEREUM_EVENT_TOPICS, encodeAbi, encodeCall, type EthereumLog } from '../../shared/ethereum/abi';
import { DMX_SALE_PATHS, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { ethereumHexQuantity, normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { resolveTarotConfig } from '../../shared/ethereum/tarot';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { readTransaction } from './recovery';
import { requestEthereumJson } from './request';
import { ethereumStorageKeys, readEthereumStorage, writeEthereumStorage } from './state';
import { ethereumChainId } from './wallet';

export const dmxNetwork = resolveTarotConfig({ testnet: true });
const purchaseTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const validHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const address = (value: unknown) => normalizeEthereumAddress(value)?.replace(/^0x0{40}$/, '') || null;

async function get(path: string, signal: AbortSignal) {
  const { response, value } = await requestEthereumJson(path, { signal });
  if (!response.ok || !record(value)) throw new Error('Couldn’t load the Sepolia card sale. Please try again.');
  return value;
}

export async function fetchDmxSaleConfig(signal: AbortSignal): Promise<DmxSaleConfig> {
  const value = await get(DMX_SALE_PATHS.config, signal);
  const collectionAddress = address(value.collectionAddress);
  const controllerAddress = address(value.controllerAddress);
  if (value.chainId !== dmxNetwork.chainId || !collectionAddress || value.controllerAddress !== null && !controllerAddress ||
    value.priceWei !== DMX_SALE_PRICE_WEI || value.maxQuantity !== DMX_SALE_MAX_QUANTITY ||
    typeof value.saleOpen !== 'boolean' || value.saleOpen && !controllerAddress ||
    typeof value.remaining !== 'number' || !Number.isInteger(value.remaining) || value.remaining < 0 || value.remaining > 499) {
    throw new Error('Invalid Sepolia card sale configuration.');
  }
  return { chainId: 11155111, collectionAddress, controllerAddress, priceWei: value.priceWei,
    maxQuantity: value.maxQuantity, remaining: value.remaining, saleOpen: value.saleOpen };
}

export async function fetchDmxInventory(owner: string, expected: number[], signal: AbortSignal) {
  let observedBlock = Infinity;
  const ids = new Set<number>();
  const cursors = new Set<string>();
  const unchecked = new Set(expected);
  const page = async (cursor: string | null) => {
    const expectedIds = [...unchecked].slice(0, DMX_SALE_MAX_QUANTITY);
    const params = new URLSearchParams({ wallet: owner });
    if (cursor) params.set('cursor', cursor);
    if (expectedIds.length) params.set('expectedIds', expectedIds.join(','));
    const data = await get(`${DMX_SALE_PATHS.inventory}?${params}`, signal);
    if (typeof data.observedBlock !== 'number' || !Number.isSafeInteger(data.observedBlock) || data.observedBlock < 0 ||
      !Array.isArray(data.items) || !data.items.every(item => record(item) && isTarotTokenId(item.tokenId)) ||
      !(data.nextCursor === null || typeof data.nextCursor === 'string' && data.nextCursor.length > 0 && data.nextCursor.length <= 4096)) {
      throw new Error('Invalid Sepolia card inventory.');
    }
    observedBlock = Math.min(observedBlock, data.observedBlock);
    for (const id of expectedIds) unchecked.delete(id);
    for (const { tokenId } of data.items) {
      ids.add(tokenId);
      unchecked.delete(tokenId);
    }
    return data.nextCursor;
  };
  let cursor = await page(null);
  while (cursor) {
    if (cursors.has(cursor)) throw new Error('Invalid Sepolia inventory pagination.');
    cursors.add(cursor);
    cursor = await page(cursor);
  }
  while (unchecked.size) await page(null);
  return { ids: [...ids], observedBlock };
}

function dmxTransaction(config: DmxSaleConfig, quantity: number) {
  return { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [quantity]),
    value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(quantity)), chainId: config.chainId };
}

export function dmxBuy(config: DmxSaleConfig, quantity: number) {
  if (!config.controllerAddress || !config.saleOpen || config.remaining === 0 || !Number.isInteger(quantity) ||
    quantity < 1 || quantity > Math.min(config.maxQuantity, config.remaining)) throw new Error('This quantity is unavailable.');
  return dmxTransaction(config, quantity);
}

export function dmxPurchaseGas(estimate: bigint): bigint {
  const cap = 16_777_216n;
  if (estimate > cap) throw new Error('This purchase exceeds the Sepolia transaction gas limit.');
  const padded = estimate + estimate / 4n + 100_000n;
  return padded < cap ? padded : cap;
}

export type DmxPurchase = {
  hash: string; quantity: number; submittedAt: number; cardIds: number[]; settled: boolean;
  blockNumber?: number; blockHash?: string; nonce?: string; replacementHash?: string; failed?: boolean;
  replacementEnvelopeHash?: string; consumedBy?: string;
  submissionBlock?: number; requestId?: string; sender?: string; envelopeHash?: string; manualPaymentFor?: string;
};
export const dmxTrackingLifetime = 24 * 60 * 60_000;

type OwnedSnapshot = { ids: number[]; observedBlock: number };

export function readDmxOwned(scope: string): OwnedSnapshot | undefined {
  const saved = readEthereumStorage<OwnedSnapshot>(`${scope}:owned`);
  return saved && Array.isArray(saved.ids) && saved.ids.every(isTarotTokenId) &&
    Number.isSafeInteger(saved.observedBlock) && saved.observedBlock >= 0 ? saved : undefined;
}

export function reconcileDmxOwnership(owned: OwnedSnapshot, purchases: DmxPurchase[], previous?: OwnedSnapshot): OwnedSnapshot {
  if (previous && previous.observedBlock > owned.observedBlock) return previous;
  const newer = purchases.filter(p => p.blockNumber !== undefined && p.blockNumber > owned.observedBlock).flatMap(p => p.cardIds);
  return { ids: dmxInventoryOrder([...newer, ...owned.ids], purchases.flatMap(p => p.cardIds)), observedBlock: owned.observedBlock };
}

export function saveDmxPurchase(scope: string, hash: string, purchase: DmxPurchase | null) {
  writeEthereumStorage(`${scope}:purchase:${hash}`, purchase);
}

type PaymentIdentity = { sender: string; nonce: string; envelopeHash: string };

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

export function dmxOwnsPayment(order: DmxPurchase, hash: string, buyer: string, identity?: PaymentIdentity): boolean {
  if (order.hash === hash) return true;
  const prior = normalizeRelayerReplacement(order, buyer);
  if (prior.consumedBy) return false;
  if (prior.replacementHash === hash) return true;
  return !!identity && sameSenderNonce(prior, buyer, identity) &&
    (!prior.sender || prior.sender === buyer || prior.envelopeHash === identity.envelopeHash);
}

export function dmxUnattributedRelayer(order: DmxPurchase, buyer: string, identity?: PaymentIdentity, candidateHash?: string): boolean {
  if (!order.sender || order.sender === buyer) return false;
  const prior = normalizeRelayerReplacement(order, buyer);
  if (!identity) return !!prior.consumedBy || !prior.settled;
  if (!sameSenderNonce(prior, buyer, identity)) return false;
  if (prior.consumedBy) return candidateHash === undefined || prior.consumedBy === candidateHash;
  return !prior.settled && prior.envelopeHash !== identity.envelopeHash;
}

export function readDmxPurchase(scope: string, hash: string): DmxPurchase | undefined {
  const row = readEthereumStorage<DmxPurchase>(`${scope}:purchase:${hash}`);
  if (row && validHash(hash) && row.hash === hash && Number.isSafeInteger(row.submittedAt) &&
    Number.isSafeInteger(row.quantity) && row.quantity >= 1 && row.quantity <= DMX_SALE_MAX_QUANTITY &&
    typeof row.settled === 'boolean' && Array.isArray(row.cardIds) && row.cardIds.length <= row.quantity &&
    row.cardIds.every(isTarotTokenId) &&
    (row.nonce === undefined || typeof row.nonce === 'string' && /^0x[0-9a-f]{1,16}$/.test(row.nonce)) &&
    (row.sender === undefined || address(row.sender) === row.sender) &&
    (row.envelopeHash === undefined || validHash(row.envelopeHash)) &&
    (row.replacementEnvelopeHash === undefined || validHash(row.replacementEnvelopeHash)) &&
    (row.consumedBy === undefined || validHash(row.consumedBy)) &&
    (row.manualPaymentFor === undefined || validHash(row.manualPaymentFor) && row.manualPaymentFor.toLowerCase() !== row.hash.toLowerCase()) &&
    (row.blockNumber === undefined || Number.isSafeInteger(row.blockNumber) && row.blockNumber >= 0 && validHash(row.blockHash))) {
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

type ReceiptObservation = Pick<DmxPurchase, 'cardIds' | 'settled' | 'blockNumber' | 'blockHash' | 'nonce' |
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

function purchaseGroups(config: DmxSaleConfig, buyer: string, receipt: Record<string, unknown>): number[][] | null {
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
  for (const log of receipt.logs) {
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
        groups.push(transfers);
      } else if (transfers.length) return null;
      transfers = [];
    }
  }
  return transfers.length ? null : groups;
}

export function dmxReceiptPurchaseQuantities(config: DmxSaleConfig, buyer: string, receipt: unknown): number[] | null {
  return record(receipt) ? purchaseGroups(config, buyer, receipt)?.map(ids => ids.length) ?? null : null;
}

export function dmxEnvelopeHash(to: string | null, data: string, value: string): string {
  return '0x' + bytesToHex(keccak_256(utf8ToBytes(JSON.stringify([to?.toLowerCase() ?? null, data.toLowerCase(), ethereumHexQuantity(value)]))));
}

export function verifyDmxPurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  quantity: number, hash: string, receipt: unknown, requirePurchase = true): Promise<ReceiptObservation | undefined> {
  return observePurchaseReceipt(provider, config, buyer, quantity, hash, receipt, requirePurchase ? 'required' : 'candidate');
}

async function observePurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  quantity: number, hash: string, receipt: unknown, mode: 'required' | 'candidate' | 'wallet'): Promise<ReceiptObservation | undefined> {
  if (!record(receipt) || receipt.transactionHash !== hash || !validHash(receipt.blockHash) ||
    typeof receipt.blockNumber !== 'string' || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) || !Array.isArray(receipt.logs)) {
    throw new Error('Invalid Sepolia transaction receipt.');
  }
  const finalized = await finalizedHeight(provider);
  const canonical = await provider.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] });
  if (!record(canonical) || !validHash(canonical.hash)) return;
  if (canonical.hash !== receipt.blockHash) return { cardIds: [], settled: false, failed: false, blockNumber: undefined, blockHash: undefined };
  if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new Error('Invalid transaction status.');
  const matches = purchaseGroups(config, buyer, receipt)?.filter(ids => ids.length === quantity);
  const cardIds = matches && matches.length <= 1 ? matches[0] ?? [] : null;
  if (mode === 'required' && receipt.status === '0x1' && !cardIds?.length) throw new Error('Couldn’t verify the purchased cards.');
  if (!cardIds) return;
  const blockNumber = hexNumber(receipt.blockNumber);
  if (blockNumber === null) throw new Error('Invalid Sepolia purchase block.');
  const settled = finalized !== null && finalized >= blockNumber;
  let failed = receipt.status === '0x0' && mode !== 'candidate';
  if (mode === 'wallet' && receipt.status === '0x1' && !cardIds.length) {
    if (!settled || !await confirmAbsentPurchase(provider, config, buyer, hash, receipt)) return;
    failed = true;
  }
  return { cardIds, settled, failed,
    blockNumber, blockHash: receipt.blockHash.toLowerCase() };
}

function rpcNonce(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(value)) throw new Error('Invalid Sepolia account nonce.');
  return BigInt(value);
}

async function confirmAbsentPurchase(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  hash: string, receipt: Record<string, unknown>): Promise<boolean> {
  const logs = receipt.logs;
  if (!Array.isArray(logs) || !logs.every(validLog)) return false;
  if (receipt.logsBloom !== undefined) {
    if (typeof receipt.logsBloom !== 'string' || !/^0x[0-9a-f]{512}$/i.test(receipt.logsBloom)) return false;
    const emptyBloom = /^0x0{512}$/.test(receipt.logsBloom);
    if (emptyBloom || !logs.length) return emptyBloom && !logs.length;
  }
  const topics = [purchaseTopic, encodeAbi(['address'], [buyer])];
  const isBuyerEvent = (log: EthereumLog) => address(log.address) === config.controllerAddress && log.topics.length === 2 &&
    log.topics[0].toLowerCase() === topics[0] && log.topics[1].toLowerCase() === topics[1];
  const indexed = await provider.request({method: 'eth_getLogs', params: [{
    blockHash: receipt.blockHash, address: config.controllerAddress, topics,
  }]}).catch(() => null);
  if (!Array.isArray(indexed) || !indexed.every(validLog) || indexed.some(log =>
    !isBuyerEvent(log) || !validHash(log.transactionHash) || log.blockHash !== receipt.blockHash)) return false;
  const actual = indexed.filter(log => log.transactionHash === hash);
  const reported = logs.filter(isBuyerEvent);
  return actual.length === reported.length && actual.every((log, i) => log.data.toLowerCase() === reported[i].data.toLowerCase());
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
  const intent = dmxTransaction(config, purchase.quantity);
  if (actual.to !== null && !address(actual.to) || typeof actual.input !== 'string' || typeof actual.value !== 'string' ||
    !/^0x[0-9a-f]+$/i.test(actual.value)) throw new Error('Invalid Sepolia replacement transaction.');
  const direct = sender === buyer && address(actual.to) === address(intent.to) && actual.input.toLowerCase() === intent.data && BigInt(actual.value) === BigInt(intent.value);
  const envelopeHash = dmxEnvelopeHash(address(actual.to), actual.input, actual.value);
  const knownPayment = hash === purchase.hash || purchase.envelopeHash === envelopeHash;
  if (sender !== buyer && !knownPayment) {
    if (receipt.status !== '0x0' && receipt.status !== '0x1') return;
    const canonical = await provider.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] });
    if (!record(canonical) || canonical.hash !== block.hash) return;
    return { cardIds: [], settled: true, failed: false, consumedBy: hash, replacementHash: undefined,
      replacementEnvelopeHash: undefined, nonce, sender, blockNumber: first, blockHash: block.hash };
  }
  const mode = direct ? 'required' : knownPayment ? 'wallet' : 'candidate';
  const verified = await observePurchaseReceipt(provider, config, buyer, purchase.quantity, hash, receipt, mode);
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
    const tx = purchase.envelopeHash && purchase.sender ? null : await readTransaction(provider, purchase.hash, config.chainId).catch(() => null);
    const identity = tx ? { nonce: tx.nonce, sender: tx.from, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value) } : undefined;
    const { sender, envelopeHash } = identity ?? purchase;
    const intent = dmxTransaction(config, purchase.quantity);
    const wrapped = sender && envelopeHash && (sender !== buyer || envelopeHash !== dmxEnvelopeHash(intent.to, intent.data, intent.value));
    const verified = await observePurchaseReceipt(provider, config, buyer, purchase.quantity, purchase.hash, receipt, wrapped ? 'wallet' : 'required');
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
    if (tx) return { cardIds: [], settled: false, failed: false, nonce: tx.nonce, sender: tx.from,
      envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value), blockNumber: undefined, blockHash: undefined };
  }
  if (nonce) {
    const replacement = await finalizedReplacement(provider, config, buyer, purchase, nonce);
    if (replacement) return replacement;
  }
  return { cardIds: [], settled: false, failed: false, nonce, blockNumber: undefined, blockHash: undefined };
}
