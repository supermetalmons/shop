import { mainnetCheckoutPaused } from './dmxStripeEnvironment.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.js';
import { dmxStripeAllocatorName } from './dmxStripeAllocation.js';
import { tarotClaimRelayerName } from './tarotClaimRelayer.js';

export class DmxMainnetMaintenance extends WorkerEntrypoint<Env> {
  async v3Readiness() {
    return {
      controllerAddress: this.env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS,
      version: this.env.ETHEREUM_DMX_MAINNET_SALE_VERSION,
      deploymentBlock: Number(this.env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK),
      deploymentBlockHash: this.env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH,
      stripeEnabled: !await mainnetCheckoutPaused(this.env),
      stripeUnitAmountCents: Number(this.env.ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS),
    };
  }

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
      stripeEnabled: !await mainnetCheckoutPaused(this.env),
      sponsorshipEnabled: this.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED === 'true',
      observedAtMs: Date.now(),
    };
  }
}
