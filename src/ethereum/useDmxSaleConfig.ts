import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DMX_MAINNET_COLLECTION, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DmxInvalidConfig, dmxControllerScope, dmxSaleConfigKey, fetchDmxSaleConfig, readDmxPurchase } from './dmxSale';
import { hasDmxIntent } from './dmxSubmission';
import { ethereumStorageKeys, readEthereumStorage, writeEthereumStorage } from './state';

const openedControllerKey = `dmx-sale:1:${DMX_MAINNET_COLLECTION}:opened-controller`;

function hasCheckoutHistory(config: DmxSaleConfig) {
  if (config.hasPurchases === true || readEthereumStorage(openedControllerKey) === config.controllerAddress) return true;
  const prefix = dmxControllerScope(config) + ':';
  for (const key of ethereumStorageKeys(prefix)) {
    const entry = /^(0x[0-9a-f]{40}):purchase:([^:]+)$/.exec(key.slice(prefix.length));
    if (!entry) continue;
    const scope = prefix + entry[1];
    if (entry[2] === 'wallet-intent' ? hasDmxIntent(scope) : readDmxPurchase(scope, entry[2])) return true;
  }
  return false;
}

export function dmxSaleConfigQuery(chainId: DmxSaleChainId | null) {
  return {queryKey: dmxSaleConfigKey(chainId), staleTime: 0, queryFn: async ({signal}: {signal: AbortSignal}) => {
    if (chainId === null) return null;
    let config: DmxSaleConfig | null;
    try { config = await fetchDmxSaleConfig(signal, chainId); }
    catch (error) {
      if (chainId !== 1 || !(error instanceof DmxInvalidConfig || error instanceof SyntaxError)) throw error;
      config = null;
    }
    if (chainId === 1) {
      signal.throwIfAborted();
      const previous = readEthereumStorage<string>(openedControllerKey);
      const controller = config?.storefrontVisible === true ? config.controllerAddress : null;
      if (controller && config?.saleOpen && previous !== controller) writeEthereumStorage(openedControllerKey, controller);
      else if (previous && previous !== controller) writeEthereumStorage(openedControllerKey, null);
    }
    return config;
  }};
}

export function useDmxSaleConfig(chainId: DmxSaleChainId | null) {
  const client = useQueryClient();
  const initialReadCount = useMemo(() => client.getQueryState(dmxSaleConfigKey(chainId))?.dataUpdateCount ?? 0, [chainId, client]);
  const query = useQuery({...dmxSaleConfigQuery(chainId), enabled: chainId !== null, refetchInterval: 20_000, retry: 1});
  const verifiedAt = query.isFetchedAfterMount && (client.getQueryState(dmxSaleConfigKey(chainId))?.dataUpdateCount ?? 0) > initialReadCount
    ? query.dataUpdatedAt : null;
  const showSale = useMemo(() => Boolean(verifiedAt !== null && query.data?.controllerAddress &&
    (chainId !== 1 || query.data.storefrontVisible === true) &&
    (query.data.saleOpen || chainId === 1 && hasCheckoutHistory(query.data))), [verifiedAt, query.data, chainId]);
  return {config: chainId === 1 && verifiedAt === null ? undefined : query.data ?? undefined,
    configError: query.isError || verifiedAt !== null && query.data === null, showSale};
}
