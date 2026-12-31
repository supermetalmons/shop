import { ethereumPublicRoutes as routes } from '../../../../shared/api/ethereumPublic.js';
import { validatedResult } from './httpResponse.js';
import * as nft from '../../../../shared/ethereum/nft111k.generated.js';
import type { EthereumStats, EthereumInventoryResponse } from '../../../../shared/ethereum/api.js';
import type { EthereumInventoryItem, EthereumItemKind, EthereumMetadata } from '../../../../shared/ethereum/protocol.js';
import { isEthereumHtmlMedia, isEthereumMetadataImage } from '../../../../shared/ethereum/metadataImage.js';
import { fixedEthereumMetadata } from '../../../../shared/ethereum/fixedMetadata.js';
import { ethereumTokenMetadataUri } from '../../../../shared/ethereum/metadataUri.js';
import {
  ETHEREUM_CRATES_PER_WAREHOUSE, ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE, ETHEREUM_ITEM_KINDS,
  ETHEREUM_MAX_TOKEN_INFO_BATCH_SIZE, ethereumAssetId, ethereumHexQuantity, ethereumItemKind,
  ethereumItemDisplayIdMaximum, ethereumMetadataTokenId, isPossibleArtworkMintCount, normalizeEthereumTokenId,
} from '../../../../shared/ethereum/protocol.js';
import { decode111kStats, minimum111kAllocatedCrates, valid111kDiscountUsage, valid111kRelicSupply } from '../../../../shared/ethereum/stats.js';
import { createTimedAbortScope, isSignalCancellationError, raceWithSignal } from './boundedRequest.js';
import { cancelResponseBody, readBoundedResponseJson } from './boundedResponse.js';
import { isRecord } from './dataAccess.js';
import { metadataNumber, parseMetadataJson } from './ethereumMetadataJson.js';
import { EthereumApiError } from './ethereumError.js';
import { ethereum111kWritesAllowed } from './ethereumControl.js';
import {
  ethereumCatalogSnapshot, requireEthereumCatalogSnapshot, InventoryCatalogSession, INVENTORY_MERGE_WINDOW_MS,
  INVENTORY_PAGE_SIZE as PAGE_SIZE, INVENTORY_CONTINUATION_PAGES as CONTINUATION_PAGES,
} from './ethereumCatalogRevision.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import { cachedAlchemyOwnerIds, cachedEthereumCollectionStats, type EthereumOwnerIds } from './ethereumPublicReadCache.js';
import { fetchAlchemyNft, RpcProviderError } from './ethereumProvider.js';
import { ProviderBudgetUnavailable } from './ethereumProviderBudget.js';
import { MAX_REVEAL_METADATA_BYTES } from './ethereumRevealAttributes.js';
import {
  ethereumAddress, ethereumBlockSnapshot, ethereumCall, ethereumCallBatch, ethereumRpc, requireEthereumContract, rpcInteger,
  verifyEthereumBlockSnapshot, ethereumRelicInterfaceAvailable, withEthereumReadProvider, type EthereumContext, type EthereumCollectionReadContext, type EthereumReadContext,
} from './ethereumRuntime.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const INVENTORY_MERGE_LIMIT_CHARS = 512 * 1024;

export type EthereumTokenInfo = { tokenId: string; kind: EthereumItemKind; displayId: number; owner: string };
export type EthereumLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string;
  transactionHash: string; logIndex: string; removed?: boolean };
export type EthereumReceipt = { transactionHash: string; blockNumber: string; blockHash: string; status: string;
  from: string; to: string | null; logs: EthereumLog[] };

export function parseEthereumLog(value: unknown): EthereumLog {
  if (!value || typeof value !== 'object') throw new EthereumApiError('unavailable', 'Invalid Ethereum log.');
  const row = value as Record<string, unknown>;
  if (typeof row.address !== 'string' || !Array.isArray(row.topics) || !row.topics.every((topic) => typeof topic === 'string' && /^0x[0-9a-fA-F]{64}$/.test(topic)) ||
    typeof row.data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(row.data) || typeof row.blockNumber !== 'string' ||
    typeof row.blockHash !== 'string' || typeof row.transactionHash !== 'string' || typeof row.logIndex !== 'string') {
    throw new EthereumApiError('unavailable', 'Invalid Ethereum log.');
  }
  return row as EthereumLog;
}

export async function ethereumReceipt(context: EthereumCollectionReadContext, hash: string, allowReverted = false): Promise<{ receipt: EthereumReceipt | null; confirmations: number }> {
  const raw = await ethereumRpc(context, 'eth_getTransactionReceipt', [hash]);
  if (raw === null) return { receipt: null, confirmations: 0 };
  if (!raw || typeof raw !== 'object') throw new EthereumApiError('unavailable', 'Invalid Ethereum transaction receipt.');
  const row = raw as Record<string, unknown>;
  if (row.transactionHash !== hash || typeof row.blockNumber !== 'string' || typeof row.blockHash !== 'string' ||
    (row.status !== '0x0' && row.status !== '0x1') || typeof row.from !== 'string' || !Array.isArray(row.logs)) {
    throw new EthereumApiError('unavailable', 'Invalid Ethereum transaction receipt.');
  }
  const block = rpcInteger(row.blockNumber);
  const [headRaw, canonicalRaw] = await Promise.all([
    ethereumRpc(context, 'eth_blockNumber', []), ethereumRpc(context, 'eth_getBlockByNumber', [row.blockNumber, false]),
  ]);
  const canonical = canonicalRaw && typeof canonicalRaw === 'object' ? canonicalRaw as Record<string, unknown> : null;
  if (!canonical || canonical.hash !== row.blockHash) return { receipt: null, confirmations: 0 };
  if (row.status !== '0x1' && !allowReverted) throw new EthereumApiError('failed-precondition', 'The Ethereum transaction reverted.', { kind: 'transaction-reverted' });
  const logs = row.logs.map(parseEthereumLog);
  return { receipt: { ...row, logs } as EthereumReceipt, confirmations: Math.max(0, rpcInteger(headRaw) - block + 1) };
}

function metadataAspectRatio(value: unknown): EthereumMetadata['aspectRatio'] {
  if (!value || typeof value !== 'object' || !('width' in value) || !('height' in value)) return;
  const width = metadataNumber(value.width);
  const height = metadataNumber(value.height);
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) return { width, height };
}

function parseMetadata(value: unknown): EthereumMetadata {
  if (!value || typeof value !== 'object' || !('name' in value) || !('image' in value) ||
    typeof value.name !== 'string' || !isEthereumMetadataImage(value.image) ||
    'category' in value && value.category === 'html' && (!('animation_url' in value) || !isEthereumHtmlMedia(value.image, value.animation_url))) {
    throw new EthereumApiError('unavailable', 'Invalid Ethereum metadata.');
  }
  const aspectRatio = 'aspectRatio' in value && metadataAspectRatio(value.aspectRatio);
  return { name: value.name, image: value.image,
    ...('readyToHatch' in value && value.readyToHatch === true ? { readyToHatch: true as const } : {}),
    ...('category' in value && (value.category === 'egg' || value.category === 'painting' || value.category === 'video' ||
      value.category === '3d' || value.category === 'animated' || value.category === 'html')
      ? { category: value.category } : {}),
    ...('revealStatus' in value && (value.revealStatus === 'unrevealed' || value.revealStatus === 'revealed')
      ? { revealStatus: value.revealStatus } : {}),
    ...('animation_url' in value && typeof value.animation_url === 'string' && /^https:\/\//i.test(value.animation_url) &&
      isEthereumMetadataImage(value.animation_url) ? { animation_url: value.animation_url } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...('description' in value && typeof value.description === 'string' ? { description: value.description } : {}),
    ...('attributes' in value && Array.isArray(value.attributes) ? { attributes: value.attributes } : {}) };
}

async function readMetadata(context: EthereumCollectionReadContext, tokenId: string): Promise<EthereumMetadata> {
  const uri = ethereumTokenMetadataUri(context.config, tokenId);
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await context.fetch(uri, {
      headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'manual', signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new EthereumApiError('unavailable', 'Ethereum metadata is temporarily unavailable.');
  }
  if (response.status !== 200) {
    await cancelResponseBody(response);
    throw new EthereumApiError('unavailable', 'Ethereum metadata is temporarily unavailable.');
  }
  return parseMetadata(await readBoundedResponseJson(response, { maxBytes: MAX_REVEAL_METADATA_BYTES, contentType: 'require-json', parseJson: parseMetadataJson, signal,
    createError: () => new EthereumApiError('unavailable', 'Invalid Ethereum metadata.') }));
}

function readChunks<T>(values: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
}

export async function ethereumTokenInfos(context: EthereumCollectionReadContext, ids: string[], blockReference = 'latest'): Promise<EthereumTokenInfo[]> {
  const batches = readChunks(ids, ETHEREUM_MAX_TOKEN_INFO_BATCH_SIZE);
  const values = await ethereumCallBatch(context, batches.map(batch => nft.getTokenInfos.encode(batch)), blockReference);
  return values.flatMap((value, index) => {
    const [rows] = nft.getTokenInfos.decodeResult(value);
    if (!Array.isArray(rows) || rows.length !== batches[index].length) throw new EthereumApiError('unavailable', 'Ethereum token information is incomplete.');
    return rows.flatMap(([rawKind, rawDisplayId, rawOwner], itemIndex) => {
      if (rawKind === 0n && rawDisplayId === 0n && rawOwner === ZERO_ADDRESS) return [];
      const kind = ethereumItemKind(Number(rawKind));
      const displayId = Number(rawDisplayId);
      if (!kind || rawOwner === ZERO_ADDRESS || !Number.isSafeInteger(displayId) || displayId < 1 ||
        displayId > ethereumItemDisplayIdMaximum(kind)) {
        throw new EthereumApiError('unavailable', 'Invalid Ethereum token information.');
      }
      return [{ tokenId: batches[index][itemIndex], kind, displayId, owner: ethereumAddress(rawOwner) }];
    });
  });
}

export async function ethereumInventoryItems(context: EthereumCollectionReadContext, infos: EthereumTokenInfo[]): Promise<EthereumInventoryItem[]> {
  return (await ethereumInventorySnapshot(context, infos)).items;
}

export async function ethereumInventorySnapshot(context: EthereumCollectionReadContext, infos: EthereumTokenInfo[]) {
  const { items, catalog } = await loadInventoryMetadata(context, infos);
  if (!context.publicDeployment) await requireEthereumCatalogSnapshot(context, catalog);
  return { items, catalogRevision: catalog.catalogRevision, deploymentId: catalog.deploymentId };
}

async function loadInventoryMetadata(context: EthereumCollectionReadContext, infos: EthereumTokenInfo[],
  session?: InventoryCatalogSession) {
  const contractAddress = requireEthereumContract(context);
  for (const info of infos) {
    if (ethereumMetadataTokenId(info.kind, info.displayId) !== info.tokenId) {
      throw new EthereumApiError('unavailable', 'Invalid Ethereum token information.');
    }
  }
  const ids = [...new Set(infos.filter(info => info.kind === 'artwork').map(info => info.tokenId))];
  let catalog = await ethereumCatalogSnapshot(context, ids, session);
  const metadataScope = { ...context.config, deploymentId: catalog.deploymentId };
  const canonical = new Set(catalog.artworks.map(value => value.tokenId));
  const metadata = new Map<string, EthereumMetadata>();
  const missing = new Set<string>();
  for (const { tokenId, kind, displayId } of infos) {
    if (canonical.has(tokenId) || metadata.has(tokenId)) continue;
    const fixed = fixedEthereumMetadata(metadataScope, kind, displayId);
    if (fixed) metadata.set(tokenId, fixed);
    else missing.add(tokenId);
  }
  if (missing.size) {
    await mapWithConcurrency([...missing], 8, async (tokenId, _index, signal) => {
      metadata.set(tokenId, await readMetadata({ ...context, signal }, tokenId));
    }, { signal: context.signal, failureMode: 'fail-fast' });
    catalog = await ethereumCatalogSnapshot(context, ids);
  }
  for (const artwork of catalog.artworks) {
    metadata.set(artwork.tokenId, { ...parseMetadata(parseMetadataJson(artwork.metadataJson)), metadataRevision: artwork.metadataRevision });
    artwork.metadataJson = '';
  }
  const items = infos.map(info => {
    const value = metadata.get(info.tokenId);
    if (!value) throw new EthereumApiError('unavailable', 'Artwork metadata is temporarily unavailable.');
    return { ...info, ...value, id: ethereumAssetId(context.config.chainId, contractAddress, info.tokenId),
      chainId: context.config.chainId, contractAddress };
  });
  return { items, catalog };
}

export async function readAlchemyOwnerIds(context: EthereumReadContext, wallet: string, cursor: string | null): Promise<EthereumOwnerIds> {
  const key = context.env.ALCHEMY_MI_NOTE_API_KEY?.trim();
  if (!key) throw new EthereumApiError('unavailable', 'Ethereum inventory is unavailable.');
  const host = context.config.chainId === 1 ? 'eth-mainnet' : context.config.chainId === 11155111 ? 'eth-sepolia' : null;
  if (!host) throw new EthereumApiError('unavailable', 'Ethereum inventory network is unsupported.');
  const url = new URL(`https://${host}.g.alchemy.com/nft/v3/${encodeURIComponent(key)}/getNFTsForOwner`);
  url.searchParams.set('owner', wallet);
  url.searchParams.set('contractAddresses[]', requireEthereumContract(context));
  url.searchParams.set('withMetadata', 'false');
  url.searchParams.set('pageSize', String(PAGE_SIZE));
  if (cursor) url.searchParams.set('pageKey', cursor);
  const response = await fetchAlchemyNft(context.env, url, {},
    { signal: context.signal, fetch: context.fetch, budgetClient: context.providerBudgetClient });
  const body = await readBoundedResponseJson(response, { maxBytes: 512 * 1024, contentType: 'require-json', signal: context.signal,
    createError: () => new EthereumApiError('unavailable', 'Ethereum inventory is unavailable.') });
  if (!response.ok || !body || typeof body !== 'object' || !('ownedNfts' in body) || !Array.isArray(body.ownedNfts) || body.ownedNfts.length > PAGE_SIZE) {
    throw new EthereumApiError('unavailable', 'Ethereum inventory is unavailable.');
  }
  const record = body as Record<string, unknown>;
  const ids = body.ownedNfts.map((value: Record<string, unknown>) => {
    const id = normalizeEthereumTokenId(value.tokenId);
    const address = typeof value.contractAddress === 'string' ? value.contractAddress : (value.contract as Record<string, unknown> | undefined)?.address;
    if (!id || ethereumAddress(address) !== context.config.contractAddress) throw new EthereumApiError('unavailable', 'Invalid Ethereum inventory response.');
    return id;
  });
  const nextCursor = typeof record.pageKey === 'string' && record.pageKey.length <= 4096 ? record.pageKey : null;
  if (nextCursor && nextCursor === cursor) throw new EthereumApiError('unavailable', 'Invalid inventory pagination.');
  return { ids, nextCursor };
}

async function localOwnerInfos(context: EthereumCollectionReadContext, wallet: string, head: number, blockHash: string): Promise<EthereumTokenInfo[]> {
  if (head - context.config.deploymentBlock > 50_000) throw new EthereumApiError('resource-exhausted', 'Reset the local test chain to refresh its inventory.');
  const topic = `0x${wallet.slice(2).padStart(64, '0')}`;
  const ids = new Set<string>();
  for (let start = context.config.deploymentBlock; start <= head; start += 2_000) {
    const result = await ethereumRpc(context, 'eth_getLogs', [{ address: requireEthereumContract(context),
      fromBlock: ethereumHexQuantity(start), toBlock: ethereumHexQuantity(Math.min(head, start + 1999)), topics: [TRANSFER_TOPIC, null, topic] }]);
    if (!Array.isArray(result)) throw new EthereumApiError('unavailable', 'Invalid Ethereum inventory logs.');
    for (const raw of result) {
      const log = parseEthereumLog(raw);
      if (log.topics.length === 4) ids.add(BigInt(log.topics[3]).toString());
    }
  }
  const candidates = [...ids].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
  const infos = await ethereumTokenInfos(context, candidates, blockHash);
  return infos.filter(info => info.owner === wallet);
}

export async function ethereumCollectionStats(context: EthereumCollectionReadContext, owner: string | null): Promise<EthereumStats> {
  return cachedEthereumCollectionStats(context, owner) ?? withEthereumReadProvider(context, selected => readEthereumCollectionStats(selected, owner));
}

async function readEthereumCollectionStats(context: EthereumCollectionReadContext, owner: string | null): Promise<EthereumStats> {
  if (!await ethereumRelicInterfaceAvailable(context)) {
    throw new EthereumApiError('failed-precondition', 'The Ethereum collection does not support relic allocations.');
  }
  const statsData = await ethereumCall(context, nft.stats.encode(owner ?? ZERO_ADDRESS));
  return ethereumCollectionStatsFromData(context, owner, statsData);
}

export function ethereumCollectionStatsFromData(context: EthereumCollectionReadContext, owner: string | null, statsData: string): EthereumStats {
  const stats = decode111kStats(statsData);
  if (!stats || stats.discountCratePriceWei > stats.cratePriceWei ||
    stats.warehousesMinted > ethereumItemDisplayIdMaximum('warehouse') || stats.artworksMinted > ethereumItemDisplayIdMaximum('artwork')) {
    throw new EthereumApiError('unavailable', 'The Ethereum collection returned invalid statistics.');
  }
  if (!valid111kDiscountUsage(stats)) {
    throw new EthereumApiError('unavailable', 'The Ethereum collection returned invalid discount usage.');
  }
  if (!valid111kRelicSupply(stats)) {
    throw new EthereumApiError('unavailable', 'The Ethereum collection returned invalid relic supply.');
  }
  const unclaimedRelics = stats.relicsAllocated - stats.relicsMinted;
  if (stats.allocatedCrates < minimum111kAllocatedCrates(stats) ||
    !isPossibleArtworkMintCount(stats.artworksMinted, stats.allocatedCrates, unclaimedRelics)) {
    throw new EthereumApiError('unavailable', 'The Ethereum collection returned an invalid crate allocation.');
  }
  const allocatedCrates = Number(stats.allocatedCrates);
  const remainingCrates = ethereumItemDisplayIdMaximum('crate') - allocatedCrates;
  const relicsAllocated = Number(stats.relicsAllocated);
  const relicsMinted = Number(stats.relicsMinted);
  return { chainId: context.config.chainId, contractAddress: requireEthereumContract(context), owner,
    allocatedCrates, warehousesMinted: Number(stats.warehousesMinted), artworksMinted: Number(stats.artworksMinted),
    cratePriceWei: String(stats.cratePriceWei), warehousePriceWei: String(stats.warehousePriceWei), saleActive: stats.saleActive,
    remainingCrates, remainingWarehouses: Math.floor(remainingCrates / ETHEREUM_CRATES_PER_WAREHOUSE),
    discountMerkleRoot: stats.discountMerkleRoot, discountCratePriceWei: String(stats.discountCratePriceWei),
    discountAllowance: Number(stats.discountAllowance), discountUsed: Number(stats.discountUsed),
    ...(stats.discountCap ? { maxDiscountedMints: Number(stats.discountCap.maxDiscountedMints),
      totalDiscountedMints: Number(stats.discountCap.totalDiscountedMints) } : {}),
    relicsAllocated, relicsMinted, publicRelicsMinted: Number(stats.publicRelicsMinted), remainingRelics: Number(unclaimedRelics) };
}

export async function ethereumPublicRead(request: Request, context: EthereumContext, path: string) {
  if (path === routes.config.path) {
    const catalog = await ethereumCatalogSnapshot(context);
    let enabled = context.config.enabled && await ethereum111kWritesAllowed(context.env.COMMERCE_DB, context.config, context.signal);
    if (enabled) {
      try { enabled = await ethereumRelicInterfaceAvailable(context); }
      catch (error) {
        context.signal.throwIfAborted();
        if (error instanceof ProviderBudgetUnavailable || error instanceof RpcProviderError && error.retryable) throw error;
        enabled = false;
      }
    }
    await requireEthereumCatalogSnapshot(context, catalog);
    return validatedResult(routes.config, undefined, { ...context.config, enabled,
      deploymentId: catalog.deploymentId, catalogRevision: catalog.catalogRevision });
  }
  return ethereumCollectionRead(request, context, path);
}

export async function ethereumCollectionRead(request: Request, context: EthereumCollectionReadContext, path: string):
  Promise<EthereumStats | EthereumInventoryResponse | (EthereumMetadata & { catalogRevision?: number })> {
  if (path === routes.inventory.path && !context.providerAttempt) {
    return withEthereumReadProvider(context, selected => ethereumCollectionRead(request, selected, path));
  }
  requireEthereumContract(context);
  const url = new URL(request.url);
  if (path === routes.stats.path) {
    const owner = url.searchParams.has('owner') ? ethereumAddress(url.searchParams.get('owner')) : null;
    return validatedResult(routes.stats, { ...context.config, owner }, await ethereumCollectionStats(context, owner));
  }
  if (path === routes.metadata.path) {
    const requested = url.searchParams.get('kind');
    const kind = ETHEREUM_ITEM_KINDS.find(candidate => candidate === requested);
    const displayId = Number(url.searchParams.get('displayId'));
    if (!kind || !Number.isInteger(displayId) || displayId < 1 ||
      displayId > ethereumItemDisplayIdMaximum(kind)) {
      throw new EthereumApiError('invalid-argument', 'Invalid item metadata request.');
    }
    const tokenId = ethereumMetadataTokenId(kind, displayId);
    const { items, catalogRevision } = await ethereumInventorySnapshot(context, [{ tokenId, kind, displayId, owner: ZERO_ADDRESS }]);
    const { owner: _owner, tokenId: _tokenId, kind: _kind, displayId: _displayId, id: _id,
      chainId: _chainId, contractAddress: _contractAddress, ...metadata } = items[0];
    const result = validatedResult(routes.metadata, { kind, displayId }, metadata);
    return context.publicDeployment ? { ...result, catalogRevision } : result;
  }
  return readInventory(context, url);
}

export class InventoryCatalogChangedError extends EthereumApiError {}

async function optionalInventoryRead<T>(context: EthereumCollectionReadContext, mergeUntil: number,
  read: (source: EthereumCollectionReadContext) => Promise<T>): Promise<T | undefined> {
  context.signal.throwIfAborted();
  const remaining = mergeUntil - performance.now();
  if (remaining <= 0) return;
  const merge = createTimedAbortScope(context.signal, { timeoutMs: remaining, timeoutMessage: 'Inventory merge timed out.' });
  try {
    return await raceWithSignal(read({ ...context, signal: merge.signal }), merge.signal);
  } catch (error) {
    context.signal.throwIfAborted();
    if (merge.timedOut() && isSignalCancellationError(merge.signal, error)) return;
    if (error instanceof ProviderBudgetUnavailable || (error instanceof EthereumApiError &&
      error.code === 'unavailable' && isRecord(error.details) && error.details.kind === 'provider-budget')) return;
    throw error;
  } finally { merge.dispose(); }
}

async function readInventory(context: EthereumCollectionReadContext, url: URL) {
  const wallet = ethereumAddress(url.searchParams.get('owner'));
  const cursor = url.searchParams.get('cursor');
  if (cursor && cursor.length > 4096) throw new EthereumApiError('invalid-argument', 'Invalid inventory cursor.');
  const expected = url.searchParams.get('expectedTokenIds');
  const expectedOnly = url.searchParams.has('expectedOnly');
  if (expectedOnly && (url.searchParams.get('expectedOnly') !== 'true' || !expected || cursor !== null)) {
    throw new EthereumApiError('invalid-argument', 'Use expectedOnly=true with expectedTokenIds and no cursor.');
  }
  const extraIds = expected && !cursor ? expected.split(',').map(normalizeEthereumTokenId) : [];
  if (extraIds.length > ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE || extraIds.some((id) => !id)) throw new EthereumApiError('invalid-argument', 'Invalid recent token IDs.');
  const recentIds = [...new Set(extraIds.filter((id): id is string => id !== null))];
  const local = context.config.chainId === 31337;
  if (local && (!Number.isSafeInteger(Number(cursor)) || Number(cursor) < 0)) {
    throw new EthereumApiError('invalid-argument', 'Invalid inventory cursor.');
  }
  const mergeUntil = performance.now() + INVENTORY_MERGE_WINDOW_MS;
  const snapshot = await ethereumBlockSnapshot(context);
  const holdings = local && !expectedOnly ? await localOwnerInfos(context, wallet, snapshot.blockNumber, snapshot.blockHash) : null;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const readOwners = async (key: string | null, source = context) => {
    if (key) cursors.add(key);
    let infos: EthereumTokenInfo[];
    let nextCursor: string | null;
    if (holdings) {
      const offset = Number(key);
      infos = holdings.slice(offset, offset + PAGE_SIZE);
      nextCursor = offset + PAGE_SIZE < holdings.length ? String(offset + PAGE_SIZE) : null;
      if (recentIds.length) {
        const ownedIds = new Set(holdings.map(info => info.tokenId));
        const recent = new Set(recentIds);
        const recovered = await ethereumTokenInfos(source, recentIds.filter(id => !ownedIds.has(id)), snapshot.blockHash);
        infos.push(...holdings.filter(info => recent.has(info.tokenId)), ...recovered);
      }
    } else {
      const page = expectedOnly ? { ids: [], nextCursor: null }
        : await (cachedAlchemyOwnerIds(source, wallet, key) ?? readAlchemyOwnerIds(source, wallet, key));
      nextCursor = page.nextCursor;
      if (nextCursor !== null && (!nextCursor || cursors.has(nextCursor))) throw new EthereumApiError('unavailable', 'Invalid inventory pagination.');
      const ids = [...new Set([...page.ids, ...recentIds])].filter(id => !seen.has(id));
      infos = await ethereumTokenInfos(source, ids, snapshot.blockHash);
    }
    const owned = infos.filter(info => {
      if (info.owner !== wallet || seen.has(info.tokenId)) return false;
      seen.add(info.tokenId);
      return true;
    });
    return { owned, nextCursor };
  };

  let pageStarted = performance.now();
  const first = await readOwners(cursor);
  using session = cursor && first.nextCursor && context.env.ETHEREUM_REVEAL && first.owned.length === PAGE_SIZE &&
    first.owned.some(info => info.kind === 'artwork') ? new InventoryCatalogSession() : undefined;
  const readPage = async (source: EthereumCollectionReadContext, page: typeof first) => ({
    ...await loadInventoryMetadata(source, page.owned, session), nextCursor: page.nextCursor,
  });
  let page = await readPage(context, first);
  const { deploymentId, catalogRevision } = page.catalog;
  const items = [...page.items];
  let chars = 0;
  for (let count = 1; cursor && page.nextCursor && count < CONTINUATION_PAGES; count++) {
    // Stop at a resumable provider cursor when metadata is large or slow.
    chars += page.items.reduce((size, item) => size + JSON.stringify(item).length, 0);
    const now = performance.now();
    const remaining = mergeUntil - now;
    if (chars >= INVENTORY_MERGE_LIMIT_CHARS || remaining <= now - pageStarted ||
      (deploymentId !== null && session && !session.continuation)) break;
    pageStarted = now;
    const next = await optionalInventoryRead(context, mergeUntil, async source =>
      readPage(source, await readOwners(page.nextCursor, source)));
    if (!next) break;
    if (next.catalog.deploymentId !== deploymentId || next.catalog.catalogRevision !== catalogRevision) {
      if (!context.publicDeployment && next.catalog.deploymentId === deploymentId) break;
      throw new InventoryCatalogChangedError('unavailable', 'The artwork collection changed. Try again shortly.');
    }
    page = next;
    items.push(...page.items);
  }
  await verifyEthereumBlockSnapshot(context, snapshot);
  if (!context.publicDeployment) await requireEthereumCatalogSnapshot(context, page.catalog);
  return validatedResult(routes.inventory, { ...context.config, owner: wallet, cursor, expectedOnly, expectedTokenIds: recentIds },
    { items, catalogRevision, deploymentId, nextCursor: page.nextCursor, observedBlock: snapshot.blockNumber });
}

export function transferTokenIds(receipt: EthereumReceipt, contract: string): { minted: string[]; burned: string[] } {
  const minted: string[] = [], burned: string[] = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== contract || log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 4 || log.removed) continue;
    const id = BigInt(log.topics[3]).toString();
    if (BigInt(log.topics[1]) === 0n) minted.push(id);
    if (BigInt(log.topics[2]) === 0n) burned.push(id);
  }
  return { minted, burned };
}
