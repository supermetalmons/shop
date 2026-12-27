import { DMX_SEPOLIA_COLLECTION } from './dmxProducts.ts';

export const DMX_CLAIM_FENCE = Object.freeze({
  version: 1, chainId: 11155111, collection: DMX_SEPOLIA_COLLECTION, count: 499,
  poolSha256: '9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5',
});

export type DmxClaimFenceReadiness = typeof DMX_CLAIM_FENCE & {
  sponsorshipEnabled: boolean;
  signedReservedPending: number; chainRecoveryRequired: number; relayerAddress: string;
  latestNonce: string; pendingNonce: string; pendingOccupancySha256: string | null; journalNextNonce: string | null; nonceStatus: 'ready' | 'untracked' | 'retry';
  paidAllocationVersion?: 1;
  paidAllocatedPending?: number;
};
