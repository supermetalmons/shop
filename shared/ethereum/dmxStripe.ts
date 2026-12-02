import { normalizeStripeUnitAmountCents, STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT } from '../stripeCheckoutCore.ts';
import { normalizeEthereumAddress } from './protocol.ts';
import { isTarotTokenId } from './tarotCard.ts';
import { DMX_CLAIM_FENCE } from './dmxSepoliaClaimFence.ts';

export const DMX_STRIPE_DROP_ID = 'divination_machina_x_testnet';
export const DMX_STRIPE_FULFILLMENT_MODE = 'dmx_physical';

export type DmxStripeIdentity = {
  chainId: 11155111;
  collectionAddress: string;
  controllerAddress: string;
};

export type DmxStripeCheckoutProduct = DmxStripeIdentity & {
  kind: typeof DMX_STRIPE_FULFILLMENT_MODE;
  dropId: typeof DMX_STRIPE_DROP_ID;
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
  if (raw.chainId !== 11155111 || !collectionAddress || !controllerAddress ||
    /^0x0{40}$/.test(collectionAddress) || /^0x0{40}$/.test(controllerAddress)) return null;
  return { chainId: 11155111, collectionAddress, controllerAddress };
}

export function resolveDmxStripeCheckoutProduct(input: {
  enabled?: string;
  unitAmountCents?: string;
  collectionAddress?: string;
  controllerAddress?: string;
}): DmxStripeCheckoutProduct | null {
  const identity = parseDmxStripeIdentity({ chainId: 11155111, ...input });
  const unitAmountCents = normalizeStripeUnitAmountCents(input.unitAmountCents ?? STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT);
  if (!identity || identity.collectionAddress !== DMX_CLAIM_FENCE.collection || unitAmountCents === null) return null;
  return { ...identity, kind: DMX_STRIPE_FULFILLMENT_MODE, dropId: DMX_STRIPE_DROP_ID,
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
