import { useCallback, useEffect, useMemo, useState } from 'react';
import type { InventoryItem } from '../../types';

type Ids = Set<string>;
type Identified = { id: string };

export function useInventorySelectionState(scope: string | null = null) {
  const [selection, setSelection] = useState(() => ({ scope, ids: new Set<string>() }));
  let selected = selection.ids;
  if (selection.scope !== scope) {
    selected = new Set();
    setSelection({ scope, ids: selected });
  }

  const updateSelection = useCallback((change: (ids: Ids) => Ids) => {
    setSelection(current => {
      if (current.scope !== scope) return current;
      const ids = change(current.ids);
      return ids === current.ids ? current : { scope, ids };
    });
  }, [scope]);
  const replaceSelection = useCallback((ids: Iterable<string>) => {
    const next = new Set(ids);
    updateSelection(() => next);
  }, [updateSelection]);
  const clearSelection = useCallback(() => replaceSelection([]), [replaceSelection]);
  const removeSelected = useCallback((ids: Iterable<string>) => {
    const removed = new Set(ids);
    updateSelection(current => {
      const next = new Set([...current].filter(id => !removed.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [updateSelection]);

  return { selected, updateSelection, replaceSelection, clearSelection, removeSelected };
}

type SelectionOptions<T extends Identified> = {
  state: ReturnType<typeof useInventorySelectionState>;
  items: readonly T[];
  order?: 'selection' | 'inventory';
  retain?: (id: string) => boolean;
  keepMissing?: boolean;
  dismissalBlocked: boolean;
  escapeTarget: 'window' | 'document';
  onDismissSelection?: () => void;
};

export function useInventorySelection<T extends Identified>({
  state, items, order = 'selection', retain, keepMissing, dismissalBlocked, escapeTarget, onDismissSelection,
}: SelectionOptions<T>) {
  const { selected, clearSelection, removeSelected } = state;
  const itemsById = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);
  const selectedItems = useMemo(() => {
    if (!selected.size) return [];
    if (order === 'inventory') return items.filter(item => selected.has(item.id));
    return [...selected].map(id => itemsById.get(id)).filter((item): item is T => item !== undefined);
  }, [items, itemsById, selected, order]);

  useEffect(() => {
    if (!selected.size || keepMissing) return;
    const invalid = [...selected].filter(id => !(retain ? retain(id) : itemsById.has(id)));
    if (invalid.length) removeSelected(invalid);
  }, [selected, retain, keepMissing, itemsById, removeSelected]);

  const dismissSelection = useCallback(() => {
    onDismissSelection?.();
    clearSelection();
  }, [onDismissSelection, clearSelection]);
  useEffect(() => {
    if (!selected.size || dismissalBlocked) return;
    const target: GlobalEventHandlers = escapeTarget === 'window' ? window : document;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      dismissSelection();
    };
    target.addEventListener('keydown', dismiss);
    return () => target.removeEventListener('keydown', dismiss);
  }, [selected.size, dismissalBlocked, escapeTarget, dismissSelection]);

  return { selectedItems, itemsById, dismissSelection };
}

type ProductSelectionOptions<T extends Identified> = Pick<SelectionOptions<T>, 'items' | 'order' | 'keepMissing' | 'dismissalBlocked'> & {
  scope: string | null;
  solana: { selected: Ids; toggleSelected: (id: string) => void };
  clearSolanaSelection?: () => void;
  toggle: (selected: Ids, item: T) => Ids;
};

export function useProductInventorySelection<T extends Identified>({
  scope, solana, clearSolanaSelection, toggle, ...options
}: ProductSelectionOptions<T>) {
  const state = useInventorySelectionState(scope);
  const { selectedItems, itemsById, dismissSelection } = useInventorySelection({
    ...options, state, escapeTarget: 'document',
  });
  const toggleSelected = (id: string, allowSolana = true) => {
    const item = itemsById.get(id);
    if (item) {
      clearSolanaSelection?.();
      state.updateSelection(current => toggle(current, item));
    } else if (allowSolana) {
      state.clearSelection();
      solana.toggleSelected(id);
    }
  };
  return {
    selected: selectedItems.length ? state.selected : solana.selected,
    selectedItems, toggleSelected, dismissSelection, removeSelected: state.removeSelected,
  };
}

type PreviewOptions = {
  selectedCount?: number;
  limit?: number;
  imageForItem?: (item: InventoryItem) => string | undefined;
  preferDistinctImages?: boolean;
};

export function selectionPreview(items: readonly InventoryItem[], {
  selectedCount = items.length, limit = 5, imageForItem = item => item.image, preferDistinctImages = false,
}: PreviewOptions = {}) {
  const selectedPreview: { item: InventoryItem; previewImage: string | undefined }[] = [];
  for (const item of items) {
    const previewImage = imageForItem(item);
    if (selectedPreview.length === limit) {
      if (!preferDistinctImages) break;
      if (!previewImage || selectedPreview.some(entry => entry.previewImage === previewImage)) continue;
      const duplicate = selectedPreview.findIndex(({ previewImage: image }, index) =>
        image && selectedPreview.some((other, i) => i !== index && other.previewImage === image));
      if (duplicate < 0) continue;
      selectedPreview.splice(duplicate, 1);
    }
    selectedPreview.push({ item, previewImage });
  }
  return { selectedCount, selectedPreview, selectedOverflow: Math.max(0, selectedCount - selectedPreview.length) };
}
