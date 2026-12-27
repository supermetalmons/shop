import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { isRecord } from '../api/validation.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import { ethereumCount } from './validation.ts';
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

function count(value: unknown, max = DMX_SALE_MAX_REMAINING): value is number {
  return ethereumCount(value, max);
}

export type DmxDiscountScope = Pick<DmxSaleConfig, 'chainId' | 'controllerAddress'> & { priceWei: string | null };

export function validDmxDiscountQuote(value: unknown, config: DmxDiscountScope, wallet: string): value is DmxDiscountQuote {
  if (!isRecord(value)) return false;
  const { chainId, controllerAddress, blockNumber, blockHash, revision, allowance, used, remaining, globalRemaining, priceWei, offers } = value;
  if (chainId !== 1 || chainId !== config.chainId || !config.controllerAddress || controllerAddress !== config.controllerAddress ||
    value.wallet !== wallet.toLowerCase() || !/^0x[0-9a-f]{40}$/.test(value.wallet) || !/^0x[0-9a-f]{40}$/.test(controllerAddress) ||
    !isPositiveSafeInteger(blockNumber) || typeof blockHash !== 'string' || !hash.test(blockHash) ||
    typeof revision !== 'string' || !/^[1-9][0-9]{0,77}$/.test(revision) || BigInt(revision) >= 1n << 256n ||
    !count(allowance) || !count(used) || !count(remaining) || globalRemaining !== undefined && !count(globalRemaining) ||
    !validDmxUnitPrice(priceWei, true) || config.priceWei !== null && priceWei !== config.priceWei ||
    !Array.isArray(offers) || offers.length > DMX_TIER_COUNT) return false;
  const seen = new Set<number>();
  let previous: DmxDiscountOffer | undefined;
  for (const offer of offers) {
    if (!isRecord(offer)) return false;
    const { tierId, unitPriceWei, maxQuantity, tierRemaining, proof, root } = offer;
    if (!count(tierId, DMX_TIER_COUNT - 1) || seen.has(tierId) || !validDmxUnitPrice(unitPriceWei, true) ||
      BigInt(unitPriceWei) >= BigInt(priceWei) || !isPositiveSafeInteger(maxQuantity) ||
      tierRemaining !== undefined && !count(tierRemaining) ||
      maxQuantity > Math.min(DMX_SALE_MAX_QUANTITY, remaining, allowance - used,
        globalRemaining ?? DMX_SALE_MAX_REMAINING, tierRemaining ?? DMX_SALE_MAX_REMAINING) ||
      typeof root !== 'string' || !validDmxProof(dmxDiscountLeaf(chainId, controllerAddress, tierId, value.wallet), proof, root)) return false;
    const current = { tierId, unitPriceWei, maxQuantity, tierRemaining, proof, root };
    if (previous && compareDmxOffers(previous, current) >= 0) return false;
    previous = current;
    seen.add(tierId);
  }
  return true;
}
