import { useInventory } from '../../hooks/useInventory';
import { usePendingOpenBoxes } from '../../hooks/usePendingOpenBoxes';
import { EMPTY_INVENTORY, EMPTY_PENDING_OPEN } from './stateSupport';

export function useShopInventoryQueries(owner: string | undefined, includeDevnetInventory: boolean, isViewerMode: boolean) {
  const {
    data: inventoryData,
    refetch: refetchInventory,
    watchInventoryChanges,
    refreshInventoryAfterMint,
    isFetched: inventoryFetched,
  } = useInventory(owner, {
    includeDevnet: includeDevnetInventory,
    useRecentExpectedAssets: !isViewerMode,
  });
  const {
    data: pendingOpenBoxesData,
    refetch: refetchPendingOpenBoxes,
    isSuccess: pendingOpenBoxesSuccess,
  } = usePendingOpenBoxes(owner, { includeDevnet: includeDevnetInventory });
  const inventory = inventoryData ?? EMPTY_INVENTORY;
  const pendingOpenBoxes = pendingOpenBoxesData ?? EMPTY_PENDING_OPEN;
  return { inventory, pendingOpenBoxes, refetchInventory, watchInventoryChanges, inventoryFetched,
    refreshInventoryAfterMint, refetchPendingOpenBoxes, pendingOpenBoxesSuccess };
}
export type ShopInventoryQueries = ReturnType<typeof useShopInventoryQueries>;
