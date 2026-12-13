import { mainnetCheckoutPaused } from './dmxStripeEnvironment.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { bytesToHex } from 'viem';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.js';
import { checkDmxStagedCheckout } from './dmxStagedCheckout.js';
import { dmxStripeAllocatorName } from './dmxStripeAllocation.js';
import { readDmxStripeDrainPage } from './dmxStripeDrain.js';
import { tarotClaimRelayerName } from './tarotClaimRelayer.js';

export class DmxMainnetMaintenance extends WorkerEntrypoint<Env> {
  async reserveV3Funding(input: {rawTransaction: string}) {
    return this.env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(1)).reserveV3Funding(input);
  }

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

  async v2DrainSnapshot() {
    if (!await mainnetCheckoutPaused(this.env)) throw new Error('Disable Stripe admission before verifying the V2 drain.');
    return this.env.DMX_STRIPE_ALLOCATOR.getByName(dmxStripeAllocatorName(1)).drainSnapshot();
  }

  async v2DrainSessions(cursor: string | null) {
    if (!await mainnetCheckoutPaused(this.env)) throw new Error('Disable Stripe admission before verifying the V2 drain.');
    return readDmxStripeDrainPage(this.env, cursor);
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
