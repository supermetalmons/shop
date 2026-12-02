import { keccak256, toHex } from 'viem';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId,
  type DmxStripeIdentity, type DmxStripeAllocation, type DmxStripeAllocationResult } from '../../../../shared/ethereum/dmxStripe.js';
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

const DMX_STRIPE_ALLOCATOR_NAME = 'dmx-stripe:11155111';

export function dmxStripeAllocatorName(chainId: DmxStripeChainId): string {
  return chainId === 1 ? 'dmx-stripe:1' : DMX_STRIPE_ALLOCATOR_NAME;
}

export function validateDmxAllocationInput(input: DmxStripeAllocationInput): void {
  if (!input || (input.chainId !== 1 && input.chainId !== 11155111) ||
    input.collectionAddress !== dmxStripeNetwork(input.chainId).collectionAddress ||
    !/^0x[0-9a-f]{40}$/.test(input.controllerAddress) || /^0x0{40}$/.test(input.controllerAddress) ||
    input.controllerAddress === input.collectionAddress || !isDmxStripeSessionId(input.sessionId, input.chainId) ||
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
  return env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(input.chainId)).allocate(input);
}
