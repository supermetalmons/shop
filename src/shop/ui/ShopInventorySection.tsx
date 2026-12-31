import { InventoryGrid } from '../../components/InventoryGrid';
import type { InventoryItem } from '../../types';

type ShopInventorySectionProps = {
  scrollScope?: string;
  inventoryItems: InventoryItem[];
  displayOnlyIds?: ReadonlySet<string>;
  selected: Set<string>;
  toggleSelected: (id: string) => void;
  pendingRevealIds: Set<string>;
  canOpenBoxesForDropId: (dropId?: string) => boolean;
  onReveal: (id: string, rect: DOMRect) => void;
  revealLoading: string | null;
  revealSourceId?: string;
  revealDisabled: boolean;
  inventoryEmptyStateVisibility: 'visible' | 'hidden';
};

export type ShopProductInventory = ShopInventorySectionProps & { inventoryInitialResponseReady: boolean };

export function ShopInventorySection({
  scrollScope,
  inventoryItems,
  displayOnlyIds,
  selected,
  toggleSelected,
  pendingRevealIds,
  canOpenBoxesForDropId,
  onReveal,
  revealLoading,
  revealSourceId,
  revealDisabled,
  inventoryEmptyStateVisibility,
}: ShopInventorySectionProps) {
  return (<section className="app-section inventory-section">
    <InventoryGrid
      scrollScope={scrollScope}
      header={{ title: 'Inventory' }}
      items={inventoryItems}
      selected={selected}
      displayOnlyIds={displayOnlyIds}
      onToggle={toggleSelected}
      pendingRevealIds={pendingRevealIds}
      canRevealItem={(item) => canOpenBoxesForDropId(item.dropId)}
      onReveal={onReveal}
      revealLoadingId={revealLoading}
      revealSourceId={revealSourceId}
      revealDisabled={revealDisabled}
      emptyStateVisibility={inventoryEmptyStateVisibility}
    />
  </section>);
}
