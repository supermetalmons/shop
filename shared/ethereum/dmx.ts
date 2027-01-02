import * as cards from './tarotCards.generated.ts';

export const DMX_MAX_CARDS = 999_999;
export const DMX_RECEIPT_OFFSET = 999_999;
const DMX_REDEMPTION_RECEIPT_OFFSET = 1_000_776;
const DMX_MAX_BATCH_SIZE = 50;

type Uint = number | bigint;
export type DMXMintQuote = { authorizationId: string; recipient: string; deadline: Uint };
export type DMXRedemptionQuote = {
  orderId: Uint; wallet: string; recipient: string; fee: Uint; deadline: Uint; configId: Uint;
};

export function dmxRedemptionReceiptTokenId(cardId: Uint): bigint {
  if (typeof cardId === 'number' && !Number.isSafeInteger(cardId) || cardId < 1 || cardId > DMX_MAX_CARDS) {
    throw new Error('Invalid DMX card ID');
  }
  return BigInt(cardId) + BigInt(DMX_REDEMPTION_RECEIPT_OFFSET);
}

function requireCardIds(cardIds: readonly Uint[], minimum: number, allowEmpty = false): void {
  if ((!allowEmpty && cardIds.length === 0) || cardIds.length > DMX_MAX_BATCH_SIZE ||
    cardIds.some(id => typeof id === 'number' && !Number.isSafeInteger(id) || id < minimum || id > DMX_MAX_CARDS) ||
    new Set(cardIds.map(String)).size !== cardIds.length) throw new Error('Invalid DMX card IDs');
}

export function encodeDmxMintTo(recipient: string, cardIds: readonly Uint[]): string {
  requireCardIds(cardIds, 1);
  return cards.mintTo.encode(recipient, cardIds);
}

export function encodeDmxMintToAuthorized(cardIds: readonly Uint[], quote: DMXMintQuote, signature: string): string {
  requireCardIds(cardIds, 1);
  return cards.mintToAuthorized.encode(cardIds, quote, signature);
}

export function encodeDmxRedeem(inputCardIds: readonly Uint[], outputCardIds: readonly Uint[],
  quote: DMXRedemptionQuote, signature: string): string {
  requireCardIds(inputCardIds, 1);
  requireCardIds(outputCardIds, 778, true);
  return cards.redeem.encode(inputCardIds, outputCardIds, quote, signature);
}
