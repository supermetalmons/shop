import { DMX_DISCOUNT_PATH, validDmxDiscountQuote, type DmxDiscountQuote, type DmxDiscountScope } from '../ethereum/dmxDiscounts.ts';
import {
  DMX_MAINNET_COLLECTION, DMX_MAINNET_SALE_STATE_PATH, DMX_SALE_MAX_QUANTITY, DMX_SALE_MAX_REMAINING,
  dmxSalePaths, validDmxUnitPrice, type DmxSaleChainId, type DmxSaleConfig, type DmxSaleInventory,
} from '../ethereum/dmxSale.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { isTarotTokenId } from '../ethereum/tarotCard.ts';
import { ethereumCount, isEthereumHash } from '../ethereum/validation.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { isRecord } from './validation.ts';

export class DmxInvalidConfig extends Error {}

function address(value: unknown) {
  const normalized = normalizeEthereumAddress(value);
  return normalized && !/^0x0{40}$/.test(normalized) ? normalized : null;
}

function config(value: unknown, chainId: DmxSaleChainId): DmxSaleConfig {
  if (!isRecord(value)) throw new DmxInvalidConfig('Invalid DMX card sale configuration.');
  const collectionAddress = address(value.collectionAddress);
  const controllerAddress = address(value.controllerAddress);
  const hasPurchases = chainId === 1 ? value.hasPurchases : undefined;
  const storefrontVisible = chainId === 1 ? value.storefrontVisible : undefined;
  if (value.chainId !== chainId || !collectionAddress || chainId === 1 && collectionAddress !== DMX_MAINNET_COLLECTION ||
    value.controllerAddress !== null && !controllerAddress || typeof value.saleOpen !== 'boolean' ||
    !validDmxUnitPrice(value.priceWei, value.saleOpen) || value.saleOpen && !controllerAddress ||
    value.v3 !== undefined && (chainId !== 1 || value.v3 !== true || !controllerAddress) ||
    storefrontVisible !== undefined && typeof storefrontVisible !== 'boolean' ||
    hasPurchases !== undefined && (typeof hasPurchases !== 'boolean' || hasPurchases && (!controllerAddress || value.priceWei === '0')) ||
    value.maxQuantity !== DMX_SALE_MAX_QUANTITY || !ethereumCount(value.remaining, DMX_SALE_MAX_REMAINING)) {
    throw new DmxInvalidConfig('Invalid DMX card sale configuration.');
  }
  const sale: DmxSaleConfig = {
    chainId, collectionAddress, controllerAddress, priceWei: value.priceWei,
    maxQuantity: value.maxQuantity, remaining: value.remaining, saleOpen: value.saleOpen,
  };
  if (value.v3) sale.v3 = true;
  if (hasPurchases !== undefined) sale.hasPurchases = hasPurchases;
  if (storefrontVisible !== undefined) sale.storefrontVisible = storefrontVisible;
  const stripe = value.stripeCheckout;
  if (stripe !== undefined) {
    if (!isRecord(stripe) || typeof stripe.enabled !== 'boolean' || typeof stripe.unitAmountCents !== 'number' ||
      !Number.isInteger(stripe.unitAmountCents) || stripe.unitAmountCents < 50 || stripe.unitAmountCents > 99_999_999) {
      throw new DmxInvalidConfig('Invalid DMX payment configuration.');
    }
    sale.stripeCheckout = { enabled: stripe.enabled, unitAmountCents: stripe.unitAmountCents };
  }
  return sale;
}

type InventoryRequest = {
  cursor: string | null;
  expectedIds: number[];
  expectedOnly: boolean;
  allowLegacyPage?: boolean;
};
export type DmxInventoryPage = Omit<DmxSaleInventory, 'observedBlockHash'> & { observedBlockHash?: string };

function inventory(value: unknown, request: InventoryRequest): DmxInventoryPage | null {
  if (!isRecord(value)) return null;
  const { observedBlock, observedBlockHash, nextCursor } = value;
  if (!ethereumCount(observedBlock) ||
    !(request.allowLegacyPage && observedBlockHash === undefined || isEthereumHash(observedBlockHash)) ||
    !Array.isArray(value.items) || nextCursor !== null && (typeof nextCursor !== 'string' ||
      !nextCursor.length || nextCursor.length > 4096 || request.expectedOnly)) return null;
  if (nextCursor && nextCursor === request.cursor) throw new Error('Invalid DMX inventory pagination.');
  const items = [];
  for (const item of value.items) {
    if (!isRecord(item) || !isTarotTokenId(item.tokenId) ||
      request.expectedOnly && !request.expectedIds.includes(item.tokenId)) return null;
    items.push({ tokenId: item.tokenId });
  }
  return { items, nextCursor, observedBlock, ...(observedBlockHash && { observedBlockHash: observedBlockHash.toLowerCase() }) };
}

type DiscountRequest = { wallet: string; config: DmxDiscountScope } | { hidden: true };

function discounts(value: unknown, request: DiscountRequest): DmxDiscountQuote | DmxSaleConfig | null {
  if ('hidden' in request) {
    const sale = config(value, 1);
    return sale.storefrontVisible === false && !sale.controllerAddress ? sale : null;
  }
  return validDmxDiscountQuote(value, request.config, request.wallet) ? value : null;
}

function networkRoutes(chainId: DmxSaleChainId) {
  const paths = dmxSalePaths(chainId);
  return {
    config: { ...ethereumRoute('GET', paths.config, (value, _request: undefined) => config(value, chainId)), chainId, kind: 'config' },
    inventory: { ...ethereumRoute('GET', paths.inventory, inventory), chainId, kind: 'inventory' },
  } as const;
}

export const dmxSaleRoutes = {
  11155111: networkRoutes(11155111),
  1: {
    ...networkRoutes(1),
    state: { ...ethereumRoute('GET', DMX_MAINNET_SALE_STATE_PATH, (value, _request: undefined) => config(value, 1)), chainId: 1, kind: 'state' },
    discounts: { ...ethereumRoute('GET', DMX_DISCOUNT_PATH, discounts), chainId: 1, kind: 'discounts' },
  },
} as const;
