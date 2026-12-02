import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import ids from '../../releases/dmx-sale-sepolia-v1/reserved-ids.json' with { type: 'json' };

export const DMX_CLAIM_FENCE = Object.freeze({
  version: 1, chainId: 11155111, collection: '0xc465f98f824a9d4017d09ef219f3b546794e49ef', count: 499,
  poolSha256: '9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5',
});
export const DMX_CLAIM_FENCE_IDS = Object.freeze([...ids]);
export const DMX_SEPOLIA_SALE_RELAYER = '0x0af969392e7598e577c2623bbef9c141fb505c3d';
export const DMX_SEPOLIA_SALE_REVOKED_AT_MS = Date.parse('2026-12-01T12:38:09.248Z');
const selected = new Set(DMX_CLAIM_FENCE_IDS);
if (ids.length !== selected.size || selected.size !== DMX_CLAIM_FENCE.count || ids.some(id => !Number.isInteger(id) || id < 1 || id > 777) ||
  bytesToHex(sha256(JSON.stringify(ids))) !== DMX_CLAIM_FENCE.poolSha256) throw new Error('Invalid Sepolia signing fence policy.');

export function saleSigningFenced(chainId: number, contractAddress: string | null, tokenId: number): boolean {
  return chainId === DMX_CLAIM_FENCE.chainId && contractAddress === DMX_CLAIM_FENCE.collection && selected.has(tokenId);
}

export function pendingOccupancyDigest(latest: string, pending: string, entries: readonly {nonce: string; hash: string}[], parentHash?: string): string | null {
  const validNonce = (value: string) => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 2n ** 64n;
  const validHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
  if (!validNonce(latest) || !validNonce(pending) || BigInt(pending) - BigInt(latest) !== BigInt(entries.length) ||
    entries.length > 0 && !validHash(parentHash)) return null;
  const hashes = new Array<string>(entries.length);
  for (const entry of entries) {
    if (!validNonce(entry.nonce) || !validHash(entry.hash)) return null;
    const index = BigInt(entry.nonce) - BigInt(latest);
    if (index < 0n || index >= BigInt(entries.length) || hashes[Number(index)] !== undefined) return null;
    hashes[Number(index)] = entry.hash.toLowerCase();
  }
  if (new Set(hashes).size !== hashes.length) return null;
  return bytesToHex(sha256(JSON.stringify(['dmx-sepolia-pending-v1', latest, pending, entries.length ? parentHash!.toLowerCase() : null, hashes])));
}

export type DmxClaimFenceReadiness = typeof DMX_CLAIM_FENCE & {
  sponsorshipEnabled: boolean;
  signedReservedPending: number; chainRecoveryRequired: number; relayerAddress: string;
  latestNonce: string; pendingNonce: string; pendingOccupancySha256: string | null; journalNextNonce: string | null; nonceStatus: 'ready' | 'untracked' | 'retry';
  paidAllocationVersion?: 1;
  paidAllocatedPending?: number;
};
