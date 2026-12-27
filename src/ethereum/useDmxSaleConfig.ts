import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DmxInvalidConfig } from '../../shared/api/dmxSale';
import { dmxSaleConfigKey, fetchDmxSaleConfig } from './dmxSale';

export function dmxSaleConfigQuery(chainId: DmxSaleChainId | null) {
  return {queryKey: dmxSaleConfigKey(chainId), staleTime: 0, queryFn: async ({signal}: {signal: AbortSignal}) => {
    if (chainId === null) return null;
    let config: DmxSaleConfig | null;
    try { config = await fetchDmxSaleConfig(signal, chainId); }
    catch (error) {
      if (chainId !== 1 || !(error instanceof DmxInvalidConfig || error instanceof SyntaxError)) throw error;
      config = null;
    }
    signal.throwIfAborted();
    return config;
  }};
}

export function useDmxSaleConfig(chainId: DmxSaleChainId | null) {
  const client = useQueryClient();
  const initialReadCount = useMemo(() => client.getQueryState(dmxSaleConfigKey(chainId))?.dataUpdateCount ?? 0, [chainId, client]);
  const query = useQuery({...dmxSaleConfigQuery(chainId), enabled: chainId !== null, refetchInterval: 20_000, retry: 1});
  const verified = query.isFetchedAfterMount && (client.getQueryState(dmxSaleConfigKey(chainId))?.dataUpdateCount ?? 0) > initialReadCount;
  return {config: chainId === 1 && !verified ? undefined : query.data ?? undefined,
    configError: query.isError || verified && query.data === null};
}
