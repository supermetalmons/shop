import { type ComponentProps, type ReactNode, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ethereumAssetId, formatEtherAmount } from '../../shared/ethereum/protocol';
import { DMX_MAINNET_MINT_PRICE_WEI, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { MintPanelAvailability, MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { resolveUpcomingDropRouteByPath } from '../lib/dropConfig';
import { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { InventoryItem } from '../types';
import { EthereumWalletPicker } from './EthereumWalletPicker';
import { DMX_SALE_MAX_REMAINING, dmxControllerScope, dmxSaleConfigKey, dmxTrackingLifetime, dmxPurchaseKey, dmxPurchaseReceipt, dmxPurchases, fetchDmxInventory, readDmxOwned, readDmxPurchase, reconcileDmxOwnership, persistDmxReceipt } from './dmxSale';
import { dmxSaleConfigQuery } from './useDmxSaleConfig';
import { subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumWalletActionChanged, useEthereumWalletAction } from './useEthereumWalletAction';
import { hasDmxIntent, subscribeDmxIntent, submitDmxPurchase } from './dmxSubmission';
import { ethereumAddress, ethereumWalletError } from './wallet';
import { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { DmxStripeShipments } from './DmxStripeShipments';
import { DmxVendingMachine, type DmxVendingReveal } from './DmxVendingMachine';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';
import { DMX_REDEMPTION_MAX_ITEMS } from '../../shared/ethereum/dmxRedemption';
import { Modal } from '../components/Modal';
import { DeliveryForm } from '../components/DeliveryForm';
import { ShopSelectionBar } from '../shop/ui/ShopSelectionBar';
import { useDmxRedemption } from './useDmxRedemption';
import { DmxRedemptionShipments } from './DmxRedemptionShipments';
import type { ShopRevealController } from '../shop/reveal/useShopReveal';

const cover = resolveUpcomingDropRouteByPath('/divination_machina_x')!;
const formId = 'dmx-sale-mint';
const priceChanged = 'The mint price changed. Review the updated price and choose Mint again.';
const saleLoadError = 'Couldn’t load this card sale.';

type Props = {
  chainId: DmxSaleChainId;
  config: DmxSaleConfig | undefined;
  configError: boolean;
  wallet: EthereumWallet;
  header: ReactNode;
  inventory: ComponentProps<typeof ShopInventorySection>;
  suspended: boolean;
  blocked: boolean;
  showToast: (message: string) => void;
  onViewCard?: (item: InventoryItem) => boolean | void;
  openImageViewer?: ShopRevealController['openImageViewer'];
  clearSolanaSelection?: () => void;
  onModalOpenChange?: (open: boolean) => void;
  onWalletBusyChange?: (busy: boolean) => void;
  additionalShipments?: ReactNode;
};
type PurchaseIntent = { config: DmxSaleConfig; quantity: number };
type MintQuote = { chainId: DmxSaleChainId; config?: DmxSaleConfig; quantity: number; priceWei: string };

type ReceiptCheck = 'recovery' | 'scheduled';

export default function DmxSalePage({ chainId, config, configError, wallet, header, inventory, suspended, blocked: walletBlocked, showToast,
  onViewCard, openImageViewer, clearSolanaSelection, onModalOpenChange, onWalletBusyChange, additionalShipments }: Props) {
  const client = useQueryClient();
  const stripe = useDmxStripeCheckout(chainId, config, showToast);
  const hasStripeShipments = stripe.deliveries.length > 0 || stripe.orders.some(order => order.provisionalCardIds?.length);
  const showStripeRecovery = !stripe.reveal && !stripe.loading && Boolean(stripe.missingOrder || stripe.error && !stripe.history.error);
  const hasStripeContent = hasStripeShipments || stripe.history.hasMore || Boolean(stripe.history.error) || showStripeRecovery;
  const redemption = useDmxRedemption(config, wallet, showToast);
  const blocked = walletBlocked || stripe.resolvingReturn || redemption.busy || redemption.open;
  const [selectedQuantity, setQuantity] = useState(1);
  const [purchaseAttention, setPurchaseAttention] = useState(0);
  const configKey = dmxSaleConfigKey(chainId);
  const owner = ethereumAddress(wallet.address);
  const scope = owner && config?.controllerAddress ? `${dmxControllerScope(config)}:${owner}` : null;
  const [mintReveal, setMintReveal] = useState<(DmxVendingReveal & { scope: string }) | null>(null);
  const mintOpener = useRef<HTMLElement | null>(null);
  const mintHash = mintReveal?.key;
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
  const inventoryKey = useMemo(() => ['dmx-sale', 'inventory', scope] as const, [scope]);
  const receiptKey = useMemo(() => ['dmx-sale', 'receipts', scope] as const, [scope]);
  const scheduledReceiptKey = useMemo(() => [...receiptKey, 'scheduled'] as const, [receiptKey]);
  const busyReceipts = useMemo(() => new Set<string>(), [scope]);
  const writingPollResult = useRef(false);
  const reconciled = useRef<{scope: string; receipts: Map<string, string | undefined>} | null>(null);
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

  const owned = useQuery({
    queryKey: inventoryKey,
    enabled: Boolean(scope && owner),
    initialData: () => scope ? readDmxOwned(scope)?.ids : undefined,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const checked = reconciled.current?.scope === scope ? reconciled.current.receipts : undefined;
      const expectedIds = (owned: ReturnType<typeof readDmxOwned>, purchases: ReturnType<typeof dmxPurchases>) => {
        const receipts = !owned || !checked ? purchases : purchases.filter(p =>
          !p.settled || p.blockNumber === undefined || p.blockNumber > owned.observedBlock || checked.get(dmxPurchaseKey(p)) !== p.blockHash);
        return [...new Set([...(owned?.ids ?? []), ...(owned?.receiptCheck?.ids ?? []), ...receipts.flatMap(p => p.cardIds)])];
      };
      let previous = readDmxOwned(scope!);
      let expected = expectedIds(previous, dmxPurchases(scope!));
      for (let pass = 0; ; pass++) {
        const snapshot = await fetchDmxInventory(owner!, expected, signal, chainId);
        const covered = new Set([...expected, ...snapshot.ids]);
        const ids = await withDmxJournalLock(scope!, () => {
          const latest = readDmxOwned(scope!);
          const changed = JSON.stringify(latest) !== JSON.stringify(previous);
          if ((changed && !latest) || (latest && (latest.observedBlock > snapshot.observedBlock ||
            changed && latest.observedBlock === snapshot.observedBlock))) return latest?.ids ?? [];
          const purchases = dmxPurchases(scope!);
          const needed = expectedIds(latest, purchases);
          if (needed.some(id => !covered.has(id))) {
            if (pass > 0) return latest?.ids ?? [];
            previous = latest;
            expected = [...new Set([...needed, ...snapshot.ids])];
            return null;
          }
          const result = reconcileDmxOwnership(snapshot, purchases, latest);
          reconciled.current = {scope: scope!, receipts: new Map(purchases.map(p => [dmxPurchaseKey(p), p.blockHash]))};
          if (latest?.receiptCheck && snapshot.observedBlock < latest.receiptCheck.block) result.receiptCheck = latest.receiptCheck;
          writeEthereumStorage(`${scope}:owned`, result);
          return result.ids;
        }, {signal, allowUnlocked: true});
        if (ids !== null) return ids;
        signal.throwIfAborted();
      }
    },
    refetchInterval: 30_000, retry: 1,
  });
  function receiptsToCheck(mode: ReceiptCheck, now: number) {
    return scope ? dmxPurchases(scope).filter(row => !row.settled && (mode === 'recovery' ||
      busyReceipts.has(dmxPurchaseKey(row)) || row.hash === mintHash || row.cardIds.length > 0 ||
      row.nonce || row.blockNumber !== undefined || now - row.submittedAt < dmxTrackingLifetime)) : [];
  }
  async function checkReceipts(mode: ReceiptCheck, signal: AbortSignal) {
    const scheduled = client.getQueryState(scheduledReceiptKey);
    if (mode === 'recovery' && scheduled && scheduled.fetchStatus !== 'idle') {
      await client.cancelQueries({queryKey: scheduledReceiptKey, exact: true});
    }
    if (mode === 'scheduled' && client.getQueryState(receiptKey)?.fetchStatus !== 'idle') return false;
    const busy = new Set<string>();
    let lastError: unknown;
    for (const purchase of receiptsToCheck(mode, Date.now()).reverse()) {
      signal.throwIfAborted();
      const key = dmxPurchaseKey(purchase);
      const result = await dmxPurchaseReceipt(wallet.provider!, config!, owner!, purchase).catch(error => { lastError = error; });
      signal.throwIfAborted();
      if (!result) {
        if (busyReceipts.has(key)) {
          const current = readDmxPurchase(scope!, key);
          if (current && !current.settled) busy.add(key);
        }
        continue;
      }
      const changed = purchase.cardIds.join(',') !== result.cardIds.join(',');
      const nextPurchase = { ...purchase, ...result };
      const snapshot = JSON.stringify(purchase);
      if (JSON.stringify(nextPurchase) === snapshot) continue;
      const saved = await withDmxJournalLock(scope!, () => {
        if (JSON.stringify(readDmxPurchase(scope!, key)) !== snapshot) return false;
        writingPollResult.current = true;
        try { persistDmxReceipt(scope!, purchase, nextPurchase); }
        finally { writingPollResult.current = false; }
        return true;
      }, {signal, allowUnlocked: true, onBusy: () => { busy.add(key); return false; }});
      if (!saved || !changed && result.settled === purchase.settled) continue;
      if (changed) {
        await client.cancelQueries({ queryKey: inventoryKey });
        const latest = readDmxOwned(scope!);
        if (latest) client.setQueryData(inventoryKey, latest.ids);
      }
      void client.invalidateQueries({ queryKey: inventoryKey });
      void client.invalidateQueries({ queryKey: configKey });
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    busyReceipts.clear();
    for (const key of busy) busyReceipts.add(key);
    if (lastError) throw lastError;
    return busy.size > 0;
  }
  const receiptsEnabled = Boolean(scope && wallet.provider && config?.controllerAddress);
  const receiptRecovery = useQuery({
    queryKey: receiptKey, enabled: receiptsEnabled, retry: 1,
    queryFn: ({signal}) => checkReceipts('recovery', signal),
  });
  useQuery({
    queryKey: scheduledReceiptKey,
    enabled: receiptsEnabled && receiptRecovery.isFetchedAfterMount && receiptRecovery.fetchStatus === 'idle',
    initialData: false, staleTime: 'static', retry: 1,
    queryFn: ({signal}) => checkReceipts('scheduled', signal),
    refetchInterval: () => {
      const now = Date.now();
      const open = receiptsToCheck('scheduled', now);
      if (open.some(row => busyReceipts.has(dmxPurchaseKey(row)))) return 1_000;
      if (!open.length) return false;
      return open.some(row => !row.cardIds.length && now - row.submittedAt < 30 * 60_000) ? 5_000 : 30_000;
    },
  });
  useEffect(() => {
    if (!scope) return;
    const prefix = `${scope}:purchase:`;
    return subscribeEthereumStorage('', (key, fromPeer) => {
      if (fromPeer) {
        void client.invalidateQueries({queryKey: receiptKey});
      } else {
        if (writingPollResult.current || !key) return;
        const row = readDmxPurchase(scope, key.slice(prefix.length));
        if (!row?.settled || !row.cardIds.length) return;
      }
      void client.invalidateQueries({queryKey: inventoryKey});
    }, [prefix]);
  }, [client, inventoryKey, receiptKey, scope]);

  const testnet = chainId === 11155111;
  const openingQuote = !config && (testnet || !configError);
  const max = Math.max(1, Math.min(DMX_SALE_MAX_QUANTITY, config?.remaining ?? (openingQuote ? DMX_SALE_MAX_QUANTITY : 1)));
  const showControls = testnet || max > 1;
  const quantity = Math.min(max, selectedQuantity);
  const unitPriceWei = config?.priceWei ?? (openingQuote ? testnet ? DMX_SALE_PRICE_WEI : DMX_MAINNET_MINT_PRICE_WEI : '0');
  const recoveryNeeded = useSyncExternalStore(useCallback(listener => subscribeDmxIntent(scope, listener), [scope]),
    () => hasDmxIntent(scope), () => false);
  const [recovering, setRecovering] = useState(false);
  async function submit(intent: PurchaseIntent, recoverOnly = false) {
    const {scope: walletScope, wallet: submittingWallet} = current.current;
    if (!walletScope) return false;
    if (recoverOnly) setRecovering(true);
    try {
      const checkQuote = () => {
        const latest = client.getQueryData<DmxSaleConfig | null>(configKey);
        if (current.current.wallet.provider !== submittingWallet.provider || current.current.wallet.address !== submittingWallet.address) {
          throw new Error('Your Ethereum wallet changed. Try again.');
        }
        if (current.current.scope !== walletScope || !latest || latest.chainId !== intent.config.chainId ||
          latest.controllerAddress !== intent.config.controllerAddress || latest.collectionAddress !== intent.config.collectionAddress) {
          throw new Error('This sale changed. Please try again.');
        }
        if (recoverOnly) return;
        if (latest.priceWei !== intent.config.priceWei) throw new Error(priceChanged);
        if (!latest.saleOpen || chainId === 1 && latest.storefrontVisible !== true) throw new Error('Minting is unavailable.');
        if (latest.remaining < intent.quantity) throw new Error('That quantity is no longer available.');
      };
      if (!recoverOnly) {
        checkQuote();
        await client.fetchQuery({...dmxSaleConfigQuery(chainId), retry: false});
        checkQuote();
      }
      const sent = await submitDmxPurchase({ scope: walletScope, recoverOnly, config: intent.config, quantity: intent.quantity, wallet: () => current.current.wallet,
        check: checkQuote,
        onSubmitted: hash => {
          if (current.current.scope === walletScope) {
            setMintReveal({ key: hash, scope: walletScope, quantity: intent.quantity, cardIds: [], opener: mintOpener.current });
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
        void client.invalidateQueries({ queryKey: ['dmx-sale', 'inventory', walletScope] });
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
      void client.invalidateQueries({ queryKey: ['dmx-sale', 'receipts', walletScope] });
    }
  }
  const options = {
    wallet, blocked, suspended, config: config && { chainId: config.chainId, contractAddress: config.controllerAddress, enabled: config.saleOpen },
    sale: config, openingQuote, unitPriceWei, quantity, submit, recoveryNeeded, configError,
  };
  const action = useEthereumWalletAction<typeof options, MintQuote>(options, {
    capture: options => options.openingQuote || options.sale?.controllerAddress && options.sale.saleOpen && options.sale.remaining > 0 ?
      { data: { chainId, config: options.sale, quantity: options.quantity, priceWei: options.unitPriceWei } } : { error: 'Minting is unavailable.' },
    isCurrent: quote => quote.chainId === chainId,
    validate: (attempt, options) => {
      if (ethereumWalletActionChanged(attempt, options.wallet)) return 'Your Ethereum wallet changed. Try again.';
      if (!options.sale) return options.configError && (chainId === 1 || client.getQueryState(configKey)?.status === 'error') ? saleLoadError : null;
      if (options.recoveryNeeded) return 'Choose Check previous mint to review your wallet request.';
      attempt.data.config ??= options.sale;
      if (attempt.data.config.controllerAddress !== options.sale.controllerAddress || attempt.data.config.collectionAddress !== options.sale.collectionAddress || !options.sale.saleOpen ||
        options.sale.remaining === 0 || chainId === 1 && options.sale.storefrontVisible !== true) return 'Minting is unavailable.';
      if (options.sale.priceWei !== attempt.data.priceWei) return priceChanged;
      if (options.sale.remaining < attempt.data.quantity) return 'That quantity is no longer available.';
      return null;
    },
    ready: () => true,
    submit: (quote, options) => quote.config ? options.submit({config: quote.config, quantity: quote.quantity}) : Promise.resolve(false),
    connectionError: 'Couldn’t connect your Ethereum wallet.',
  });
  const walletMutationPending = action.pending || stripe.busy || stripe.resolvingReturn || recovering || redemption.busy;
  useLayoutEffect(() => { onWalletBusyChange?.(walletMutationPending); }, [onWalletBusyChange, walletMutationPending]);
  useLayoutEffect(() => () => { onWalletBusyChange?.(false); }, [onWalletBusyChange]);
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
  const storefrontVisible = chainId !== 1 || config?.storefrontVisible === true;
  const saleAvailable = config ? storefrontVisible && config.saleOpen && config.remaining > 0 : openingQuote;
  const disabled = blocked || suspended || !saleAvailable || action.pending || stripe.busy;
  const connectForInventory = Boolean(storefrontVisible && !owner && config?.controllerAddress && (!config.saleOpen || config.remaining === 0));
  const actionDisabled = recoveryNeeded ? blocked || suspended || recovering || action.pending : connectForInventory ? blocked || suspended || !wallet.ready || wallet.status !== 'disconnected' : disabled;
  const checkoutDisabled = disabled || recovering || !openingQuote && !config?.stripeCheckout?.enabled;
  const showPurchaseAttention = !reveal && wallet.status !== 'choosing' &&
    ((saleAvailable && !recoveryNeeded && !actionDisabled) || !checkoutDisabled);
  const openShipmentImage: Props['openImageViewer'] = openImageViewer && ((...args) => {
    if (redemptionBlocked || redemption.open || reveal || wallet.status === 'choosing') return false;
    return openImageViewer(...args);
  });
  const label = `${quantity} ${quantity === 1 ? 'card' : 'cards'}`;
  const status = !config ? (configError ? 'Unavailable' : null) : !storefrontVisible || !config.controllerAddress ? 'Mint unavailable'
    : config.remaining === 0 ? 'Sold out' : !config.saleOpen ? 'Minting is paused' : null;

  return <>
    <div className="drop-page-frame drop-page-frame--active">
      {header}
      <MintPanelFrame ariaLabel="Divination Machina X mint" quantity={1} quantityLabel="Divination Machina X"
        previewContent={<DmxVendingMachine quantity={quantity} reveal={reveal} suspended={suspended || wallet.status === 'choosing'}
          onDismissStart={() => setQuantity(1)} onClose={closeReveal}
          onPreviewClick={showPurchaseAttention ? () => setPurchaseAttention(token => token + 1) : undefined} />}
        boxMedia={{ imageSrc: cover.previewImageUrl, aspectRatio: cover.previewAspectRatio }}>
        <MintPanelPurchaseFooter hasControls={showControls}
          info={<>
            <MintPanelTitle title={cover.title} />
            {status ? <div className="mint-panel__remaining">{status}</div>
              : <MintPanelAvailability remaining={config?.remaining} total={DMX_SALE_MAX_REMAINING} showTotal={false} />}
          </>}
          controls={<form id={formId} className={showControls ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
            onSubmit={event => {
              event.preventDefault();
              if (actionDisabled) return;
              setPurchaseAttention(0);
              if (connectForInventory) wallet.connect();
              else if (recoveryNeeded && config) void submit({ config, quantity }, true);
              else {
                mintOpener.current = (event.nativeEvent as SubmitEvent).submitter ?? null;
                if (openingQuote && configError) void client.refetchQueries({queryKey: configKey, exact: true});
                stripe.dismissReveal();
                action.start();
              }
            }}>
            {showControls && <MintQuantityControl quantity={quantity} max={max} quantityLabel={label} disabled={disabled || max === 1} onChange={setQuantity} />}
          </form>}
          actions={<MintPanelActions formId={formId} showStripePaymentButton={openingQuote || testnet || Boolean(config?.stripeCheckout?.enabled && saleAvailable)} showMintButton stripePaymentPending={stripe.busy}
            stripePaymentDisabled={checkoutDisabled}
            attentionToken={showPurchaseAttention ? purchaseAttention : 0}
            onAttentionEnd={token => setPurchaseAttention(current => current === token ? 0 : current)}
            submitBusy={action.pending || recovering} busyLabel={recovering ? 'Checking…' : undefined} disabled={actionDisabled} useDiscountMint={false} showQuantitySlider={false}
            actionLabel={connectForInventory ? 'Connect wallet' : recoveryNeeded ? 'Check previous mint' : undefined}
            quantityLabel={label} currencyLabel="ETH" totalPriceLabel={formatEtherAmount(BigInt(unitPriceWei) * BigInt(quantity), 18)}
            totalDiscountPriceLabel="" showPrice={(openingQuote || Boolean(config?.controllerAddress)) && unitPriceWei !== '0' && !connectForInventory && !recoveryNeeded}
            stripePaymentDisplayPriceLabel={stripe.unitAmountCents !== undefined ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(stripe.unitAmountCents * quantity / 100) : undefined}
            onStripePayment={async () => {
              if (blocked || suspended || action.pending || recovering) return;
              setPurchaseAttention(0);
              await stripe.start(quantity);
            }} />}
        />
      </MintPanelFrame>
    </div>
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
}
