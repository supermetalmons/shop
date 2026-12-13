import { compareDmxOffers, DMX_TIER_COUNT, dmxDiscountLeaf, validDmxProof, type DmxDiscountOffer, type DmxDiscountQuote } from '../../../../shared/ethereum/dmxDiscounts.js';
import { DMX_SALE_MAX_QUANTITY, validDmxUnitPrice } from '../../../../shared/ethereum/dmxSale.js';
import { EthereumApiError } from './ethereumError.js';

export function invalidDiscount(): never {
  throw new EthereumApiError('unavailable', 'Could not verify your DMX discount. Please try again.');
}

export function discountCount(value: unknown) {
  if (typeof value !== 'bigint' || value > 499n || value < 0n) return invalidDiscount();
  return Number(value);
}

export async function dmxOffers(db: Pick<D1Database, 'prepare'>, quote: Omit<DmxDiscountQuote, 'offers'>,
  budget: number, tiers: unknown): Promise<DmxDiscountOffer[]> {
  if (!Array.isArray(tiers) || tiers.length !== DMX_TIER_COUNT) return invalidDiscount();
  const offers = await Promise.all(tiers.map(async (tier, tierId) => {
    if (!Array.isArray(tier) || tier.length !== 5) return invalidDiscount();
    const [root, price, cap, enabled, used] = tier;
    const tierRemaining = discountCount(cap) - discountCount(used);
    const maxQuantity = Math.min(DMX_SALE_MAX_QUANTITY, quote.remaining, quote.allowance - quote.used, budget, tierRemaining);
    if (!enabled || maxQuantity <= 0) return null;
    const unitPriceWei = String(price);
    if (!validDmxUnitPrice(unitPriceWei, true) || BigInt(price) >= BigInt(quote.priceWei)) return invalidDiscount();
    const leaf = dmxDiscountLeaf(1, quote.controllerAddress, tierId, quote.wallet);
    const row = await db.prepare(`SELECT json_extract(proofs, ?) AS proof FROM dmx_discount_proofs
      WHERE controller_address=? AND tier_id=? AND root=? AND shard=?`)
      .bind('$.' + leaf, quote.controllerAddress, tierId, root, Number.parseInt(leaf.slice(2,4), 16))
      .first<{proof: string | null}>();
    if (!row) return invalidDiscount();
    if (row.proof === null) return null;
    const proof: unknown = JSON.parse(row.proof);
    if (!validDmxProof(leaf, proof, root)) return invalidDiscount();
    return {tierId, tierRemaining, unitPriceWei, proof, root: String(root), maxQuantity};
  }));
  return offers.filter(offer => offer !== null).sort(compareDmxOffers);
}
