import { isDmxStripeDropId } from '../shared/ethereum/dmxStripe';
import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import { LazyRoute } from './components/LazyRoute';
import { NfcPage } from './components/NfcPage';
import { NotifySubscription } from './components/NotifySubscription';
import { ShopHeader } from './components/ShopHeader';
import { ADDRESS_ENCRYPTION_PUBLIC_KEY } from './config/addressEncryption';
import { EthereumWalletPicker } from './ethereum/EthereumWalletPicker';
import { useSolanaAuth } from './hooks/useSolanaAuth';
import { useMiNoteEthereumWallet } from './hooks/useMiNoteEthereumWallet';
import { useStripeCheckoutInventoryRecovery } from './hooks/useStripeCheckoutInventoryRecovery';
import { useStripeCheckoutRecovery } from './hooks/useStripeCheckoutRecovery';
import {
  isModalLayerSuspended,
  resolveActiveModalLayer,
  shouldToastAppearAboveModal,
} from './lib/modalLayers';
import { navigate } from './navigation';
import type { ResolvedAppRoute } from './routes';
import { ADMIN_VIEWER_READ_ONLY_MESSAGE } from './shop/account/display';
import { useDeliveryRecovery } from './shop/account/useDeliveryRecovery';
import { useShopAccount, useShopAccountEffects } from './shop/account/useShopAccount';
import { useShopShipments } from './shop/account/useShopShipments';
import { useShopSignIn } from './shop/account/useShopSignIn';
import { useShopActionContinuation } from './shop/account/useShopActionContinuation';
import { useShopActionHandlers } from './shop/useShopActionHandlers';
import { isUserRejectedError } from './shop/commerce/transactionSupport';
import { useClaimActions } from './shop/commerce/useClaimActions';
import { useClaimPresentation } from './shop/commerce/useClaimPresentation';
import { useCommerceModals } from './shop/commerce/useCommerceModals';
import { useDeliveryActions } from './shop/commerce/useDeliveryActions';
import { usePreparedTransactionRecovery } from './shop/commerce/usePreparedTransactionRecovery';
import { usePreparedTransactionState } from './shop/commerce/usePreparedTransactionState';
import { useReceiptActions } from './shop/commerce/useReceiptActions';
import { useReceiptOperationState } from './shop/commerce/useReceiptOperationState';
import { useReceiptView } from './shop/commerce/useReceiptView';
import { useReceiptViewerControls } from './shop/commerce/useReceiptViewerControls';
import { useWalletTransactions } from './shop/commerce/useWalletTransactions';
import { useShopInventoryQueries } from './shop/inventory/useShopInventoryQueries';
import { useShopInventorySelection, useShopInventorySelectionState } from './shop/inventory/useShopInventorySelection';
import { useShopInventoryMaintenance, useShopInventorySource } from './shop/inventory/useShopInventorySource';
import { useShopInventoryView } from './shop/inventory/useShopInventoryView';
import { useShopPurchaseActions } from './shop/purchase/useShopPurchaseActions';
import { useShopPreorderRecovery } from './shop/purchase/useShopPreorderRecovery';
import { useEffectiveMintStats, useShopPurchaseState } from './shop/purchase/useShopPurchaseState';
import { ShopRevealLayer } from './shop/reveal/ShopRevealLayer';
import { useShopReveal } from './shop/reveal/useShopReveal';
import { useShopRevealPreloading } from './shop/reveal/useShopRevealPreloading';
import { ShopCommerceModals } from './shop/ui/ShopCommerceModals';
import { ShopHeaderActions } from './shop/ui/ShopHeaderActions';
import { useHeaderWallet } from './shop/account/useHeaderWallet';
import { ShopInventorySection } from './shop/ui/ShopInventorySection';
import { ShopPurchaseSection } from './shop/ui/ShopPurchaseSection';
import { ShopReceiptsSection } from './shop/ui/ShopReceiptsSection';
import { ShopSelectionBar } from './shop/ui/ShopSelectionBar';
import { ShopShipmentsEmptyState } from './shop/ui/ShopShipmentsEmptyState';
import { ShopShipmentsSection } from './shop/ui/ShopShipmentsSection';
import { ShopStatus } from './shop/ui/ShopStatus';
import { useShopFeedback } from './shop/ui/useShopFeedback';
import { useShopNotifications } from './shop/ui/useShopNotifications';
import { useShopDrop } from './shop/useShopDrop';
import { dmxSaleChainForRoute, loadDmxSaleRoute, loadEthereum111kPage } from './shop/productPages';

const Ethereum111kPage = lazy(loadEthereum111kPage);
const DmxSaleRoute = lazy(loadDmxSaleRoute);

type AppProps = {
  route: ResolvedAppRoute;
  suspended?: boolean;
};

function App({ route, suspended = false }: AppProps) {
  const wallet = useWallet();
  const { visible: walletModalVisible, setVisible } = useWalletModal();
  const { publicKey } = wallet;
  const connectedWallet = wallet.connected ? publicKey?.toBase58() : undefined;
  const connectedWalletRef = useRef<string | null>(connectedWallet || null);
  const walletBusy = wallet.connecting || wallet.disconnecting;
  const [walletDisconnecting, setWalletDisconnecting] = useState(false);
  const [ethereumModalOpen, setEthereumModalOpen] = useState(false);
  const [ethereumWalletBusy, setEthereumWalletBusy] = useState(false);
  const statusUiSuspended = suspended || walletModalVisible;
  const auth = useSolanaAuth();
  const drop = useShopDrop(route);
  const notificationDropFamily = drop.upcomingDropRoute?.dropFamily ?? drop.routeDrop?.dropFamily;
  const isNfcPage = route.kind === 'nfc';
  const commerceUiSuspended = suspended || isNfcPage;
  const isEthereum111kPage = route.ethereumDropId === '111k_devnet';
  const dmxChain = dmxSaleChainForRoute(route);
  const isDmxSalePage = dmxChain !== null;
  const ethereumWallet = useMiNoteEthereumWallet((!isNfcPage || route.nfcLink?.kind === 'tarot') && !suspended);
  const ethereumRoute = useRef(drop.normalizedCurrentPath);
  useEffect(() => {
    if (ethereumRoute.current === drop.normalizedCurrentPath) return;
    ethereumRoute.current = drop.normalizedCurrentPath;
    ethereumWallet.cancel({ interactiveOnly: true });
  }, [drop.normalizedCurrentPath, ethereumWallet.cancel]);
  const feedback = useShopFeedback(statusUiSuspended);
  const { showToast, showSuccessHud } = feedback;
  const purchaseState = useShopPurchaseState(drop);
  const stripeRecovery = useStripeCheckoutRecovery({
    auth,
    connectedWallet,
    dropId: drop.routeDrop?.dropId,
    mintStats: purchaseState.mintStats,
    shouldFetchMintStats: purchaseState.shouldFetchMintStats,
    refetchStats: purchaseState.refetchStats,
    onCompleted: showSuccessHud,
  });
  const account = useShopAccount({ auth, connectedWallet, stripeCheckoutDataOwner: stripeRecovery.dataOwner,
    routeCluster: route.drop?.solanaCluster });
  useEffect(() => {
    if (isNfcPage) account.setSettingsOpen(false);
  }, [isNfcPage, account.setSettingsOpen]);
  const { owner, localAccountWallet, isViewerMode, isSignedInWallet } = account;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const queries = useShopInventoryQueries(owner, account.includeDevnetInventory, isViewerMode);
  const stripeCheckoutInventoryRefreshPending = useStripeCheckoutInventoryRecovery({
    recoveredProfile: stripeRecovery.recoveredProfile,
    owner,
    inventoryDataUpdatedAt: queries.inventoryDataUpdatedAt,
    inventoryFetched: queries.inventoryFetched,
    inventoryFetching: queries.inventoryFetching,
  });
  const effectiveMintStats = useEffectiveMintStats({
    routeDrop: drop.routeDrop,
    mintStats: purchaseState.mintStats,
    stripeCheckoutOptimisticMintProgress: stripeRecovery.optimisticMintProgress,
  });
  const inventorySource = useShopInventorySource({
    ...queries, owner, connectedWallet, localAccountWallet, isViewerMode,
    requireKnownDropConfig: drop.requireKnownDropConfig,
  });
  const selectionState = useShopInventorySelectionState({ connectedWallet, owner });
  const prepared = usePreparedTransactionState(connectedWallet, connectedWalletRef);
  const receiptState = useReceiptOperationState(connectedWallet);
  const modals = useCommerceModals({
    wallet, connectedWallet, connectedWalletRef,
    rebaseReceiptOperations: receiptState.rebaseReceiptOperations,
    claimDeepLinkCode: route.claimDeepLinkCode, navigate,
  });
  useShopAccountEffects(account);
  const blockViewerModeAction = () => {
    if (!isViewerMode) return false;
    showToast(ADMIN_VIEWER_READ_ONLY_MESSAGE);
    return true;
  };
  const signIn = useShopSignIn({
    auth, connectedWallet, publicKey, wallet, walletModalVisible, setVisible,
    showToast, isUserRejectedError,
  });
  const continuation = useShopActionContinuation({
    connectedWallet,
    blocked: walletDisconnecting,
    cancellationSignal: auth.intentCancellationSignal,
    scopeKey: `${drop.normalizedCurrentPath}:${commerceUiSuspended}`,
    ensureSignedIn: signIn.ensureSignedIn,
    ensureWalletConnected: signIn.ensureWalletConnected,
    showToast,
  });
  const pendingAction = continuation.pendingAction;
  const walletActionBusy = Boolean(pendingAction) || walletDisconnecting;
  const awaitingActionSignIn = pendingAction?.phase === 'authenticating';
  const preserveDelivery = awaitingActionSignIn && pendingAction.key === 'ship';
  useShopPreorderRecovery({
    connectedWallet,
    authenticatedWallet: account.authenticatedWallet,
    isSignedInWallet,
    isViewerMode,
    statusUiSuspended,
    refreshInventoryAfterMint: queries.refreshInventoryAfterMint,
    showToast,
  });
  const transactions = useWalletTransactions(wallet, showToast);
  const runDeliveryRecovery = useDeliveryRecovery({
    auth,
    authenticatedWallet: account.authenticatedWallet,
    hasAuthenticatedAccount: account.hasAuthenticatedAccount,
    isViewerMode,
    currentOwnerDeliveryRecoveryNextCheckAt: account.currentOwnerDeliveryRecoveryNextCheckAt,
    refetchInventory: queries.refetchInventory,
  });
  const reveal = useShopReveal({
    ...drop, ...inventorySource.actions,
    clearSelection: selectionState.clearSelection,
    connectedWallet, publicKey, owner, localAccountWallet, isViewerMode, suspended: commerceUiSuspended,
    walletModalVisible, receiptTransferOpen: Boolean(modals.receiptTransferTarget),
    inventory: queries.inventory, pendingOpenBoxes: queries.pendingOpenBoxes,
    figureMetadataByKey: inventorySource.figureMetadataByKey,
    refetchInventory: queries.refetchInventory,
    refetchPendingOpenBoxes: queries.refetchPendingOpenBoxes,
    ensureSignedIn: continuation.ensureActionSignedIn,
    openWalletModal: () => setVisible(true),
    showToast, blockViewerModeAction,
    sendAndConfirmViaConnection: transactions.sendAndConfirmViaConnection,
    retryAfterBlockhashExpiry: transactions.retryAfterBlockhashExpiry,
  });
  const notifications = useShopNotifications(drop.normalizedCurrentPath, Boolean(drop.upcomingDropRoute), reveal.revealOverlayOpen);
  const activeModalLayer = resolveActiveModalLayer({
    wallet: walletModalVisible,
    transfer: Boolean(modals.receiptTransferTarget),
    reveal: reveal.revealOverlayOpen && !reveal.revealOverlayClosing,
    claim: modals.claimOpen,
    shipment: modals.deliveryOpen,
    notify: notifications.notifyOpen,
  });
  useShopInventoryMaintenance(inventorySource, reveal);
  const inventory = useShopInventoryView({
    ...drop,
    source: inventorySource,
    inventoryView: reveal.inventoryView,
    pendingOpenBoxesView: reveal.pendingOpenBoxesView,
    receiptOperationHiddenAssets: receiptState.receiptOperationHiddenAssets,
    stripeCheckoutInventoryRefreshPending,
    stripeCheckoutProfileRecoveryPending: stripeRecovery.profileRecoveryPending,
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
    dismissalBlocked: Boolean(activeModalLayer) || commerceUiSuspended,
    onDismissSelection: continuation.cancel,
    getDropConfig: drop.getDropConfig,
    canOpenBoxesForDropId: drop.canOpenBoxesForDropId,
    usesClearCard3dRevealForDropId: reveal.usesClearCard3dRevealForDropId,
    usesInteractiveCardPackRevealForDropId: reveal.usesInteractiveCardPackRevealForDropId,
  });
  useShopRevealPreloading(reveal, inventory.shouldPreloadBoxFramesInitial, selection.selectedViewableItem);
  const purchaseActions = useShopPurchaseActions({
    ...drop, ...purchaseState,
    actionsBlocked: walletDisconnecting,
    connectedWallet, publicKey, walletBusy, authSubject: auth.authSubject,
    effectiveMintStats,
    refetchInventory: queries.refetchInventory,
    refreshInventoryAfterMint: queries.refreshInventoryAfterMint,
    addLocalMintedBoxes: (quantity, dropId, assetIds) => inventorySource.actions.addLocalMintedBoxes(quantity, dropId, assetIds, reveal.inventoryView),
    blockViewerModeAction,
    setVisible, showToast, isUserRejectedError,
    rememberCheckoutStarted: stripeRecovery.rememberCheckoutStarted,
    sendAndConfirmMintViaConnection: transactions.sendAndConfirmMintViaConnection,
  });
  const presentConfirmedNumericClaim = useClaimPresentation({
    requireKnownDropConfig: drop.requireKnownDropConfig,
    connectedWalletRef, ownerRef,
    claimOpen: modals.claimOpen,
    claimModalGenerationRef: modals.claimModalGenerationRef,
    closeClaimModal: modals.closeClaimModal,
    inventory: queries.inventory,
    refetchInventory: queries.refetchInventory,
    queueOverlayAction: reveal.queueOverlayAction,
    openReceiptImageViewerGroup: reveal.openReceiptImageViewerGroup,
  });
  const recovery = usePreparedTransactionRecovery({
    prepared, connectedWallet, connectedWalletRef, ownerRef,
    claimModalGenerationRef: modals.claimModalGenerationRef,
    isViewerMode, suspended: commerceUiSuspended, isSignedInWallet,
    getDropConnection: drop.getDropConnection,
    requireKnownDropConfig: drop.requireKnownDropConfig,
    hasAuthenticatedWalletSession: auth.hasAuthenticatedWalletSession,
    hideAssetsForWallet: inventorySource.actions.hideAssetsForWallet,
    runDeliveryRecovery,
    refetchInventory: queries.refetchInventory,
    refreshProfileState: auth.refreshProfileState,
    showToast, presentConfirmedNumericClaim,
  });
  const deliveryActions = useDeliveryActions({
    prepared, modals, recovery, connectedWallet, publicKey,
    connectedWalletRef, ownerRef,
    ensureSignedIn: continuation.ensureActionSignedIn,
    blockViewerModeAction,
    selected: selection.selected,
    replaceSelection: selectionState.replaceSelection,
    removeSelected: selectionState.removeSelected,
    deliverableItems: selection.deliverableItems,
    canShipSelected: selection.canShipSelected,
    awaitingSignIn: preserveDelivery,
    setVisible, showToast,
    addressEncryptionPublicKey: ADDRESS_ENCRYPTION_PUBLIC_KEY,
    boxLabelForDropId: drop.boxLabelForDropId,
    figureLabelForDropId: drop.figureLabelForDropId,
    getDropConnection: drop.getDropConnection,
    requireKnownDropConfig: drop.requireKnownDropConfig,
    signAndSendPreparedViaConnection: transactions.signAndSendPreparedViaConnection,
    hideAssetsForWallet: inventorySource.actions.hideAssetsForWallet,
    refetchInventory: queries.refetchInventory,
    refreshProfileState: auth.refreshProfileState,
    runDeliveryRecovery,
  });
  const claimActions = useClaimActions({
    prepared, modals, receiptState, recovery, presentConfirmedNumericClaim,
    connectedWallet, publicKey, connectedWalletRef, owner, ownerRef,
    ensureSignedIn: continuation.ensureActionSignedIn,
    blockViewerModeAction,
    inventory: queries.inventory,
    refetchInventory: queries.refetchInventory,
    unhideAssetsForWallet: inventorySource.actions.unhideAssetsForWallet,
    showToast,
    requireKnownDropConfig: drop.requireKnownDropConfig,
    getDropConnection: drop.getDropConnection,
    signAndSendPreparedViaConnection: transactions.signAndSendPreparedViaConnection,
  });
  const receiptActions = useReceiptActions({
    wallet, modals, receiptState, connectedWallet, publicKey, connectedWalletRef, owner,
    ensureSignedIn: continuation.ensureActionSignedIn,
    blockViewerModeAction, isSignedInWallet,
    getDropConfig: drop.getDropConfig,
    requireKnownDropConfig: drop.requireKnownDropConfig,
    getDropConnection: drop.getDropConnection,
    selectedDropId: selection.selectedDropId,
    adminIrlRedeemSelection: selection.adminIrlRedeemSelection,
    deliverableItems: selection.deliverableItems,
    clearSelection: selectionState.clearSelection,
    getCurrentOverlay: reveal.getCurrentOverlay,
    closeRevealOverlay: reveal.closeRevealOverlay,
    setVisible, showToast,
    markAssetsHidden: inventorySource.actions.markAssetsHidden,
    refetchInventory: queries.refetchInventory,
    signAndSendPreparedViaConnection: transactions.signAndSendPreparedViaConnection,
  });
  const receiptView = useReceiptView({
    connectedWallet, owner, isSignedInWallet, isViewerMode,
    getDropConfig: drop.getDropConfig,
    inventory: queries.inventory,
    receiptOperations: receiptState.receiptOperations,
    revealOverlay: reveal.revealOverlay,
    receiptTransferTarget: modals.receiptTransferTarget,
  });
  const actionHandlers = useShopActionHandlers({
    continuation, owner, routeDropId: drop.routeDrop?.dropId,
    blockViewerModeAction, showToast, selection, selectionState,
    inventory, queries, modals,
    purchase: purchaseActions, delivery: deliveryActions, claim: claimActions,
    receipts: receiptActions, reveal,
  });
  const controlledReveal = {
    ...reveal,
    revealLoading: reveal.revealLoading || (pendingAction?.key === 'reveal' && awaitingActionSignIn ? reveal.revealOverlay?.id || null : null),
    handleRevealOverlayClick: actionHandlers.handleRevealOverlayClick,
    handlePonchoOverlayRequestReveal: actionHandlers.handlePonchoOverlayRequestReveal,
  };
  const receiptControls = useReceiptViewerControls({
    receiptView, modals, receiptActions: { ...receiptActions, handleAdminIrlRedeem: actionHandlers.handleAdminIrlRedeem },
    walletActionBusy,
    revealOverlayClosing: reveal.revealOverlayClosing,
    isClosing: reveal.isClosing,
    showToast,
  });
  const shipments = useShopShipments({
    account, auth, stripeRecovery,
    source: inventorySource, view: inventory, signIn, connectedWallet,
    getDropContent: drop.getDropContent,
  });
  const revealOverlaySuspended = isModalLayerSuspended({ activeLayer: activeModalLayer, layer: 'reveal', open: reveal.revealOverlayOpen });
  const toastAboveModal = shouldToastAppearAboveModal({
    activeLayer: activeModalLayer,
    receiptTransferOpen: Boolean(modals.receiptTransferTarget),
    receiptViewerOpen: reveal.presentation.revealOverlayUsesReceiptImage,
  });
  useEffect(() => {
    if (!preserveDelivery) modals.setDeliveryOpen(false);
    modals.closeReceiptTransferModal();
  }, [connectedWallet, owner]);
  useEffect(() => { modals.closeReceiptTransferModal(); }, [drop.normalizedCurrentPath]);
  const viewedProfileErrorMessage = account.viewedProfileError instanceof Error ? account.viewedProfileError.message : '';
  const anonymousStripeHistoryErrorMessage = stripeRecovery.anonymousHistory.error instanceof Error ? stripeRecovery.anonymousHistory.error.message : '';
  const activeError = auth.error && !awaitingActionSignIn && !isUserRejectedError(auth.error)
    ? auth.error
    : account.canReadOwnProfile && auth.profileError
      ? auth.profileError
      : viewedProfileErrorMessage || (stripeRecovery.anonymousHistory.visible ? anonymousStripeHistoryErrorMessage : '');
  const walletControl = useHeaderWallet({
    auth,
    wallet,
    signIn: actionHandlers.handleHeaderSignIn,
    joinPendingSignIn: signIn.joinPendingSignIn,
    signInPending: awaitingActionSignIn,
    ethereumWallet,
    ethereumMutationPending: ethereumWalletBusy,
    mutationPending: pendingAction?.phase === 'running' || purchaseActions.stripePaymentLoading,
    onDisconnectingChange: setWalletDisconnecting,
    suspended: suspended || ethereumModalOpen ||
      Boolean(modals.receiptTransferTarget) || (reveal.revealOverlayOpen && !reveal.revealOverlayClosing) ||
      modals.claimOpen || modals.deliveryOpen || notifications.notifyOpen,
    walletModalVisible,
    scopeKey: drop.normalizedCurrentPath,
    onBeforeOpen: () => account.setSettingsOpen(false),
    onBeforeDisconnect: () => {
      continuation.cancel();
      setVisible(false);
      account.setSettingsOpen(false);
      account.setAdminViewedOwner(null);
    },
    showToast,
  });
  const onEthereumModalOpenChange = useCallback((open: boolean) => {
    if (open) walletControl.close();
    setEthereumModalOpen(open);
  }, [walletControl.close]);
  const dropsPanelFrameActive = !drop.routeDrop && !drop.upcomingDropRoute && drop.normalizedCurrentPath === '/';
  const primaryFrameClassName = [
    'drop-page-frame',
    drop.routeDrop || drop.upcomingDropRoute || drop.normalizedCurrentPath === '/' ? 'drop-page-frame--active' : '',
    dropsPanelFrameActive ? 'drop-page-frame--drops-panel' : '',
  ].filter(Boolean).join(' ');
  const shopHeader = (
    <ShopHeader
      onNavigateHome={drop.restoreHomeOnNextNavigation}
      scrollHomeToTop={dropsPanelFrameActive}
      renderRight={({ interactive, xLink }) => isNfcPage ? xLink : <ShopHeaderActions
        {...account}
        interactive={interactive}
        xLink={xLink}
        walletControl={walletControl}
        adminMenuDevnetDrops={drop.adminMenuDevnetDrops}
      />}
    />
  );

  const shopInventoryProps = {
    ...inventory,
    selected: selection.selected,
    toggleSelected: (id: string) => { if (!walletActionBusy) selection.toggleSelected(id); },
    canOpenBoxesForDropId: drop.canOpenBoxesForDropId,
    onReveal: (id: string, rect: DOMRect) => {
      const item = inventory.inventoryIndex.get(id);
      if (item) void actionHandlers.openPendingReveal(item, rect);
    },
    revealLoading: reveal.revealLoading,
    revealDisabled: walletActionBusy || Boolean(reveal.revealLoading || reveal.startOpenLoading || reveal.revealOverlay),
  };

  const shipmentContent = (!isDmxSalePage || shipments.shipmentHistory.hasMore ||
    shipments.deliveryOrders.some(order => !isDmxStripeDropId(order.dropId))) && <ShopShipmentsSection embedded={isDmxSalePage}
    {...shipments}
    deliveryOrders={isDmxSalePage ? shipments.deliveryOrders.filter(order => !isDmxStripeDropId(order.dropId)) : shipments.deliveryOrders}
    {...reveal}
    figureMetadataByKey={inventorySource.figureMetadataByKey}
    getDropContent={drop.getDropContent}
    dropById={drop.dropById}
    shipmentsEmptyContent={<ShopShipmentsEmptyState
      {...shipments.emptyState}
      handleSignInForShipments={actionHandlers.handleShipmentsSignIn}
      pendingShipmentsSignIn={walletActionBusy}
    />}
  />;

  const routeRecoveryBlocked = walletActionBusy || walletBusy || ethereumWalletBusy ||
    purchaseActions.stripePaymentLoading || purchaseActions.stripeRedirecting || modals.claimSubmitting;

  return (
    <div className="page">
      {!isDmxSalePage && !isEthereum111kPage && !isNfcPage ? (
        <EthereumWalletPicker wallet={ethereumWallet} onClose={ethereumWallet.cancel}
          suspended={suspended || Boolean(activeModalLayer)} />
      ) : null}
      {!isNfcPage && <ShopStatus feedback={feedback} suspended={statusUiSuspended} toastAboveModal={toastAboveModal} />}
      {!isNfcPage && (
        <NotifySubscription
          open={notifications.notifyOpen}
          onOpenChange={notifications.handleNotifyOpenChange}
          onSubscribed={showSuccessHud}
          dropFamily={notificationDropFamily === 'default' ? undefined : notificationDropFamily}
          suspended={isModalLayerSuspended({ activeLayer: activeModalLayer, appSuspended: suspended, layer: 'notify', open: notifications.notifyOpen })}
        />
      )}
      {isDmxSalePage ? (
        <LazyRoute key={dmxChain} fallback={shopHeader} recoveryBlocked={routeRecoveryBlocked}>
          <DmxSaleRoute chainId={dmxChain} header={shopHeader} wallet={ethereumWallet} inventory={shopInventoryProps}
            suspended={Boolean(activeModalLayer) || suspended} blocked={walletActionBusy} showToast={showToast}
            onViewCard={reveal.viewItem} openImageViewer={reveal.openImageViewer}
            clearSolanaSelection={selectionState.clearSelection} onModalOpenChange={onEthereumModalOpenChange}
            additionalShipments={shipmentContent} onWalletBusyChange={setEthereumWalletBusy} />
        </LazyRoute>
      ) : isEthereum111kPage ? (
        <LazyRoute fallback={shopHeader} recoveryBlocked={routeRecoveryBlocked}>
          <Ethereum111kPage
            header={shopHeader}
            onModalOpenChange={onEthereumModalOpenChange}
            headerWalletConnecting={walletControl.ownsEthereumConnection}
            onWalletBusyChange={setEthereumWalletBusy}
            wallet={ethereumWallet}
            solanaInventoryItems={inventory.inventoryItems}
            solanaSelected={selection.selected}
            onSolanaToggle={selection.toggleSelected}
            clearSolanaSelection={selectionState.clearSelection}
            pendingRevealIds={inventory.pendingRevealIds}
            onSolanaReveal={(id, rect) => {
              const item = inventory.inventoryIndex.get(id);
              if (item) void actionHandlers.openPendingReveal(item, rect);
            }}
            onSolanaView={reveal.viewItem}
            canOpenSolanaBoxes={drop.canOpenBoxesForDropId}
            solanaRevealLoading={reveal.revealLoading}
            solanaInventoryReady={inventory.inventoryInitialResponseReady}
            externalBusy={walletActionBusy}
            suspended={Boolean(activeModalLayer) || suspended}
            showToast={statusUiSuspended ? undefined : showToast}
          />
        </LazyRoute>
      ) : (
        <div className={primaryFrameClassName}>
          {!isNfcPage && shopHeader}
          {isNfcPage ? (
            <NfcPage key={route.nfcLink!.key} link={route.nfcLink!} header={shopHeader} wallet={ethereumWallet}
              suspended={suspended} headerWalletOpen={walletControl.open} onModalOpenChange={onEthereumModalOpenChange} />
          ) : (
            <ShopPurchaseSection
              {...drop}
              {...purchaseState}
              {...purchaseActions}
              actionsBlocked={walletDisconnecting}
              handleMint={actionHandlers.handleMint}
              handleDiscountMint={actionHandlers.handleDiscountMint}
              walletActionBusy={walletActionBusy}
              revealActionBusy={pendingAction?.key === 'open-box' || pendingAction?.key === 'pending-reveal' || pendingAction?.key === 'reveal'}
              minting={purchaseActions.minting || pendingAction?.key === 'mint'}
              discountMinting={purchaseActions.discountMinting || pendingAction?.key === 'discount'}
              effectiveMintStats={effectiveMintStats}
              connectedWallet={connectedWallet}
              publicKey={publicKey}
              walletBusy={walletBusy}
              showToast={showToast}
              handleOpenNotify={notifications.handleOpenNotify}
            />
          )}
        </div>
      )}
      {!isNfcPage && !isEthereum111kPage && !isDmxSalePage && <ShopInventorySection {...shopInventoryProps} />}
      {!isNfcPage && (
        <ShopCommerceModals
          modals={modals}
          selection={selection}
          activeModalLayer={activeModalLayer}
          suspended={suspended}
          connectedWallet={connectedWallet}
          publicKey={publicKey}
          routeDrop={drop.routeDrop}
          viewedProfile={account.viewedProfile}
          pendingDeliveryItemIds={prepared.pendingDeliveryItemIds}
          revealOverlay={reveal.revealOverlay}
          walletActionBusy={walletActionBusy}
          adminSignInPending={pendingAction?.key === 'admin-redeem' && awaitingActionSignIn}
          claimSignInPending={pendingAction?.key === 'claim' && awaitingActionSignIn}
          handleReceiptTransfer={actionHandlers.handleReceiptTransfer}
          handleAdminIrlRedeem={actionHandlers.handleAdminIrlRedeem}
          handleShip={actionHandlers.handleShip}
          handleClaim={actionHandlers.handleClaim}
        />
      )}
      <ShopRevealLayer reveal={controlledReveal} suspended={revealOverlaySuspended} receiptControls={receiptControls} />
      {!isNfcPage && activeError ? <div className="error">{activeError}</div> : null}
      {!isNfcPage && (
        <>
          {!isDmxSalePage && shipmentContent}
          {(!isDmxSalePage || inventory.receiptItems.length > 0) && <ShopReceiptsSection
            onEnterCode={() => { if (!blockViewerModeAction()) modals.openClaim(); }}
            receiptsContentVisible={shipments.receiptsContentVisible}
            receiptItems={inventory.receiptItems}
            selected={selection.selected}
            toggleSelected={(id) => { if (!walletActionBusy) selection.toggleSelected(id); }}
            openReceiptImageViewer={reveal.openReceiptImageViewer}
          />}
          <ShopSelectionBar
            {...selection}
            clearSelection={() => { continuation.cancel(); selectionState.clearSelection(); }}
            handleViewSelectedItem={() => { if (selection.selectedViewableItem) reveal.viewItem(selection.selectedViewableItem); }}
            handleOpenSelectedBox={() => { if (selection.selectedBox) void actionHandlers.openSelectedBox(selection.selectedBox); }}
            handleOpenShip={actionHandlers.handleOpenShip}
            walletActionBusy={walletActionBusy}
            shippingSignInPending={pendingAction?.key === 'open-ship' && awaitingActionSignIn}
            startOpenLoading={reveal.startOpenLoading || (pendingAction?.key === 'open-box' ? selection.selectedBox?.id || null : null)}
            openActionLabelForDropId={drop.openActionLabelForDropId}
            openActionProgressForDropId={drop.openActionProgressForDropId}
          />
        </>
      )}
    </div>
  );
}

export default App;
