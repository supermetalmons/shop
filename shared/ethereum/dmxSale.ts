export const DMX_SALE_PATHS = {
  config: '/ethereum/dmx-sale/config',
  inventory: '/ethereum/dmx-sale/inventory',
} as const;

export const DMX_SALE_PRICE_WEI = '1000000000000000';
export const DMX_SALE_MAX_QUANTITY = 15;
const maxUnitPrice = ((1n << 256n) - 1n) / BigInt(DMX_SALE_MAX_QUANTITY);

export function validDmxUnitPrice(value: unknown, saleOpen: boolean): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) &&
    BigInt(value) <= maxUnitPrice && (!saleOpen || value !== '0');
}

export type DmxSaleConfig = {
  chainId: 11155111;
  collectionAddress: string;
  controllerAddress: string | null;
  priceWei: string;
  maxQuantity: number;
  remaining: number;
  saleOpen: boolean;
};

export type DmxSaleInventory = { items: { tokenId: number }[]; nextCursor: string | null; observedBlock: number };
