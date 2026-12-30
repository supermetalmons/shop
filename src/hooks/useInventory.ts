import { CancelledError, replaceEqualDeep, useQueryClient, type Query } from '@tanstack/react-query';
import { useWallet } from '@solana/wallet-adapter-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadInventoryQuery, refetchInventoryWithLatestExpectedAssets } from '../lib/inventoryQuery';
import { hasRecentExpectedInventoryAssets, shouldUseRecentExpectedInventoryAssets } from '../lib/recentExpectedInventoryAssets';
import { InventoryItem } from '../types';
import { useWalletInventoryQuery } from './useWalletInventoryQuery';

type InventoryQuery = Query<InventoryItem[]>;
const mintWaiters = new WeakMap<InventoryQuery, Set<() => void>>();

async function waitForMint(query: InventoryQuery) {
  const waiters = mintWaiters.get(query) ?? new Set<() => void>();
  mintWaiters.set(query, waiters);
  let notify!: () => void;
  const preview = new Promise<void>(resolve => { notify = resolve; });
  waiters.add(notify);
  try {
    while (query.promise) {
      const read = query.promise;
      try {
        await Promise.race([read, preview]);
        return;
      } catch (error) {
        if (!(error instanceof CancelledError) || query.promise === read) return;
      }
    }
  } finally {
    waiters.delete(notify);
  }
}

function acknowledgedAssets(items?: InventoryItem[]) {
  return {
    acknowledgedPreorderAssetIds: new Set(items?.map(item => item.id)),
    acknowledgedConvertedAssetIds: new Set(items?.filter(item => item.kind === 'dude').map(item => item.id)),
  };
}

export type UseInventoryOptions = {
  includeDevnet?: boolean;
  useRecentExpectedAssets?: boolean;
  usePreorderRecovery?: boolean;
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
    queryFn: ({ signal }) => {
      const current = scope.current();
      const previousInventory = current?.state.data;
      return loadInventoryQuery(owner!, {
        includeDevnet,
        signal,
        useRecentExpectedAssets,
        usePreorderRecovery: options?.usePreorderRecovery ?? useRecentExpectedAssets,
        previousInventory,
        onMainnetReady: current && (() => mintWaiters.get(current)?.forEach(resolve => resolve())),
        ...acknowledgedAssets(previousInventory),
        commitInventory: items => queryClient.setQueryData<InventoryItem[]>(queryKey, current => {
          if (current?.length !== items.length) return items;
          const next = replaceEqualDeep(current, items);
          return next === current ? undefined : next;
        }),
      });
    },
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
  const { data, isFetched } = query;
  const acknowledged = useMemo(() => acknowledgedAssets(data), [data]);
  return { data, isFetched, refetch, refreshInventoryAfterMint, watchInventoryChanges, ...acknowledged };
}
