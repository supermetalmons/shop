import { EthereumApiError } from './apiError.ts';
import type { EthereumPreparedTransaction } from './api.ts';
import { dmxRedemptionReceiptTokenId } from './dmx.ts';
import type { DmxSaleChainId } from './dmxSale.ts';
import { dmxStripeNetwork } from './dmxStripe.ts';
import { normalizeEthereumAddress } from './protocol.ts';
import { isTarotTokenId } from './tarotCard.ts';

export const DMX_REDEMPTION_MAX_ITEMS = 24;
export const DMX_REDEMPTION_MAX_ORDER_ID = 2_147_483_647;
export const DMX_REDEMPTION_PATHS = {
  prepare: '/ethereum/dmx/redemption/prepare',
  confirm: '/ethereum/dmx/redemption/confirm',
  status: '/ethereum/dmx/redemption/status',
} as const;

export type DmxRedemptionProof = {
  chainId: DmxSaleChainId; collectionAddress: string; orderId: number; cardIds: number[];
  receiptTokenIds: string[]; transactionHash: string; blockNumber: number; blockHash: string;
};
export type DmxRedemptionQuote = {
  orderId: number; wallet: string; recipient: string; fee: 0; deadline: number; configId: 0;
};
export type DmxRedemptionPrepareRequest = {
  chainId: DmxSaleChainId; tokenIds: string[]; addressId: string; requestId: string;
};
export type DmxRedemptionPrepareResponse = {
  orderId: number; requestId: string; expiresAtMs: number; quote: DmxRedemptionQuote;
  signature: string; transaction: EthereumPreparedTransaction;
};
export type DmxRedemptionConfirmRequest = { chainId: DmxSaleChainId; orderId: number; transactionHash: string };
export type DmxRedemptionStatus = {
  chainId: DmxSaleChainId; orderId: number; requestId: string; tokenIds: string[];
  state: 'prepared' | 'pending' | 'confirmed' | 'failed'; expiresAtMs: number;
  transactionHash: string | null; finalized: boolean; orderPublished: boolean;
};

export function isDmxRedemptionRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isDmxRedemptionTokenId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,2}$/.test(value) && isTarotTokenId(Number(value));
}

export function validDmxRedemptionIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= DMX_REDEMPTION_MAX_ITEMS &&
    new Set(value).size === value.length && value.every(isDmxRedemptionTokenId);
}

export function decodeDmxRedemptionTokenIds(json: string): string[] {
  const ids: unknown = JSON.parse(json);
  if (!validDmxRedemptionIds(ids) || JSON.stringify(ids) !== json) {
    throw new EthereumApiError('unavailable', 'Stored DMX redemption is invalid.');
  }
  return ids;
}

export function parseDmxRedemptionProof(value: unknown): DmxRedemptionProof | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.chainId !== 1 && raw.chainId !== 11155111) return null;
  const collectionAddress = normalizeEthereumAddress(raw.collectionAddress);
  const hash = (item: unknown): item is string => typeof item === 'string' && /^0x[0-9a-f]{64}$/i.test(item);
  if (collectionAddress !== dmxStripeNetwork(raw.chainId).collectionAddress ||
    !Number.isSafeInteger(raw.orderId) || Number(raw.orderId) < 1 ||
    !Array.isArray(raw.cardIds) || !raw.cardIds.length || raw.cardIds.length > DMX_REDEMPTION_MAX_ITEMS ||
    !raw.cardIds.every(isTarotTokenId) || new Set(raw.cardIds).size !== raw.cardIds.length ||
    !Array.isArray(raw.receiptTokenIds) || raw.receiptTokenIds.length !== raw.cardIds.length ||
    raw.receiptTokenIds.some((id, index) => id !== String(dmxRedemptionReceiptTokenId((raw.cardIds as number[])[index]))) ||
    !hash(raw.transactionHash) || !hash(raw.blockHash) || !Number.isSafeInteger(raw.blockNumber) || Number(raw.blockNumber) < 0) return null;
  return { chainId: raw.chainId, collectionAddress, orderId: Number(raw.orderId), cardIds: [...raw.cardIds],
    receiptTokenIds: [...raw.receiptTokenIds] as string[], transactionHash: raw.transactionHash.toLowerCase(),
    blockNumber: Number(raw.blockNumber), blockHash: raw.blockHash.toLowerCase() };
}
