import type { ComponentProps, ReactNode } from 'react';
import { DMX_MAINNET_MINT_PRICE_WEI, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxStripeNetwork } from '../../shared/ethereum/dmxStripe';
import type { ShopInventorySection } from '../shop/ui/ShopInventorySection';
import type { ShopRevealController } from '../shop/reveal/useShopReveal';
import type { InventoryItem } from '../types';
import type { DmxVendingPreview } from './DmxVendingPreview';
import type { EthereumWallet } from './useEthereum111k';
import type { DmxMintSelection, DmxOfferDisplay } from './useDmxDiscount';

export type DmxSalePageProps = {
  chainId: DmxSaleChainId;
  config?: DmxSaleConfig;
  configError?: boolean;
  wallet: EthereumWallet;
  header: ReactNode;
  inventory: ComponentProps<typeof ShopInventorySection>;
  suspended: boolean;
  blocked: boolean;
  recoveryBlocked?: boolean;
  showToast: (message: string) => void;
  onViewCard?: (item: InventoryItem) => boolean | void;
  openImageViewer?: ShopRevealController['openImageViewer'];
  clearSolanaSelection?: () => void;
  onModalOpenChange?: (open: boolean) => void;
  onWalletBusyChange?: (busy: boolean) => void;
  additionalShipments?: ReactNode;
};

export type DmxSaleIntent = {
  kind: 'mint' | 'checkout';
  mintAction: 'mint' | 'connect' | 'recover';
  quantity: number;
  priceWei: string;
  selection?: DmxMintSelection;
  unitAmountCents: number;
  config?: DmxSaleConfig;
  wallet: Pick<EthereumWallet, 'address' | 'provider'>;
  authSubject: string | null;
  opener: HTMLElement | null;
};

export type DmxSalePresentation = {
  offers?: DmxOfferDisplay;
  config?: DmxSaleConfig;
  configError: boolean;
  controls: ReturnType<typeof dmxSaleControls>;
  actionPending: boolean;
  recovering: boolean;
  stripeBusy: boolean;
  walletMutationPending: boolean;
  vending: Pick<ComponentProps<typeof DmxVendingPreview>, 'reveal' | 'renderReveal' | 'onClose'>;
  start: (intent: DmxSaleIntent) => void;
};

export type DmxSaleRuntimeProps = DmxSalePageProps & {
  selectedQuantity: number;
  pendingIntent: DmxSaleIntent | null;
  onIntentHandled: (intent: DmxSaleIntent) => boolean;
  onPresentation: (presentation: DmxSalePresentation | null) => void;
};

export function dmxSaleOffer(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined, configError = false, selectedQuantity = 1) {
  const testnet = chainId === 11155111;
  const openingQuote = !config && (testnet || !configError);
  const max = Math.max(1, Math.min(DMX_SALE_MAX_QUANTITY, config?.remaining ?? (openingQuote ? DMX_SALE_MAX_QUANTITY : 1)));
  const storefrontVisible = chainId !== 1 || config?.storefrontVisible === true;
  return {
    chainId, config, testnet, openingQuote, max, storefrontVisible,
    quantity: Math.min(max, selectedQuantity),
    showControls: testnet || max > 1,
    unitPriceWei: config?.priceWei ?? (openingQuote ? testnet ? DMX_SALE_PRICE_WEI : DMX_MAINNET_MINT_PRICE_WEI : '0'),
    saleAvailable: config ? storefrontVisible && config.saleOpen && config.remaining > 0 : openingQuote,
    status: !config ? (configError ? 'Unavailable' : null) : !storefrontVisible || !config.controllerAddress ? 'Mint unavailable'
      : config.remaining === 0 ? 'Sold out' : !config.saleOpen ? 'Minting is paused' : null,
  };
}

type DmxPurchaseState = {
  owner: string | null;
  busy: boolean;
  revealing: boolean;
  recoveryNeeded: boolean;
  offers?: Pick<DmxOfferDisplay, 'selection' | 'review'>;
  unitAmountCents: number;
};

export function dmxSaleControls(offer: ReturnType<typeof dmxSaleOffer>, wallet: Pick<EthereumWallet, 'ready' | 'status'>,
  runtime?: DmxPurchaseState) {
  const { chainId, config, testnet, openingQuote, storefrontVisible, saleAvailable, unitPriceWei } = offer;
  const busy = runtime?.busy ?? false;
  const disconnected = Boolean(runtime && !runtime.owner);
  const connectForInventory = disconnected && storefrontVisible && Boolean(config?.controllerAddress && (!config.saleOpen || config.remaining === 0));
  const connectWallet = connectForInventory || (disconnected && config?.v3 && saleAvailable);
  const mintAction: DmxSaleIntent['mintAction'] = connectWallet ? 'connect' : runtime?.recoveryNeeded ? 'recover' : 'mint';
  const disabled = busy || !saleAvailable;
  const reviewRequired = Boolean(runtime && config?.v3 && (!runtime.offers?.selection || runtime.offers.review));
  const actionDisabled = busy || (mintAction === 'connect' ? !wallet.ready || wallet.status !== 'disconnected'
    : mintAction === 'mint' && (!saleAvailable || reviewRequired));
  const checkoutDisabled = disabled || (!openingQuote && !config?.stripeCheckout?.enabled);
  return {
    disabled, actionDisabled, checkoutDisabled, mintAction,
    actionLabel: mintAction === 'connect' ? 'Connect wallet' : mintAction === 'recover' ? 'Check previous mint' : undefined,
    showPurchaseAttention: !runtime?.revealing && wallet.status !== 'choosing' &&
      ((saleAvailable && !runtime?.recoveryNeeded && !actionDisabled) || !checkoutDisabled),
    showStripePaymentButton: openingQuote || testnet || Boolean(config?.stripeCheckout?.enabled && saleAvailable),
    showPrice: (openingQuote || Boolean(config?.controllerAddress)) && unitPriceWei !== '0' && !connectForInventory && !runtime?.recoveryNeeded,
    unitAmountCents: runtime?.unitAmountCents ?? config?.stripeCheckout?.unitAmountCents ?? dmxStripeNetwork(chainId).unitAmountCentsDefault,
  };
}
