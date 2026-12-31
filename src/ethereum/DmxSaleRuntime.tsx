import { memo, useEffect, useLayoutEffect, useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ethereumAssetId } from '../../shared/ethereum/protocol';
import { dmxProduct } from '../../shared/ethereum/dmxProducts';
import { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { InventoryItem } from '../types';
import { EthereumWalletPicker } from './EthereumWalletPicker';
import { dmxReceiptsKey, type DmxPurchase } from './dmxSale';
import { useDmxPurchaseInventory } from './useDmxPurchaseInventory';
import { useDmxPurchase } from './useDmxPurchase';
import { useDmxSaleConfig } from './useDmxSaleConfig';
import { DmxRecoveryForm } from './DmxRecoveryForm';
import { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { DmxStripeShipments } from './DmxStripeShipments';
import { renderDmxVendingReveal } from './DmxVendingMachine';
import type { DmxVendingReveal } from './DmxVendingPreview';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';
import { DMX_REDEMPTION_MAX_ITEMS } from '../../shared/ethereum/dmxRedemption';
import { Modal } from '../components/Modal';
import { ShipmentForm } from '../components/ShopForms';
import { selectionPreview, useProductInventorySelection } from '../shop/inventory/useInventorySelection';
import { ShopSelectionBar } from '../shop/ui/ShopSelectionBar';
import { useDmxRedemption } from './useDmxRedemption';
import { DmxRedemptionShipments } from './DmxRedemptionShipments';
import { dmxSaleControls, dmxSaleOffer, type DmxSaleRuntimeProps } from './dmxSalePresentation';

export default memo(function DmxSaleRuntime({ chainId, config: suppliedConfig, configError: suppliedConfigError, wallet, inventory, suspended, blocked: walletBlocked, showToast,
  purchaseNotices, onViewCard, openImageViewer, clearSolanaSelection, onModalOpenChange, additionalShipments,
  selectedQuantity, session, purchase, onPresentation }: DmxSaleRuntimeProps) {
  const queried = useDmxSaleConfig(suppliedConfigError !== undefined ? null : chainId);
  const config = suppliedConfigError !== undefined ? suppliedConfig : queried.config;
  const configError = suppliedConfigError ?? queried.configError;
  const client = useQueryClient();
  const showCheckoutError = purchaseNotices?.showCheckoutError ?? showToast;
  const showPurchaseError = purchaseNotices?.showPurchaseError ?? showToast;
  const stripe = useDmxStripeCheckout(chainId, config, showPurchaseError);
  const hasStripeShipments = stripe.deliveries.length > 0 || stripe.orders.some(order => order.provisionalCardIds?.length);
  const showStripeRecovery = !stripe.reveal && !stripe.loading && Boolean(stripe.missingOrder || stripe.error && !stripe.history.error);
  const hasStripeContent = hasStripeShipments || stripe.history.hasMore || Boolean(stripe.history.error) || showStripeRecovery;
  const redemption = useDmxRedemption(config, wallet, showToast);
  const walletBusy = walletBlocked || redemption.busy || redemption.open;
  const [mintReveal, setMintReveal] = useState<(DmxVendingReveal & { scope: string }) | null>(null);
  const mintHash = mintReveal?.key;
  const mintScope = mintReveal?.scope;
  const updateMint = useCallback((scope: string, key: string, purchase: DmxPurchase | undefined, failed: boolean) => {
    const error = failed ? 'This mint did not deliver any cards.'
      : !purchase || purchase.settled && !purchase.cardIds.length ? 'Card delivery could not be verified. Check your wallet.' : undefined;
    setMintReveal(current => current?.key === key && current.scope === scope
      ? { ...current, cardIds: purchase?.cardIds ?? [], error } : current);
  }, []);
  const vending = Boolean(mintReveal || stripe.reveal);
  const setVendingOpen = purchaseNotices?.setVendingOpen;
  useLayoutEffect(() => {
    if (!setVendingOpen || !vending) return;
    setVendingOpen(true);
    return () => setVendingOpen(false);
  }, [vending, setVendingOpen]);
  const purchases = useDmxPurchaseInventory(chainId, config, wallet, mintHash, {
    purchaseNotices, suspended: suspended || wallet.status === 'choosing', vending, updateMint,
  });
  const { scope, owner, owned } = purchases;
  useEffect(() => {
    if (!mintHash) return;
    if (mintScope !== scope) setMintReveal(null);
    else void client.invalidateQueries({queryKey: dmxReceiptsKey(scope)});
  }, [client, scope, mintHash, mintScope]);
  const reveal = mintReveal?.scope === scope ? mintReveal : stripe.reveal;
  const revealError = reveal?.error;
  const closeReveal = useCallback(() => {
    if (mintHash && mintScope === scope) return setMintReveal(null);
    stripe.dismissReveal();
    if (revealError) showCheckoutError(revealError);
  }, [mintHash, mintScope, scope, stripe.dismissReveal, revealError, showCheckoutError]);
  const offer = dmxSaleOffer(chainId, config, configError, selectedQuantity);
  const { offers, recoveryNeeded, recovery, recoverySuspended, closeRecovery, verifyRecovery } = useDmxPurchase({
    session, purchase, offer, configError, wallet, blocked: walletBusy, suspended, stripe, inventory: purchases,
    showToast, showPurchaseError, onMint: setMintReveal,
  });
  const recovering = Boolean(recovery);
  const walletMutationPending = purchase.phase !== 'idle' || stripe.busy || stripe.resolvingReturn || redemption.busy;
  const redemptionBlocked = walletBlocked || suspended || walletMutationPending;
  const cards = useMemo<InventoryItem[]>(() => config ? (owned.data ?? []).filter(tokenId => !redemption.hiddenIds.has(String(tokenId))).map(tokenId => ({
    id: ethereumAssetId(config.chainId, config.collectionAddress, String(tokenId)), dropId: dmxProduct(config.chainId).dropId, kind: 'dude',
    name: `Card #${tokenId}`, image: dmxFulfillmentCardImage(tokenId)!, dudeId: tokenId,
  })) : [], [config, owned.data, redemption.hiddenIds]);
  const { selected, selectedItems: selectedCards, toggleSelected, dismissSelection: clearSelection, removeSelected } =
    useProductInventorySelection({
      scope: redemption.scope, items: cards, order: 'inventory', solana: inventory, clearSolanaSelection,
      dismissalBlocked: suspended || redemption.open || recovering,
      toggle: (current, card) => {
        const ids = new Set(current);
        if (ids.has(card.id)) ids.delete(card.id);
        else if (ids.size < DMX_REDEMPTION_MAX_ITEMS) ids.add(card.id);
        return ids;
      },
    });
  useLayoutEffect(() => { onModalOpenChange?.(redemption.open || recovering); }, [onModalOpenChange, redemption.open, recovering]);
  useLayoutEffect(() => () => { onModalOpenChange?.(false); }, [onModalOpenChange]);
  const select = (id: string) => {
    if (redemptionBlocked || redemption.open || redemption.pendingIds.has(id)) return;
    toggleSelected(id);
  };
  const controls = dmxSaleControls(offer, wallet, {
    owner, busy: redemptionBlocked || redemption.open, revealing: Boolean(reveal), recoveryNeeded,
    reviewRequired: !!offers.confirmPreviousMint, unitAmountCents: stripe.unitAmountCents,
  });
  const openShipmentImage: DmxSaleRuntimeProps['openImageViewer'] = openImageViewer && ((...args) => {
    if (redemptionBlocked || redemption.open || reveal || wallet.status === 'choosing') return false;
    return openImageViewer(...args);
  });
  useLayoutEffect(() => {
    onPresentation({
      config, configError, controls, selection: offers.selection, confirmPreviousMint: offers.confirmPreviousMint,
      recovering, stripeBusy: stripe.busy, stopStripeRedirect: stripe.stopWaiting,
      walletMutationPending, vending: { reveal, onClose: closeReveal, renderReveal: renderDmxVendingReveal },
    });
  });
  useLayoutEffect(() => () => onPresentation(null), [onPresentation]);

  return <>
    <ShopInventorySection {...inventory} inventoryItems={[...cards, ...inventory.inventoryItems]}
      selected={selected} toggleSelected={select}
      displayOnlyIds={redemption.error ? new Set(cards.map(card => card.id)) : redemption.pendingIds}
      inventoryEmptyStateVisibility={scope && owned.isPending ? 'hidden' : inventory.inventoryEmptyStateVisibility} />
    {hasStripeContent || redemption.scope || additionalShipments ? <section className="app-section shipments-section" aria-label="Shipments">
      <div className="app-section__head"><div className="app-section__title">Shipments</div></div>
      <DmxStripeShipments checkout={stripe} showRecovery={showStripeRecovery} chainId={chainId} openImageViewer={openShipmentImage} />
      <DmxRedemptionShipments redemption={redemption} showEmptyState={!additionalShipments && !hasStripeContent}
        openImageViewer={openShipmentImage} />
      {additionalShipments}
    </section> : null}
    <ShopSelectionBar {...selectionPreview(selectedCards)} clearSelection={clearSelection}
      view={selectedCards.length === 1 && onViewCard ? {
        disabled: redemptionBlocked || redemption.open,
        onClick: () => { if (!redemptionBlocked && !redemption.open && onViewCard(selectedCards[0])) clearSelection(); },
      } : undefined}
      ship={selectedCards.length && !selectedCards.some(card => redemption.pendingIds.has(card.id)) ? {
        disabled: redemptionBlocked, signingIn: redemption.busy && !redemption.open,
        onClick: () => { if (!redemptionBlocked) void redemption.openShipment(); },
      } : undefined} />
    <Modal open={recovering} title="Check previous mint" className="dmx-recovery" suspended={recoverySuspended}
      onClose={closeRecovery}>
      {recovery && config && owner && <DmxRecoveryForm request={recovery.request} chainId={chainId} buyer={owner} provider={recovery.provider} suspended={recoverySuspended}
        verify={verifyRecovery} />}
    </Modal>
    <Modal open={redemption.open} title="Shipment" onClose={redemption.close} closeOnEscape={!redemption.busy}
      suspended={suspended || wallet.status === 'choosing'}>
      <div className="modal-form delivery-modal">
        <div className="delivery-modal__summary"><div><div className="card__title">
          {selectedCards.length} {selectedCards.length === 1 ? 'card' : 'cards'}
        </div></div></div>
        <div className="muted small">Cards: {selectedCards.map(card => `#${card.dudeId}`).join(', ')}</div>
        <div className="muted small">Sending permanently burns these card NFTs and gives you a receipt NFT for each card.</div>
        <ShipmentForm mode="modal" defaultEmail={redemption.defaultEmail} shippingNote="Free shipping" submitLabel="Send"
          submitDisabled={redemptionBlocked || selectedCards.length === 0} shipmentPending={redemption.busy}
          onSubmit={async address => {
            const submittedIds = new Set(selectedCards.map(card => card.id));
            if (await redemption.submit(selectedCards.map(card => String(card.dudeId)), address)) {
              removeSelected(submittedIds);
            }
          }} />
      </div>
    </Modal>
    <EthereumWalletPicker wallet={wallet} onClose={() => { session.cancel(); wallet.cancel(); }} suspended={suspended} />
  </>;
});
