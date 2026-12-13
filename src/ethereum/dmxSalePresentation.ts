import type { ComponentProps, ReactNode } from 'react';
import { DMX_MAINNET_MINT_PRICE_WEI, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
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
  disabled: boolean;
  actionDisabled: boolean;
  checkoutDisabled: boolean;
  showPurchaseAttention: boolean;
  showStripePaymentButton: boolean;
  showPrice: boolean;
  actionLabel?: string;
  mintAction: DmxSaleIntent['mintAction'];
  actionPending: boolean;
  recovering: boolean;
  stripeBusy: boolean;
  unitAmountCents: number;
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
    testnet, openingQuote, max, storefrontVisible,
    quantity: Math.min(max, selectedQuantity),
    showControls: testnet || max > 1,
    unitPriceWei: config?.priceWei ?? (openingQuote ? testnet ? DMX_SALE_PRICE_WEI : DMX_MAINNET_MINT_PRICE_WEI : '0'),
    saleAvailable: config ? storefrontVisible && config.saleOpen && config.remaining > 0 : openingQuote,
    status: !config ? (configError ? 'Unavailable' : null) : !storefrontVisible || !config.controllerAddress ? 'Mint unavailable'
      : config.remaining === 0 ? 'Sold out' : !config.saleOpen ? 'Minting is paused' : null,
  };
}
