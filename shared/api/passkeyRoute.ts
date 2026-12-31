import { getAddress, type Address } from 'viem';
import type { PasskeyChainId } from '../passkeySafe.ts';
import { validatedRoute } from './validatedRoute.ts';
import { isRecord } from './validation.ts';

export type PasskeyWallet = { address: string; chainId: PasskeyChainId };

export function passkeyRoute<Path extends `/passkeys/${string}`, Request, Result extends object>(
  path: Path, decode: (value: unknown, request: Request) => Result | null,
) {
  return { ...validatedRoute(path, decode, 30_000), method: 'POST' as const };
}

export function isPasskeyId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value);
}

export function validAddress(value: unknown): Address | null {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value) || /^0x0{40}$/i.test(value)) return null;
  try {
    const normalized = getAddress(value);
    const digits = value.slice(2);
    if (digits !== digits.toLowerCase() && digits !== digits.toUpperCase() && normalized !== value) return null;
    return normalized;
  } catch { return null; }
}

export function isPasskeyWallet(value: unknown, chainId: PasskeyChainId = 11155111): value is PasskeyWallet {
  return isRecord(value) && value.chainId === chainId && validAddress(value.address) !== null;
}
