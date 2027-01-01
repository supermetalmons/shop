import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Connection } from '@solana/web3.js';
import { fetchMintStatsFromProgram } from '../lib/boxMinter';
import { MintStats } from '../types';
import type { FrontendDeploymentConfig } from '../config/deployment';

export function shouldFetchMintProgress(
  dropConfig: Pick<FrontendDeploymentConfig, 'forceSoldOut' | 'salesMode'> | null | undefined,
): boolean {
  return Boolean(dropConfig && !dropConfig.forceSoldOut);
}

export function useMintProgress(
  connection: Connection | null,
  dropConfig:
    | Pick<
        FrontendDeploymentConfig,
        'dropId' | 'boxMinterProgramId' | 'boxMinterConfigPda' | 'maxPerTx' | 'mintSelection' |
        'maxSupply' | 'itemsPerBox' | 'operationsConfig'
      >
    | null,
  enabled = true,
) {
  const client = useQueryClient();
  const dropId = dropConfig?.dropId || 'none';
  const queryKey = useMemo(() => ['mint-stats', dropId] as const, [dropId]);
  const { data } = useQuery<MintStats>({
    queryKey,
    queryFn: () => {
      if (!connection || !dropConfig) {
        throw new Error('Mint progress requires an explicit drop');
      }
      return fetchMintStatsFromProgram(connection, dropConfig);
    },
    refetchInterval: enabled ? 30_000 : false,
    enabled: enabled && Boolean(connection && dropConfig),
  });
  const refetch = useCallback(() => {
    const target = { queryKey, exact: true };
    void client.cancelQueries(target);
    return client.invalidateQueries(target, { cancelRefetch: false });
  }, [client, queryKey]);
  return { data, refetch };
}
