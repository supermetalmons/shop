import { keccak256, toHex } from 'viem';
import { EthereumApiError } from './apiError.ts';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeIdentity } from './dmxStripe.ts';

export type DmxStripeAllocationInput = DmxStripeIdentity & {
  sessionId: string;
  quantity: number;
};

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
