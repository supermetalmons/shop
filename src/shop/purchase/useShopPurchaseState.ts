import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Connection } from '@solana/web3.js';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { shouldFetchMintProgress, useMintProgress } from '../../hooks/useMintProgress';
import { getDropPackStatus } from '../../api/shop';
import { initialMintStats } from '../../lib/mintSelection';
import { applyOptimisticStripeCheckoutMintProgress, type StripeCheckoutMintProgress } from '../../lib/stripeCheckoutMarkers';
import { DISCOUNT_USED_STORAGE_PREFIX, discountUsedScope, discountUsedVersion } from '../persistedState';
import type { MintStats } from '../../types';

type PurchaseStateOptions = {
  routeDrop: FrontendDeploymentConfig | null;
  routeConnection: Connection | null;
  packStatusDropId: string | null;
};

export function useShopPurchaseState({ routeDrop, routeConnection, packStatusDropId }: PurchaseStateOptions) {
  const activeDiscountVersion = useMemo(
    () => (routeDrop ? discountUsedVersion(routeDrop) : 'none'),
    [routeDrop],
  );
  const activeDiscountScope = useMemo(
    () => (routeDrop ? discountUsedScope(routeDrop) : `${DISCOUNT_USED_STORAGE_PREFIX}:none`),
    [routeDrop],
  );
  const shouldFetchMintStats = shouldFetchMintProgress(routeDrop);
  const { data: mintStats, refetch: refetchStats } = useMintProgress(routeConnection, routeDrop, shouldFetchMintStats);
  const { data: packStatusBreakdown } = useQuery({
    queryKey: ['drop-pack-status', packStatusDropId || 'none'],
    enabled: Boolean(packStatusDropId),
    queryFn: () => getDropPackStatus(packStatusDropId || ''),
    staleTime: 60_000,
    retry: 1,
    refetchOnWindowFocus: false,
  });

  const activeDiscountAllowance = routeDrop ? mintStats?.discountMintsPerWallet ?? routeDrop.discountMintsPerWallet : 0;
  return {
    activeDiscountVersion, activeDiscountScope, activeDiscountAllowance,
    shouldFetchMintStats, mintStats, refetchStats,
    mintStatsReady: Boolean(routeDrop?.forceSoldOut || mintStats),
    packStatusBreakdown,
  };
}

export function useEffectiveMintStats({
  routeDrop,
  mintStats,
  stripeCheckoutOptimisticMintProgress,
}: {
  routeDrop: FrontendDeploymentConfig | null;
  mintStats: MintStats | undefined;
  stripeCheckoutOptimisticMintProgress: StripeCheckoutMintProgress | null;
}) {
  const stats = useMemo(() => {
    if (!routeDrop) return undefined;
    return routeDrop.forceSoldOut || !mintStats ? initialMintStats(routeDrop) : mintStats;
  }, [routeDrop, mintStats]);

  return routeDrop?.dropId === stripeCheckoutOptimisticMintProgress?.dropId
    ? applyOptimisticStripeCheckoutMintProgress(stats, stripeCheckoutOptimisticMintProgress)
    : stats;
}
