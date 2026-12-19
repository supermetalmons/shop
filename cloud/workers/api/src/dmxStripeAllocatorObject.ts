import { DurableObject } from 'cloudflare:workers';
import type { StripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import { dmxStripeAllocatorName, validateDmxAllocationInput, type DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import type { DmxStripeChainId } from '../../../../shared/ethereum/dmxStripe.js';
import { createDmxAllocationChain, DmxAllocationAdmissionError, validateV3Funding, type DmxCheckoutReadiness, type DmxCheckoutReadinessInput } from './dmxStripeAllocationChain.js';
import { DmxStripeAllocationStore } from './dmxStripeAllocationStore.js';
import { DmxStripeAllocator, dmxAllocationNonceReady } from './dmxStripeAllocator.js';

export class DmxStripeAllocatorObject extends DurableObject<Env> {
  private readonly allocator: DmxStripeAllocator;
  private readonly store: DmxStripeAllocationStore;
  private readonly chainId: DmxStripeChainId;
  private readonly chain: ReturnType<typeof createDmxAllocationChain>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.id.equals(env.DMX_STRIPE_ALLOCATOR.idFromName(dmxStripeAllocatorName(1)))) this.chainId = 1;
    else if (ctx.id.equals(env.DMX_STRIPE_ALLOCATOR.idFromName(dmxStripeAllocatorName(11155111)))) this.chainId = 11155111;
    else throw new Error('The allocation account does not match this coordinator.');
    this.store = new DmxStripeAllocationStore(ctx.storage.sql, action => ctx.storage.transactionSync(action));
    this.chain = createDmxAllocationChain(env, { chainId: this.chainId });
    this.allocator = new DmxStripeAllocator(this.store, this.chain, at => this.schedule(at), Date.now, undefined,
      env.STRIPE_FULFILLMENT_QUEUE);
    ctx.blockConcurrencyWhile(async () => {
      if (this.store.hasWork()) await this.schedule(Date.now() + 15_000);
    });
  }

  async allocate(input: DmxStripeAllocationInput, fulfillment?: StripeCheckoutFulfillmentJobV1) {
    validateDmxAllocationInput(input);
    if (input.chainId !== this.chainId) {
      throw new Error('The allocation account does not match this coordinator.');
    }
    return this.allocator.allocate(input, fulfillment);
  }

  async alarm(): Promise<void> {
    await this.allocator.tick();
  }

  async outstandingFeeWei(): Promise<string> { return this.store.outstandingFeeWei(); }

  async drainSnapshot() {
    if (this.chainId !== 1) throw new Error('Expected the mainnet DMX allocator.');
    return this.store.drainSnapshot(this.chain.address());
  }

  async reserveV3Funding(input: {rawTransaction: string}) {
    if (this.chainId !== 1) throw new Error('Expected the mainnet DMX allocator.');
    const address = this.chain.address();
    const {hash, nonce, requiredBalance} = await validateV3Funding(input?.rawTransaction, address);
    if (!this.store.fundingReserved(hash, nonce)) {
      try {
        await this.chain.checkV3Funding(nonce, requiredBalance);
      } catch (error) {
        if (this.store.fundingReserved(hash, nonce)) return {hash, nonce};
        throw error;
      }
      this.store.reserveV3Funding(address, hash, nonce);
    }
    return {hash, nonce};
  }

  async checkoutReadiness(input: DmxCheckoutReadinessInput): Promise<DmxCheckoutReadiness> {
    if (this.chainId !== 1) return {ready: false, reason: 'unavailable'};
    try {
      const address = this.chain.address();
      const nonceIsReady = async () => {
        const network = await this.chain.nonce();
        const account = this.store.account();
        return (!account || account.address === address) && !this.store.hasUnacknowledgedTransaction() &&
          dmxAllocationNonceReady(network, account?.nextNonce ?? network.latest);
      };
      if (!await nonceIsReady()) return {ready: false, reason: 'unavailable'};
      const outstanding = this.store.outstandingFeeWei();
      await this.chain.checkCheckout(input, outstanding);
      if (!await nonceIsReady() || this.store.outstandingFeeWei() !== outstanding) return {ready: false, reason: 'unavailable'};
      return {ready: true};
    } catch (error) {
      return {ready: false, reason: error instanceof DmxAllocationAdmissionError ? error.reason : 'unavailable'};
    }
  }

  private async schedule(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}
