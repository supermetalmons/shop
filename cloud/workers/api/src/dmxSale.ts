import { DMX_DISCOUNT_PATH } from '../../../../shared/ethereum/dmxDiscounts.js';
import { readDmxDiscounts } from './dmxDiscounts.js';
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_MAINNET_SALE_STATE_PATH, DMX_SALE_MAX_QUANTITY, dmxSalePaths, type DmxSaleChainId, type DmxSaleInventory } from '../../../../shared/ethereum/dmxSale.js';
import { dmxStripeProduct, mainnetCheckoutPaused } from './dmxStripeEnvironment.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { isTarotTokenId } from '../../../../shared/ethereum/tarotCard.js';
import { dmxSaleCacheName, readDmxSaleConfig, saleConfig } from './dmxSaleState.js';
import { readCached } from './ethereumPublicReadCache.js';
import { limitEthereumRequest } from './ethereumAuth.js';
import { EthereumApiError, ethereumErrorResponse } from './ethereumError.js';
import { ethereumProviderApiError } from './ethereumProvider.js';
import { readAlchemyOwnerIds } from './ethereumRead.js';
import { ethereumAddress, ethereumBlockSnapshot, ethereumCallBatch, ethereumRpc, withEthereumReadProvider, type EthereumReadContext } from './ethereumRuntime.js';
import { jsonResponse } from './httpResponse.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type WorkerRouteContext } from './workerRoutes/support.js';

function invalidParameters(): never {
  throw new EthereumApiError('invalid-argument', 'Invalid DMX sale query.');
}

function inventoryQuery(params: URLSearchParams) {
  const wallet = ethereumAddress(params.get('wallet'));
  const cursor = params.get('cursor');
  const rawIds = params.get('expectedIds');
  if (cursor !== null && (!cursor.length || cursor.length > 4096)) invalidParameters();
  const ids = rawIds === null ? [] : rawIds.split(',');
  if (ids.length > DMX_SALE_MAX_QUANTITY || ids.some(id => !/^[1-9]\d{0,2}$/.test(id) || !isTarotTokenId(Number(id)))) invalidParameters();
  const height = params.get('blockNumber');
  const hash = params.get('blockHash');
  const expectedOnly = params.get('expectedOnly');
  if ((height === null) !== (hash === null) || height !== null && (!/^(0|[1-9]\d{0,15})$/.test(height) || !Number.isSafeInteger(Number(height))) ||
    hash !== null && !/^0x[0-9a-f]{64}$/i.test(hash) ||
    expectedOnly !== null && (expectedOnly !== 'true' || !ids.length || cursor !== null || hash === null)) invalidParameters();
  const anchor = hash !== null ? {blockNumber: Number(height), blockHash: hash.toLowerCase()} : undefined;
  return { wallet, cursor, expectedIds: ids.map(Number), anchor, expectedOnly: expectedOnly !== null };
}

async function confirmInventoryBlock(context: EthereumReadContext, snapshot: {blockNumber: number; blockHash: string}) {
  const height = ethereumHexQuantity(snapshot.blockNumber);
  const block = await ethereumRpc(context, 'eth_getBlockByNumber', [height, false]);
  if (block === null) throw new EthereumApiError('aborted', 'The inventory block is no longer canonical.');
  if (typeof block !== 'object' || !('hash' in block) || typeof block.hash !== 'string' ||
    !/^0x[0-9a-f]{64}$/i.test(block.hash) || !('number' in block) || typeof block.number !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(block.number)) {
    throw new EthereumApiError('unavailable', 'Ethereum block data is unavailable.');
  }
  if (block.number.toLowerCase() !== height || block.hash.toLowerCase() !== snapshot.blockHash) {
    throw new EthereumApiError('aborted', 'The inventory block is no longer canonical.');
  }
}

async function inventory(context: EthereumReadContext, controllerAddress: string,
  { wallet, cursor, expectedIds, anchor, expectedOnly }: ReturnType<typeof inventoryQuery>): Promise<DmxSaleInventory> {
  const [{ ids, nextCursor }, snapshot] = await Promise.all([
    expectedOnly ? {ids: [], nextCursor: null} : readAlchemyOwnerIds(context, wallet, cursor),
    anchor ?? ethereumBlockSnapshot(context),
  ]);
  const candidates = [...new Set([...expectedIds, ...ids.map(Number).filter(isTarotTokenId)])];
  const page = {nextCursor, observedBlock: snapshot.blockNumber, observedBlockHash: snapshot.blockHash};
  if (!candidates.length) {
    await confirmInventoryBlock(context, snapshot);
    return {...page, items: []};
  }
  const controller = { ...context, config: { ...context.config, contractAddress: controllerAddress } };
  const call = encodeCall('ownedCards(address,uint256[])', ['address', 'uint256[]'], [wallet, candidates]);
  let result: string[];
  try {
    result = await ethereumCallBatch(controller, [call], snapshot.blockHash);
  } catch (error) {
    context.signal.throwIfAborted();
    await confirmInventoryBlock(context, snapshot);
    throw error;
  }
  await confirmInventoryBlock(context, snapshot);
  const [owned] = decodeReturn(['uint256[]'], result[0]);
  if (!Array.isArray(owned) || owned.length > candidates.length || owned.some(id => !candidates.includes(Number(id)))) {
    throw new EthereumApiError('unavailable', 'Invalid DMX inventory response.');
  }
  return { ...page, items: candidates.filter(id => owned.includes(BigInt(id))).map(tokenId => ({ tokenId })) };
}

async function handleSale({ request, env, dependencies, metrics }: WorkerRouteContext, chainId: DmxSaleChainId, path: string) {
  try {
    if (request.method !== 'GET') {
      return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405,
        { headers: { Allow: 'GET, OPTIONS' } });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    await limitEthereumRequest(request, { signal }, path, env.PUBLIC_SHOP_RATE_LIMITER);
    const storefrontRequest = chainId === 1 && path === dmxSalePaths(1).config;
    const discounts = path === DMX_DISCOUNT_PATH;
    const configRequest = path !== dmxSalePaths(chainId).inventory;
    const url = new URL(request.url);
    for (const key of url.searchParams.keys()) {
      const allowed = discounts ? key === 'wallet' : !configRequest &&
        ['wallet', 'cursor', 'expectedIds', 'blockNumber', 'blockHash', 'expectedOnly'].includes(key);
      if (!allowed || url.searchParams.getAll(key).length > 1) invalidParameters();
    }
    const base = saleConfig(env, chainId);
    const { collectionAddress, controllerAddress } = base;
    const context: EthereumReadContext = { env, signal, fetch: trackProviderFetch(dependencies.providerFetch, metrics),
      config: { chainId, enabled: true, contractAddress: collectionAddress } };
    if (!configRequest) {
      const query = inventoryQuery(url.searchParams);
      if (!controllerAddress) throw new EthereumApiError('unavailable', 'DMX sale inventory is not configured.');
      return jsonResponse(await withEthereumReadProvider(context, selected => inventory(selected, controllerAddress, query)), 200);
    }
    if (storefrontRequest || discounts) {
      const visible = controllerAddress && await env.OPS_DB?.prepare(
        'SELECT visible FROM dmx_mainnet_storefront WHERE controller_address = ?',
      ).bind(controllerAddress).first<number>('visible').catch(() => null);
      if (visible !== 1) return jsonResponse({ ...base, v3: undefined, controllerAddress: null, storefrontVisible: false }, 200);
    }
    if (discounts) {
      const wallet = ethereumAddress(url.searchParams.get('wallet'));
      if (!controllerAddress || !base.v3) throw new EthereumApiError('failed-precondition', 'DMX discounts unavailable.');
      return jsonResponse(await withEthereumReadProvider(context,
        selected => readDmxDiscounts(selected, env.OPS_DB, controllerAddress, wallet)), 200);
    }
    if (!controllerAddress) return jsonResponse(base, 200);
    const cache = env.ETHEREUM_PUBLIC_READ_CACHE;
    const value = cache && env.ETHEREUM_PUBLIC_READ_CACHE_ENABLED !== 'false'
      ? await readCached(cache.getByName(dmxSaleCacheName(base)).dmxSaleConfig(chainId), signal)
      : await withEthereumReadProvider(context, selected => readDmxSaleConfig(selected, base, env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH));
    if (storefrontRequest && value.controllerAddress && value.controllerAddress !== controllerAddress) {
      const visible = await env.OPS_DB.prepare('SELECT visible FROM dmx_mainnet_storefront WHERE controller_address = ?')
        .bind(value.controllerAddress).first<number>('visible');
      if (visible !== 1) return jsonResponse({...base, v3: undefined, controllerAddress: null, storefrontVisible: false}, 200);
    }
    const stripe = dmxStripeProduct(env, chainId);
    return jsonResponse({ ...value, ...(storefrontRequest && { storefrontVisible: true }),
      ...(stripe?.enabled && stripe.controllerAddress === value.controllerAddress && (chainId !== 1 || value.saleOpen && !await mainnetCheckoutPaused(env)) ? {
      stripeCheckout: { enabled: true, unitAmountCents: stripe.unitAmountCents },
    } : {}) }, 200);
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    return ethereumErrorResponse(ethereumProviderApiError(error));
  }
}

export const dmxSaleRoutes = ([11155111, 1] as const).flatMap(chainId =>
  [...Object.values(dmxSalePaths(chainId)), ...(chainId === 1 ? [DMX_MAINNET_SALE_STATE_PATH, DMX_DISCOUNT_PATH] : [])].map(path => exactRoute(path, {
    commerceMutation: false, cors: 'ethereum', profileOriginGate: true, staff: 'skip', unexpectedError: 'profile',
  }, async context => ({ response: await handleSale(context, chainId, path) }))));
