import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import ids from '../../releases/dmx-mainnet-claim-revocation-v1/disabled-ids.json' with { type: 'json' };
import { DMX_MAINNET_COLLECTION } from './dmxSale.js';

export const DMX_MAINNET_CLAIM_FENCE = Object.freeze({
  version: 1, chainId: 1, collection: DMX_MAINNET_COLLECTION, count: 499,
  poolSha256: '9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5',
});
export const DMX_MAINNET_CLAIM_FENCE_IDS = Object.freeze([...ids]);
const selected = new Set(DMX_MAINNET_CLAIM_FENCE_IDS);
const firstRevocation = Date.parse('2026-11-28T13:04:38.186Z');
const addedRevocation = Date.parse('2026-11-29T13:02:25.633Z');
if (ids.length !== selected.size || selected.size !== DMX_MAINNET_CLAIM_FENCE.count ||
  ids.some(id => !Number.isInteger(id) || id < 1 || id > 777) ||
  bytesToHex(sha256(JSON.stringify(ids))) !== DMX_MAINNET_CLAIM_FENCE.poolSha256) {
  throw new Error('Invalid mainnet signing fence policy.');
}

export function mainnetSaleSigningFenced(chainId: number, contractAddress: string | null, tokenId: number): boolean {
  return chainId === 1 && contractAddress === DMX_MAINNET_CLAIM_FENCE.collection && selected.has(tokenId);
}

export function mainnetSaleRevokedAtMs(tokenId: number): number | null {
  return selected.has(tokenId) ? tokenId === 351 ? addedRevocation : firstRevocation : null;
}
