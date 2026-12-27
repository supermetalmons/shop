import { isDmxStripeDropId } from '../shared/ethereum/dmxStripe';
import { createPortal } from 'react-dom';
import type { ShopRouteProps } from './shop/ui/ShopLayout';
import { NotifySubscription } from './components/NotifySubscription';
import { ShopHeaderXLink } from './components/ShopHeader';
import { EthereumWalletPicker } from './ethereum/EthereumWalletPicker';
import { ShopRevealLayer } from './shop/reveal/ShopRevealLayer';
import { ShopCommerceModals } from './shop/ui/ShopCommerceModals';
import { ShopHeaderActions } from './shop/ui/ShopHeaderActions';
import { ShopProductPage } from './shop/ui/ShopProductPage';
import { ShopPurchaseSection } from './shop/ui/ShopPurchaseSection';
import { ShopReceiptsSection } from './shop/ui/ShopReceiptsSection';
import { ShopSelectionBar } from './shop/ui/ShopSelectionBar';
import { ShopShipmentsEmptyState } from './shop/ui/ShopShipmentsEmptyState';
import { ShopShipmentsSection } from './shop/ui/ShopShipmentsSection';
import { ShopStatus } from './shop/ui/ShopStatus';
import { useShopCommerce } from './shop/useShopCommerce';
import { useShopHeader } from './shop/useShopHeader';
import { useShopInventory } from './shop/useShopInventory';
import { useShopSession } from './shop/useShopSession';

type AppProps = ShopRouteProps & { suspended?: boolean };

export default function App({ route, suspended = false, headerActionsHost }: AppProps) {
  const session = useShopSession(route, suspended);
  const items = useShopInventory(session);
  const commerce = useShopCommerce(session, items);
  const { walletControl, productWallet } = useShopHeader(session, items.layers.headerSuspended, commerce);
  const { purchase, handlers, controlledReveal, receiptControls, shipments } = commerce;
  const { inventory, selection, reveal, layers, notifications } = items;
  const { account, access, action, drop, ethereum, feedback, modals, statusUiSuspended, activeError } = session;
  const { connectedWallet, publicKey, blockViewerModeAction } = access;
  const { walletActionBusy } = action;
  const { selectionState, source } = session.inventory;
  const { showToast } = feedback;
  const isNfcPage = route.kind === 'nfc';
  const isDmxSalePage = route.ethereum?.page === 'dmx';
  const xLink = <ShopHeaderXLink interactive />;

  const productInventory = {
    inventoryItems: inventory.inventoryItems,
    inventoryInitialResponseReady: inventory.inventoryInitialResponseReady,
    inventoryEmptyStateVisibility: inventory.inventoryEmptyStateVisibility,
    pendingRevealIds: inventory.pendingRevealIds,
    selected: selection.selected,
    toggleSelected: (id: string) => { if (!walletActionBusy) selection.toggleSelected(id); },
    canOpenBoxesForDropId: drop.canOpenBoxesForDropId,
    onReveal: (id: string, rect: DOMRect) => {
      const item = inventory.inventoryIndex.get(id);
      if (item) void handlers.openPendingReveal(item, rect);
    },
    revealLoading: reveal.revealLoading,
    revealDisabled: walletActionBusy || Boolean(reveal.revealLoading || reveal.startOpenLoading || reveal.revealOverlay),
  };
  const deliveryOrders = isDmxSalePage
    ? shipments.deliveryOrders.filter(order => !isDmxStripeDropId(order.dropId))
    : shipments.deliveryOrders;
  const shipmentContent = (!isDmxSalePage || shipments.shipmentHistory.hasMore || deliveryOrders.length > 0) && (
    <ShopShipmentsSection embedded={isDmxSalePage} {...shipments} deliveryOrders={deliveryOrders}
      openItemViewer={reveal.openItemViewer} openImageViewer={reveal.openImageViewer}
      figureMetadataByKey={source.figureMetadataByKey} getDropContent={drop.getDropContent} dropById={drop.dropById}
      shipmentsEmptyContent={<ShopShipmentsEmptyState {...shipments.emptyState}
        handleSignInForShipments={handlers.handleShipmentsSignIn} pendingShipmentsSignIn={walletActionBusy} />}
    />
  );

  return <>
    {!isNfcPage && !route.ethereum && (
      <EthereumWalletPicker wallet={ethereum.wallet} onClose={ethereum.wallet.cancel} suspended={layers.productSuspended} />
    )}
    {!isNfcPage && <ShopStatus feedback={feedback} suspended={statusUiSuspended} toastAboveModal={layers.toastAboveModal} />}
    {!isNfcPage && (
      <NotifySubscription
        open={notifications.notifyOpen}
        onOpenChange={notifications.handleNotifyOpenChange}
        onSubscribed={feedback.showSuccessHud}
        dropFamily={route.dropFamily === 'default' ? undefined : route.dropFamily}
        suspended={layers.notifySuspended}
      />
    )}
    {headerActionsHost && createPortal(isNfcPage ? xLink : (
      <ShopHeaderActions {...account} interactive xLink={xLink} walletControl={walletControl}
        adminMenuDevnetDrops={drop.adminMenuDevnetDrops} />
    ), headerActionsHost)}
    <ShopProductPage
      {...productWallet} route={route} inventory={productInventory} reveal={reveal} walletModalVisible={session.walletModalVisible}
      suspended={isNfcPage ? suspended : layers.productSuspended} statusUiSuspended={statusUiSuspended}
      blocked={walletActionBusy} showToast={showToast} purchaseNotices={feedback.dmxPurchaseNotices}
      additionalShipments={shipmentContent}
      clearSolanaSelection={selectionState.clearSelection}
    >
      <ShopPurchaseSection
        {...drop} {...session.purchase.purchaseState} {...purchase}
        actionsBlocked={action.mintBlocked} walletActionBusy={walletActionBusy} revealActionBusy={action.revealActionBusy}
        handleMint={handlers.handleMint} handleDiscountMint={handlers.handleDiscountMint}
        discountMinting={purchase.discountMinting || action.key === 'discount'}
        effectiveMintStats={session.purchase.effectiveMintStats}
        connectedWallet={connectedWallet} publicKey={publicKey} walletBusy={session.walletBusy}
        showToast={showToast} handleOpenNotify={notifications.handleOpenNotify}
      />
    </ShopProductPage>
    {!isNfcPage && (
      <ShopCommerceModals
        modals={modals} selection={selection} activeModalLayer={layers.activeLayer} suspended={suspended}
        connectedWallet={connectedWallet} publicKey={publicKey} routeDrop={drop.routeDrop}
        viewedProfile={account.viewedProfile} pendingDeliveryItemIds={session.prepared.pendingDeliveryItemIds}
        revealOverlay={reveal.revealOverlay} walletActionBusy={walletActionBusy}
        adminSignInPending={action.signingIn === 'admin-redeem'} claimSignInPending={action.signingIn === 'claim'}
        handleReceiptTransfer={handlers.handleReceiptTransfer} handleAdminIrlRedeem={handlers.handleAdminIrlRedeem}
        handleShip={handlers.handleShip} handleClaim={handlers.handleClaim}
      />
    )}
    <ShopRevealLayer reveal={controlledReveal} suspended={layers.revealSuspended} receiptControls={receiptControls} />
    {!isNfcPage && activeError ? <div className="error">{activeError}</div> : null}
    {!isNfcPage && <>
      {!isDmxSalePage && shipmentContent}
      {(!isDmxSalePage || inventory.receiptItems.length > 0) && (
        <ShopReceiptsSection
          onEnterCode={() => { if (!blockViewerModeAction()) modals.openClaim(); }}
          receiptsContentVisible={shipments.receiptsContentVisible}
          receiptItems={inventory.receiptItems} selected={selection.selected}
          toggleSelected={productInventory.toggleSelected} openReceiptImageViewer={reveal.openReceiptImageViewer}
        />
      )}
      <ShopSelectionBar
        {...selection}
        clearSelection={selection.dismissSelection}
        handleViewSelectedItem={() => { if (selection.selectedViewableItem) reveal.viewItem(selection.selectedViewableItem); }}
        handleOpenSelectedBox={() => { if (selection.selectedBox) void handlers.openSelectedBox(selection.selectedBox); }}
        handleOpenShip={handlers.handleOpenShip}
        walletActionBusy={walletActionBusy}
        shippingSignInPending={action.signingIn === 'open-ship'}
        startOpenLoading={reveal.startOpenLoading || (action.key === 'open-box' ? selection.selectedBox?.id || null : null)}
        openActionLabelForDropId={drop.openActionLabelForDropId}
        openActionProgressForDropId={drop.openActionProgressForDropId}
      />
    </>}
  </>;
}
