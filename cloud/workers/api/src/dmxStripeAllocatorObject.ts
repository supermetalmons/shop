import { DurableObject } from 'cloudflare:workers';
import { dmxStripeAllocatorName, validateDmxAllocationInput, type DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import type { DmxStripeChainId } from '../../../../shared/ethereum/dmxStripe.js';
import { createDmxAllocationChain } from './dmxStripeAllocationChain.js';
import { DmxStripeAllocationStore } from './dmxStripeAllocationStore.js';
import { DmxStripeAllocator } from './dmxStripeAllocator.js';

export class DmxStripeAllocatorObject extends DurableObject<Env> {
  private readonly allocator: DmxStripeAllocator;
  private readonly store: DmxStripeAllocationStore;
  private readonly chainId: DmxStripeChainId;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.id.equals(env.DMX_STRIPE_ALLOCATOR.idFromName(dmxStripeAllocatorName(1)))) this.chainId = 1;
    else if (ctx.id.equals(env.DMX_STRIPE_ALLOCATOR.idFromName(dmxStripeAllocatorName(11155111)))) this.chainId = 11155111;
    else throw new Error('The allocation account does not match this coordinator.');
    this.store = new DmxStripeAllocationStore(ctx.storage.sql, action => ctx.storage.transactionSync(action));
    this.allocator = new DmxStripeAllocator(this.store, createDmxAllocationChain(env, { chainId: this.chainId }), at => this.schedule(at));
    ctx.blockConcurrencyWhile(async () => {
      if (this.store.unresolved().length) await this.schedule(Date.now() + 15_000);
    });
  }

  async allocate(input: DmxStripeAllocationInput) {
    validateDmxAllocationInput(input);
    if (input.chainId !== this.chainId) {
      throw new Error('The allocation account does not match this coordinator.');
    }
    return this.allocator.allocate(input);
  }

  async alarm(): Promise<void> {
    await this.allocator.tick();
  }

  private async schedule(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}
