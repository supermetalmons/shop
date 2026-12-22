import { normalizeStripeUnitAmountCents, STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT } from '../stripeCheckoutCore.ts';
import { normalizeEthereumAddress } from './protocol.ts';
import { isTarotTokenId } from './tarotCard.ts';
import { DMX_CLAIM_FENCE } from './dmxSepoliaClaimFence.ts';
import { DMX_MAINNET_COLLECTION, type DmxSaleChainId } from './dmxSale.ts';
import { DMX_PRODUCTS, DMX_MAINNET_DROP_ID, DMX_SEPOLIA_DROP_ID, dmxProduct } from './dmxProducts.ts';

export const DMX_STRIPE_DROP_ID = DMX_SEPOLIA_DROP_ID;
export const DMX_STRIPE_QUOTE_HEADER = 'X-Mons-DMX-Unit-Amount-Cents';
export const DMX_CHECKOUT_GUEST_HEADER = 'X-Mons-DMX-Guest-Subject';
export const DMX_STRIPE_PRICE_CHANGED = 'The checkout price changed. Review the updated price and choose Checkout again.';
export const DMX_MAINNET_STRIPE_DROP_ID = DMX_MAINNET_DROP_ID;
export const DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS = 19_900;
export const DMX_STRIPE_FULFILLMENT_MODE = 'dmx_physical';
export type DmxStripeChainId = DmxSaleChainId;
export type DmxStripeDropId = typeof DMX_STRIPE_DROP_ID | typeof DMX_MAINNET_STRIPE_DROP_ID;

export function dmxStripeNetwork(chainId: DmxStripeChainId): {
  chainId: DmxStripeChainId; dropId: DmxStripeDropId; livemode: boolean; stripeMode: 'live' | 'test';
  collectionAddress: string; unitAmountCentsDefault: number;
} {
  const product = dmxProduct(chainId);
  return product.chainId === 1
    ? { ...product, livemode: true, stripeMode: 'live' as const,
      collectionAddress: DMX_MAINNET_COLLECTION, unitAmountCentsDefault: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS }
    : { ...product, livemode: false, stripeMode: 'test' as const,
      collectionAddress: DMX_CLAIM_FENCE.collection, unitAmountCentsDefault: STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT };
}

export function dmxStripeChainIdForDropId(dropId: unknown): DmxStripeChainId | null {
  return dropId === DMX_MAINNET_STRIPE_DROP_ID ? DMX_PRODUCTS.mainnet.chainId
    : dropId === DMX_STRIPE_DROP_ID ? DMX_PRODUCTS.sepolia.chainId : null;
}

export function isDmxStripeDropId(dropId: unknown): dropId is DmxStripeDropId {
  return dmxStripeChainIdForDropId(dropId) !== null;
}

export function isDmxStripeSessionId(sessionId: unknown, chainId?: DmxStripeChainId): sessionId is string {
  return typeof sessionId === 'string' && (chainId === 1 ? /^cs_live_[A-Za-z0-9_]{1,240}$/
    : chainId === 11155111 ? /^cs_test_[A-Za-z0-9_]{1,240}$/ : /^cs_(?:test|live)_[A-Za-z0-9_]{1,240}$/).test(sessionId);
}

export type DmxStripeIdentity = {
  chainId: DmxStripeChainId;
  collectionAddress: string;
  controllerAddress: string;
};

export type DmxStripeCheckoutProduct = DmxStripeIdentity & {
  kind: typeof DMX_STRIPE_FULFILLMENT_MODE;
  dropId: DmxStripeDropId;
  enabled: boolean;
  unitAmountCents: number;
};

export type DmxStripeAllocation = DmxStripeIdentity & {
  cardIds: number[];
  orderId: string;
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
};

export type DmxStripeAllocationResult = { status: 'pending' } | { status: 'failed' | 'attention'; reason: string } |
  ({ status: 'ready' } & Omit<DmxStripeAllocation, keyof DmxStripeIdentity>);

export function parseDmxStripeIdentity(value: unknown): DmxStripeIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const collectionAddress = normalizeEthereumAddress(raw.collectionAddress);
  const controllerAddress = normalizeEthereumAddress(raw.controllerAddress);
  if ((raw.chainId !== 1 && raw.chainId !== 11155111) || !collectionAddress || !controllerAddress ||
    /^0x0{40}$/.test(collectionAddress) || /^0x0{40}$/.test(controllerAddress) || collectionAddress === controllerAddress) return null;
  return { chainId: raw.chainId, collectionAddress, controllerAddress };
}

export function resolveDmxStripeCheckoutProduct(input: {
  chainId?: DmxStripeChainId;
  enabled?: string;
  unitAmountCents?: string;
  collectionAddress?: string;
  controllerAddress?: string;
}): DmxStripeCheckoutProduct | null {
  const identity = parseDmxStripeIdentity({ chainId: 11155111, ...input });
  if (!identity) return null;
  const network = dmxStripeNetwork(identity.chainId);
  const unitAmountCents = normalizeStripeUnitAmountCents(input.unitAmountCents ?? network.unitAmountCentsDefault);
  if (identity.collectionAddress !== network.collectionAddress || unitAmountCents === null) return null;
  return { ...identity, kind: DMX_STRIPE_FULFILLMENT_MODE, dropId: network.dropId,
    enabled: input.enabled === 'true', unitAmountCents };
}

export function parseDmxStripeAllocation(value: unknown): DmxStripeAllocation | null {
  const identity = parseDmxStripeIdentity(value);
  if (!identity || !value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const hash = (entry: unknown): entry is string => typeof entry === 'string' && /^0x[0-9a-f]{64}$/i.test(entry);
  if (!Array.isArray(raw.cardIds) || !raw.cardIds.length || raw.cardIds.length > 15 ||
    !raw.cardIds.every(isTarotTokenId) || new Set(raw.cardIds).size !== raw.cardIds.length ||
    !hash(raw.orderId) || !hash(raw.transactionHash) || !hash(raw.blockHash) ||
    !Number.isSafeInteger(raw.blockNumber) || Number(raw.blockNumber) < 0) return null;
  return { ...identity, cardIds: [...raw.cardIds], orderId: raw.orderId.toLowerCase(),
    transactionHash: raw.transactionHash.toLowerCase(), blockNumber: Number(raw.blockNumber), blockHash: raw.blockHash.toLowerCase() };
}
