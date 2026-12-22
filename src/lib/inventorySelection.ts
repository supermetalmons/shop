import { dropPolicy } from '../config/dropsExtraContent';
import type { InventoryItem } from '../types';

type SelectionItem = Pick<InventoryItem, 'id' | 'dropId' | 'kind'>;

type ToggleInventorySelectionArgs = {
  selected: Set<string>;
  itemId: string;
  inventoryIndex: ReadonlyMap<string, SelectionItem>;
  maxSelected: number;
};

function isExclusivePack(item: SelectionItem | undefined): boolean {
  return Boolean(item?.kind === 'box' && dropPolicy(item.dropId).box?.selection === 'exclusive');
}

export function toggleInventorySelection({
  selected,
  itemId,
  inventoryIndex,
  maxSelected,
}: ToggleInventorySelectionArgs): Set<string> {
  if (selected.has(itemId)) {
    const next = new Set(selected);
    next.delete(itemId);
    return next;
  }

  const nextItem = inventoryIndex.get(itemId);
  if (!nextItem || nextItem.kind === 'certificate') return selected;

  const selectedItems = Array.from(selected)
    .map((id) => inventoryIndex.get(id))
    .filter((item): item is SelectionItem => Boolean(item));
  if (
    dropPolicy(nextItem.dropId).box?.selection === 'exclusive' &&
    (nextItem.kind === 'box' || selectedItems.some(isExclusivePack))
  ) {
    return new Set([itemId]);
  }

  if (selected.size >= maxSelected) return selected;

  const firstSelectedItem = selectedItems[0];
  if (
    firstSelectedItem?.dropId &&
    nextItem.dropId &&
    firstSelectedItem.dropId !== nextItem.dropId
  ) {
    return new Set([itemId]);
  }

  const next = new Set(selected);
  next.add(itemId);
  return next;
}
