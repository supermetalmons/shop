import { useLayoutEffect } from 'react';
import { shopModalState } from './interaction';
import { useShopInventorySelection } from './inventory/useShopInventorySelection';
import { useShopInventoryMaintenance } from './inventory/useShopInventorySource';
import { useShopInventoryView } from './inventory/useShopInventoryView';
import { useShopReveal } from './reveal/useShopReveal';
import { useShopRevealPreloading } from './reveal/useShopRevealPreloading';
import { useShopNotifications } from './ui/useShopNotifications';
import type { ShopSession } from './useShopSession';

export type ShopInventory = ReturnType<typeof useShopInventory>;

export function useShopInventory(session: ShopSession) {
  const { access, account, continuation, drop, modals, prepared, receiptState, signIn, transactions } = session;
  const { walletModalVisible, setVisible, commerceUiSuspended } = session;
  const { queries, source, selectionState, stripeCheckoutInventoryRefreshPending } = session.inventory;
  const { owner, isViewerMode, isSignedInWallet, localAccountWallet } = account;
  const { connectedWallet } = access;
  const reveal = useShopReveal({
    ...drop, ...source.actions, ...access,
    clearSelection: selectionState.clearSelection, localAccountWallet, isViewerMode, suspended: commerceUiSuspended,
    walletModalVisible, receiptTransferOpen: Boolean(modals.receiptTransferTarget),
    inventory: queries.inventory, pendingOpenBoxes: queries.pendingOpenBoxes, figureMetadataByKey: source.figureMetadataByKey,
    refetchInventory: queries.refetchInventory, refetchPendingOpenBoxes: queries.refetchPendingOpenBoxes,
    openWalletModal: () => setVisible(true), showToast: session.feedback.showToast,
    showSubmissionWarning: session.feedback.showSubmissionWarning,
    sendAndConfirmViaConnection: transactions.sendAndConfirmViaConnection,
    retryAfterBlockhashExpiry: transactions.retryAfterBlockhashExpiry,
  });
  const notifications = useShopNotifications(drop.normalizedCurrentPath, Boolean(drop.upcomingDropRoute), reveal.revealOverlayOpen);
  const layers = shopModalState({
    wallet: walletModalVisible, transfer: Boolean(modals.receiptTransferTarget),
    reveal: reveal.revealOverlayOpen, revealClosing: reveal.revealOverlayClosing,
    claim: modals.claimOpen, shipment: modals.deliveryOpen, notify: notifications.notifyOpen,
    suspended: session.suspended, ethereumModalOpen: session.ethereum.modalOpen,
    viewerMode: reveal.revealOverlay?.viewerMode,
  });
  const { setStripeDialogOpen } = session.feedback;
  const dialogOpen = layers.headerSuspended || reveal.revealOverlayOpen || session.ethereum.wallet.status === 'choosing';
  useLayoutEffect(() => setStripeDialogOpen(dialogOpen), [dialogOpen, setStripeDialogOpen]);

  useShopInventoryMaintenance(source, reveal);
  const inventory = useShopInventoryView({
    ...drop,
    source,
    inventoryView: reveal.inventoryView,
    pendingOpenBoxesView: reveal.pendingOpenBoxesView,
    receiptOperationHiddenAssets: receiptState.receiptOperationHiddenAssets,
    stripeCheckoutInventoryRefreshPending,
    stripeCheckoutProfileRecoveryPending: session.purchase.stripeRecovery.profileRecoveryPending,
    walletIdleReady: signIn.walletIdleReady,
    authReady: signIn.authReady,
    boxImageForDropId: reveal.boxImageForDropId,
  });
  const selection = useShopInventorySelection({
    state: selectionState,
    inventoryView: reveal.inventoryView,
    inventoryIndex: inventory.inventoryIndex,
    pendingRevealIds: inventory.pendingRevealIds,
    pendingDeliveryItemIds: prepared.pendingDeliveryItemIds,
    owner, connectedWallet, isSignedInWallet,
    deliveryCountryCode: modals.deliveryCountryCode,
    dismissalBlocked: Boolean(layers.activeLayer) || commerceUiSuspended,
    onDismissSelection: continuation.cancelSelectionAction,
    getDropConfig: drop.getDropConfig,
    canOpenBoxesForDropId: drop.canOpenBoxesForDropId,
    revealRendererForDropId: reveal.assets.revealRendererForDropId,
  });
  useShopRevealPreloading(reveal, inventory.shouldPreloadBoxFramesInitial, selection.selectedViewableItem);
  return { inventory, selection, reveal, layers, notifications };
}
