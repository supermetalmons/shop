import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { calculateDeliveryLamports, canDeliverItemKind } from '../../../shared/shipping.ts';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import type { DropRevealRenderer } from '../../config/dropsExtraContent';
import { canAdminIrlRedeemSelection } from '../../lib/adminIrlRedeem';
import { dropAssetCount } from '../../../shared/dropLabels.ts';
import { toggleInventorySelection } from '../../lib/inventorySelection';
import type { InventoryItem } from '../../types';
import { resolveItemViewer } from '../reveal/itemViewer';
import { boxDisplayImageForInventoryItem } from './media';
import { selectionPreview, useInventorySelection, useInventorySelectionState } from './useInventorySelection';
import { EMPTY_INVENTORY, MAX_SHIPMENT_ITEMS } from './stateSupport';

type SelectionScope = {
  connectedWallet: string | undefined;
  owner: string | undefined;
};

export function useShopInventorySelectionState({ connectedWallet, owner }: SelectionScope) {
  const state = useInventorySelectionState();
  const { clearSelection } = state;
  const previousScope = useRef({ connectedWallet, owner });

  useEffect(() => {
    const previous = previousScope.current;
    previousScope.current = { connectedWallet, owner };
    const connectingOwner = !previous.connectedWallet && Boolean(connectedWallet) &&
      connectedWallet === owner && previous.owner === owner;
    if (!connectingOwner && (previous.connectedWallet !== connectedWallet || previous.owner !== owner)) clearSelection();
  }, [connectedWallet, owner, clearSelection]);

  return state;
}

type InventorySelectionOptions = SelectionScope & {
  state: ReturnType<typeof useShopInventorySelectionState>;
  inventoryView: InventoryItem[];
  inventoryIndex: ReadonlyMap<string, InventoryItem>;
  pendingRevealIds: ReadonlySet<string>;
  pendingDeliveryItemIds: ReadonlySet<string>;
  isSignedInWallet: boolean;
  deliveryCountryCode: string;
  dismissalBlocked: boolean;
  onDismissSelection?: () => void;
  getDropConfig: (dropId?: string) => FrontendDeploymentConfig | undefined;
  canOpenBoxesForDropId: (dropId?: string) => boolean;
  revealRendererForDropId: (dropId: string) => DropRevealRenderer;
};

export function useShopInventorySelection({
  state,
  inventoryView,
  inventoryIndex,
  pendingRevealIds,
  pendingDeliveryItemIds,
  owner,
  connectedWallet,
  isSignedInWallet,
  deliveryCountryCode,
  dismissalBlocked,
  onDismissSelection,
  getDropConfig,
  canOpenBoxesForDropId,
  revealRendererForDropId,
}: InventorySelectionOptions) {
  const { selected, updateSelection } = state;
  const retain = useCallback((id: string) => {
    const item = inventoryIndex.get(id);
    return Boolean(item && item.kind !== 'certificate' && !pendingRevealIds.has(id));
  }, [inventoryIndex, pendingRevealIds]);
  const { selectedItems, dismissSelection } = useInventorySelection({
    state, items: selected.size ? inventoryView : EMPTY_INVENTORY, retain, dismissalBlocked, onDismissSelection, escapeTarget: 'window',
  });
  const toggleSelected = (id: string) => {
    if (pendingDeliveryItemIds.has(id)) return;
    updateSelection(previous => toggleInventorySelection({
      selected: previous, itemId: id, inventoryIndex, maxSelected: MAX_SHIPMENT_ITEMS,
    }));
  };

  const selectedCount = selected.size;

  const deliverableItems = useMemo(
    () => selectedItems.filter((item) => (
      !pendingRevealIds.has(item.id) &&
      !pendingDeliveryItemIds.has(item.id) &&
      canDeliverItemKind(getDropConfig(item.dropId)?.dropFamily, item.kind)
    )),
    [getDropConfig, pendingDeliveryItemIds, pendingRevealIds, selectedItems],
  );

  const selectedDropIds = useMemo(
    () => Array.from(new Set(deliverableItems.map((item) => item.dropId).filter(Boolean))),
    [deliverableItems],
  );

  const selectionHasSingleDrop = selectedDropIds.length === 1;

  const selectedDropId = selectionHasSingleDrop ? selectedDropIds[0] : '';

  const selectedDropConfig = useMemo(
    () => (selectedDropId ? getDropConfig(selectedDropId) : undefined),
    [getDropConfig, selectedDropId],
  );

  const adminIrlRedeemSelection = useMemo(
    () => ({
      selectedCount,
      selectedDropIds,
      selectedItems,
      deliverableItems,
      selectionOwner: owner,
      selectedDropFamily: selectedDropConfig?.dropFamily,
    }),
    [deliverableItems, owner, selectedCount, selectedDropConfig?.dropFamily, selectedDropIds, selectedItems],
  );

  const canShowAdminIrlRedeem = useMemo(
    () =>
      canAdminIrlRedeemSelection({
        wallet: connectedWallet,
        isSignedInWallet,
        ...adminIrlRedeemSelection,
      }),
    [adminIrlRedeemSelection, connectedWallet, isSignedInWallet],
  );

  const selectionSummary = useMemo(() => {
    const boxCount = deliverableItems.filter((item) => item.kind === 'box').length;
    const figureCount = deliverableItems.filter((item) => item.kind === 'dude').length;
    if (!selectionHasSingleDrop) return `${selectedCount} selected`;
    const parts: string[] = [];
    if (boxCount) parts.push(dropAssetCount(selectedDropConfig, 'box', boxCount));
    if (figureCount) parts.push(dropAssetCount(selectedDropConfig, 'figure', figureCount));
    return parts.length ? parts.join(', ') : `${selectedCount} selected`;
  }, [deliverableItems, selectedCount, selectedDropConfig, selectionHasSingleDrop]);

  const deliveryEstimateLamports = useMemo(
    () =>
      calculateDeliveryLamports(
        deliverableItems,
        deliveryCountryCode,
        selectedDropConfig?.itemsPerBox,
        selectedDropConfig?.dropFamily,
      ),
    [deliverableItems, deliveryCountryCode, selectedDropConfig?.dropFamily, selectedDropConfig?.itemsPerBox],
  );

  const deliveryCtaLabel = useMemo(() => {
    if (deliveryEstimateLamports <= 0) return 'Send';
    const sol = (deliveryEstimateLamports / LAMPORTS_PER_SOL).toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 9,
      useGrouping: false,
    });
    return `Send for ${sol} SOL`;
  }, [deliveryEstimateLamports]);

  const [compactPanel, setCompactPanel] = useState(false);

  const preview = useMemo(() => selectionPreview(selectedItems, {
    selectedCount, limit: compactPanel ? 3 : 5, preferDistinctImages: true,
    imageForItem: item => item.kind === 'box' ? boxDisplayImageForInventoryItem(item) : item.image,
  }), [selectedCount, selectedItems, compactPanel]);

  const canOpenSelected =
    selectedCount === 1 &&
    selectedItems[0]?.kind === 'box' &&
    !pendingDeliveryItemIds.has(selectedItems[0].id) &&
    canOpenBoxesForDropId(selectedItems[0]?.dropId);

  const selectedBox = canOpenSelected ? selectedItems[0] : null;

  const canShipSelected =
    selectedCount > 0 &&
    deliverableItems.length === selectedCount &&
    selectionHasSingleDrop;

  const selectedViewableItem = useMemo(() => {
    const item = selectedCount === 1 ? selectedItems[0] : null;
    return item && resolveItemViewer(item, revealRendererForDropId(item.dropId)) ? item : null;
  }, [selectedCount, selectedItems, revealRendererForDropId]);

  const canViewSelected = Boolean(selectedViewableItem);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const media = window.matchMedia('(max-width: 720px)');
    const sync = () => setCompactPanel(media.matches);
    sync();
    if (media.addEventListener) {
      media.addEventListener('change', sync);
      return () => media.removeEventListener('change', sync);
    }
    media.addListener(sync);
    return () => media.removeListener(sync);
  }, []);
  return {
    selected, selectedItems, ...preview, deliverableItems, selectedDropIds, selectedDropId, selectedDropConfig,
    adminIrlRedeemSelection, canShowAdminIrlRedeem, selectionSummary, deliveryCtaLabel,
    canOpenSelected, selectedBox, canShipSelected, selectedViewableItem, canViewSelected,
    toggleSelected, dismissSelection,
  };
}
export type ShopInventorySelection = ReturnType<typeof useShopInventorySelection>;
