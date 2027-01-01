import { useEffect } from 'react';
import { ADDRESS_ENCRYPTION_PUBLIC_KEY } from '../config/addressEncryption';
import { useShopShipments } from './account/useShopShipments';
import { isUserRejectedError } from './commerce/transactionSupport';
import { useClaimActions } from './commerce/useClaimActions';
import { useClaimPresentation } from './commerce/useClaimPresentation';
import { useDeliveryActions } from './commerce/useDeliveryActions';
import { usePreparedTransactionRecovery } from './commerce/usePreparedTransactionRecovery';
import { useReceiptActions } from './commerce/useReceiptActions';
import { useReceiptView } from './commerce/useReceiptView';
import { useReceiptViewerControls } from './commerce/useReceiptViewerControls';
import { useShopPurchaseActions } from './purchase/useShopPurchaseActions';
import { useShopActionHandlers } from './useShopActionHandlers';
import type { ShopInventory } from './useShopInventory';
import type { ShopSession } from './useShopSession';

export function useShopCommerce(session: ShopSession, { inventory, selection, reveal }: ShopInventory) {
  const { access, account, action, auth, continuation, drop, modals, prepared, receiptState, transactions, runDeliveryRecovery } = session;
  const { captureClaimPresentation, beginDeliveryAction, signer } = session;
  const { queries, source, selectionState } = session.inventory;
  const { purchaseState, stripeRecovery, effectiveMintStats } = session.purchase;
  const { connectedWallet, owner, blockViewerModeAction } = access;
  const { isViewerMode, isSignedInWallet } = account;
  const { showToast, showSubmissionWarning } = session.feedback;
  const { getDropConnection, requireKnownDropConfig, getDropConfig } = drop;
  const { refetchInventory } = queries;
  const preserveDelivery = action.signingIn === 'ship';

  const purchase = useShopPurchaseActions({
    ...drop, ...purchaseState, connectedWallet, publicKey: access.publicKey,
    actionsBlocked: session.walletDisconnecting, walletBusy: session.walletBusy, authSubject: auth.authSubject,
    effectiveMintStats, refetchInventory, refreshInventoryAfterMint: queries.refreshInventoryAfterMint,
    addLocalMintedBoxes: (quantity, dropId, ids) => source.actions.addLocalMintedBoxes(quantity, dropId, ids, reveal.inventoryView),
    blockViewerModeAction, setVisible: session.setVisible, showToast, showSubmissionWarning, isUserRejectedError,
    rememberCheckoutStarted: stripeRecovery.rememberCheckoutStarted,
    sendAndConfirmMintViaConnection: transactions.sendAndConfirmMintViaConnection,
  });

  const submission = {
    ...access, modals, signer, showToast, getDropConnection, requireKnownDropConfig, refetchInventory,
    signAndSendPreparedViaConnection: transactions.signAndSendPreparedViaConnection,
  };
  const presentConfirmedNumericClaim = useClaimPresentation({
    connectedWalletRef: access.connectedWalletRef, ownerRef: access.ownerRef, requireKnownDropConfig,
    claimOpen: modals.claimOpen, captureClaimPresentation, closeClaimModal: modals.closeClaimModal,
    inventory: queries.inventory, refetchInventory,
    queueOverlayAction: reveal.queueOverlayAction, openReceiptImageViewerGroup: reveal.openReceiptImageViewerGroup,
  });
  const deliveryRecovery = {
    prepared, hideAssetsForWallet: source.actions.hideAssetsForWallet,
    refreshProfileState: auth.refreshProfileState,
  };
  const recovery = usePreparedTransactionRecovery({
    ...submission, ...deliveryRecovery, runDeliveryRecovery, presentConfirmedNumericClaim, isViewerMode, isSignedInWallet,
    captureClaimPresentation, suspended: session.commerceUiSuspended,
    hasAuthenticatedWalletSession: auth.hasAuthenticatedWalletSession, sessionSignal: auth.intentCancellationSignal,
  });
  const delivery = useDeliveryActions({
    ...submission, ...deliveryRecovery, recovery, beginDeliveryAction, awaitingSignIn: preserveDelivery, setVisible: session.setVisible,
    selected: selection.selected, deliverableItems: selection.deliverableItems, canShipSelected: selection.canShipSelected,
    replaceSelection: selectionState.replaceSelection, removeSelected: selectionState.removeSelected,
    addressEncryptionPublicKey: ADDRESS_ENCRYPTION_PUBLIC_KEY,
    boxLabelForDropId: drop.boxLabelForDropId, figureLabelForDropId: drop.figureLabelForDropId,
  });
  const claim = useClaimActions({
    ...submission, prepared, receiptState, recovery, captureClaimPresentation, presentConfirmedNumericClaim,
    inventory: queries.inventory, unhideAssetsForWallet: source.actions.unhideAssetsForWallet,
  });
  const receipts = useReceiptActions({
    ...submission, receiptState, captureStaffSession: auth.captureStaffSession, getDropConfig, setVisible: session.setVisible, showSubmissionWarning,
    selectedDropId: selection.selectedDropId, adminIrlRedeemSelection: selection.adminIrlRedeemSelection,
    deliverableItems: selection.deliverableItems, removeSelected: selectionState.removeSelected,
    getCurrentOverlay: reveal.getCurrentOverlay, closeRevealOverlay: reveal.closeRevealOverlay,
    markAssetsHidden: source.actions.markAssetsHidden,
  });
  const receiptView = useReceiptView({
    connectedWallet, owner, isSignedInWallet, isViewerMode, getDropConfig, inventory: queries.inventory,
    receiptOperations: receiptState.receiptOperations, revealOverlay: reveal.revealOverlay,
    receiptTransferTarget: modals.receiptTransferTarget,
  });

  const handlers = useShopActionHandlers({
    continuation, owner, routeDropId: drop.routeDrop?.dropId, blockViewerModeAction, showToast,
    selection, selectionState, inventory, queries, modals, purchase, delivery, claim, receipts, reveal,
  });
  const controlledReveal = {
    ...reveal,
    revealLoading: reveal.revealLoading || (action.signingIn === 'reveal' ? reveal.revealOverlay?.id || null : null),
    handleRevealOverlayClick: handlers.handleRevealOverlayClick,
    handlePonchoOverlayRequestReveal: handlers.handlePonchoOverlayRequestReveal,
  };
  const receiptControls = useReceiptViewerControls({
    receiptView, modals, signer, receiptActions: { ...receipts, handleAdminIrlRedeem: handlers.handleAdminIrlRedeem },
    walletActionBusy: action.walletActionBusy, revealOverlayClosing: reveal.revealOverlayClosing,
    isClosing: reveal.isClosing, showToast,
  });
  const shipments = useShopShipments({
    account, auth, stripeRecovery, source, view: inventory, signIn: session.signIn, connectedWallet,
    getDropContent: drop.getDropContent,
  });

  useEffect(() => {
    if (!preserveDelivery) modals.setDeliveryOpen(false);
    modals.closeReceiptTransferModal();
  }, [connectedWallet, owner]);
  useEffect(() => { modals.closeReceiptTransferModal(); }, [drop.normalizedCurrentPath]);

  return { purchase, handlers, controlledReveal, receiptControls, shipments };
}
