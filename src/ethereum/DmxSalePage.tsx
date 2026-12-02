import { type ComponentProps, type ReactNode, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ethereumAssetId, formatEtherAmount } from '../../shared/ethereum/protocol';
import { DMX_SALE_MAX_QUANTITY, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { resolveUpcomingDropRouteByPath } from '../lib/dropConfig';
import { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { InventoryItem } from '../types';
import { EthereumWalletPicker } from './EthereumWalletPicker';
import { dmxControllerScope, dmxSaleConfigKey, dmxTrackingLifetime, dmxPurchaseKey, dmxPurchaseReceipt, dmxPurchases, fetchDmxInventory, readDmxOwned, readDmxPurchase, reconcileDmxOwnership, persistDmxReceipt } from './dmxSale';
import { dmxSaleConfigQuery } from './useDmxSaleConfig';
import { subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumWalletActionChanged, useEthereumWalletAction } from './useEthereumWalletAction';
import { hasDmxIntent, subscribeDmxIntent, submitDmxPurchase } from './dmxSubmission';
import { ethereumAddress, ethereumWalletError } from './wallet';
import { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { DmxStripeOrders } from './DmxStripeOrders';

const cover = resolveUpcomingDropRouteByPath('/divination_machina_x')!;
const formId = 'dmx-sale-mint';
const priceChanged = 'The mint price changed. Review the updated price and choose Mint again.';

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
};
type PurchaseIntent = { config: DmxSaleConfig; quantity: number };

export default function DmxSalePage({ chainId, config, configError, wallet, header, inventory, suspended, blocked, showToast }: Props) {
  const client = useQueryClient();
  const stripe = useDmxStripeCheckout(chainId, config, showToast);
  const [selectedQuantity, setQuantity] = useState(1);
  const configKey = dmxSaleConfigKey(chainId);
  const owner = ethereumAddress(wallet.address);
  const scope = owner && config?.controllerAddress ? `${dmxControllerScope(config)}:${owner}` : null;
  const inventoryKey = useMemo(() => ['dmx-sale', 'inventory', scope] as const, [scope]);
  const receiptKey = useMemo(() => ['dmx-sale', 'receipts', scope] as const, [scope]);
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
  useQuery({
    queryKey: receiptKey, enabled: Boolean(scope && wallet.provider && config?.controllerAddress),
    queryFn: async ({ signal }) => {
      let lastError: unknown;
      let journalBusy = false;
      const purchases = dmxPurchases(scope!).filter(row => !row.settled);
      for (const purchase of purchases.reverse()) {
        signal.throwIfAborted();
        const result = await dmxPurchaseReceipt(wallet.provider!, config!, owner!, purchase).catch(error => { lastError = error; });
        signal.throwIfAborted();
        if (!result) continue;
        const changed = purchase.cardIds.join(',') !== result.cardIds.join(',');
        const nextPurchase = { ...purchase, ...result };
        const snapshot = JSON.stringify(purchase);
        if (JSON.stringify(nextPurchase) === snapshot) continue;
        const saved = await withDmxJournalLock(scope!, () => {
          if (JSON.stringify(readDmxPurchase(scope!, dmxPurchaseKey(purchase))) !== snapshot) return false;
          writingPollResult.current = true;
          try { persistDmxReceipt(scope!, purchase, nextPurchase); }
          finally { writingPollResult.current = false; }
          return true;
        }, {signal, allowUnlocked: true, onBusy: () => { journalBusy = true; return false; }});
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
      if (lastError) throw lastError;
      return journalBusy;
    },
    refetchInterval: query => {
      if (query.state.data === true) return 1_000;
      const open = scope ? dmxPurchases(scope).filter(row => !row.settled && (row.cardIds.length || row.nonce || row.blockNumber !== undefined || Date.now() - row.submittedAt < dmxTrackingLifetime)) : [];
      if (!open.length) return false;
      return open.some(row => !row.cardIds.length && Date.now() - row.submittedAt < 30 * 60_000) ? 5_000 : 30_000;
    },
    retry: 1,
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

  const max = Math.max(1, Math.min(DMX_SALE_MAX_QUANTITY, config?.remaining ?? 1));
  const quantity = Math.min(max, selectedQuantity);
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
        if (!latest.saleOpen) throw new Error('Minting is unavailable.');
        if (latest.remaining < intent.quantity) throw new Error('That quantity is no longer available.');
      };
      if (!recoverOnly) {
        checkQuote();
        await client.fetchQuery({...dmxSaleConfigQuery(chainId), retry: false});
        checkQuote();
      }
      const sent = await submitDmxPurchase({ scope: walletScope, recoverOnly, config: intent.config, quantity: intent.quantity, wallet: () => current.current.wallet,
        check: checkQuote,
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
      if (current.current.scope === walletScope) {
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
    sale: config, quantity, submit,
  };
  const action = useEthereumWalletAction<typeof options, PurchaseIntent>(options, {
    capture: options => options.sale?.controllerAddress && options.sale.saleOpen && options.sale.remaining > 0 ?
      { data: { config: options.sale, quantity: options.quantity } } : { error: 'Minting is unavailable.' },
    isCurrent: () => true,
    validate: (attempt, options) => {
      if (ethereumWalletActionChanged(attempt, options.wallet)) return 'Your Ethereum wallet changed. Try again.';
      if (attempt.data.config.controllerAddress !== options.sale?.controllerAddress || !options.sale.saleOpen ||
        options.sale.remaining === 0) return 'Minting is unavailable.';
      if (options.sale.priceWei !== attempt.data.config.priceWei) return priceChanged;
      if (options.sale.remaining < attempt.data.quantity) return 'That quantity is no longer available.';
      return null;
    },
    ready: () => true,
    submit: (intent, options) => options.submit(intent),
    connectionError: 'Couldn’t connect your Ethereum wallet.',
  });
  const error = action.error || wallet.error || (configError && !config ? 'Couldn’t load this card sale.' : null)
    || (owned.isError && !owned.data ? 'Couldn’t load your cards.' : null);
  useEffect(() => { if (error) showToast(error); }, [error, showToast]);
  const cards = useMemo<InventoryItem[]>(() => config ? (owned.data ?? []).map(tokenId => ({
    id: ethereumAssetId(config.chainId, config.collectionAddress, String(tokenId)), dropId: config.chainId === 1 ? 'divination_machina_x' : 'divination_machina_x_testnet', kind: 'dude',
    name: `Card #${tokenId}`, image: `https://cdn.lil.org/nft/dmx/cards/${tokenId}.png`,
  })) : [], [config, owned.data]);
  const displayOnlyIds = useMemo(() => new Set(cards.map(item => item.id)), [cards]);
  const disabled = blocked || suspended || !config?.saleOpen || !config.remaining || action.pending || stripe.busy;
  const connectForInventory = Boolean(!owner && config?.controllerAddress && (!config.saleOpen || config.remaining === 0));
  const actionDisabled = recoveryNeeded ? blocked || suspended || recovering || action.pending : connectForInventory ? blocked || suspended || !wallet.ready || wallet.status !== 'disconnected' : disabled;
  const label = `${quantity} ${quantity === 1 ? 'card' : 'cards'}`;
  const status = !config ? (configError ? 'Unavailable' : 'Loading…') : !config.controllerAddress ? 'Mint unavailable'
    : config.remaining === 0 ? 'Sold out' : !config.saleOpen ? 'Minting is paused' : `${config.remaining} left`;

  return <>
    <div className="drop-page-frame drop-page-frame--active">
      {header}
      <MintPanelFrame ariaLabel="Divination Machina X mint" quantity={1} quantityLabel="Divination Machina X"
        boxMedia={{ imageSrc: cover.previewImageUrl, aspectRatio: cover.previewAspectRatio }}>
        <MintPanelPurchaseFooter hasControls={max > 1}
          info={<><MintPanelTitle title={cover.title} /><div className="mint-panel__remaining">{status}</div></>}
          controls={<form id={formId} className={max > 1 ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
            onSubmit={event => {
              event.preventDefault();
              if (actionDisabled) return;
              if (connectForInventory) wallet.connect();
              else if (recoveryNeeded && config) void submit({ config, quantity }, true);
              else action.start();
            }}>
            {max > 1 && <MintQuantityControl quantity={quantity} max={max} quantityLabel={label} disabled={disabled} onChange={setQuantity} />}
          </form>}
          actions={<MintPanelActions formId={formId} showStripePaymentButton={Boolean(config?.stripeCheckout?.enabled && config.saleOpen && config.remaining > 0)} showMintButton stripePaymentPending={stripe.busy}
            submitBusy={action.pending || recovering} busyLabel={recovering ? 'Checking…' : undefined} disabled={actionDisabled} useDiscountMint={false} showQuantitySlider={max > 1 && !connectForInventory && !recoveryNeeded}
            actionLabel={connectForInventory ? 'Connect wallet' : recoveryNeeded ? 'Check previous mint' : undefined}
            quantityLabel={label} currencyLabel="ETH" totalPriceLabel={formatEtherAmount(BigInt(config?.priceWei ?? 0) * BigInt(quantity), 18)}
            totalDiscountPriceLabel="" showPrice={Boolean(config?.controllerAddress) && config?.priceWei !== '0' && !connectForInventory && !recoveryNeeded}
            stripePaymentDisplayPriceLabel={config?.stripeCheckout ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(config.stripeCheckout.unitAmountCents * quantity / 100) : undefined}
            onStripePayment={async () => { if (!blocked && !suspended && !action.pending && !recovering) await stripe.start(quantity); }} />}
        />
      </MintPanelFrame>
    </div>
    {chainId === 11155111 && <DmxStripeOrders checkout={stripe} />}
    <ShopInventorySection {...inventory} inventoryItems={[...cards, ...inventory.inventoryItems]} displayOnlyIds={displayOnlyIds}
      inventoryEmptyStateVisibility={scope && owned.isPending ? 'hidden' : inventory.inventoryEmptyStateVisibility} />
    <EthereumWalletPicker wallet={wallet} onClose={() => { action.cancel(); wallet.cancel(); }} suspended={suspended} />
  </>;
}
