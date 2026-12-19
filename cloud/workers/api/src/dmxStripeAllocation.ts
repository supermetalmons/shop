import type { DmxStripeChainId, DmxStripeIdentity, DmxStripeAllocation, DmxStripeAllocationResult as AllocationResult } from '../../../../shared/ethereum/dmxStripe.js';
import { validateDmxAllocationInput, type DmxStripeAllocationInput } from '../../../../shared/ethereum/dmxStripeAllocation.js';
import type { StripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import { EthereumApiError } from './ethereumError.js';

export type DmxStripeAllocationResult = AllocationResult & { fulfillmentScheduled?: true };
export { dmxAllocationOrderId, validateDmxAllocationInput, type DmxStripeAllocationInput } from '../../../../shared/ethereum/dmxStripeAllocation.js';

export type DmxStripeAllocationProof = Omit<DmxStripeAllocation, keyof DmxStripeIdentity>;

export interface DmxStripeAllocationNamespace {
  getByName(name: string): {
    allocate(input: DmxStripeAllocationInput, fulfillment?: StripeCheckoutFulfillmentJobV1): Promise<DmxStripeAllocationResult>;
  };
}

const DMX_STRIPE_ALLOCATOR_NAME = 'dmx-stripe:11155111';

export function dmxStripeAllocatorName(chainId: DmxStripeChainId): string {
  return chainId === 1 ? 'dmx-stripe:1' : DMX_STRIPE_ALLOCATOR_NAME;
}

export async function requestDmxStripeAllocation(
  env: { DMX_STRIPE_ALLOCATOR?: DmxStripeAllocationNamespace },
  input: DmxStripeAllocationInput,
  fulfillment?: StripeCheckoutFulfillmentJobV1,
): Promise<DmxStripeAllocationResult> {
  validateDmxAllocationInput(input);
  if (!env.DMX_STRIPE_ALLOCATOR) throw new EthereumApiError('unavailable', 'DMX allocation is temporarily unavailable.');
  return env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(input.chainId)).allocate(input, fulfillment);
}
