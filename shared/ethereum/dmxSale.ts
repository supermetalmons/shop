import mainnetBinding from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type: 'json'};
import type { DmxProduct } from './dmxProducts.ts';

export type DmxSaleChainId = DmxProduct['chainId'];
export const DMX_MAINNET_COLLECTION = mainnetBinding.contractAddress;
export const DMX_MAINNET_MINT_PRICE_WEI = '130000000000000000';
export const DMX_MAINNET_SALE_STATE_PATH = '/ethereum/dmx-sale/mainnet/state';
const sepoliaPaths = {
  config: '/ethereum/dmx-sale/config',
  inventory: '/ethereum/dmx-sale/inventory',
} as const;

const mainnetPaths = {
  config: '/ethereum/dmx-sale/mainnet/config',
  inventory: '/ethereum/dmx-sale/mainnet/inventory',
} as const;

export function dmxSalePaths(chainId: DmxSaleChainId) {
  return chainId === 1 ? mainnetPaths : sepoliaPaths;
}

export const DMX_SALE_PRICE_WEI = '1000000000000000';
export const DMX_SALE_MAX_QUANTITY = 15;
export const DMX_SALE_MAX_REMAINING = 499;
const maxUnitPrice = ((1n << 256n) - 1n) / BigInt(DMX_SALE_MAX_QUANTITY);

export function validDmxUnitPrice(value: unknown, saleOpen: boolean): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) &&
    BigInt(value) <= maxUnitPrice && (!saleOpen || value !== '0');
}

export type DmxSaleConfig = {
  v3?: true;
  chainId: DmxSaleChainId;
  collectionAddress: string;
  controllerAddress: string | null;
  priceWei: string;
  maxQuantity: number;
  remaining: number;
  saleOpen: boolean;
  storefrontVisible?: boolean;
  hasPurchases?: boolean;
  stripeCheckout?: { enabled: boolean; unitAmountCents: number };
};

export type DmxSaleInventory = {
  items: { tokenId: number }[];
  nextCursor: string | null;
  observedBlock: number;
  observedBlockHash: string;
};
