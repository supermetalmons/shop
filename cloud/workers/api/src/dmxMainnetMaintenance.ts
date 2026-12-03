import { WorkerEntrypoint } from 'cloudflare:workers';
import { bytesToHex } from 'viem';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.js';
import { checkDmxStagedCheckout } from './dmxStagedCheckout.js';
import { dmxStripeAllocatorName } from './dmxStripeAllocation.js';
import { tarotClaimRelayerName } from './tarotClaimRelayer.js';

export class DmxMainnetMaintenance extends WorkerEntrypoint<Env> {
  async feeCommitments() {
    const [allocatorOutstandingFeeWei, relayerOutstandingFeeWei] = await Promise.all([
      this.env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(1)).outstandingFeeWei(),
      this.env.TAROT_CLAIM_RELAYER.getByName(tarotClaimRelayerName(1)).outstandingFeeWei(),
    ]);
    return {
      chainId: 1 as const,
      allocatorAddress: ethereumSignerAddress(this.env.ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET.trim()),
      relayerAddress: ethereumSignerAddress(this.env.ETHEREUM_TAROT_MAINNET_RELAYER_SECRET.trim()),
      allocatorOutstandingFeeWei, relayerOutstandingFeeWei,
      allocatorMaximumFeeWei: this.env.ETHEREUM_DMX_MAINNET_MAX_ALLOCATION_FEE_WEI,
      relayerMaximumFeeWei: this.env.ETHEREUM_TAROT_MAINNET_MAX_CLAIM_FEE_WEI,
      stripeEnabled: this.env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED === 'true',
      sponsorshipEnabled: this.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED === 'true',
      observedAtMs: Date.now(),
    };
  }

  async checkStagedCheckout(input: unknown) {
    return checkDmxStagedCheckout(this.env, input);
  }

  async stagedCheckoutReadiness() {
    return this.env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(1)).checkoutReadiness({
      controllerAddress: this.env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS,
      quantity: 1,
      orderId: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    });
  }
}
