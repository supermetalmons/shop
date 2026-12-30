import { CancelledError, useQueryClient, type Query } from '@tanstack/react-query';
import { useWallet } from '@solana/wallet-adapter-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadInventoryQuery, refetchInventoryWithLatestExpectedAssets } from '../lib/inventoryQuery';
import { hasRecentExpectedInventoryAssets, shouldUseRecentExpectedInventoryAssets } from '../lib/recentExpectedInventoryAssets';
import { InventoryItem } from '../types';
import { useWalletInventoryQuery } from './useWalletInventoryQuery';

type InventoryQuery = Query<InventoryItem[]>;

async function waitForMint(query: InventoryQuery) {
  while (query.promise) {
    const read = query.promise;
    try {
      await read;
      return;
    } catch (error) {
      if (!(error instanceof CancelledError) || query.promise === read) return;
    }
  }
}

export type UseInventoryOptions = {
  includeDevnet?: boolean;
  useRecentExpectedAssets?: boolean;
};

export function inventoryQueryKeyPrefix(owner?: string) {
  return ['inventory', owner] as const;
}

export function useInventory(ownerOverride?: string, options?: UseInventoryOptions) {
  const queryClient = useQueryClient();
  const { publicKey } = useWallet();
  const owner = ownerOverride || publicKey?.toBase58();
  const walletOwner = publicKey?.toBase58();
  const includeDevnet = options?.includeDevnet === true;
  const useRecentExpectedAssets = options?.useRecentExpectedAssets === true &&
    shouldUseRecentExpectedInventoryAssets(owner, walletOwner);

  const scope = useMemo(() => {
    const queryKey = [...inventoryQueryKeyPrefix(owner), includeDevnet] as const;
    const { queryHash } = queryClient.defaultQueryOptions({ queryKey });
    return { queryKey, current: () => queryClient.getQueryCache().get<InventoryItem[]>(queryHash) };
  }, [queryClient, owner, includeDevnet]);
  const { queryKey } = scope;
  const [reconciling, setReconciling] = useState<typeof scope>();
  const { query, refetch } = useWalletInventoryQuery<InventoryItem[]>({
    queryKey,
    reconciling: reconciling === scope,
    queryFn: ({ signal }) => loadInventoryQuery(owner!, { includeDevnet, signal, useRecentExpectedAssets }),
    activeIntervalMs: 45_000,
    hasPending: () => useRecentExpectedAssets && hasRecentExpectedInventoryAssets(owner!, includeDevnet),
  });
  const watchInventoryChanges = useMemo(() => {
    let watchers = 0;
    return () => {
      if (++watchers === 1) {
        setReconciling(scope);
        if (owner && document.visibilityState !== 'hidden') void refetch({ cancelRefetch: false });
      }
      return () => {
        if (--watchers === 0) setReconciling(previous => previous === scope ? undefined : previous);
      };
    };
  }, [scope, owner, refetch]);
  const refreshInventoryAfterMint = useCallback(async () => {
    const refresh = refetchInventoryWithLatestExpectedAssets(queryClient, queryKey, refetch);
    const current = scope.current();
    return current ? waitForMint(current) : refresh;
  }, [queryClient, queryKey, refetch, scope]);
  const previous = useRef({ scope, useRecentExpectedAssets });
  useEffect(() => {
    const restored = previous.current.scope === scope && !previous.current.useRecentExpectedAssets && useRecentExpectedAssets;
    previous.current = { scope, useRecentExpectedAssets };
    if (restored && owner && hasRecentExpectedInventoryAssets(owner, includeDevnet)) void refreshInventoryAfterMint();
  }, [scope, owner, includeDevnet, useRecentExpectedAssets, refreshInventoryAfterMint]);
  return { data: query.data, isFetched: query.isFetched, refetch, refreshInventoryAfterMint, watchInventoryChanges };
}
