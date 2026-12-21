import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { encodeAbi } from './abi.ts';
import { DMX_SALE_MAX_QUANTITY, DMX_SALE_MAX_REMAINING, validDmxUnitPrice, type DmxSaleConfig } from './dmxSale.ts';

export const DMX_DISCOUNT_PATH = '/ethereum/dmx-sale/mainnet/discounts';
export const DMX_TIER_COUNT = 8;
export type DmxDiscountOffer = {tierId: number; unitPriceWei: string; maxQuantity: number; tierRemaining?: number; proof: string[]; root: string};
export type DmxDiscountQuote = {
  chainId: number; controllerAddress: string; wallet: string; blockNumber: number; blockHash: string; revision: string; allowance: number;
  globalRemaining?: number; used: number; priceWei: string; remaining: number; offers: DmxDiscountOffer[];
};

export function dmxDiscountLeaf(chainId: number, controller: string, tierId: number, wallet: string) {
  const encoded = encodeAbi(['uint256', 'address', 'uint256', 'address'], [chainId, controller, tierId, wallet]);
  return '0x' + bytesToHex(keccak_256(keccak_256(hexToBytes(encoded.slice(2)))));
}

function dmxDiscountPair(left: string, right: string) {
  const [a, b] = left < right ? [left, right] : [right, left];
  return '0x' + bytesToHex(keccak_256(concatBytes(hexToBytes(a.slice(2)), hexToBytes(b.slice(2)))));
}

const hash = /^0x[0-9a-f]{64}$/;
export function validDmxProof(leaf: string, proof: unknown, root: string): proof is string[] {
  return typeof root === 'string' && hash.test(root) && hash.test(leaf) && Array.isArray(proof) && proof.length <= 32 &&
    proof.every(value => typeof value === 'string' && hash.test(value)) && proof.reduce(dmxDiscountPair, leaf) === root;
}

export function compareDmxOffers(a: DmxDiscountOffer, b: DmxDiscountOffer) {
  const diff = BigInt(a.unitPriceWei) - BigInt(b.unitPriceWei);
  return diff === 0n ? a.tierId - b.tierId : diff < 0n ? -1 : 1;
}

export function validDmxDiscountQuote(value: unknown, config: DmxSaleConfig, wallet: string): value is DmxDiscountQuote {
  const q = value as DmxDiscountQuote | null;
  if (!q || q.chainId !== 1 || q.chainId !== config.chainId || !config.controllerAddress ||
    q.controllerAddress !== config.controllerAddress || q.wallet !== wallet.toLowerCase() ||
    !/^0x[0-9a-f]{40}$/.test(q.wallet) || !/^0x[0-9a-f]{40}$/.test(q.controllerAddress) ||
    !Number.isSafeInteger(q.blockNumber) || q.blockNumber <= 0 || typeof q.blockHash !== 'string' || !hash.test(q.blockHash) ||
    typeof q.revision !== 'string' || !/^[1-9][0-9]{0,77}$/.test(q.revision) || BigInt(q.revision) >= 1n << 256n ||
    ![q.allowance, q.used, q.remaining, q.globalRemaining ?? 0].every(n => Number.isInteger(n) && n >= 0 && n <= DMX_SALE_MAX_REMAINING) ||
    q.priceWei !== config.priceWei || !validDmxUnitPrice(q.priceWei, true) ||
    !Array.isArray(q.offers) || q.offers.length > DMX_TIER_COUNT) return false;
  const seen = new Set<number>();
  return q.offers.every((offer, i) => {
    if (!offer || !Number.isInteger(offer.tierId) || offer.tierId < 0 || offer.tierId >= DMX_TIER_COUNT ||
      seen.has(offer.tierId) || !validDmxUnitPrice(offer.unitPriceWei, true) || BigInt(offer.unitPriceWei) >= BigInt(q.priceWei) ||
      !Number.isInteger(offer.maxQuantity) || offer.maxQuantity < 1 ||
      offer.tierRemaining !== undefined && (!Number.isInteger(offer.tierRemaining) || offer.tierRemaining > DMX_SALE_MAX_REMAINING) ||
      offer.maxQuantity > Math.min(DMX_SALE_MAX_QUANTITY, q.remaining, q.allowance - q.used,
        q.globalRemaining ?? DMX_SALE_MAX_REMAINING, offer.tierRemaining ?? DMX_SALE_MAX_REMAINING) ||
      i > 0 && compareDmxOffers(q.offers[i - 1], offer) >= 0) return false;
    seen.add(offer.tierId);
    return validDmxProof(dmxDiscountLeaf(q.chainId, q.controllerAddress, offer.tierId, q.wallet), offer.proof, offer.root);
  });
}
