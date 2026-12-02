import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_SALE_MAX_QUANTITY, dmxSalePaths, type DmxSaleChainId, type DmxSaleInventory } from '../../../../shared/ethereum/dmxSale.js';
import { isTarotTokenId } from '../../../../shared/ethereum/tarotCard.js';
import { dmxSaleCacheName, readDmxSaleConfig, saleConfig } from './dmxSaleState.js';
import { readCached } from './ethereumPublicReadCache.js';
import { limitEthereumRequest } from './ethereumAuth.js';
import { EthereumApiError, ethereumErrorResponse } from './ethereumError.js';
import { ethereumProviderApiError } from './ethereumProvider.js';
import { readAlchemyOwnerIds } from './ethereumRead.js';
import { ethereumAddress, ethereumBlockSnapshot, ethereumCallBatch, withEthereumReadProvider, type EthereumReadContext } from './ethereumRuntime.js';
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
  return { wallet, cursor, expectedIds: ids.map(Number) };
}

async function inventory(context: EthereumReadContext, controllerAddress: string,
  { wallet, cursor, expectedIds }: ReturnType<typeof inventoryQuery>): Promise<DmxSaleInventory> {
  const [{ ids, nextCursor }, snapshot] = await Promise.all([
    readAlchemyOwnerIds(context, wallet, cursor), ethereumBlockSnapshot(context),
  ]);
  const observedBlock = snapshot.blockNumber;
  const candidates = [...new Set([...expectedIds, ...ids.map(Number).filter(isTarotTokenId)])];
  if (!candidates.length) return { items: [], nextCursor, observedBlock };
  const controller = { ...context, config: { ...context.config, contractAddress: controllerAddress } };
  const [result] = await ethereumCallBatch(controller, [
    encodeCall('ownedCards(address,uint256[])', ['address', 'uint256[]'], [wallet, candidates]),
  ], snapshot.blockHash);
  const [owned] = decodeReturn(['uint256[]'], result);
  if (!Array.isArray(owned) || owned.length > candidates.length || owned.some(id => !candidates.includes(Number(id)))) {
    throw new EthereumApiError('unavailable', 'Invalid DMX inventory response.');
  }
  return { items: candidates.filter(id => owned.includes(BigInt(id))).map(tokenId => ({ tokenId })), nextCursor, observedBlock };
}

async function handleSale({ request, env, dependencies, metrics }: WorkerRouteContext, chainId: DmxSaleChainId, path: string) {
  try {
    if (request.method !== 'GET') {
      return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405,
        { headers: { Allow: 'GET, OPTIONS' } });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    await limitEthereumRequest(request, { signal }, path, env.PUBLIC_SHOP_RATE_LIMITER);
    const configRequest = path === dmxSalePaths(chainId).config;
    const url = new URL(request.url);
    for (const key of url.searchParams.keys()) {
      if (configRequest || !['wallet', 'cursor', 'expectedIds'].includes(key) || url.searchParams.getAll(key).length > 1) invalidParameters();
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
    if (!controllerAddress) return jsonResponse(base, 200);
    const cache = env.ETHEREUM_PUBLIC_READ_CACHE;
    const value = cache && env.ETHEREUM_PUBLIC_READ_CACHE_ENABLED !== 'false'
      ? await readCached(cache.getByName(dmxSaleCacheName(base)).dmxSaleConfig(chainId), signal)
      : await withEthereumReadProvider(context, selected => readDmxSaleConfig(selected, base, env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH));
    return jsonResponse(value, 200);
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    return ethereumErrorResponse(ethereumProviderApiError(error));
  }
}

export const dmxSaleRoutes = ([11155111, 1] as const).flatMap(chainId =>
  Object.values(dmxSalePaths(chainId)).map(path => exactRoute(path, {
    commerceMutation: false, cors: 'ethereum', profileOriginGate: true, staff: 'skip', unexpectedError: 'profile',
  }, async context => ({ response: await handleSale(context, chainId, path) }))));
