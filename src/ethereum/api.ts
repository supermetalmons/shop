import {
  ETHEREUM_API_PATHS,
  isEthereumAuthScope, type EthereumAuthScope,
  type Ethereum111kConfig, type EthereumAuthChallenge, type EthereumClaimPrepareResponse,
  type EthereumConfirmationResponse, type EthereumDeliveryConfirmResponse, type EthereumDeliveryPrepareResponse, type EthereumInventoryItem,
  type EthereumInventoryResponse, type EthereumPreparedTransaction, type EthereumProfileResponse,
  type EthereumSaveAddressRequest, type EthereumSaveAddressResponse, type EthereumSession,
  type EthereumShipmentsResponse, type EthereumStats, type EthereumTransactionConfirmResponse,
  type EthereumRelicStatus,
  type EthereumDeliveryPrepareRequest, type EthereumDeliveryConfirmRequest,
  type EthereumClaimPrepareRequest, type EthereumClaimConfirmRequest,
} from '../../shared/ethereum/api';
import { ethereumAssetId, ethereumItemDisplayIdMaximum, ethereumRelicClaimCount, ETHEREUM_ITEM_KINDS, ETHEREUM_MAX_RELICS, ETHEREUM_CRATES_PER_RELIC, ETHEREUM_MAX_DISCOUNT_ALLOWANCE, ETHEREUM_MAX_UNBOX_QUANTITY, ETHEREUM_MAX_INVENTORY_EXPECTED_IDS, ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE, normalizeEthereumAddress, normalizeEthereumTokenId, type EthereumMetadata } from '../../shared/ethereum/protocol';
import { requestEthereumJson, type EthereumRequestOptions } from './request';
import { ethereumRetryAfterMs } from './retryAfter';
import type { EthereumLog } from '../../shared/ethereum/abi';
import type { EthereumSubmission } from './state';
import { matchesEthereumOperationEvent } from './recovery';
import { ethereumMetadataBaseUri } from '../../shared/ethereum/config';
import { hasValidEthereumMedia } from './artworkMedia';
import { isShipmentHistoryCursor, type ShipmentPageRequest } from '../../shared/shipmentHistory';
import { assertEthereumCatalog, assertSameEthereumCatalog, retainEthereumMetadata, validEthereumCatalogScope, validEthereumMetadataRevision } from './catalogRevision';

export class EthereumApiError extends Error {
  readonly retryAtMs: number | null;
  constructor(readonly status: number, message: string, readonly code: string | null = null, readonly rejectedSessionToken: string | null = null,
    readonly retryAfterMs: number | null = null) {
    super(message);
    this.retryAtMs = retryAfterMs === null ? null : Date.now() + retryAfterMs;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(): never { throw new Error('The Ethereum service returned an invalid response.'); }
function amount(value: unknown): value is string { return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value); }

async function request(path: string, options: EthereumRequestOptions = {}): Promise<unknown> {
  const { response, value } = await requestEthereumJson(path, options);
  if (!response.ok) {
    const detail = record(value) && record(value.error) ? value.error : value;
    const message = record(detail) && typeof detail.message === 'string' ? detail.message :
      response.status === 401 ? 'Your Ethereum session expired. Sign in again.' :
      response.status === 503 ? 'This Ethereum drop is not available yet.' : 'The Ethereum request failed. Please try again.';
    const code = record(detail) && record(detail.details) && detail.details.kind === 'transaction-reverted' ? 'transaction-reverted' :
      record(detail) && typeof detail.code === 'string' ? detail.code : null;
    throw new EthereumApiError(response.status, message, code, response.status === 401 ? options.session?.token ?? null : null,
      ethereumRetryAfterMs(response.headers.get('Retry-After'), record(detail) && record(detail.details) ? detail.details.retryAfterMs : undefined));
  }
  return value;
}

export function parseEthereumConfig(value: unknown): Ethereum111kConfig {
  if (!record(value) || value.dropId !== '111k_devnet' || typeof value.chainId !== 'number' || ![11155111, 31337].includes(value.chainId) ||
    typeof value.chainName !== 'string' || typeof value.enabled !== 'boolean' || value.testnet !== true || typeof value.metadataBaseUri !== 'string' ||
    (value.contractAddress !== null && !normalizeEthereumAddress(value.contractAddress)) || (value.enabled && value.contractAddress === null) ||
    typeof value.walletRpcUrl !== 'string' || typeof value.explorerUrl !== 'string' ||
    !amount(value.cratePriceWei) || !amount(value.warehousePriceWei) || !amount(value.deliveryFeeWei) ||
    !Number.isSafeInteger(value.maxMintQuantity) || Number(value.maxMintQuantity) < 1 || Number(value.maxMintQuantity) > 15 ||
    !Number.isSafeInteger(value.maxUnboxQuantity) || Number(value.maxUnboxQuantity) < 1 || Number(value.maxUnboxQuantity) > ETHEREUM_MAX_UNBOX_QUANTITY ||
    !Number.isSafeInteger(value.maxDeliveryItems) || Number(value.maxDeliveryItems) < 1 || Number(value.maxDeliveryItems) > 50 ||
    !Number.isSafeInteger(value.confirmationBlocks) || Number(value.confirmationBlocks) < 1 || !validEthereumCatalogScope(value)) return invalid();
  const rpc = new URL(value.walletRpcUrl);
  ethereumMetadataBaseUri(value.metadataBaseUri, value.chainId);
  if (rpc.protocol !== 'https:' && !(value.chainId === 31337 && rpc.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(rpc.hostname))) return invalid();
  return { ...value, contractAddress: normalizeEthereumAddress(value.contractAddress) } as Ethereum111kConfig;
}

export function parseEthereumInventoryItem(value: unknown, config: Ethereum111kConfig, owner: string): EthereumInventoryItem {
  if (!record(value) || value.chainId !== config.chainId || normalizeEthereumAddress(value.contractAddress) !== config.contractAddress ||
    normalizeEthereumAddress(value.owner) !== owner || typeof value.tokenId !== 'string' || normalizeEthereumTokenId(value.tokenId) !== value.tokenId ||
    !ETHEREUM_ITEM_KINDS.includes(value.kind as EthereumInventoryItem['kind']) || typeof value.name !== 'string' ||
    !Number.isSafeInteger(value.displayId) || Number(value.displayId) < 1 ||
    Number(value.displayId) > ethereumItemDisplayIdMaximum(value.kind as EthereumInventoryItem['kind']) ||
    !hasValidEthereumMedia(value) || !validEthereumMetadataRevision(value.metadataRevision)) return invalid();
  const id = ethereumAssetId(config.chainId, config.contractAddress!, value.tokenId as string);
  if (value.id !== id) return invalid();
  return value as EthereumInventoryItem;
}

function transaction(value: unknown): EthereumPreparedTransaction {
  if (!record(value) || !normalizeEthereumAddress(value.to) || typeof value.data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value.data) ||
    typeof value.value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value.value) || !Number.isSafeInteger(value.chainId)) return invalid();
  return value as EthereumPreparedTransaction;
}

export const ethereumApi = {
  async config(signal?: AbortSignal) { return parseEthereumConfig(await request(ETHEREUM_API_PATHS.config, { signal })); },
  async relics(config: Ethereum111kConfig, owner: string | null, signal?: AbortSignal): Promise<EthereumRelicStatus> {
    const contractAddress = normalizeEthereumAddress(config.contractAddress);
    if (!contractAddress || /^0x0{40}$/.test(contractAddress)) return invalid();
    const address = owner === null ? null : normalizeEthereumAddress(owner);
    if (owner !== null && (!address || /^0x0{40}$/.test(address))) return invalid();
    const params = new URLSearchParams({ chainId: String(config.chainId), contractAddress });
    if (address) params.set('owner', address);
    const value = await request(`${ETHEREUM_API_PATHS.relics}?${params}`, { signal });
    if (record(value)) {
      if (value.publicRelicsMinted === undefined) value.publicRelicsMinted = 0;
      if (value.publicSale === undefined) value.publicSale = null;
    }
    if (!record(value) || value.chainId !== config.chainId || normalizeEthereumAddress(value.contractAddress) !== contractAddress ||
      (address === null ? value.owner !== null : normalizeEthereumAddress(value.owner) !== address) ||
      !Number.isSafeInteger(value.observedBlock) || Number(value.observedBlock) < 0 ||
      typeof value.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(value.blockHash) || typeof value.saleActive !== 'boolean' ||
      !['relicsAllocated', 'relicsMinted', 'publicRelicsMinted', 'remainingRelics', 'relicLimit', 'relicsUsed', 'remainingAllowance']
        .every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0 && Number(value[key]) <= ETHEREUM_MAX_RELICS) ||
      !Number.isSafeInteger(value.claimedMask) || Number(value.claimedMask) < 0 || Number(value.claimedMask) >= 2 ** ETHEREUM_MAX_RELICS ||
      Number(value.relicsMinted) > Number(value.relicsAllocated) || Number(value.relicsUsed) > Number(value.relicsMinted) ||
      Number(value.relicsAllocated) + Number(value.publicRelicsMinted) > ETHEREUM_MAX_RELICS ||
      ethereumRelicClaimCount(Number(value.claimedMask)) !== Number(value.relicsMinted) + Number(value.publicRelicsMinted) ||
      Number(value.remainingRelics) !== Number(value.relicsAllocated) - Number(value.relicsMinted) ||
      Number(value.remainingAllowance) !== Math.max(0, Number(value.relicLimit) - Number(value.relicsUsed))) return invalid();
    const sale = value.publicSale;
    if (sale !== null && (!record(sale) || !['limit', 'minted', 'mintable', 'freeLimit', 'freeUsed', 'remainingFreeAllowance']
      .every(key => Number.isSafeInteger(sale[key]) && Number(sale[key]) >= 0 && Number(sale[key]) <= ETHEREUM_MAX_RELICS) ||
      !amount(sale.priceWei) || typeof sale.active !== 'boolean' || sale.minted !== value.publicRelicsMinted ||
      Number(sale.minted) > Number(sale.limit) || Number(sale.limit) + Number(value.relicsAllocated) > ETHEREUM_MAX_RELICS ||
      Number(sale.mintable) > Number(sale.limit) - Number(sale.minted) || Number(sale.freeUsed) > Number(sale.minted) ||
      (!value.saleActive || !sale.active) && sale.mintable !== 0 ||
      sale.remainingFreeAllowance !== Math.max(0, Number(sale.freeLimit) - Number(sale.freeUsed)))) return invalid();
    if (sale === null && value.publicRelicsMinted !== 0) return invalid();
    return value as EthereumRelicStatus;
  },
  async relicMetadata(_config: Ethereum111kConfig, signal?: AbortSignal): Promise<EthereumMetadata[]> {
    const metadata = new Array<EthereumMetadata>(ETHEREUM_MAX_RELICS);
    const cancellation = new AbortController();
    const combined = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      try {
        while (next < metadata.length) {
          combined.throwIfAborted();
          const index = next++;
          const value = await request(`${ETHEREUM_API_PATHS.metadata}?${new URLSearchParams({ kind: 'relic', displayId: String(index + 1) })}`, { signal: combined, preserveTraitNumbers: true });
          if (!record(value) || typeof value.name !== 'string' || !hasValidEthereumMedia(value)) return invalid();
          metadata[index] = value as EthereumMetadata;
        }
      } catch (error) { cancellation.abort(error); throw error; }
    }));
    combined.throwIfAborted();
    return metadata;
  },
  async stats(config: Ethereum111kConfig, owner: string | null, signal?: AbortSignal): Promise<EthereumStats> {
    const address = owner === null ? null : normalizeEthereumAddress(owner);
    if (owner !== null && (!address || /^0x0{40}$/.test(address))) return invalid();
    const value = await request(`${ETHEREUM_API_PATHS.stats}${address ? `?${new URLSearchParams({ owner: address })}` : ''}`, { signal });
    if (record(value) && value.publicRelicsMinted === undefined) value.publicRelicsMinted = 0;
    if (!record(value) || !['allocatedCrates', 'warehousesMinted', 'artworksMinted', 'remainingCrates', 'remainingWarehouses', 'relicsAllocated', 'relicsMinted', 'publicRelicsMinted', 'remainingRelics'].every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0) ||
      value.chainId !== config.chainId || normalizeEthereumAddress(value.contractAddress) !== config.contractAddress ||
      (address === null ? value.owner !== null : normalizeEthereumAddress(value.owner) !== address) ||
      !amount(value.cratePriceWei) || !amount(value.warehousePriceWei) || !amount(value.discountCratePriceWei) ||
      typeof value.discountMerkleRoot !== 'string' || !/^0x[0-9a-f]{64}$/.test(value.discountMerkleRoot) ||
      value.discountAllowance === 0 ||
      !['discountAllowance', 'discountUsed'].every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0 && Number(value[key]) <= ETHEREUM_MAX_DISCOUNT_ALLOWANCE) ||
      (Object.hasOwn(value, 'maxDiscountedMints') || Object.hasOwn(value, 'totalDiscountedMints')) &&
        (!['maxDiscountedMints', 'totalDiscountedMints'].every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0 && Number(value[key]) <= 5555) ||
          Number(value.totalDiscountedMints) > Number(value.maxDiscountedMints)) ||
      Number(value.relicsAllocated) > ETHEREUM_MAX_RELICS || Number(value.relicsMinted) > Number(value.relicsAllocated) ||
      Number(value.relicsAllocated) + Number(value.publicRelicsMinted) > ETHEREUM_MAX_RELICS ||
      Number(value.allocatedCrates) < (Number(value.relicsAllocated) + Number(value.publicRelicsMinted)) * ETHEREUM_CRATES_PER_RELIC ||
      Number(value.remainingRelics) !== Number(value.relicsAllocated) - Number(value.relicsMinted) ||
      typeof value.saleActive !== 'boolean') return invalid();
    return value as EthereumStats;
  },
  async inventory(config: Ethereum111kConfig, owner: string, cursor: string | null, signal?: AbortSignal, expectedTokenIds: string[] = []): Promise<EthereumInventoryResponse> {
    const expected = cursor ? [] : [...new Set(expectedTokenIds)];
    if (expected.length > ETHEREUM_MAX_INVENTORY_EXPECTED_IDS) throw new Error('Too many expected Ethereum token IDs.');
    const batches: string[][] = [];
    for (let offset = 0; offset < expected.length; offset += ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE) {
      batches.push(expected.slice(offset, offset + ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE));
    }
    if (!batches.length) batches.push([]);
    for (let attempt = 0; ; attempt++) {
      const pages: EthereumInventoryResponse[] = [];
      for (let offset = 0; offset < batches.length; offset += 2) {
        signal?.throwIfAborted();
        pages.push(...await Promise.all(batches.slice(offset, offset + 2).map(async ids => {
          const params = new URLSearchParams({ owner });
          if (cursor) params.set('cursor', cursor);
          else if (ids.length) params.set('expectedTokenIds', ids.join(','));
          const value = await request(`${ETHEREUM_API_PATHS.inventory}?${params}`, { signal, preserveTraitNumbers: true });
          if (!record(value) || !Array.isArray(value.items) || value.items.length > 500 ||
            (value.nextCursor !== null && typeof value.nextCursor !== 'string') || !Number.isSafeInteger(value.observedBlock) || !validEthereumCatalogScope(value)) return invalid();
          const page: EthereumInventoryResponse = { items: value.items.map(item => parseEthereumInventoryItem(item, config, owner)),
            nextCursor: value.nextCursor as string | null, observedBlock: Number(value.observedBlock),
            ...(value.catalogRevision !== undefined && { catalogRevision: Number(value.catalogRevision) }),
            ...(value.deploymentId !== undefined && { deploymentId: value.deploymentId as string | null }) };
          assertEthereumCatalog(config, page);
          return page;
        })));
      }
      for (const page of pages) assertSameEthereumCatalog(pages[0], page);
      const catalogRevision = Math.max(...pages.map(page => page.catalogRevision ?? 0));
      if (attempt === 0 && pages.some(page => (page.catalogRevision ?? 0) !== catalogRevision)) continue;
      const items = new Map<string, EthereumInventoryItem>();
      for (const item of pages.flatMap(page => page.items)) items.set(item.id, retainEthereumMetadata(items.get(item.id), item));
      return {
        ...(pages.some(page => page.catalogRevision !== undefined) && { catalogRevision }),
        ...(pages[0].deploymentId !== undefined && { deploymentId: pages[0].deploymentId }),
        items: [...items.values()],
        nextCursor: pages[0].nextCursor,
        observedBlock: Math.min(...pages.map(page => page.observedBlock)),
      };
    }
  },
  async challenge(address: string, config: EthereumAuthScope, signal?: AbortSignal): Promise<EthereumAuthChallenge> {
    const value = await request(ETHEREUM_API_PATHS.authChallenge, { body: { dropId: config.dropId, address, chainId: config.chainId }, signal });
    if (!record(value) || typeof value.challengeId !== 'string' || typeof value.message !== 'string' || !Number.isSafeInteger(value.expiresAtMs)) return invalid();
    return value as EthereumAuthChallenge;
  },
  async verify(challengeId: string, signature: string, signal?: AbortSignal): Promise<EthereumSession> {
    const value = await request(ETHEREUM_API_PATHS.authVerify, { body: { challengeId, signature }, signal });
    if (!record(value) || typeof value.token !== 'string' || !normalizeEthereumAddress(value.address) ||
      !isEthereumAuthScope({ chainId: value.chainId, dropId: value.dropId }) || !Number.isSafeInteger(value.expiresAtMs)) return invalid();
    return value as EthereumSession;
  },
  logout(session: EthereumSession) { return request(ETHEREUM_API_PATHS.authLogout, { body: {}, session }); },
  async profile(session: EthereumSession, signal?: AbortSignal): Promise<EthereumProfileResponse> {
    const value = await request(ETHEREUM_API_PATHS.profile, { session, signal });
    if (!record(value) || normalizeEthereumAddress(value.wallet) !== session.address || !Array.isArray(value.addresses)) return invalid();
    return value as EthereumProfileResponse;
  },
  async saveAddress(body: EthereumSaveAddressRequest, session: EthereumSession): Promise<EthereumSaveAddressResponse> {
    const value = await request(ETHEREUM_API_PATHS.addresses, { body, session });
    if (!record(value) || !record(value.address) || typeof value.address.id !== 'string') return invalid();
    return value as EthereumSaveAddressResponse;
  },
  async shipments(session: EthereumSession, signal?: AbortSignal, page: ShipmentPageRequest = {}): Promise<EthereumShipmentsResponse> {
    const params = new URLSearchParams();
    if (page.limit !== undefined) params.set('limit', String(page.limit));
    if (page.cursor) params.set('cursor', JSON.stringify(page.cursor));
    const value = await request(`${ETHEREUM_API_PATHS.shipments}${params.size ? `?${params}` : ''}`, { session, signal });
    if (!record(value) || !Array.isArray(value.orders)) return invalid();
    const nextCursor = value.nextCursor === undefined ? null : value.nextCursor;
    if (nextCursor === null) return { orders: value.orders, nextCursor: null };
    if (!isShipmentHistoryCursor(nextCursor, session.address) ||
      nextCursor.documentPath.split('/')[1] !== session.dropId) return invalid();
    return { orders: value.orders, nextCursor };
  },
  async prepareDelivery(tokenIds: string[], addressId: string, requestId: string, session: EthereumSession, signal?: AbortSignal): Promise<EthereumDeliveryPrepareResponse> {
    const value = await request(ETHEREUM_API_PATHS.deliveryPrepare, { body: { tokenIds, addressId, requestId } satisfies EthereumDeliveryPrepareRequest, session, signal });
    if (!record(value) || !Number.isSafeInteger(value.orderId) || !record(value.quote) || !Number.isSafeInteger(value.expiresAtMs)) return invalid();
    return { ...value, transaction: transaction(value.transaction) } as EthereumDeliveryPrepareResponse;
  },
  async prepareClaim(receiptId: string, code: string, session: EthereumSession, signal?: AbortSignal): Promise<EthereumClaimPrepareResponse> {
    const value = await request(ETHEREUM_API_PATHS.claimPrepare, { body: { receiptId, code } satisfies EthereumClaimPrepareRequest, session, signal });
    if (!record(value) || typeof value.claimId !== 'string' || value.receiptId !== receiptId || !Number.isSafeInteger(value.expiresAtMs)) return invalid();
    return { ...value, transaction: transaction(value.transaction) } as EthereumClaimPrepareResponse;
  },
  async confirmDelivery(orderId: number, transactionHash: string, session: EthereumSession): Promise<EthereumDeliveryConfirmResponse> {
    return await request(ETHEREUM_API_PATHS.deliveryConfirm, { body: { orderId, transactionHash } satisfies EthereumDeliveryConfirmRequest, session }) as EthereumDeliveryConfirmResponse;
  },
  async confirmClaim(claimId: string, transactionHash: string, session: EthereumSession): Promise<EthereumConfirmationResponse> {
    return await request(ETHEREUM_API_PATHS.claimConfirm, { body: { claimId, transactionHash } satisfies EthereumClaimConfirmRequest, session }) as EthereumConfirmationResponse;
  },
  async confirm(transactionHash: string, config: Ethereum111kConfig, owner: string, signal?: AbortSignal, operation?: EthereumSubmission): Promise<EthereumTransactionConfirmResponse> {
    const value = await request(ETHEREUM_API_PATHS.transactionsConfirm, { body: { transactionHash }, signal, preserveTraitNumbers: true });
    if (!record(value) || !['pending', 'confirmed'].includes(String(value.status)) || !Number.isSafeInteger(value.confirmations) ||
      !Array.isArray(value.items) || !Array.isArray(value.burnedTokenIds) || !value.burnedTokenIds.every(id => typeof id === 'string' && normalizeEthereumTokenId(id) === id)) return invalid();
    if (value.status === 'confirmed' && operation && operation.action !== 'cancel') {
      if (!operation.intent) throw new Error('The saved transaction is missing its original request. Check your wallet before stopping tracking.');
      if (!Array.isArray(value.logs) || !value.logs.every((log): log is EthereumLog => record(log) &&
        normalizeEthereumAddress(log.address) === config.contractAddress && Array.isArray(log.topics) &&
        log.topics.every(topic => typeof topic === 'string' && /^0x[0-9a-fA-F]{64}$/.test(topic)) &&
        typeof log.data === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(log.data))) return invalid();
      const matches = value.logs.filter(log => matchesEthereumOperationEvent(operation, owner, config.contractAddress!, log)).length;
      if (matches !== 1) {
        if (Number(value.confirmations) < config.confirmationBlocks) {
          return { status: 'pending', confirmations: Number(value.confirmations), items: [], burnedTokenIds: [] };
        }
        if (matches > 1) throw new EthereumApiError(409, 'This transaction contains multiple matching operations. Check your wallet before stopping tracking.', 'operation-ambiguous');
        throw new EthereumApiError(409, 'The Ethereum operation did not succeed. Check your wallet before trying again.', 'operation-failed');
      }
    }
    return { status: value.status as 'pending' | 'confirmed', confirmations: Number(value.confirmations),
      items: value.items.map(item => parseEthereumInventoryItem(item, config, record(item) ? normalizeEthereumAddress(item.owner) ?? '' : '')).filter(item => item.owner === owner),
      burnedTokenIds: value.burnedTokenIds as string[] };
  },
};
