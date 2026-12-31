import type { EthereumLog } from '../ethereum/abi.ts';
import {
  ETHEREUM_API_PATHS as paths, type Ethereum111kConfig, type EthereumInventoryResponse,
  type EthereumPublicCollectionConfig, type EthereumPublicCollectionScope,
  type EthereumPublicRelicSale, type EthereumRelicStatus, type EthereumStats, type EthereumTransactionConfirmResponse,
} from '../ethereum/api.ts';
import { ethereumMetadataBaseUri } from '../ethereum/config.ts';
import {
  ethereumItemDisplayIdMaximum, ethereumRelicClaimCount, ETHEREUM_CRATES_PER_RELIC, ETHEREUM_MAX_DISCOUNT_ALLOWANCE,
  ETHEREUM_MAX_MINT_QUANTITY, ETHEREUM_MAX_RELICS, ETHEREUM_MAX_UNBOX_QUANTITY, normalizeEthereumAddress, normalizeEthereumTokenId,
  type EthereumItemKind,
} from '../ethereum/protocol.ts';
import { ethereumAmount, ethereumCount, matchesEthereumAddress, validEthereumNetwork } from '../ethereum/validation.ts';
import { assertEthereumCatalog, isEthereumMetadata, parseEthereumConfig, parseEthereumInventoryItem, validEthereumCatalogScope } from './ethereumItems.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { isRecord } from './validation.ts';

type Collection = Pick<Ethereum111kConfig, 'chainId' | 'contractAddress' | 'deploymentId'> & {
  dropId?: string; scoped?: boolean;
};
type OwnerRequest = Collection & { owner: string | null };
type InventoryRequest = Collection & {
  owner: string;
  cursor: string | null;
  expectedOnly?: boolean;
  expectedTokenIds?: readonly string[];
};
type MetadataRequest = { kind: EthereumItemKind; displayId: number } & Partial<Collection>;
type ConfirmationRequest = Collection & { transactionHash: string };
type ConfirmationResult = EthereumTransactionConfirmResponse & { logs?: EthereumLog[] };

function matchesCollection(value: Record<string, unknown>, collection: Partial<Collection>):
  value is Record<string, unknown> & Pick<EthereumPublicCollectionScope, 'chainId' | 'contractAddress'> {
  return collection.chainId !== undefined && value.chainId === collection.chainId &&
    matchesEthereumAddress(value.contractAddress, collection.contractAddress);
}

export function parseEthereumPublicScope(value: unknown, request: Partial<Collection>): EthereumPublicCollectionScope | null {
  if (!isRecord(value) || !matchesCollection(value, request) || !validEthereumCatalogScope(value) ||
    !value.deploymentId || value.catalogRevision === undefined || typeof value.dropId !== 'string' ||
    !/^[a-z0-9_][a-z0-9_-]{0,63}$/.test(value.dropId) ||
    request.deploymentId != null && request.deploymentId !== value.deploymentId ||
    request.dropId !== undefined && request.dropId !== value.dropId) return null;
  return { chainId: value.chainId, contractAddress: value.contractAddress, dropId: value.dropId,
    deploymentId: value.deploymentId, catalogRevision: value.catalogRevision };
}

function hasCollectionFields(value: Record<string, unknown>): boolean {
  return 'chainId' in value || 'contractAddress' in value || 'dropId' in value;
}

function collectionConfig(value: unknown, request: Collection): value is EthereumPublicCollectionConfig {
  return isRecord(value) && !!parseEthereumPublicScope(value, request) && validEthereumNetwork(value) &&
    ethereumCount(value.deploymentBlock) && typeof value.metadataBaseUri === 'string' &&
    ethereumMetadataBaseUri(value.metadataBaseUri, value.chainId) === value.metadataBaseUri &&
    value.testnet === (value.chainId !== 1) && typeof value.enabled === 'boolean' && typeof value.revealEnabled === 'boolean' &&
    typeof value.saleActive === 'boolean' && ethereumAmount(value.cratePriceWei) && ethereumAmount(value.warehousePriceWei) &&
    ethereumCount(value.confirmationBlocks) && value.confirmationBlocks > 0 &&
    ethereumCount(value.maxMintQuantity, ETHEREUM_MAX_MINT_QUANTITY) && value.maxMintQuantity > 0 &&
    ethereumCount(value.maxUnboxQuantity, ETHEREUM_MAX_UNBOX_QUANTITY) && value.maxUnboxQuantity > 0;
}

function ownerResponse(value: unknown, request: OwnerRequest): value is Record<string, unknown> {
  return isRecord(value) && matchesCollection(value, request) &&
    (request.owner === null ? value.owner === null : matchesEthereumAddress(value.owner, request.owner)) &&
    typeof value.saleActive === 'boolean';
}

function relicSupply(value: Record<string, unknown>): value is Record<string, unknown> &
  Pick<EthereumStats, 'relicsAllocated' | 'relicsMinted' | 'publicRelicsMinted' | 'remainingRelics'> {
  return ethereumCount(value.relicsAllocated, ETHEREUM_MAX_RELICS) && ethereumCount(value.relicsMinted, value.relicsAllocated) &&
    ethereumCount(value.publicRelicsMinted, ETHEREUM_MAX_RELICS - value.relicsAllocated) &&
    value.remainingRelics === value.relicsAllocated - value.relicsMinted;
}

function validStats(value: unknown, request: OwnerRequest): value is EthereumStats {
  const crates = ethereumItemDisplayIdMaximum('crate');
  return ownerResponse(value, request) && relicSupply(value) &&
    ethereumCount(value.allocatedCrates, crates) &&
    value.allocatedCrates >= (value.relicsAllocated + value.publicRelicsMinted) * ETHEREUM_CRATES_PER_RELIC &&
    ethereumCount(value.warehousesMinted, ethereumItemDisplayIdMaximum('warehouse')) &&
    ethereumCount(value.artworksMinted, ethereumItemDisplayIdMaximum('artwork')) &&
    ethereumCount(value.remainingCrates, crates) && ethereumCount(value.remainingWarehouses, ethereumItemDisplayIdMaximum('warehouse')) &&
    ethereumAmount(value.cratePriceWei) && ethereumAmount(value.warehousePriceWei) && ethereumAmount(value.discountCratePriceWei) &&
    typeof value.discountMerkleRoot === 'string' && /^0x[0-9a-f]{64}$/.test(value.discountMerkleRoot) &&
    ethereumCount(value.discountAllowance, ETHEREUM_MAX_DISCOUNT_ALLOWANCE) && value.discountAllowance > 0 &&
    ethereumCount(value.discountUsed, ETHEREUM_MAX_DISCOUNT_ALLOWANCE) &&
    (value.maxDiscountedMints === undefined && value.totalDiscountedMints === undefined ||
      ethereumCount(value.maxDiscountedMints, crates) && ethereumCount(value.totalDiscountedMints, value.maxDiscountedMints));
}

function validSale(sale: unknown, allocated: number, minted: number, active: boolean): sale is EthereumPublicRelicSale | null {
  if (sale === null) return minted === 0;
  return isRecord(sale) && ethereumCount(sale.limit, ETHEREUM_MAX_RELICS - allocated) && sale.minted === minted &&
    typeof sale.active === 'boolean' && ethereumAmount(sale.priceWei) && minted <= sale.limit &&
    ethereumCount(sale.mintable, active && sale.active ? sale.limit - minted : 0) &&
    ethereumCount(sale.freeLimit, ETHEREUM_MAX_RELICS) && ethereumCount(sale.freeUsed, minted) &&
    sale.remainingFreeAllowance === Math.max(0, sale.freeLimit - sale.freeUsed);
}

function validRelics(value: unknown, request: OwnerRequest): value is EthereumRelicStatus {
  return ownerResponse(value, request) && relicSupply(value) && ethereumCount(value.observedBlock) &&
    typeof value.blockHash === 'string' && /^0x[0-9a-f]{64}$/.test(value.blockHash) &&
    ethereumCount(value.relicLimit, ETHEREUM_MAX_RELICS) && ethereumCount(value.relicsUsed, value.relicsMinted) &&
    value.remainingAllowance === Math.max(0, value.relicLimit - value.relicsUsed) &&
    ethereumCount(value.claimedMask, 2 ** ETHEREUM_MAX_RELICS - 1) &&
    ethereumRelicClaimCount(value.claimedMask) === value.relicsMinted + value.publicRelicsMinted &&
    validSale(value.publicSale, value.relicsAllocated, value.publicRelicsMinted, value.saleActive === true);
}

function inventory(value: unknown, request: InventoryRequest): EthereumInventoryResponse | null {
  if (!isRecord(value) || !Array.isArray(value.items) || value.items.length > 500 || !ethereumCount(value.observedBlock) ||
    value.nextCursor !== null && (typeof value.nextCursor !== 'string' || !value.nextCursor ||
      value.nextCursor.length > 4096 || value.nextCursor === request.cursor) || !validEthereumCatalogScope(value)) return null;
  const scope = request.scoped || hasCollectionFields(value) ? parseEthereumPublicScope(value, request) : {
    ...(value.catalogRevision !== undefined && { catalogRevision: value.catalogRevision }),
    ...(value.deploymentId !== undefined && { deploymentId: value.deploymentId }),
  };
  if (!scope) return null;
  assertEthereumCatalog(request, scope);
  const items = value.items.map(item => parseEthereumInventoryItem(item, request, request.owner));
  if (request.expectedOnly) {
    if (request.cursor !== null || value.nextCursor !== null || !request.expectedTokenIds?.length) return null;
    const expected = new Set(request.expectedTokenIds.map(normalizeEthereumTokenId));
    if (expected.has(null) || items.some(item => !expected.delete(item.tokenId))) return null;
  }
  return { ...scope, items, nextCursor: value.nextCursor, observedBlock: value.observedBlock };
}

function validLog(log: unknown, request: ConfirmationRequest): log is EthereumLog {
  return isRecord(log) && matchesEthereumAddress(log.address, request.contractAddress) &&
    Array.isArray(log.topics) && log.topics.every(topic => typeof topic === 'string' && /^0x[0-9a-fA-F]{64}$/.test(topic)) &&
    typeof log.data === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(log.data) &&
    (log.transactionHash === undefined || typeof log.transactionHash === 'string' &&
      log.transactionHash.toLowerCase() === request.transactionHash.toLowerCase()) &&
    (log.blockHash === undefined || typeof log.blockHash === 'string') &&
    (log.blockNumber === undefined || typeof log.blockNumber === 'string') &&
    (log.logIndex === undefined || typeof log.logIndex === 'string') &&
    (log.removed === undefined || typeof log.removed === 'boolean');
}

function confirmation(value: unknown, request: ConfirmationRequest): ConfirmationResult | null {
  if (!isRecord(value) || value.status !== 'pending' && value.status !== 'confirmed' || !ethereumCount(value.confirmations) ||
    !Array.isArray(value.items) || !Array.isArray(value.burnedTokenIds) ||
    !value.burnedTokenIds.every(id => typeof id === 'string' && normalizeEthereumTokenId(id) === id) ||
    value.logs !== undefined && (!Array.isArray(value.logs) || !value.logs.every(log => validLog(log, request))) ||
    !validEthereumCatalogScope(value)) return null;
  const scope = request.scoped || hasCollectionFields(value) || 'deploymentId' in value
    ? parseEthereumPublicScope(value, request)
    : value.catalogRevision === undefined ? {} : { catalogRevision: value.catalogRevision };
  if (!scope) return null;
  const items = value.items.map(item => parseEthereumInventoryItem(item, request, isRecord(item) ? normalizeEthereumAddress(item.owner) ?? '' : ''));
  return { ...scope, status: value.status, confirmations: value.confirmations, items, burnedTokenIds: value.burnedTokenIds,
    ...(value.logs !== undefined && { logs: value.logs }) };
}

export const ethereumPublicRoutes = {
  config: ethereumRoute('GET', paths.config, (value, _request: undefined) => parseEthereumConfig(value)),
  collectionConfig: ethereumRoute('GET', paths.config, (value, request: Collection) => collectionConfig(value, request) ? value : null),
  stats: ethereumRoute('GET', paths.stats, (value, request: OwnerRequest) => {
    const stats = isRecord(value) && value.publicRelicsMinted === undefined ? { ...value, publicRelicsMinted: 0 } : value;
    if (!validStats(stats, request)) return null;
    if (request.scoped || 'dropId' in stats || 'deploymentId' in stats || 'catalogRevision' in stats) {
      const scope = parseEthereumPublicScope(stats, request);
      return scope && { ...stats, ...scope };
    }
    return stats;
  }),
  relics: ethereumRoute('GET', paths.relics, (value, request: OwnerRequest) => {
    const relics: unknown = isRecord(value) ? { publicRelicsMinted: 0, publicSale: null, ...value } : null;
    return validRelics(relics, request) ? relics : null;
  }),
  metadata: ethereumRoute('GET', paths.metadata, (value, request: MetadataRequest) => {
    if (!isRecord(value) || !isEthereumMetadata(value)) return null;
    if (request.scoped || hasCollectionFields(value) || 'deploymentId' in value || 'catalogRevision' in value) {
      const scope = parseEthereumPublicScope(value, request);
      return scope && { ...value, ...scope };
    }
    return value;
  }),
  inventory: ethereumRoute('GET', paths.inventory, inventory),
  transactionsConfirm: ethereumRoute('POST', paths.transactionsConfirm, confirmation),
};
