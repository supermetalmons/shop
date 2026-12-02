import { keccak256, toHex } from 'viem';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import type { DmxStripeIdentity, DmxStripeAllocation, DmxStripeAllocationResult } from '../../../../shared/ethereum/dmxStripe.js';
import { EthereumApiError } from './ethereumError.js';

export type { DmxStripeAllocationResult } from '../../../../shared/ethereum/dmxStripe.js';

export type DmxStripeAllocationInput = DmxStripeIdentity & {
  sessionId: string;
  quantity: number;
};

export type DmxStripeAllocationProof = Omit<DmxStripeAllocation, keyof DmxStripeIdentity>;

export interface DmxStripeAllocationNamespace {
  getByName(name: string): {
    allocate(input: DmxStripeAllocationInput): Promise<DmxStripeAllocationResult>;
  };
}

export const DMX_STRIPE_ALLOCATOR_NAME = 'dmx-stripe:11155111';

export function validateDmxAllocationInput(input: DmxStripeAllocationInput): void {
  if (!input || input.chainId !== 11155111 || input.collectionAddress !== DMX_CLAIM_FENCE.collection ||
    !/^0x[0-9a-f]{40}$/.test(input.controllerAddress) || /^0x0{40}$/.test(input.controllerAddress) ||
    input.controllerAddress === input.collectionAddress || !/^cs_test_[A-Za-z0-9_]{1,240}$/.test(input.sessionId) ||
    !Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 15) {
    throw new EthereumApiError('invalid-argument', 'Invalid DMX allocation request.');
  }
}

export function dmxAllocationOrderId(input: DmxStripeAllocationInput): string {
  validateDmxAllocationInput(input);
  return keccak256(toHex(`mons.shop:dmx-stripe:${input.chainId}:${input.collectionAddress}:${input.controllerAddress}:${input.sessionId}`));
}

export async function requestDmxStripeAllocation(
  env: { DMX_STRIPE_ALLOCATOR?: DmxStripeAllocationNamespace },
  input: DmxStripeAllocationInput,
): Promise<DmxStripeAllocationResult> {
  validateDmxAllocationInput(input);
  if (!env.DMX_STRIPE_ALLOCATOR) throw new EthereumApiError('unavailable', 'DMX allocation is temporarily unavailable.');
  return env.DMX_STRIPE_ALLOCATOR.getByName(DMX_STRIPE_ALLOCATOR_NAME).allocate(input);
}
