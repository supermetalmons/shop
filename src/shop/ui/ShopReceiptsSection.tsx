import { InventoryGrid } from '../../components/InventoryGrid';
import { loadClaimForm } from '../../components/ShopForms';
import type { InventoryItem } from '../../types';

type ShopReceiptsSectionProps = {
  scrollScope?: string;
  onEnterCode: () => void;
  receiptsContentVisible: boolean;
  receiptItems: InventoryItem[];
  revealSourceId?: string;
  selected: Set<string>;
  toggleSelected: (id: string) => void;
  openReceiptImageViewer: (item: InventoryItem, rect: DOMRect) => void;
};
export function ShopReceiptsSection({
  scrollScope,
  onEnterCode,
  receiptsContentVisible,
  receiptItems,
  revealSourceId,
  selected,
  toggleSelected,
  openReceiptImageViewer,
}: ShopReceiptsSectionProps) {
  return (<section className="app-section receipts-section">
    <InventoryGrid
      scrollScope={scrollScope}
      header={{
        title: 'Receipts',
        actions: <button
          type="button"
          className="receipts-section__code-button"
          onPointerEnter={loadClaimForm}
          onFocus={loadClaimForm}
          onClick={onEnterCode}
        >
          Enter code
        </button>,
      }}
      items={receiptsContentVisible ? receiptItems : []}
      revealSourceId={revealSourceId}
      selected={selected}
      onToggle={toggleSelected}
      onViewItem={openReceiptImageViewer}
      className="inventory--receipts"
      emptyStateVisibility={receiptsContentVisible ? 'visible' : 'none'}
      emptyStateContent="No receipts yet."
    />
  </section>);
}
