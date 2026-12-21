import { useEffect, useMemo } from 'react';
import { useInventory } from '../../hooks/useInventory';
import { usePendingOpenBoxes } from '../../hooks/usePendingOpenBoxes';
import { EMPTY_INVENTORY, EMPTY_PENDING_OPEN } from './stateSupport';
import { usePreorderRecoveryRecords } from '../../hooks/usePreorderRecoveryRecords';
import { mergePreorderInventory, unresolvedPreorderInventoryAssets } from '../../lib/preorderInventory';
import { startPostActionInventoryPolling } from '../postActionPolling';

export function useShopInventoryQueries(owner: string | undefined, includeDevnetInventory: boolean, isViewerMode: boolean) {
  const {
    data: inventoryData,
    refetch: refetchInventory,
    refreshInventoryAfterMint,
    isFetched: inventoryFetched,
    acknowledgedPreorderAssetIds,
    acknowledgedConvertedAssetIds,
  } = useInventory(owner, {
    includeDevnet: includeDevnetInventory,
    useRecentExpectedAssets: !isViewerMode,
    usePreorderRecovery: Boolean(owner) && !isViewerMode,
  });
  const {
    data: pendingOpenBoxesData,
    refetch: refetchPendingOpenBoxes,
    isSuccess: pendingOpenBoxesSuccess,
  } = usePendingOpenBoxes(owner, { includeDevnet: includeDevnetInventory });
  const preorderRecoveries = usePreorderRecoveryRecords(isViewerMode ? undefined : owner);
  const inventory = useMemo(() => mergePreorderInventory(inventoryData ?? EMPTY_INVENTORY, preorderRecoveries, acknowledgedPreorderAssetIds,
    { includeDevnet: includeDevnetInventory, acknowledgedConvertedAssetIds }),
  [inventoryData, preorderRecoveries, acknowledgedPreorderAssetIds, includeDevnetInventory, acknowledgedConvertedAssetIds]);
  const preorderRecoveryPending = unresolvedPreorderInventoryAssets(preorderRecoveries, acknowledgedPreorderAssetIds,
    { includeDevnet: includeDevnetInventory, acknowledgedConvertedAssetIds }).length > 0;
  useEffect(() => {
    if (!preorderRecoveryPending) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refetchInventory({ cancelRefetch: false });
    };
    return startPostActionInventoryPolling(refresh, {
      setInterval: (run, delayMs) => window.setInterval(run, delayMs),
      clearInterval: (timer) => window.clearInterval(timer as number),
    });
  }, [preorderRecoveryPending, refetchInventory]);
  const pendingOpenBoxes = pendingOpenBoxesData ?? EMPTY_PENDING_OPEN;
  return { inventory, pendingOpenBoxes, refetchInventory, inventoryFetched, refreshInventoryAfterMint, refetchPendingOpenBoxes, pendingOpenBoxesSuccess };
}
export type ShopInventoryQueries = ReturnType<typeof useShopInventoryQueries>;
