import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import bs58 from 'bs58';

const directory = 'assets/discount-proofs/v1';
const count = 32;

function bucketFor(address: string): number {
  if (address.length < 32 || address.length > 44) throw new Error('Invalid discount wallet address');
  const bytes = bs58.decode(address);
  if (bytes.length !== 32) throw new Error('Invalid discount wallet address');
  return Math.floor(bytes[0] * count / 256);
}

function path(family: string, root: string, bucket: number): string {
  return `${directory}/${family}/${root}/${bucket}.json`;
}

export const discountProofFiles = { directory, count, bucketFor, path } as const;

export function isDiscountProof(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(node => typeof node === 'string' && /^[0-9a-f]{64}$/.test(node));
}

export function discountProofRoot(address: string, proof: readonly string[]): string {
  let hash = bytesToHex(sha256(bs58.decode(address)));
  for (const sibling of proof) {
    hash = bytesToHex(sha256(hexToBytes(hash < sibling ? hash + sibling : sibling + hash)));
  }
  return hash;
}
