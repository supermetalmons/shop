import { InventoryGrid } from '../../components/InventoryGrid';
import type { InventoryItem } from '../../types';

type ShopInventorySectionProps = {
  inventoryItems: InventoryItem[];
  displayOnlyIds?: ReadonlySet<string>;
  selected: Set<string>;
  toggleSelected: (id: string) => void;
  pendingRevealIds: Set<string>;
  canOpenBoxesForDropId: (dropId?: string) => boolean;
  onReveal: (id: string, rect: DOMRect) => void;
  revealLoading: string | null;
  revealDisabled: boolean;
  inventoryEmptyStateVisibility: 'visible' | 'hidden';
};

export type ShopProductInventory = ShopInventorySectionProps & { inventoryInitialResponseReady: boolean };

export function ShopInventorySection({
  inventoryItems,
  displayOnlyIds,
  selected,
  toggleSelected,
  pendingRevealIds,
  canOpenBoxesForDropId,
  onReveal,
  revealLoading,
  revealDisabled,
  inventoryEmptyStateVisibility,
}: ShopInventorySectionProps) {
  return (<section className="app-section inventory-section">
    <div className="app-section__head">
      <div className="app-section__title">Inventory</div>
    </div>
    <InventoryGrid
      items={inventoryItems}
      selected={selected}
      displayOnlyIds={displayOnlyIds}
      onToggle={toggleSelected}
      pendingRevealIds={pendingRevealIds}
      canRevealItem={(item) => canOpenBoxesForDropId(item.dropId)}
      onReveal={onReveal}
      revealLoadingId={revealLoading}
      revealDisabled={revealDisabled}
      emptyStateVisibility={inventoryEmptyStateVisibility}
    />
  </section>);
}
