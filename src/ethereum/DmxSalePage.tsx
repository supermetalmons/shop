import { type ComponentProps, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ethereumAssetId, formatEtherAmount } from '../../shared/ethereum/protocol';
import { DMX_SALE_MAX_QUANTITY, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { resolveUpcomingDropRouteByPath } from '../lib/dropConfig';
import { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { InventoryItem } from '../types';
import { EthereumWalletPicker } from './EthereumWalletPicker';
import { dmxBuy, dmxTrackingLifetime, dmxNetwork, dmxPurchaseGas, dmxPurchaseReceipt, dmxPurchases, fetchDmxInventory, fetchDmxSaleConfig, readDmxOwned, reconcileDmxOwnership, saveDmxPurchase } from './dmxSale';
import { writeEthereumStorage } from './state';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumWalletActionChanged, useEthereumWalletAction } from './useEthereumWalletAction';
import { ethereumAddress, ethereumOperation, ethereumWalletError } from './wallet';

const dropId = 'divination_machina_x_testnet';
const cover = resolveUpcomingDropRouteByPath('/divination_machina_x')!;
const formId = 'dmx-sale-mint';
const configKey = ['dmx-sale', 'config'] as const;

type Props = {
  wallet: EthereumWallet;
  header: ReactNode;
  inventory: ComponentProps<typeof ShopInventorySection>;
  suspended: boolean;
  blocked: boolean;
  showToast: (message: string) => void;
};
type PurchaseIntent = { config: DmxSaleConfig; quantity: number };

export default function DmxSalePage({ wallet, header, inventory, suspended, blocked, showToast }: Props) {
  const client = useQueryClient();
  const [selectedQuantity, setQuantity] = useState(1);
  const configQuery = useQuery({ queryKey: configKey, queryFn: ({ signal }) => fetchDmxSaleConfig(signal),
    refetchInterval: 20_000, retry: 1 });
  const config = configQuery.data;
  const owner = ethereumAddress(wallet.address);
  const scope = owner && config?.controllerAddress ? `dmx-sale:${config.chainId}:${config.collectionAddress}:${config.controllerAddress}:${owner}` : null;
  const inventoryKey = useMemo(() => ['dmx-sale', 'inventory', scope] as const, [scope]);
  const receiptKey = useMemo(() => ['dmx-sale', 'receipts', scope] as const, [scope]);
  const current = useRef({ wallet, scope, config, showToast });
  useLayoutEffect(() => {
    current.current = { wallet, scope, config, showToast };
    return () => { current.current.scope = null; };
  }, [wallet, scope, config, showToast]);

  const owned = useQuery({
    queryKey: inventoryKey,
    enabled: Boolean(scope && owner),
    initialData: () => scope ? readDmxOwned(scope)?.ids : undefined,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const purchases = dmxPurchases(scope!);
      const expected = purchases.filter(p => !p.settled || Date.now() - p.submittedAt < 30 * 60_000).flatMap(p => p.cardIds);
      const snapshot = await fetchDmxInventory(owner!, [...new Set(expected)], signal);
      signal.throwIfAborted();
      const result = reconcileDmxOwnership(snapshot, dmxPurchases(scope!), readDmxOwned(scope!));
      writeEthereumStorage(`${scope}:owned`, result);
      return result.ids;
    },
    refetchInterval: 30_000, retry: 1,
  });
  useQuery({
    queryKey: receiptKey, enabled: Boolean(scope && wallet.provider && config?.controllerAddress),
    queryFn: async ({ signal }) => {
      const purchases = dmxPurchases(scope!).filter(row => !row.settled);
      let lastError: unknown;
      for (const purchase of purchases.reverse()) {
        signal.throwIfAborted();
        const result = await dmxPurchaseReceipt(wallet.provider!, config!, owner!, purchase).catch(error => { lastError = error; });
        signal.throwIfAborted();
        if (!result) continue;
        const changed = purchase.cardIds.join(',') !== result.cardIds.join(',');
        const nextPurchase = { ...purchase, ...result };
        if (!changed && nextPurchase.settled === purchase.settled && nextPurchase.blockHash === purchase.blockHash && nextPurchase.nonce === purchase.nonce) continue;
        saveDmxPurchase(scope!, purchase.hash, nextPurchase);
        if (!changed && result.settled === purchase.settled) continue;
        if (changed) {
          await client.cancelQueries({ queryKey: inventoryKey });
          signal.throwIfAborted();
          const previous = client.getQueryData<number[]>(inventoryKey) ?? [];
          const kept = previous.filter(id => !purchase.cardIds.includes(id));
          const next = [...new Set([...result.cardIds, ...kept])];
          writeEthereumStorage(`${scope}:owned`, { ids: next, observedBlock: readDmxOwned(scope!)?.observedBlock ?? 0 });
          client.setQueryData(inventoryKey, next);
        }
        if (result.failed && result.settled && current.current.scope === scope) current.current.showToast('The card purchase reverted.');
        void client.invalidateQueries({ queryKey: inventoryKey });
        void client.invalidateQueries({ queryKey: configKey });
      }
      if (lastError) throw lastError;
      return null;
    },
    refetchInterval: () => {
      const open = scope ? dmxPurchases(scope).filter(row => !row.settled && (row.cardIds.length || Date.now() - row.submittedAt < dmxTrackingLifetime)) : [];
      if (!open.length) return false;
      return open.some(row => !row.cardIds.length && Date.now() - row.submittedAt < 30 * 60_000) ? 5_000 : 30_000;
    },
    retry: 1,
  });
  useEffect(() => {
    if (!scope) return;
    const storage = (event: StorageEvent) => {
      if (event.key?.includes(`${scope}:purchase:`)) {
        void client.invalidateQueries({ queryKey: receiptKey });
        void client.invalidateQueries({ queryKey: inventoryKey });
      }
    };
    window.addEventListener('storage', storage);
    return () => window.removeEventListener('storage', storage);
  }, [client, inventoryKey, receiptKey, scope]);

  const max = Math.max(1, Math.min(DMX_SALE_MAX_QUANTITY, config?.remaining ?? 1));
  const quantity = Math.min(max, selectedQuantity);
  async function submit(intent: PurchaseIntent) {
    const walletScope = current.current.scope;
    if (!walletScope) return false;
    const operation = ethereumOperation(() => current.current.wallet, dmxNetwork);
    try {
      const hash = await operation.send(dmxBuy(intent.config, intent.quantity), () => {
        if (current.current.scope !== walletScope || !current.current.config?.saleOpen) throw new Error('This sale changed. Please try again.');
        if (current.current.config.remaining < intent.quantity) throw new Error('That quantity is no longer available.');
      }, dmxPurchaseGas);
      saveDmxPurchase(walletScope, hash, { hash, submittedAt: Date.now(), quantity: intent.quantity, cardIds: [], settled: false });
      void client.invalidateQueries({ queryKey: ['dmx-sale', 'receipts', walletScope] });
      if (current.current.scope === walletScope) current.current.showToast('Mint submitted.');
      return true;
    } catch (error) {
      if (current.current.scope === walletScope) current.current.showToast(ethereumWalletError(error));
      return false;
    } finally { operation.dispose(); }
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
      if (options.sale.remaining < attempt.data.quantity) return 'That quantity is no longer available.';
      return null;
    },
    ready: () => true,
    submit: (intent, options) => options.submit(intent),
    connectionError: 'Couldn’t connect your Ethereum wallet.',
  });
  const error = action.error || wallet.error || (configQuery.isError && !config ? 'Couldn’t load this card sale.' : null)
    || (owned.isError && !owned.data ? 'Couldn’t load your cards.' : null);
  useEffect(() => { if (error) showToast(error); }, [error, showToast]);
  const cards = useMemo<InventoryItem[]>(() => config ? (owned.data ?? []).map(tokenId => ({
    id: ethereumAssetId(config.chainId, config.collectionAddress, String(tokenId)), dropId, kind: 'dude',
    name: `Card #${tokenId}`, image: `https://cdn.lil.org/nft/dmx/cards/${tokenId}.png`,
  })) : [], [config, owned.data]);
  const displayOnlyIds = useMemo(() => new Set(cards.map(item => item.id)), [cards]);
  const disabled = blocked || suspended || !config?.saleOpen || !config.remaining || action.pending;
  const label = `${quantity} ${quantity === 1 ? 'card' : 'cards'}`;
  const status = !config ? (configQuery.isError ? 'Unavailable' : 'Loading…') : !config.controllerAddress ? 'Mint unavailable'
    : config.remaining === 0 ? 'Sold out' : !config.saleOpen ? 'Minting is paused' : `${config.remaining} left`;

  return <>
    <div className="drop-page-frame drop-page-frame--active">
      {header}
      <MintPanelFrame ariaLabel="Divination Machina X mint" quantity={1} quantityLabel="Divination Machina X"
        boxMedia={{ imageSrc: cover.previewImageUrl, aspectRatio: cover.previewAspectRatio }}>
        <MintPanelPurchaseFooter hasControls={max > 1}
          info={<><MintPanelTitle title={cover.title} /><div className="mint-panel__remaining">{status}</div></>}
          controls={<form id={formId} className={max > 1 ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
            onSubmit={event => { event.preventDefault(); if (!disabled) action.start(); }}>
            {max > 1 && <MintQuantityControl quantity={quantity} max={max} quantityLabel={label} disabled={disabled} onChange={setQuantity} />}
          </form>}
          actions={<MintPanelActions formId={formId} showStripePaymentButton={false} showMintButton stripePaymentPending={false}
            submitBusy={action.pending} disabled={disabled} useDiscountMint={false} showQuantitySlider={max > 1}
            quantityLabel={label} currencyLabel="ETH" totalPriceLabel={formatEtherAmount(BigInt(config?.priceWei ?? 0) * BigInt(quantity))}
            totalDiscountPriceLabel="" showPrice={Boolean(config?.controllerAddress)} stripePaymentDisplayPriceLabel={undefined} onStripePayment={async () => {}} />}
        />
      </MintPanelFrame>
    </div>
    <ShopInventorySection {...inventory} inventoryItems={[...cards, ...inventory.inventoryItems]} displayOnlyIds={displayOnlyIds}
      inventoryEmptyStateVisibility={scope && owned.isPending ? 'hidden' : inventory.inventoryEmptyStateVisibility} />
    <EthereumWalletPicker wallet={wallet} onClose={() => { action.cancel(); wallet.cancel(); }} suspended={suspended} />
  </>;
}
