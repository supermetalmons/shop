import { DurableObject } from 'cloudflare:workers';
import { DMX_STRIPE_ALLOCATOR_NAME, validateDmxAllocationInput, type DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import { createDmxAllocationChain } from './dmxStripeAllocationChain.js';
import { DmxStripeAllocationStore } from './dmxStripeAllocationStore.js';
import { DmxStripeAllocator } from './dmxStripeAllocator.js';

export class DmxStripeAllocatorObject extends DurableObject<Env> {
  private readonly allocator: DmxStripeAllocator;
  private readonly store: DmxStripeAllocationStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new DmxStripeAllocationStore(ctx.storage.sql, action => ctx.storage.transactionSync(action));
    this.allocator = new DmxStripeAllocator(this.store, createDmxAllocationChain(env), at => this.schedule(at));
    ctx.blockConcurrencyWhile(async () => {
      if (this.store.unresolved().length) await this.schedule(Date.now() + 15_000);
    });
  }

  async allocate(input: DmxStripeAllocationInput) {
    validateDmxAllocationInput(input);
    if (!this.ctx.id.equals(this.env.DMX_STRIPE_ALLOCATOR.idFromName(DMX_STRIPE_ALLOCATOR_NAME))) {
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
