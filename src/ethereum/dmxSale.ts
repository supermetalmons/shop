import { decodeEventLogs, encodeAbi, encodeCall, type EthereumLog } from '../../shared/ethereum/abi';
import { DMX_SALE_PATHS, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { ethereumHexQuantity, normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { resolveTarotConfig } from '../../shared/ethereum/tarot';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { readEthereumSubmittedTransaction } from './recovery';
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
  const page = async (cursor: string | null, expectedIds: number[]) => {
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
    for (const { tokenId } of data.items) ids.add(tokenId);
    return data.nextCursor;
  };
  let cursor = await page(null, expected.slice(0, DMX_SALE_MAX_QUANTITY));
  while (cursor) {
    if (cursors.has(cursor)) throw new Error('Invalid Sepolia inventory pagination.');
    cursors.add(cursor);
    cursor = await page(cursor, []);
  }
  for (let i = DMX_SALE_MAX_QUANTITY; i < expected.length; i += DMX_SALE_MAX_QUANTITY) {
    await page(null, expected.slice(i, i + DMX_SALE_MAX_QUANTITY));
  }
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

export function dmxPurchases(scope: string): DmxPurchase[] {
  const prefix = `${scope}:purchase:`;
  const result: DmxPurchase[] = [];
  for (const key of ethereumStorageKeys(prefix)) {
    const row = readEthereumStorage<DmxPurchase>(key);
    if (row && validHash(row.hash) && key === prefix + row.hash && Number.isSafeInteger(row.submittedAt) &&
      Number.isSafeInteger(row.quantity) && row.quantity >= 1 && row.quantity <= DMX_SALE_MAX_QUANTITY &&
      typeof row.settled === 'boolean' && Array.isArray(row.cardIds) && row.cardIds.length <= row.quantity &&
      row.cardIds.every(isTarotTokenId) &&
      (row.nonce === undefined || typeof row.nonce === 'string' && /^0x[0-9a-f]{1,16}$/.test(row.nonce)) &&
      (row.blockNumber === undefined || Number.isSafeInteger(row.blockNumber) && row.blockNumber >= 0 && validHash(row.blockHash))) result.push(row);
  }
  return result.sort((a, b) => b.submittedAt - a.submittedAt);
}

function dmxInventoryOrder(ids: number[], recent: number[]): number[] {
  const owned = new Set(ids);
  return [...new Set([...recent.filter(id => owned.has(id)), ...ids])];
}

type ReceiptObservation = Pick<DmxPurchase, 'cardIds' | 'settled' | 'blockNumber' | 'blockHash' | 'nonce' | 'replacementHash' | 'failed'>;

function hexNumber(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
  const number = Number(BigInt(value));
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

async function finalizedHeight(provider: EIP1193Provider) {
  const block = await provider.request({ method: 'eth_getBlockByNumber', params: ['finalized', false] }).catch(() => null);
  return record(block) ? hexNumber(block.number) : null;
}

async function verifyPurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  purchase: DmxPurchase, hash: string, receipt: unknown): Promise<ReceiptObservation | undefined> {
  if (!record(receipt) || receipt.transactionHash !== hash || !validHash(receipt.blockHash) ||
    typeof receipt.blockNumber !== 'string' || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) || !Array.isArray(receipt.logs)) {
    throw new Error('Invalid Sepolia transaction receipt.');
  }
  const canonical = await provider.request({ method: 'eth_getBlockByNumber', params: [receipt.blockNumber, false] });
  if (!record(canonical) || !validHash(canonical.hash)) return;
  if (canonical.hash !== receipt.blockHash) return { cardIds: [], settled: false, blockNumber: undefined, blockHash: undefined };
  if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new Error('Invalid transaction status.');
  const logs: EthereumLog[] = receipt.logs.filter((log): log is EthereumLog => record(log) && !log.removed &&
    typeof log.address === 'string' && typeof log.data === 'string' && Array.isArray(log.topics) && log.topics.every(validHash));
  const cardIds = decodeEventLogs(logs, config.collectionAddress).flatMap(event => event.name === 'Transfer' &&
    event.from === config.controllerAddress && event.to === buyer && isTarotTokenId(Number(event.tokenId)) ? [Number(event.tokenId)] : []);
  const purchaseEvent = logs.some(log => address(log.address) === config.controllerAddress && log.topics.length === 2 &&
    log.topics[0].toLowerCase() === purchaseTopic && log.topics[1].toLowerCase() === encodeAbi(['address'], [buyer]) &&
    cardIds.length === purchase.quantity && cardIds.length === new Set(cardIds).size &&
    log.data.toLowerCase() === encodeAbi(['uint256[]'], [cardIds]));
  if (receipt.status === '0x1' && !purchaseEvent) throw new Error('Couldn’t verify the purchased cards.');
  const blockNumber = hexNumber(receipt.blockNumber);
  if (blockNumber === null) throw new Error('Invalid Sepolia purchase block.');
  const finalized = await finalizedHeight(provider);
  return { cardIds, settled: finalized !== null && finalized >= blockNumber, failed: receipt.status === '0x0',
    blockNumber, blockHash: receipt.blockHash.toLowerCase() };
}

async function finalizedReplacement(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  purchase: DmxPurchase, nonce: string): Promise<ReceiptObservation | undefined> {
  const height = await finalizedHeight(provider);
  if (height === null) return;
  const block = ethereumHexQuantity(height);
  const count = await provider.request({ method: 'eth_getTransactionCount', params: [buyer, block] });
  if (hexNumber(count) === null || BigInt(count as string) <= BigInt(nonce)) return;
  const logs = await provider.request({ method: 'eth_getLogs', params: [{ address: config.controllerAddress,
    topics: [purchaseTopic, encodeAbi(['address'], [buyer])], fromBlock: ethereumHexQuantity(Math.max(0, height - 1023)), toBlock: block }] }).catch(() => null);
  if (Array.isArray(logs)) {
    if (logs.some(log => record(log) && log.transactionHash === purchase.hash)) return;
    for (const log of logs) {
      if (!record(log) || !validHash(log.transactionHash) || log.transactionHash === purchase.hash) continue;
      const hash = log.transactionHash.toLowerCase();
      const tx = await readEthereumSubmittedTransaction(provider, hash, config.chainId, buyer, dmxTransaction(config, purchase.quantity)).catch(() => null);
      if (!tx || tx.transactionSender !== buyer || tx.nonce !== nonce) continue;
      const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
      if (receipt === null) continue;
      const verified = await verifyPurchaseReceipt(provider, config, buyer, purchase, hash, receipt);
      if (verified?.settled) return { ...verified, replacementHash: hash, nonce };
    }
  }
  return { cardIds: [], settled: true, nonce, blockNumber: undefined, blockHash: undefined };
}

export async function dmxPurchaseReceipt(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  purchase: DmxPurchase, now = Date.now()): Promise<ReceiptObservation | undefined> {
  if (ethereumChainId(await provider.request({ method: 'eth_chainId' })) !== config.chainId) return;
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [purchase.hash] });
  if (receipt !== null) return verifyPurchaseReceipt(provider, config, buyer, purchase, purchase.hash, receipt);
  if (purchase.blockNumber !== undefined && purchase.blockHash) {
    const block = await provider.request({ method: 'eth_getBlockByNumber', params: [ethereumHexQuantity(purchase.blockNumber), false] });
    if (!record(block) || !validHash(block.hash) || block.hash.toLowerCase() === purchase.blockHash) return;
  }
  let nonce = purchase.nonce;
  if (!nonce) {
    const tx = await readEthereumSubmittedTransaction(provider, purchase.hash, config.chainId, buyer, dmxTransaction(config, purchase.quantity)).catch(() => null);
    if (tx?.transactionSender === buyer) nonce = tx.nonce;
  }
  if (nonce) {
    const replacement = await finalizedReplacement(provider, config, buyer, purchase, nonce);
    if (replacement) return replacement;
  }
  return { cardIds: [], settled: now - purchase.submittedAt >= dmxTrackingLifetime, nonce, blockNumber: undefined, blockHash: undefined };
}
