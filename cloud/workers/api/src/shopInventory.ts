import bs58 from 'bs58';
import {
  HELIUS_COLLECTION_GROUPING_OPTIONS,
  uniqueAssetGroupingCollectionMint,
} from '../../../../shared/dasAssetCollections.js';
import type { DasAsset } from '../../../../shared/dasAsset.js';
import {
  HELIUS_SEARCH_ASSETS_PAGE_LIMITS,
  heliusSearchAssetsCursorPageInfo,
  heliusSearchAssetsItems,
} from '../../../../shared/heliusDas.js';
import { PENDING_OPEN_BOX_DISCRIMINATOR } from '../../../../shared/pendingOpenCodec.js';
import {
  isExactShopInventoryRequest,
  isExactShopPendingOpenBoxesRequest,
  SHOP_API_MAX_RESPONSE_ITEMS,
  SHOP_EXPECTED_ASSET_IDS_MAX,
  SHOP_INVENTORY_STREAM_TYPE,
  type ShopExpectedAssetIds,
  type ShopInventoryRequest,
  type ShopInventoryItem,
  type ShopInventoryResponse,
  type ShopPreorderAssetResolution,
  type ShopPendingOpenBoxesRequest,
  type ShopPendingOpenBoxesResponse,
} from '../../../../shared/shopApi.js';
import {
  decodePendingOpenRecordData,
  listShopInventoryCollectionScopes,
  listShopPendingOpenProgramScopes,
  resolvePendingOpenDropId,
  toShopPendingOpenBox,
  transformShopInventoryItem,
  type PendingOpenRecordCandidate,
  type ShopInventoryCollectionScope,
} from '../../../../shared/shopDomain.js';
import type { SolanaCluster } from '../../../../shared/deploymentCore.js';
import { DEPLOYMENT_DROPS } from '../../../../shared/deploymentRegistry.js';
import { isBase58Bytes } from '../../../../shared/solanaRpcProxy.js';
import { getPreorderConfig, preorderImageUrl } from '../../../../shared/preorders.js';
import { resolveClaimedPreorderAsset } from '../../../../shared/preorderAssetIdentity.js';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../../shared/solanaProgramAddresses.js';
import { decodePreorderAssetAccount } from '../../../../shared/preorderAssetAccount.js';
import { listPreorderInventoryAssets, listRecentPreorderInventoryAssets } from './preorderStore.js';
import { MAX_INVENTORY_SERIALIZED_ITEM_BYTES } from './inventoryLimits.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import {
  PUBLIC_RATE_LIMITS,
  applyPublicCors,
  observePublicRateLimit,
  publicRequestOrigin,
} from './publicRequestPolicy.js';
import {
  createRequestDeadline,
  isRequestCancellationError,
  raceWithSignal,
} from './boundedRequest.js';
import {
  BASE_HEADERS,
  parseJsonRequestBody,
  publicJsonResponse,
  publicOriginDeniedResponse,
  type WorkerDependencies,
  type WorkerRequestMetrics,
} from './publicRouteSupport.js';
import {
  ProviderFailure,
  ProviderReadGate,
  createAttemptScope,
  heliusRpc,
  type ProviderContext,
} from './shopInventoryProvider.js';

const HELIUS_BATCH_LIMIT = 1000;

const PROVIDER_CONCURRENCY = 3;
const WALLET_PROBE_MAX_PAGES = 3;
const PENDING_METADATA_RESPONSE_RESERVE_MS = 100;

const PENDING_OPEN_DISCRIMINATOR_BASE58 = bs58.encode(PENDING_OPEN_BOX_DISCRIMINATOR);

type ShopInventoryDependencies = ProviderContext['dependencies'] & Pick<WorkerDependencies,
  | 'log'
  | 'providerTimeoutMs'
  | 'validateInventoryResponse'
  | 'validatePendingOpenBoxesResponse'
>;

function inventoryScan(cluster: SolanaCluster, scopes: readonly ShopInventoryCollectionScope[]) {
  return {
    cluster,
    collections: new Map(scopes.map(scope => [scope.collectionMint, {
      items: [] as ShopInventoryItem[], probeIds: [] as string[],
    }])),
    seenIds: new Set<string>(),
    seenCursors: new Set<string>(),
    cursor: undefined as string | undefined,
    pageLimitIndex: 0,
  };
}

type InventoryScan = ReturnType<typeof inventoryScan>;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function inventoryItemWithinLimit(item: ShopInventoryItem): boolean {
  return utf8ByteLength(JSON.stringify(item)) <= MAX_INVENTORY_SERIALIZED_ITEM_BYTES;
}

function compactInventoryItem(item: ShopInventoryItem): ShopInventoryItem {
  const {
    attributes: _attributes,
    ...withoutAttributes
  } = item as ShopInventoryItem & { attributes?: unknown };
  if (inventoryItemWithinLimit(withoutAttributes)) return withoutAttributes;
  const { rawImage: _rawImage, ...withoutImage } = withoutAttributes;
  if (inventoryItemWithinLimit(withoutImage)) return withoutImage;
  const { boxId: _boxId, ...withoutBoxId } = withoutImage;
  if (inventoryItemWithinLimit(withoutBoxId)) return withoutBoxId;
  const withFallbackName = { ...withoutBoxId, name: withoutBoxId.id };
  if (inventoryItemWithinLimit(withFallbackName)) return withFallbackName;
  throw new ProviderFailure('unavailable');
}

async function parseShopRequestBody<T extends ShopInventoryRequest | ShopPendingOpenBoxesRequest>(
  request: Request,
  validate: (value: unknown) => value is T,
  slotProofs = false,
): Promise<T> {
  const value = await parseJsonRequestBody(request, validate, slotProofs ? {
    maxBytes: 2048,
    maxBytesForValue: value => 'includePreorderResolutionSlots' in value && value.includePreorderResolutionSlots === true ? 2048 : 1024,
  } : {});
  if (!isBase58Bytes(value.owner, 32)) throw new Error('invalid-request');
  return value;
}

function parseSearchAssetsResult(value: unknown): { raw: unknown; items: DasAsset[] } {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { items?: unknown }).items)) throw new ProviderFailure('unavailable');
  return { raw: value, items: heliusSearchAssetsItems<DasAsset>(value) };
}

function countCandidate(context: ProviderContext, counted: Set<string>, id: string) {
  if (counted.has(id)) return;
  if (++context.inventoryCandidates > context.dependencies.inventoryMaxCandidates) throw new ProviderFailure('limit');
  counted.add(id);
}

function countProbeCandidates(context: ProviderContext, scan: InventoryScan, counted: Set<string>) {
  for (const { probeIds } of scan.collections.values()) {
    for (const id of probeIds) countCandidate(context, counted, id);
  }
}

function compactInventoryPage(
  context: ProviderContext,
  assets: DasAsset[],
  scan: InventoryScan,
  owner: string,
  counted?: Set<string>,
): void {
  for (const asset of assets) {
    if (typeof asset?.id !== 'string' || !isBase58Bytes(asset.id, 32) || scan.seenIds.has(asset.id)) {
      throw new ProviderFailure('unavailable');
    }
    scan.seenIds.add(asset.id);
    const collection = uniqueAssetGroupingCollectionMint(asset);
    const bucket = collection && scan.collections.get(collection);
    if (!bucket) continue;
    if (counted) countCandidate(context, counted, asset.id);
    else bucket.probeIds.push(asset.id);
    const item = transformShopInventoryItem(asset, scan.cluster);
    if (!item) continue;
    if (item.kind === 'preorder' && asset.ownership?.owner !== owner) continue;
    bucket.items.push(compactInventoryItem(item));
  }
}

function decodePendingOpenRecordCandidate(
  entry: unknown,
  owner: string,
  scope: ReturnType<typeof listShopPendingOpenProgramScopes>[number],
): PendingOpenRecordCandidate {
  if (!entry || typeof entry !== 'object') throw new ProviderFailure('unavailable');
  const record = entry as Record<string, unknown>;
  const pendingPda = typeof record.pubkey === 'string' ? record.pubkey : '';
  const account = record.account && typeof record.account === 'object'
    ? record.account as Record<string, unknown>
    : null;
  const dataField = account?.data;
  const dataBase64 = Array.isArray(dataField) && typeof dataField[0] === 'string'
    ? dataField[0]
    : typeof dataField === 'string' ? dataField : '';
  if (
    !isBase58Bytes(pendingPda, 32) ||
    !dataBase64 ||
    (Array.isArray(dataField) && dataField[1] !== undefined && dataField[1] !== 'base64')
  ) throw new ProviderFailure('unavailable');
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(dataBase64), (character) => character.charCodeAt(0));
  } catch {
    throw new ProviderFailure('unavailable');
  }
  const decoded = decodePendingOpenRecordData(bytes, scope);
  if (!decoded || decoded.owner !== owner) throw new ProviderFailure('unavailable');
  return {
    solanaCluster: scope.solanaCluster,
    pendingPda,
    boxAssetId: decoded.boxAssetId,
    dudeAssetIds: decoded.dudeAssetIds,
    candidateDrops: scope.drops,
    ...(decoded.createdSlot != null ? { createdSlot: decoded.createdSlot } : {}),
    ...(decoded.configPda ? { configPda: decoded.configPda } : {}),
  };
}

async function fetchInventoryCursorChain(
  context: ProviderContext,
  owner: string,
  scan: InventoryScan,
  mode: 'probe' | 'grouped' | 'fallback',
  counted: Set<string>,
): Promise<'complete' | 'large' | ProviderFailure> {
  const grouping = mode === 'grouped' ? ['collection', scan.collections.keys().next().value] : undefined;
  if (mode === 'fallback') countProbeCandidates(context, scan, counted);
  let hasPageReservation = false;
  while (true) {
    if (!hasPageReservation) {
      if (context.inventoryCursorPages >= context.dependencies.inventoryMaxCursorPages) {
        throw new ProviderFailure('limit');
      }
      context.inventoryCursorPages += 1;
      hasPageReservation = true;
    }
    const limit = HELIUS_SEARCH_ASSETS_PAGE_LIMITS[scan.pageLimitIndex];
    let result: unknown;
    try {
      result = await heliusRpc(
        context,
        scan.cluster,
        'searchAssets',
        {
          ownerAddress: owner,
          ...(grouping ? { grouping } : {}),
          tokenType: 'nonFungible',
          limit,
          ...(scan.cursor ? { cursor: scan.cursor } : {}),
          sortBy: { sortBy: 'id', sortDirection: 'asc' },
          burnt: false,
          options: HELIUS_COLLECTION_GROUPING_OPTIONS,
        },
        { inventoryCall: true, pageOverflowIsRetryable: true },
      );
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason;
      const canSwitch = mode === 'probe' || (mode === 'grouped' && !scan.cursor);
      if (error instanceof ProviderFailure && error.kind === 'page-too-large') {
        if (scan.pageLimitIndex + 1 < HELIUS_SEARCH_ASSETS_PAGE_LIMITS.length) {
          scan.pageLimitIndex += 1;
          continue;
        }
        if (canSwitch) return new ProviderFailure('unavailable');
        throw new ProviderFailure('unavailable');
      }
      if (canSwitch && error instanceof ProviderFailure &&
        (error.kind === 'timeout' || (error.kind === 'unavailable' && error.source))) return error;
      throw error;
    }
    const parsed = parseSearchAssetsResult(result);
    let pageInfo: ReturnType<typeof heliusSearchAssetsCursorPageInfo>;
    try {
      pageInfo = heliusSearchAssetsCursorPageInfo(
        parsed.raw,
        parsed.items.length,
        limit,
        scan.seenCursors,
      );
    } catch {
      throw new ProviderFailure('unavailable');
    }
    compactInventoryPage(context, parsed.items, scan, owner, mode === 'probe' ? undefined : counted);
    if (!pageInfo.hasMore) {
      if (mode === 'probe') countProbeCandidates(context, scan, counted);
      return 'complete';
    }
    scan.seenCursors.add(pageInfo.cursor);
    scan.cursor = pageInfo.cursor;
    if (mode === 'probe' && (parsed.items.length === limit || scan.seenCursors.size >= WALLET_PROBE_MAX_PAGES ||
      scan.seenIds.size > context.dependencies.inventoryMaxCandidates)) {
      return 'large';
    }
    hasPageReservation = false;
  }
}

async function fetchInventoryCollections(
  context: ProviderContext,
  owner: string,
  scopes: readonly ShopInventoryCollectionScope[],
): Promise<Map<string, ShopInventoryItem>> {
  const options = { signal: context.signal, failureMode: 'fail-fast' } as const;
  const clusters = Map.groupBy(scopes, scope => scope.solanaCluster);
  const wallets = new Map(await mapWithConcurrency([...clusters], PROVIDER_CONCURRENCY, async ([cluster, collections]) => {
    const scan = inventoryScan(cluster, collections);
    const counted = new Set<string>();
    const status = collections.length > 1 ? await fetchInventoryCursorChain(context, owner, scan, 'probe', counted) : 'skipped';
    return [cluster, { scan, status, counted }] as const;
  }, options));

  const groupedScopes = scopes.filter(scope => wallets.get(scope.solanaCluster)!.status !== 'complete');
  const fallbacks = new Set<SolanaCluster>();
  const grouped = new Map(await mapWithConcurrency(groupedScopes, PROVIDER_CONCURRENCY, async scope => {
    const wallet = wallets.get(scope.solanaCluster)!;
    const scan = inventoryScan(scope.solanaCluster, [scope]);
    const status = await fetchInventoryCursorChain(context, owner, scan, 'grouped', wallet.counted);
    if (status instanceof ProviderFailure) {
      if (wallet.status instanceof ProviderFailure) throw wallet.status;
      fallbacks.add(scope.solanaCluster);
      return [scope, undefined] as const;
    }
    wallet.scan.collections.delete(scope.collectionMint);
    return [scope, scan.collections.get(scope.collectionMint)!.items] as const;
  }, options));

  // A failed collection lookup can resume a large wallet at its saved cursor.
  await mapWithConcurrency([...fallbacks], PROVIDER_CONCURRENCY, cluster => {
    const { scan, counted } = wallets.get(cluster)!;
    return fetchInventoryCursorChain(context, owner, scan, 'fallback', counted);
  }, options);

  const itemsById = new Map<string, ShopInventoryItem>();
  for (const scope of scopes) {
    const wallet = wallets.get(scope.solanaCluster)!;
    const items = grouped.get(scope) ?? wallet.scan.collections.get(scope.collectionMint)!.items;
    for (const item of items) itemsById.set(item.id, item);
  }
  return itemsById;
}

type RecentPreorders = ReturnType<typeof listRecentPreorderInventoryAssets>;
type InventoryStreamPart = { cluster: 'mainnet-beta' | 'devnet'; recent: RecentPreorders; proofLimit: number };
type InventoryContents = { items: Map<string, ShopInventoryItem>; resolved: ShopPreorderAssetResolution[] };

async function fetchInventory(
  context: ProviderContext,
  requestBody: ShopInventoryRequest,
  commerceDb: D1Database,
  part?: InventoryStreamPart,
): Promise<InventoryContents & { scanned: boolean }> {
  const expectedGroups = expectedAssetGroups(requestBody.expectedAssetIds)
    .filter(group => !part || group.cluster === part.cluster);
  context.metrics.expectedAssetIds += expectedGroups.reduce((total, group) => total + group.ids.length, 0);
  const scopes = listShopInventoryCollectionScopes(requestBody.includeDevnet === true)
    .filter(scope => !part || scope.solanaCluster === part.cluster);
  const optionalScopes = scopes.filter((scope) => scope.solanaCluster === 'devnet' &&
    (requestBody.includeDevnet !== true || !Object.values(DEPLOYMENT_DROPS).some((drop) =>
      drop.solanaCluster === scope.solanaCluster && drop.collectionMint === scope.collectionMint)));
  const requiredScopes = scopes.filter((scope) => !optionalScopes.includes(scope));
  const itemsById = await fetchInventoryCollections(context, requestBody.owner, requiredScopes);
  const indexedAssets = new Set(itemsById.keys());
  await mergeExpectedInventoryItems(context, requestBody.owner, expectedGroups.filter((group) =>
    requiredScopes.some((scope) => scope.solanaCluster === group.cluster)), itemsById, scopes);

  const scanned = !optionalScopes.length || await mergeOptionalCollections(context, requestBody, itemsById, indexedAssets,
    optionalScopes, expectedGroups.filter(group => !requiredScopes.some(scope => scope.solanaCluster === group.cluster)),
    part?.cluster === 'devnet');
  const resolved = scanned || requestBody.includePreorderResolutions === true
    ? await mergeRecentPreorderItems(inventoryProviderContext(context), requestBody, commerceDb, itemsById, scopes,
      indexedAssets, expectedGroups.flatMap(group => group.ids), part)
    : [];
  return { items: itemsById, resolved, scanned };
}

function inventoryProviderContext(context: ProviderContext, signal = context.signal): ProviderContext {
  return {
    ...context, signal, providerResponseBodyBytes: 0, inventoryCandidates: 0, inventoryCursorPages: 0,
    inventoryProviderCalls: 0, providerReadGate: new ProviderReadGate(),
  };
}

async function mergeOptionalCollections(
  context: ProviderContext,
  requestBody: ShopInventoryRequest,
  itemsById: Map<string, ShopInventoryItem>,
  indexedAssets: Set<string>,
  optionalScopes: ShopInventoryCollectionScope[],
  expectedGroups: ExpectedAssetGroup[],
  streamedDevnet: boolean,
): Promise<boolean> {
  const optionalScope = createAttemptScope(context.signal, context.dependencies.expectedAssetRecoveryTimeoutMs);
  const optionalContext = inventoryProviderContext(context, optionalScope.signal);
  let optionalItems: Map<string, ShopInventoryItem> | undefined;
  let optionalIndexedAssets: string[] = [];
  try {
    optionalItems = await fetchInventoryCollections(optionalContext, requestBody.owner, optionalScopes);
    optionalIndexedAssets = [...optionalItems.keys()];
    await mergeExpectedInventoryItems(optionalContext, requestBody.owner, expectedGroups.filter((group) =>
      optionalScopes.some((scope) => scope.solanaCluster === group.cluster)), optionalItems, optionalScopes);
  } catch {
    context.metrics.expectedAssetRecoveryFailures += 1;
  } finally {
    optionalScope.dispose();
  }
  if (optionalItems) {
    if (requestBody.includeDevnet !== true) {
      for (const [id, item] of optionalItems) {
        if (item.kind !== 'preorder') optionalItems.delete(id);
      }
    }
    if (streamedDevnet || inventoryFits(context, requestBody, { items: new Map([...itemsById, ...optionalItems]), resolved: [] })) {
      for (const [id, item] of optionalItems) itemsById.set(id, item);
      for (const id of optionalIndexedAssets) indexedAssets.add(id);
    } else {
      context.metrics.expectedAssetRecoveryFailures += 1;
    }
  }
  return optionalItems !== undefined;
}

function inventoryResponse(request: ShopInventoryRequest, { items, resolved }: InventoryContents): ShopInventoryResponse {
  return {
    ok: true, items: Array.from(items.values()),
    ...(request.includePreorderResolutions === true && resolved.length ? { resolvedPreorderAssetIds: resolved.map(proof => proof.id) } : {}),
    ...(request.includePreorderResolutionSlots === true ? { preorderAssetResolutions: resolved } : {}),
  };
}

function inventoryFits(context: ProviderContext, request: ShopInventoryRequest, contents: InventoryContents): boolean {
  return contents.items.size <= SHOP_API_MAX_RESPONSE_ITEMS &&
    utf8ByteLength(JSON.stringify(inventoryResponse(request, contents))) <= context.dependencies.inventoryMaxResponseBodyBytes;
}

function preorderAccountItem(
  account: unknown,
  asset: Awaited<ReturnType<typeof listPreorderInventoryAssets>>[number],
  owner: string,
): { kind: 'preorder' | 'dude'; item: ShopInventoryItem | null } | null | undefined {
  if (account === null) return null;
  if (!account || typeof account !== 'object') return undefined;
  const raw = account as { owner?: unknown; executable?: unknown; data?: unknown };
  if (typeof raw.owner !== 'string' || !isBase58Bytes(raw.owner, 32) || raw.executable !== false ||
    !Array.isArray(raw.data) || raw.data.length !== 2 || typeof raw.data[0] !== 'string' || raw.data[1] !== 'base64') return undefined;
  const bytes = Buffer.from(raw.data[0], 'base64');
  if (bytes.toString('base64') !== raw.data[0]) return undefined;
  if (raw.owner === '11111111111111111111111111111111' && bytes.length === 0) return null;
  if (raw.owner !== MPL_CORE_PROGRAM_ADDRESS) return undefined;
  if (bytes.length === 1 && bytes[0] === 0) return null;
  const config = getPreorderConfig(asset.preorderId);
  const decoded = decodePreorderAssetAccount(bytes);
  if (!config?.enabled || !decoded) return undefined;
  const publicDrop = DEPLOYMENT_DROPS[config.preorderId];
  const identity = resolveClaimedPreorderAsset({ config, cluster: config.cluster, claim: asset,
    actual: { address: asset.address, ...decoded }, publicDrop });
  if (!identity) return undefined;
  if (decoded.owner !== owner) return { kind: identity.kind, item: null };
  const item: ShopInventoryItem = identity.kind === 'dude' ? {
    id: asset.address, dropId: publicDrop!.dropId, name: decoded.name, kind: 'dude', dudeId: identity.id,
  } : {
    id: asset.address, dropId: config.preorderId, name: `Preorder #${asset.id}`, kind: 'preorder',
    preorderId: asset.id, rawImage: preorderImageUrl(config, asset.id),
  };
  return { kind: identity.kind, item };
}

async function mergeRecentPreorderItems(
  context: ProviderContext,
  request: ShopInventoryRequest,
  db: D1Database,
  items: Map<string, ShopInventoryItem>,
  scopes: readonly ShopInventoryCollectionScope[],
  indexedAssets: ReadonlySet<string>,
  expectedIds: string[],
  part?: InventoryStreamPart,
): Promise<ShopPreorderAssetResolution[]> {
  const recoveryScope = createAttemptScope(context.signal, context.dependencies.expectedAssetRecoveryTimeoutMs);
  let recentAssets = part?.recent;
  const proofLimit = part?.proofLimit ?? SHOP_EXPECTED_ASSET_IDS_MAX;
  const requested = new Set(part ? expectedIds : []);
  const prioritizeProofs = (proofs: ShopPreorderAssetResolution[], visible: ReadonlyMap<string, ShopInventoryItem>) =>
    proofs.sort((a, b) => Number(requested.has(b.id)) - Number(requested.has(a.id)) ||
      Number(visible.has(a.id)) - Number(visible.has(b.id)));
  const streamedDevnet = part?.cluster === 'devnet';
  let resolved: ShopPreorderAssetResolution[] = [];
  try {
    const expected = [...new Set([...expectedIds,
      ...[...items.values()].filter(item => item.kind === 'preorder').map(item => item.id)])];
    const checked = new Set<string>();
    for (let offset = 0; offset < Math.max(1, expected.length); offset += SHOP_EXPECTED_ASSET_IDS_MAX) {
      recoveryScope.signal.throwIfAborted();
      const addresses = expected.slice(offset, offset + SHOP_EXPECTED_ASSET_IDS_MAX);
      recentAssets ??= listRecentPreorderInventoryAssets(db, request.owner);
      const recent = await raceWithSignal(listPreorderInventoryAssets(db, request.owner, addresses, recentAssets), recoveryScope.signal);
      const candidates = recent.filter((asset) => {
        const config = getPreorderConfig(asset.preorderId);
        return !checked.has(asset.address) && config?.enabled && scopes.some((scope) => scope.solanaCluster === config.cluster && scope.collectionMint === config.collection);
      });
      for (const asset of candidates) checked.add(asset.address);
      for (const cluster of new Set(candidates.map((asset) => getPreorderConfig(asset.preorderId)!.cluster))) {
        for (const commitment of ['confirmed', 'finalized'] as const) {
          const assets = candidates.filter((asset) => getPreorderConfig(asset.preorderId)!.cluster === cluster &&
            (asset.status === 'succeeded' ? commitment === 'finalized' : commitment === 'confirmed'));
          if (!assets.length) continue;
          if (context.inventoryCandidates + assets.length > context.dependencies.inventoryMaxCandidates) {
            context.metrics.expectedAssetRecoveryFailures += 1;
            continue;
          }
          context.inventoryCandidates += assets.length;
          const minContextSlot = Math.max(0, ...assets.map((asset) => Math.max(asset.confirmedSlot ?? 0, request.preorderMinContextSlots?.[asset.address] ?? 0)));
          const result = await heliusRpc<{ context: { slot: number }; value: unknown[] }>(
            context, cluster, 'getMultipleAccounts', [assets.map((asset) => asset.address), {
              commitment, encoding: 'base64', ...(minContextSlot > 0 ? { minContextSlot } : {}),
            }],
            { signal: recoveryScope.signal, inventoryCall: true, maxAttempts: 1 },
          );
          if (!Number.isSafeInteger(result?.context?.slot) || result.context.slot < minContextSlot ||
            !Array.isArray(result?.value) || result.value.length !== assets.length) throw new ProviderFailure('unavailable');
          const recovered = streamedDevnet ? items : new Map(items);
          const nextResolved = streamedDevnet ? resolved : [...resolved];
          result.value.forEach((account, index) => {
            const asset = assets[index];
            const outcome = preorderAccountItem(account, asset, request.owner);
            if (outcome === undefined || outcome === null && asset.confirmedSlot == null) return;
            const item = outcome?.item;
            const owned = Boolean(item);
            const converted = outcome?.kind === 'dude';
            const visible = owned && (!converted || cluster !== 'devnet' || request.includeDevnet === true);
            if (visible && item) recovered.set(asset.address, item);
            else recovered.delete(asset.address);
            if (commitment === 'finalized' && (converted || asset.confirmedSlot != null)) {
              if (converted) {
                if (request.supportsConvertedPreorders === true) {
                  nextResolved.push({ id: asset.address, slot: result.context.slot, owned, kind: 'dude', visible });
                }
              } else if (!owned || indexedAssets.has(asset.address)) {
                nextResolved.push({ id: asset.address, slot: result.context.slot, owned });
              }
            }
          });
          if (streamedDevnet) continue;
          if (nextResolved.length > proofLimit) {
            if (part) prioritizeProofs(nextResolved, recovered);
            nextResolved.length = proofLimit;
          }
          if (!inventoryFits(context, request, { items: recovered, resolved: nextResolved })) {
            context.metrics.expectedAssetRecoveryFailures += 1;
            continue;
          }
          items.clear();
          for (const [id, item] of recovered) items.set(id, item);
          resolved = nextResolved;
        }
      }
    }
  } catch {
    context.metrics.expectedAssetRecoveryFailures += 1;
  } finally {
    recoveryScope.dispose();
  }
  if (streamedDevnet && request.includePreorderResolutions) prioritizeProofs(resolved, items);
  return resolved;
}

async function fetchPendingProgramScope(
  context: ProviderContext,
  owner: string,
  scope: ReturnType<typeof listShopPendingOpenProgramScopes>[number],
): Promise<PendingOpenRecordCandidate[]> {
  const result = await heliusRpc<unknown>(context, scope.solanaCluster, 'getProgramAccounts', [
    scope.boxMinterProgramId,
    {
      commitment: 'confirmed',
      encoding: 'base64',
      filters: [
        { memcmp: { offset: 0, bytes: PENDING_OPEN_DISCRIMINATOR_BASE58 } },
        { memcmp: { offset: 8, bytes: owner } },
      ],
    },
  ]);
  if (!Array.isArray(result)) throw new ProviderFailure('unavailable');
  return result.map((entry) => decodePendingOpenRecordCandidate(entry, owner, scope));
}

async function fetchAssetBatch(
  context: ProviderContext,
  cluster: SolanaCluster,
  ids: string[],
  options: {
    assetBatchNotFoundIsRecoverable?: boolean;
    attemptTimeoutMs?: number;
    includeUnverifiedCollections?: boolean;
    inventoryCall?: boolean;
    maxAttempts?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Map<string, DasAsset>> {
  const { includeUnverifiedCollections = true, ...rpcOptions } = options;
  const byId = new Map<string, DasAsset>();
  for (let offset = 0; offset < ids.length; offset += HELIUS_BATCH_LIMIT) {
    const batchIds = ids.slice(offset, offset + HELIUS_BATCH_LIMIT);
    const requestedIds = new Set(batchIds);
    const result = await heliusRpc<unknown>(context, cluster, 'getAssetBatch', {
      ids: batchIds,
      ...(includeUnverifiedCollections ? { options: HELIUS_COLLECTION_GROUPING_OPTIONS } : {}),
    }, rpcOptions);
    if (!Array.isArray(result) || result.length > batchIds.length) {
      throw new ProviderFailure('unavailable');
    }
    for (const asset of result) {
      if (asset === null) continue;
      if (!asset || typeof asset !== 'object') throw new ProviderFailure('unavailable');
      const assetId = (asset as DasAsset).id;
      if (typeof assetId !== 'string' || !requestedIds.has(assetId) || byId.has(assetId)) {
        throw new ProviderFailure('unavailable');
      }
      byId.set(assetId, asset as DasAsset);
    }
  }
  return byId;
}

type ExpectedAssetGroup = {
  cluster: SolanaCluster;
  ids: string[];
};

function expectedAssetGroups(expectedAssetIds?: ShopExpectedAssetIds): ExpectedAssetGroup[] {
  if (!expectedAssetIds) return [];
  const groups: ExpectedAssetGroup[] = [];
  if (expectedAssetIds['mainnet-beta']?.length) {
    groups.push({ cluster: 'mainnet-beta', ids: expectedAssetIds['mainnet-beta'] });
  }
  if (expectedAssetIds.devnet?.length) groups.push({ cluster: 'devnet', ids: expectedAssetIds.devnet });
  return groups;
}

function recoveredExpectedInventoryItem(
  asset: DasAsset,
  owner: string,
  cluster: SolanaCluster,
  scopes: readonly ShopInventoryCollectionScope[],
): ShopInventoryItem | null {
  if (asset?.interface !== 'MplCoreAsset' || asset?.burnt !== false) return null;
  const assetOwner = asset?.ownership?.owner;
  if (typeof assetOwner !== 'string' || !isBase58Bytes(assetOwner, 32) || assetOwner !== owner) return null;
  const collectionMint = uniqueAssetGroupingCollectionMint(asset);
  if (!collectionMint) return null;
  const collectionIsRegistered = scopes.some((scope) =>
    scope.solanaCluster === cluster && scope.collectionMint === collectionMint);
  if (!collectionIsRegistered) return null;
  const item = transformShopInventoryItem(asset, cluster);
  if (!item) return null;
  return compactInventoryItem(item);
}

async function fetchExpectedAssetGroup(
  context: ProviderContext,
  cluster: SolanaCluster,
  ids: string[],
  signal: AbortSignal,
): Promise<{ assetsById: Map<string, DasAsset>; failures: number }> {
  try {
    return {
      assetsById: await fetchAssetBatch(context, cluster, ids, {
        assetBatchNotFoundIsRecoverable: true,
        attemptTimeoutMs: context.dependencies.expectedAssetRecoveryTimeoutMs,
        includeUnverifiedCollections: false,
        inventoryCall: true,
        maxAttempts: 1,
        signal,
      }),
      failures: 0,
    };
  } catch (error) {
    if (context.signal.aborted && error === context.signal.reason) throw error;
    if (error instanceof ProviderFailure && error.kind === 'asset-not-found' && ids.length > 1) {
      const midpoint = Math.floor(ids.length / 2);
      const left = await fetchExpectedAssetGroup(context, cluster, ids.slice(0, midpoint), signal);
      const right = await fetchExpectedAssetGroup(context, cluster, ids.slice(midpoint), signal);
      for (const [id, asset] of right.assetsById) left.assetsById.set(id, asset);
      return { assetsById: left.assetsById, failures: left.failures + right.failures };
    }
    return { assetsById: new Map(), failures: 1 };
  }
}

async function mergeExpectedInventoryItems(
  context: ProviderContext,
  owner: string,
  groups: ExpectedAssetGroup[],
  itemsById: Map<string, ShopInventoryItem>,
  scopes: readonly ShopInventoryCollectionScope[],
): Promise<void> {
  if (groups.length === 0) return;
  const recoveryScope = createAttemptScope(context.signal, context.dependencies.expectedAssetRecoveryTimeoutMs);
  try {
    const rows = await mapWithConcurrency(groups, PROVIDER_CONCURRENCY, async ({ cluster, ids }) => {
      const recovery = await fetchExpectedAssetGroup(context, cluster, ids, recoveryScope.signal);
      context.metrics.expectedAssetRecoveryFailures += recovery.failures;
      const items: ShopInventoryItem[] = [];
      for (const asset of recovery.assetsById.values()) {
        const item = recoveredExpectedInventoryItem(asset, owner, cluster, scopes);
        if (item) items.push(item);
      }
      return { items, rawAssets: recovery.assetsById.size };
    }, { signal: context.signal, failureMode: 'fail-fast' });
    if (context.signal.aborted) throw context.signal.reason;
    for (const row of rows) {
      if (context.inventoryCandidates + row.rawAssets > context.dependencies.inventoryMaxCandidates) {
        context.metrics.expectedAssetRecoveryFailures += 1;
        continue;
      }
      context.inventoryCandidates += row.rawAssets;
      const nextItemsById = new Map(itemsById);
      let resolved = 0;
      for (const item of row.items) {
        if (!nextItemsById.has(item.id)) resolved += 1;
        nextItemsById.set(item.id, item);
      }
      const nextItems = Array.from(nextItemsById.values());
      if (
        nextItems.length > SHOP_API_MAX_RESPONSE_ITEMS ||
        utf8ByteLength(JSON.stringify({ ok: true, items: nextItems })) > context.dependencies.inventoryMaxResponseBodyBytes
      ) {
        context.metrics.expectedAssetRecoveryFailures += 1;
        continue;
      }
      itemsById.clear();
      for (const [id, item] of nextItemsById) itemsById.set(id, item);
      context.metrics.expectedAssetResolved += resolved;
    }
  } finally {
    recoveryScope.dispose();
  }
}

async function fetchPendingOpenBoxes(
  context: ProviderContext,
  requestBody: ShopPendingOpenBoxesRequest,
  deadlineAt: number,
): Promise<ShopPendingOpenBoxesResponse> {
  const scopes = listShopPendingOpenProgramScopes(requestBody.includeDevnet === true);
  const rows = (await mapWithConcurrency(scopes, PROVIDER_CONCURRENCY, (scope) =>
    fetchPendingProgramScope(context, requestBody.owner, scope), { signal: context.signal, failureMode: 'fail-fast' })).flat();
  const deduped = new Map<string, PendingOpenRecordCandidate>();
  for (const row of rows) {
    const key = `${row.solanaCluster}:${row.pendingPda}`;
    if (deduped.has(key)) throw new ProviderFailure('unavailable');
    deduped.set(key, row);
  }
  const records = Array.from(deduped.values());
  const unresolved = records.filter((entry) => resolvePendingOpenDropId(entry) === null && !entry.configPda);
  const assetsByCluster = new Map<SolanaCluster, Map<string, DasAsset>>();
  const unresolvedClusters = Array.from(new Set(unresolved.map((entry) => entry.solanaCluster)));
  await mapWithConcurrency(unresolvedClusters, PROVIDER_CONCURRENCY, async (cluster) => {
    const ids = Array.from(new Set(unresolved.filter((entry) => entry.solanaCluster === cluster).map((entry) => entry.boxAssetId)));
    assetsByCluster.set(cluster, await fetchAssetBatch(context, cluster, ids));
  }, { signal: context.signal, failureMode: 'fail-fast' });
  const metadataTimeoutMs = Math.min(context.dependencies.expectedAssetRecoveryTimeoutMs,
    deadlineAt - performance.now() - PENDING_METADATA_RESPONSE_RESERVE_MS);
  if (requestBody.includeBoxMetadata && metadataTimeoutMs > 0) {
    const resolved = records.filter(entry => resolvePendingOpenDropId(entry) !== null);
    const clusters = Array.from(new Set(resolved.map(entry => entry.solanaCluster)));
    const metadataScope = createAttemptScope(context.signal, metadataTimeoutMs);
    try {
      await mapWithConcurrency(clusters, PROVIDER_CONCURRENCY, async (cluster) => {
        try {
          const ids = Array.from(new Set(resolved.filter(entry => entry.solanaCluster === cluster).map(entry => entry.boxAssetId)));
          const metadata = await fetchAssetBatch(context, cluster, ids, {
            signal: metadataScope.signal,
            attemptTimeoutMs: metadataTimeoutMs,
            maxAttempts: 1,
            inventoryCall: true,
          });
          const assets = assetsByCluster.get(cluster) ?? new Map<string, DasAsset>();
          for (const [id, asset] of metadata) assets.set(id, asset);
          assetsByCluster.set(cluster, assets);
        } catch {
          context.signal.throwIfAborted();
        }
      }, { signal: context.signal, failureMode: 'fail-fast' });
    } finally {
      metadataScope.dispose();
    }
  }
  const items = records.flatMap((entry) => {
    const resolvedWithoutAsset = resolvePendingOpenDropId(entry);
    const asset = assetsByCluster.get(entry.solanaCluster)?.get(entry.boxAssetId);
    const dropId = resolvedWithoutAsset || (!entry.configPda ? resolvePendingOpenDropId(entry, asset) : null);
    if (!dropId) return [];
    return [toShopPendingOpenBox(entry, dropId, requestBody.includeBoxMetadata ? asset : undefined)];
  });
  items.sort((left, right) => Number(right.createdSlot || 0) - Number(left.createdSlot || 0));
  return { ok: true, items };
}

function inventoryFrame(response: ShopInventoryResponse, scanned: boolean): string {
  return JSON.stringify(scanned ? response : { partial: response }) + '\n';
}

function partialDevnetInventory(
  request: ShopInventoryRequest,
  { items, resolved }: InventoryContents,
  remainingItems: number,
  remainingProofs: number,
  remainingBytes: number,
): ShopInventoryResponse {
  const partial: InventoryContents = { items: new Map(), resolved: [] };
  const size = () => utf8ByteLength(inventoryFrame(inventoryResponse(request, partial), false));
  let bytes = size();
  if (request.includePreorderResolutions) {
    for (const proof of resolved) {
      if (partial.resolved.length === remainingProofs) break;
      const item = items.get(proof.id);
      if (item && partial.items.size === remainingItems) continue;
      if (item) partial.items.set(item.id, item);
      partial.resolved.push(proof);
      const nextBytes = size();
      if (nextBytes <= remainingBytes) {
        bytes = nextBytes;
      } else {
        partial.resolved.pop();
        partial.items.delete(proof.id);
      }
    }
  }
  const response = inventoryResponse(request, partial);
  for (const item of items.values()) {
    if (response.items.length === remainingItems) break;
    if (partial.items.has(item.id)) continue;
    const cost = utf8ByteLength(JSON.stringify(item)) + Number(response.items.length > 0);
    if (bytes + cost > remainingBytes) continue;
    response.items.push(item);
    bytes += cost;
  }
  return response;
}

async function streamInventory(
  context: ProviderContext,
  body: ShopInventoryRequest,
  db: D1Database,
  dependencies: ShopInventoryDependencies,
  requestSignal: AbortSignal,
  abort: AbortController,
  dispose: () => void,
): Promise<Response> {
  const recent = listRecentPreorderInventoryAssets(db, body.owner).catch(() => {
    context.metrics.expectedAssetRecoveryFailures++;
    return [];
  });
  const encode = (response: ShopInventoryResponse, scanned = true) => {
    if (!dependencies.validateInventoryResponse(response, body)) throw new ProviderFailure('unavailable');
    return new TextEncoder().encode(inventoryFrame(response, scanned));
  };
  const proofLimit = SHOP_EXPECTED_ASSET_IDS_MAX - (body.expectedAssetIds?.devnet?.length ?? 0);
  const mainnet = inventoryResponse(body, await fetchInventory(context, body, db, { cluster: 'mainnet-beta', recent, proofLimit }));
  requestSignal.throwIfAborted();
  const first = encode(mainnet);
  const remainingBytes = dependencies.inventoryMaxResponseBodyBytes - first.byteLength;
  const remainingItems = SHOP_API_MAX_RESPONSE_ITEMS - mainnet.items.length;
  const remainingProofs = SHOP_EXPECTED_ASSET_IDS_MAX - (mainnet.resolvedPreorderAssetIds?.length ?? 0);
  if (remainingBytes < 0) throw new ProviderFailure('limit');
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(first); },
    async pull(controller) {
      if (context.signal.aborted) {
        controller.close();
        dispose();
        return;
      }
      const startedAt = performance.now();
      const previousCalls = context.metrics.upstreamCalls;
      const failures = context.metrics.expectedAssetRecoveryFailures;
      try {
        const extra = await fetchInventory(inventoryProviderContext(context), body, db, {
          cluster: 'devnet', recent, proofLimit: remainingProofs,
        });
        if (cancelled || requestSignal.aborted) return;
        const second = extra.items.size <= remainingItems ? encode(inventoryResponse(body, {
          items: extra.items, resolved: extra.resolved.slice(0, remainingProofs),
        }), extra.scanned) : undefined;
        if (second && second.byteLength <= remainingBytes) {
          controller.enqueue(second);
          return;
        }
        context.metrics.expectedAssetRecoveryFailures++;
        const partial = encode(partialDevnetInventory(body, extra, remainingItems, remainingProofs, remainingBytes), false);
        if (partial.byteLength <= remainingBytes) controller.enqueue(partial);
      } catch {
        context.metrics.expectedAssetRecoveryFailures++;
      } finally {
        dispose();
        if (!cancelled) controller.close();
        dependencies.log({ event: 'inventory_devnet_preorders', durationMs: Math.round(performance.now() - startedAt),
          upstreamCalls: context.metrics.upstreamCalls - previousCalls,
          recoveryFailures: context.metrics.expectedAssetRecoveryFailures - failures, cancelled });
      }
    },
    cancel() {
      cancelled = true;
      abort.abort();
      dispose();
    },
  });
  return new Response(stream, { headers: { ...BASE_HEADERS, 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } });
}

export async function handlePost(
  request: Request,
  env: Pick<Env, 'HELIUS_API_KEY' | 'COMMERCE_DB' | 'PUBLIC_SHOP_RATE_LIMITER'>,
  pathname: '/inventory' | '/pending-open-boxes',
  dependencies: ShopInventoryDependencies,
  metrics: WorkerRequestMetrics,
): Promise<{ response: Response; includeDevnet: boolean }> {
  const origin = publicRequestOrigin(request);
  if (!origin) return { response: publicOriginDeniedResponse(), includeDevnet: false };
  const result = (response: Response, includeDevnet: boolean) => ({
    response: applyPublicCors(response, origin, 'POST, OPTIONS'),
    includeDevnet,
  });
  let parsedRequest:
    | { kind: 'inventory'; body: ShopInventoryRequest }
    | { kind: 'pending-open-boxes'; body: ShopPendingOpenBoxesRequest };
  try {
    parsedRequest = pathname === '/inventory'
      ? { kind: 'inventory', body: await parseShopRequestBody(request, isExactShopInventoryRequest, true) }
      : { kind: 'pending-open-boxes', body: await parseShopRequestBody(request, isExactShopPendingOpenBoxesRequest) };
  } catch (error) {
    if (isRequestCancellationError(request, error)) throw error;
    return result(publicJsonResponse({ ok: false, error: 'invalid-request' }, 400), false);
  }
  const requestBody = parsedRequest.body;
  await observePublicRateLimit({
    binding: env.PUBLIC_SHOP_RATE_LIMITER,
    keyScope: pathname,
    limit: PUBLIC_RATE_LIMITS.shop,
    log: dependencies.log,
    request,
    route: pathname,
  });
  const apiKey = typeof env.HELIUS_API_KEY === 'string' ? env.HELIUS_API_KEY.trim() : '';
  if (!apiKey) {
    return result(
      publicJsonResponse({ ok: false, error: 'provider-unavailable' }, 502),
      requestBody.includeDevnet === true,
    );
  }
  const deadlineAt = performance.now() + dependencies.providerTimeoutMs;
  const deadline = createRequestDeadline(request, {
    timeoutMs: dependencies.providerTimeoutMs,
    timeoutMessage: 'Shop provider request timed out',
  });
  const controller = new AbortController();
  const signal = AbortSignal.any([deadline.signal, controller.signal]);
  const context: ProviderContext = {
    apiKey,
    signal,
    dependencies,
    metrics,
    providerResponseBodyBytes: 0,
    inventoryCandidates: 0,
    inventoryCursorPages: 0,
    inventoryProviderCalls: 0,
    providerReadGate: new ProviderReadGate(),
  };
  let streaming = false;
  try {
    if (parsedRequest.kind === 'inventory' && !parsedRequest.body.includeDevnet &&
      request.headers.get('Accept') === SHOP_INVENTORY_STREAM_TYPE) {
      const response = await streamInventory(context, parsedRequest.body, env.COMMERCE_DB, dependencies,
        request.signal, controller, deadline.dispose);
      streaming = true;
      return result(response, false);
    }
    const body = parsedRequest.kind === 'inventory'
      ? inventoryResponse(parsedRequest.body, await fetchInventory(context, parsedRequest.body, env.COMMERCE_DB))
      : await fetchPendingOpenBoxes(context, parsedRequest.body, deadlineAt);
    request.signal.throwIfAborted();
    const valid = parsedRequest.kind === 'inventory'
      ? dependencies.validateInventoryResponse(body, parsedRequest.body)
      : dependencies.validatePendingOpenBoxesResponse(body);
    if (!valid) throw new ProviderFailure('unavailable');
    const text = JSON.stringify(body);
    if (utf8ByteLength(text) > dependencies.inventoryMaxResponseBodyBytes) throw new ProviderFailure('limit');
    return result(
      new Response(text, { status: 200, headers: BASE_HEADERS }),
      requestBody.includeDevnet === true,
    );
  } catch (error) {
    controller.abort();
    if (isRequestCancellationError(request, error)) throw error;
    const kind = deadline.timedOut()
      ? 'deadline'
      : error instanceof ProviderFailure
        ? error.kind
        : 'unavailable';
    metrics.inventoryFailureKind = kind;
    return result(
      publicJsonResponse(
        { ok: false, error: kind === 'timeout' || kind === 'deadline' ? 'provider-timeout' : 'provider-unavailable' },
        kind === 'timeout' || kind === 'deadline' ? 504 : 502,
      ),
      requestBody.includeDevnet === true,
    );
  } finally {
    if (!streaming) deadline.dispose();
  }
}
