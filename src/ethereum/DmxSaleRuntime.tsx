import { memo, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ethereumAssetId } from '../../shared/ethereum/protocol';
import { type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { InventoryItem } from '../types';
import { EthereumWalletPicker } from './EthereumWalletPicker';
import { dmxControllerScope, dmxInventoryKey, dmxPurchaseKey, dmxPurchases, dmxReceiptsKey, dmxSaleConfigKey, readDmxPurchase } from './dmxSale';
import { useDmxPurchaseInventory } from './useDmxPurchaseInventory';
import { dmxSaleConfigQuery, useDmxSaleConfig } from './useDmxSaleConfig';
import { subscribeEthereumStorage } from './state';
import { ethereumWalletActionChanged, useEthereumWalletAction } from './useEthereumWalletAction';
import { hasDmxIntent, subscribeDmxIntent, submitDmxPurchase } from './dmxSubmission';
import { ethereumWalletError } from './wallet';
import { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { DmxStripeShipments } from './DmxStripeShipments';
import { renderDmxVendingReveal } from './DmxVendingMachine';
import type { DmxVendingReveal } from './DmxVendingPreview';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';
import { DMX_REDEMPTION_MAX_ITEMS } from '../../shared/ethereum/dmxRedemption';
import { Modal } from '../components/Modal';
import { DeliveryForm } from '../components/DeliveryForm';
import { ShopSelectionBar } from '../shop/ui/ShopSelectionBar';
import { useDmxRedemption } from './useDmxRedemption';
import { DmxRedemptionShipments } from './DmxRedemptionShipments';
import { dmxSaleOffer, type DmxSaleIntent, type DmxSaleRuntimeProps } from './dmxSalePresentation';
import { currentDmxGuestSubject } from '../lib/dmxGuestSession';

const saleChanged = 'This sale changed. Please try again.';
const saleLoadError = 'Couldn’t load this card sale.';

type MintQuote = { chainId: DmxSaleChainId; config?: DmxSaleConfig; quantity: number; priceWei: string };

function mintQuoteError(quote: MintQuote, sale: DmxSaleConfig, recoverOnly = false): string | null {
  if (sale.chainId !== quote.chainId || !quote.config || dmxControllerScope(sale) !== dmxControllerScope(quote.config)) return saleChanged;
  if (recoverOnly) return null;
  if (!sale.saleOpen || sale.remaining === 0 || (sale.chainId === 1 && sale.storefrontVisible !== true)) return 'Minting is unavailable.';
  if (sale.priceWei !== quote.priceWei) return 'The mint price changed. Review the updated price and choose Mint again.';
  if (sale.remaining < quote.quantity) return 'That quantity is no longer available.';
  return null;
}

export default memo(function DmxSaleRuntime({ chainId, config: suppliedConfig, configError: suppliedConfigError, wallet, inventory, suspended, blocked: walletBlocked, showToast,
  onViewCard, openImageViewer, clearSolanaSelection, onModalOpenChange, additionalShipments,
  selectedQuantity, pendingIntent, onIntentHandled, onPresentation }: DmxSaleRuntimeProps) {
  const queried = useDmxSaleConfig(suppliedConfigError !== undefined ? null : chainId);
  const config = suppliedConfigError !== undefined ? suppliedConfig : queried.config;
  const configError = suppliedConfigError ?? queried.configError;
  const client = useQueryClient();
  const stripe = useDmxStripeCheckout(chainId, config, showToast);
  const hasStripeShipments = stripe.deliveries.length > 0 || stripe.orders.some(order => order.provisionalCardIds?.length);
  const showStripeRecovery = !stripe.reveal && !stripe.loading && Boolean(stripe.missingOrder || stripe.error && !stripe.history.error);
  const hasStripeContent = hasStripeShipments || stripe.history.hasMore || Boolean(stripe.history.error) || showStripeRecovery;
  const redemption = useDmxRedemption(config, wallet, showToast);
  const blocked = walletBlocked || stripe.resolvingReturn || redemption.busy || redemption.open;
  const configKey = dmxSaleConfigKey(chainId);
  const [mintReveal, setMintReveal] = useState<(DmxVendingReveal & { scope: string }) | null>(null);
  const mintOpener = useRef<HTMLElement | null>(null);
  const mintHash = mintReveal?.key;
  const { scope, owner, owned } = useDmxPurchaseInventory(chainId, config, wallet, mintHash);
  const mintScope = mintReveal?.scope;
  useEffect(() => {
    if (!mintHash) return;
    if (!scope || scope !== mintScope) {
      setMintReveal(null);
      return;
    }
    const refresh = () => {
      const purchase = readDmxPurchase(scope, mintHash);
      const error = purchase?.failed ? 'This mint did not deliver any cards.'
        : !purchase || purchase.settled && !purchase.cardIds.length ? 'Card delivery could not be verified. Check your wallet.' : undefined;
      setMintReveal(current => current?.key === mintHash && current.scope === scope
        ? { ...current, cardIds: purchase?.cardIds ?? [], error } : current);
    };
    const unsubscribe = subscribeEthereumStorage(`${scope}:purchase:${mintHash}`, refresh);
    refresh();
    return unsubscribe;
  }, [scope, mintScope, mintHash]);
  const reveal = mintReveal?.scope === scope ? mintReveal : stripe.reveal;
  const revealError = reveal?.error;
  const closeReveal = useCallback(() => {
    if (mintHash && mintScope === scope) setMintReveal(null);
    else stripe.dismissReveal();
    if (revealError) showToast(revealError);
  }, [mintHash, mintScope, scope, stripe.dismissReveal, revealError, showToast]);
  const current = useRef({ wallet, scope, config, showToast });
  useLayoutEffect(() => {
    current.current = { wallet, scope, config, showToast };
    return () => { current.current.scope = null; };
  }, [wallet, scope, config, showToast]);

  const failures = useRef<{scope: string; watched: Map<string, string>; notified: Set<string>} | null>(null);
  useLayoutEffect(() => {
    if (!scope) { failures.current = null; return; }
    const tracker = failures.current?.scope === scope ? failures.current : {scope, watched: new Map<string, string>(), notified: new Set<string>()};
    failures.current = tracker;
    const prefix = `${scope}:purchase:`;
    const observe = (key: string) => {
      const row = readDmxPurchase(scope, key);
      if (!row) { tracker.watched.delete(key); return; }
      const identity = row.manualPaymentFor ?? row.requestId ?? '';
      if (!row.failed && !row.settled) tracker.watched.set(key, identity);
      if (row.failed && tracker.watched.get(key) === identity && !tracker.notified.has(key) &&
        !suspended && document.visibilityState === 'visible' && document.hasFocus()) {
        tracker.notified.add(key);
        showToast('The purchase did not deliver any cards.');
      }
    };
    const refresh = () => {
      const keys = new Set([...tracker.watched.keys(), ...dmxPurchases(scope).map(dmxPurchaseKey)]);
      keys.forEach(observe);
    };
    const unsubscribe = subscribeEthereumStorage('', key => key ? observe(key.slice(prefix.length)) : refresh(), [prefix]);
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [scope, showToast, suspended]);

  const { testnet, openingQuote, quantity, unitPriceWei, storefrontVisible, saleAvailable } =
    dmxSaleOffer(chainId, config, configError, selectedQuantity);
  const recoveryNeeded = useSyncExternalStore(useCallback(listener => subscribeDmxIntent(scope, listener), [scope]),
    () => hasDmxIntent(scope), () => false);
  const [recovering, setRecovering] = useState(false);
  async function submit(quote: MintQuote, recoverOnly = false) {
    const {config: sale, quantity} = quote;
    const {scope: walletScope, wallet: submittingWallet} = current.current;
    if (!walletScope || !sale) return false;
    if (recoverOnly) setRecovering(true);
    try {
      const checkQuote = () => {
        const latest = client.getQueryData<DmxSaleConfig | null>(configKey);
        if (current.current.wallet.provider !== submittingWallet.provider || current.current.wallet.address !== submittingWallet.address) {
          throw new Error('Your Ethereum wallet changed. Try again.');
        }
        if (current.current.scope !== walletScope || !latest) throw new Error(saleChanged);
        const error = mintQuoteError(quote, latest, recoverOnly);
        if (error) throw new Error(error);
      };
      if (!recoverOnly) {
        checkQuote();
        await client.fetchQuery({...dmxSaleConfigQuery(chainId), retry: false});
        checkQuote();
      }
      const sent = await submitDmxPurchase({ scope: walletScope, recoverOnly, config: sale, quantity, wallet: () => current.current.wallet,
        check: checkQuote,
        onSubmitted: hash => {
          if (current.current.scope === walletScope) {
            setMintReveal({ key: hash, scope: walletScope, quantity, cardIds: [], opener: mintOpener.current });
          }
        },
        recover: walletHash => window.prompt('Enter the purchase hash (HASH#N for buyer group N in a batch, starting at 1), EARLIER, FAILED <hash>, or CANCELLED <cancellation hash> [original purchase hash]. Use NOT SENT only if your wallet never submitted this request.', walletHash),
        confirmFailed: hash => window.confirm(`Transaction ${hash} finalized without a matching card delivery. Confirm only if your wallet shows it for this purchase. This closes the recovery request without sending a payment.`),
        confirmCancellation: (hash, original) => window.confirm(original
          ? `Cancellation ${hash} used the same nonce as purchase ${original}. Confirm your wallet shows that purchase for this request. This closes recovery without sending a payment.`
          : `Cancellation ${hash} is final, but its link to this purchase could not be verified. If it canceled another transaction, buying again could charge you twice. Close recovery only if you verified this cancellation in your wallet.`),
        recoverEarlier: prior => window.prompt(`Earlier ${prior.quantity ? prior.quantity + '-card ' : ''}order, originally submitted as ${prior.hash}. ` +
          (prior.selection ? `Selected payment: ${prior.selection}. Enter a corrected hash (HASH#N for buyer group N), or REMOVE to discard this selection.` : 'Enter its confirmed payment hash (HASH#N for buyer group N) from your wallet.') +
          ' The current request stays protected.'),
      });
      if (sent === 'earlier-recorded' || sent === 'earlier-removed') {
        void client.invalidateQueries({ queryKey: dmxInventoryKey(walletScope) });
      }
      if (current.current.scope === walletScope && sent !== true) {
        const message = sent === 'earlier-recorded' ? 'Earlier payment saved. After finality, use Check previous mint for the current order.'
          : sent === 'earlier-removed' ? 'Earlier selection removed. The current request is still protected.'
          : sent === 'cancellation-acknowledged' ? 'Wallet cancellation acknowledged. No new payment was sent.'
          : sent === 'failure-acknowledged' ? 'Failed wallet request acknowledged. No new payment was sent.'
          : sent ? 'Mint submitted.' : 'Tracking your previous mint.';
        current.current.showToast(message);
      }
      return sent === true;
    } catch (error) {
      if (current.current.scope === walletScope) current.current.showToast(ethereumWalletError(error));
      return false;
    } finally {
      if (recoverOnly) setRecovering(false);
      void client.invalidateQueries({ queryKey: dmxReceiptsKey(walletScope) });
    }
  }
  const requestedQuote = useRef<MintQuote | null>(null);
  const options = {
    wallet, blocked, suspended, config: config && { chainId: config.chainId, contractAddress: config.controllerAddress, enabled: config.saleOpen },
    sale: config, openingQuote, unitPriceWei, quantity, submit, recoveryNeeded, configError,
  };
  const action = useEthereumWalletAction<typeof options, MintQuote>(options, {
    capture: options => requestedQuote.current ? { data: requestedQuote.current } : options.openingQuote || options.sale?.controllerAddress && options.sale.saleOpen && options.sale.remaining > 0 ?
      { data: { chainId, config: options.sale, quantity: options.quantity, priceWei: options.unitPriceWei } } : { error: 'Minting is unavailable.' },
    isCurrent: quote => quote.chainId === chainId,
    validate: (attempt, options) => {
      if (ethereumWalletActionChanged(attempt, options.wallet)) return 'Your Ethereum wallet changed. Try again.';
      if (!options.sale) return options.configError && (chainId === 1 || client.getQueryState(configKey)?.status === 'error') ? saleLoadError : null;
      if (options.recoveryNeeded) return 'Choose Check previous mint to review your wallet request.';
      attempt.data.config ??= options.sale;
      return mintQuoteError(attempt.data, options.sale);
    },
    ready: () => true,
    submit: (quote, options) => options.submit(quote),
    connectionError: 'Couldn’t connect your Ethereum wallet.',
  });
  const walletMutationPending = action.pending || stripe.busy || stripe.resolvingReturn || recovering || redemption.busy;
  const error = action.error || wallet.error || (configError && !config ? saleLoadError : null)
    || (owned.isError && !owned.data ? 'Couldn’t load your cards.' : null);
  useEffect(() => { if (error) showToast(error); }, [error, showToast]);
  const cards = useMemo<InventoryItem[]>(() => config ? (owned.data ?? []).filter(tokenId => !redemption.hiddenIds.has(String(tokenId))).map(tokenId => ({
    id: ethereumAssetId(config.chainId, config.collectionAddress, String(tokenId)), dropId: config.chainId === 1 ? 'divination_machina_x' : 'divination_machina_x_testnet', kind: 'dude',
    name: `Card #${tokenId}`, image: dmxFulfillmentCardImage(tokenId)!, dudeId: tokenId,
  })) : [], [config, owned.data, redemption.hiddenIds]);
  const [selection, setSelection] = useState<{ scope: string | null; ids: Set<string> }>({ scope: null, ids: new Set() });
  const selected = selection.scope === redemption.scope ? selection.ids : new Set<string>();
  const selectedCards = cards.filter(card => selected.has(card.id));
  const clearSelection = useCallback(() => setSelection(previous => previous.scope === redemption.scope
    ? { ...previous, ids: new Set() } : previous), [redemption.scope]);
  const redemptionBlocked = walletBlocked || suspended || action.pending || stripe.busy || stripe.resolvingReturn || recovering || redemption.busy;
  useEffect(() => {
    setSelection(previous => {
      if (previous.scope !== redemption.scope) return { scope: redemption.scope, ids: new Set() };
      const valid = new Set([...previous.ids].filter(id => cards.some(card => card.id === id)));
      return valid.size === previous.ids.size ? previous : { ...previous, ids: valid };
    });
  }, [cards, redemption.scope]);
  useLayoutEffect(() => { onModalOpenChange?.(redemption.open); }, [onModalOpenChange, redemption.open]);
  useLayoutEffect(() => () => { onModalOpenChange?.(false); }, [onModalOpenChange]);
  const select = (id: string) => {
    if (redemptionBlocked || redemption.open || redemption.pendingIds.has(id)) return;
    if (!cards.some(card => card.id === id)) { clearSelection(); inventory.toggleSelected(id); return; }
    clearSolanaSelection?.();
    setSelection(previous => {
      const ids = new Set(previous.scope === redemption.scope ? previous.ids : []);
      if (ids.has(id)) ids.delete(id);
      else if (ids.size < DMX_REDEMPTION_MAX_ITEMS) ids.add(id);
      return { scope: redemption.scope, ids };
    });
  };
  useEffect(() => {
    if (!selected.size || suspended || redemption.open) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); clearSelection();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [selected.size, suspended, redemption.open, clearSelection]);
  const disabled = blocked || suspended || !saleAvailable || action.pending || stripe.busy;
  const connectForInventory = Boolean(storefrontVisible && !owner && config?.controllerAddress && (!config.saleOpen || config.remaining === 0));
  const actionBusy = blocked || suspended || action.pending || stripe.busy || recovering;
  const actionDisabled = actionBusy || (recoveryNeeded ? false : connectForInventory ? !wallet.ready || wallet.status !== 'disconnected' : !saleAvailable);
  const checkoutDisabled = disabled || recovering || !openingQuote && !config?.stripeCheckout?.enabled;
  const showPurchaseAttention = !reveal && wallet.status !== 'choosing' &&
    ((saleAvailable && !recoveryNeeded && !actionDisabled) || !checkoutDisabled);
  const openShipmentImage: DmxSaleRuntimeProps['openImageViewer'] = openImageViewer && ((...args) => {
    if (redemptionBlocked || redemption.open || reveal || wallet.status === 'choosing') return false;
    return openImageViewer(...args);
  });
  const start = (intent: DmxSaleIntent) => {
    if (actionBusy) return;
    if (intent.kind === 'checkout') {
      if (intent.authSubject && intent.authSubject !== currentDmxGuestSubject()) {
        showToast('Your checkout session changed. Choose Checkout again.');
        return;
      }
      void stripe.start(intent.quantity, { config: intent.config, unitAmountCents: intent.unitAmountCents });
      return;
    }
    if (intent.wallet.address && (wallet.address !== intent.wallet.address || wallet.provider !== intent.wallet.provider)) {
      showToast('Your Ethereum wallet changed. Try again.');
      return;
    }
    if (intent.mintAction === 'connect') {
      if (connectForInventory) wallet.connect();
    } else if (intent.mintAction === 'recover') {
      if (recoveryNeeded && config) void submit({ chainId, config, quantity: intent.quantity, priceWei: intent.priceWei }, true);
    } else {
      mintOpener.current = intent.opener;
      if (openingQuote && configError) void client.refetchQueries({queryKey: configKey, exact: true});
      stripe.dismissReveal();
      requestedQuote.current = { chainId, config: intent.config, quantity: intent.quantity, priceWei: intent.priceWei };
      action.start();
      requestedQuote.current = null;
    }
  };
  const handledIntent = useRef<DmxSaleIntent | null>(null);
  const startIntent = useRef(start);
  useLayoutEffect(() => { startIntent.current = start; });
  useEffect(() => {
    if (!pendingIntent) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || handledIntent.current === pendingIntent || !onIntentHandled(pendingIntent)) return;
      handledIntent.current = pendingIntent;
      startIntent.current(pendingIntent);
    });
    return () => { cancelled = true; };
  }, [pendingIntent, onIntentHandled]);
  useLayoutEffect(() => {
    onPresentation({
      config, configError, disabled, actionDisabled, checkoutDisabled, showPurchaseAttention,
      showStripePaymentButton: openingQuote || testnet || Boolean(config?.stripeCheckout?.enabled && saleAvailable),
      showPrice: (openingQuote || Boolean(config?.controllerAddress)) && unitPriceWei !== '0' && !connectForInventory && !recoveryNeeded,
      actionLabel: connectForInventory ? 'Connect wallet' : recoveryNeeded ? 'Check previous mint' : undefined,
      mintAction: connectForInventory ? 'connect' : recoveryNeeded ? 'recover' : 'mint',
      actionPending: action.pending, recovering, stripeBusy: stripe.busy, unitAmountCents: stripe.unitAmountCents,
      walletMutationPending, vending: { reveal, onClose: closeReveal, renderReveal: renderDmxVendingReveal }, start,
    });
  });
  useLayoutEffect(() => () => onPresentation(null), [onPresentation]);

  return <>
    <ShopInventorySection {...inventory} inventoryItems={[...cards, ...inventory.inventoryItems]}
      selected={selected.size ? selected : inventory.selected} toggleSelected={select}
      displayOnlyIds={redemption.error ? new Set(cards.map(card => card.id)) : redemption.pendingIds}
      inventoryEmptyStateVisibility={scope && owned.isPending ? 'hidden' : inventory.inventoryEmptyStateVisibility} />
    {hasStripeContent || redemption.scope || additionalShipments ? <section className="app-section shipments-section" aria-label="Shipments">
      <div className="app-section__head"><div className="app-section__title">Shipments</div></div>
      <DmxStripeShipments checkout={stripe} showRecovery={showStripeRecovery} chainId={chainId} openImageViewer={openShipmentImage} />
      <DmxRedemptionShipments redemption={redemption} showEmptyState={!additionalShipments && !hasStripeContent}
        openImageViewer={openShipmentImage} />
      {additionalShipments}
    </section> : null}
    <ShopSelectionBar selectedCount={selectedCards.length}
      selectedPreview={selectedCards.slice(0, 5).map(item => ({ item, previewImage: item.image }))}
      selectedOverflow={Math.max(0, selectedCards.length - 5)} canViewSelected={selectedCards.length === 1 && Boolean(onViewCard)} canOpenSelected={false}
      viewDisabled={redemptionBlocked || redemption.open}
      canShipSelected={selectedCards.length > 0 && !selectedCards.some(card => redemption.pendingIds.has(card.id))}
      hasPreorderSelected={false} selectedBox={null} clearSelection={clearSelection}
      handleViewSelectedItem={() => {
        if (!redemptionBlocked && !redemption.open && selectedCards.length === 1 && onViewCard?.(selectedCards[0])) clearSelection();
      }} handleOpenSelectedBox={() => {}}
      handleOpenShip={() => { if (!redemptionBlocked) void redemption.openShipment(); }}
      walletActionBusy={redemptionBlocked} startOpenLoading={null} shippingSignInPending={redemption.busy && !redemption.open}
      openActionLabelForDropId={() => 'Open'} openActionProgressForDropId={() => 'Opening…'} />
    <Modal open={redemption.open} title="Shipment" onClose={redemption.close} closeOnEscape={!redemption.busy}
      suspended={suspended || wallet.status === 'choosing'}>
      <div className="modal-form delivery-modal">
        <div className="delivery-modal__summary"><div><div className="card__title">
          {selectedCards.length} {selectedCards.length === 1 ? 'card' : 'cards'}
        </div></div></div>
        <div className="muted small">Cards: {selectedCards.map(card => `#${card.dudeId}`).join(', ')}</div>
        <div className="muted small">Sending permanently burns these card NFTs and gives you a receipt NFT for each card.</div>
        <DeliveryForm mode="modal" defaultEmail={redemption.defaultEmail} shippingNote="Free shipping" submitLabel="Send"
          submitDisabled={redemptionBlocked || selectedCards.length === 0} shipmentPending={redemption.busy}
          onSubmit={async address => {
            const submittedIds = new Set(selectedCards.map(card => card.id));
            if (await redemption.submit(selectedCards.map(card => String(card.dudeId)), address)) {
              setSelection(previous => previous.scope === redemption.scope
                ? { ...previous, ids: new Set([...previous.ids].filter(id => !submittedIds.has(id))) } : previous);
            }
          }} />
      </div>
    </Modal>
    <EthereumWalletPicker wallet={wallet} onClose={() => { action.cancel(); wallet.cancel(); }} suspended={suspended} />
  </>;
});
