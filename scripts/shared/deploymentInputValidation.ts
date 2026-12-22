import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  BOX_MINTER_MAX_DISCOUNT_MINTS_PER_WALLET,
  BOX_MINTER_MAX_SAFE_MINTS_PER_TX,
  BOX_MINTER_MIN_DISCOUNT_MINTS_PER_WALLET,
} from '../../shared/boxMinterProtocol.ts';
import type { DeploymentRegistryDrop } from '../../shared/deploymentRegistry.ts';
import { normalizeAndValidateMetadataBaseInput } from './deploymentRegistryValidation.ts';

export function requireIntegerInRange(args: {
  value: number;
  label: string;
  min: number;
  max?: number;
}): number {
  const n = Number(args.value);
  if (!Number.isInteger(n) || n < args.min || (typeof args.max === 'number' && n > args.max)) {
    const range = typeof args.max === 'number' ? `${args.min}..${args.max}` : `>= ${args.min}`;
    throw new Error(`Invalid ${args.label}: ${args.value} (expected an integer in ${range})`);
  }
  return n;
}

export function requireDiscountMintsPerWallet(value: number, label: string): number {
  return requireIntegerInRange({
    value,
    label,
    min: BOX_MINTER_MIN_DISCOUNT_MINTS_PER_WALLET,
    max: BOX_MINTER_MAX_DISCOUNT_MINTS_PER_WALLET,
  });
}

function mintPriceLamports(sol: number, field: string): bigint {
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  if (!Number.isFinite(sol) || !Number.isSafeInteger(lamports) || lamports <= 0) {
    throw new Error(`NEW_DROP.onchain.${field} must round to a positive, safe integer number of lamports.`);
  }
  return BigInt(lamports);
}

export function validateBoxMinterInitInputs(
  drop: Pick<DeploymentRegistryDrop,
    'maxPerTx' | 'priceSol' | 'discountPriceSol' | 'namePrefix' | 'figureNamePrefix' | 'symbol' | 'metadataBase'
  >,
): { priceLamports: bigint; discountPriceLamports: bigint } {
  requireIntegerInRange({
    value: drop.maxPerTx,
    label: 'NEW_DROP.onchain.maxPerTx',
    min: 1,
    max: BOX_MINTER_MAX_SAFE_MINTS_PER_TX,
  });
  const priceLamports = mintPriceLamports(drop.priceSol, 'priceSol');
  const discountPriceLamports = mintPriceLamports(drop.discountPriceSol, 'discountPriceSol');
  if (discountPriceLamports > priceLamports) {
    throw new Error('NEW_DROP.onchain.discountPriceSol must be less than or equal to priceSol after rounding to lamports.');
  }

  for (const [field, limit] of [
    ['namePrefix', 8],
    ['figureNamePrefix', 12],
    ['symbol', 10],
    ['metadataBase', 96],
  ] as const) {
    const bytes = Buffer.byteLength(drop[field], 'utf8');
    if (bytes > limit) {
      throw new Error(`NEW_DROP.onchain.${field} must be at most ${limit} UTF-8 bytes (got ${bytes}).`);
    }
  }
  const base = normalizeAndValidateMetadataBaseInput(drop.metadataBase);
  if (
    !/^(?:https?|ipfs):\/\//.test(base) ||
    /\p{White_Space}/u.test(base) ||
    /\/(?:collection|r?[bf][0-9]+)$/.test(base)
  ) {
    throw new Error('NEW_DROP.onchain.metadataBase must use a lowercase scheme and point to a drop root without whitespace.');
  }
  return { priceLamports, discountPriceLamports };
}
