import { EthereumApiError } from './ethereumError.js';
import { createStripeCheckoutFulfillmentJobV1, type StripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import type { DmxStripeAllocationInput, DmxStripeAllocationProof, DmxStripeAllocationResult } from './dmxStripeAllocation.js';
import type { DmxAllocationJob, DmxAllocationRecovery, DmxAllocationSignedTransaction, DmxStripeAllocationStore } from './dmxStripeAllocationStore.js';

export type DmxAllocationInspection =
  | { status: 'pending'; included: boolean; recovery?: DmxAllocationRecovery }
  | { status: 'failed'; reason: string }
  | { status: 'allocated'; proof: DmxStripeAllocationProof };

export interface DmxAllocationChain {
  address(): string;
  nonce(): Promise<{ latest: string; pending: string }>;
  recover(job: DmxAllocationJob): Promise<DmxAllocationInspection | null>;
  prepare(job: DmxAllocationJob, nonce: string, outstandingFeeWei: string): Promise<DmxAllocationSignedTransaction>;
  inspect(job: DmxAllocationJob & { signed: DmxAllocationSignedTransaction }): Promise<DmxAllocationInspection>;
  broadcast(job: DmxAllocationJob & { signed: DmxAllocationSignedTransaction }): Promise<void>;
  activate(job: DmxAllocationJob & { proof: DmxStripeAllocationProof }): Promise<void>;
}

const POLL_MS = 15_000;
const REPLAY_MS = 30_000;

function presentation(job: DmxAllocationJob): DmxStripeAllocationResult {
  if (job.state === 'ready' && job.proof) return { status: 'ready', ...job.proof };
  if (job.state === 'failed') return { status: 'failed', reason: job.error || 'The paid allocation needs manual review.' };
  if (job.needsAttention) return { status: 'attention', reason: job.error || 'The paid allocation needs manual review.' };
  return { status: 'pending' };
}

export function dmxAllocationNonceReady(network: { latest: string; pending: string }, next: string): boolean {
  if (![network.latest, network.pending, next].every(value => /^(0|[1-9][0-9]*)$/.test(value)) ||
    BigInt(network.pending) < BigInt(network.latest) || BigInt(network.latest) > BigInt(next) || BigInt(network.pending) > BigInt(next)) {
    throw new EthereumApiError('unavailable', 'The DMX allocation account needs reconciliation.');
  }
  return network.pending === next;
}

export class DmxStripeAllocator {
  private running: Promise<void> | null = null;

  constructor(private readonly store: DmxStripeAllocationStore, private readonly chain: DmxAllocationChain,
    private readonly schedule: (at: number) => Promise<void>, private readonly now: () => number = Date.now,
    private readonly report: (event: { event: string; orderId: string; reason: string }) => void = event => console.warn(event),
    private readonly queue?: { sendBatch(messages: { body: StripeCheckoutFulfillmentJobV1 }[]): Promise<unknown> }) {}

  async allocate(input: DmxStripeAllocationInput, fulfillment?: StripeCheckoutFulfillmentJobV1): Promise<DmxStripeAllocationResult> {
    if (fulfillment && !this.queue) throw new Error('The DMX fulfillment queue is unavailable.');
    const job = this.store.admit(input, this.now(), fulfillment);
    if (job.state === 'ready' || job.state === 'failed') return presentation(job);
    if (fulfillment) {
      await this.schedule(job.lastCheckedAt === null ? this.now() : Math.max(this.now(), job.lastCheckedAt + POLL_MS));
      return { ...presentation(job), fulfillmentScheduled: true };
    }
    await this.schedule(this.now() + POLL_MS);
    await this.tick();
    return presentation(this.store.get(job.orderId)!);
  }

  tick(): Promise<void> {
    if (this.running) return this.running;
    const running = this.run().finally(() => { if (this.running === running) this.running = null; });
    this.running = running;
    return running;
  }

  private async run(): Promise<void> {
    const stopAt = this.now() + 20_000;
    try {
      for (const candidate of this.store.unresolved()) {
        if (this.now() >= stopAt) break;
        if (candidate.lastCheckedAt !== null && this.now() - candidate.lastCheckedAt < POLL_MS) continue;
        this.store.checked(candidate.orderId, this.now());
        try {
          let job = this.store.get(candidate.orderId)!;
          if (job.state === 'allocated') {
            await this.activate(job);
            continue;
          }
          if (job.signed) {
            const observation = await this.chain.inspect({ ...job, signed: job.signed });
            this.observe(job, observation);
            job = this.store.get(job.orderId)!;
            if (job.state === 'allocated') await this.activate(job);
            else if (observation.status === 'pending' && !observation.included &&
              (job.lastBroadcastAt === null || this.now() - job.lastBroadcastAt >= REPLAY_MS)) await this.send(job);
            continue;
          }
          const recovered = await this.chain.recover(job);
          if (recovered) {
            this.observe(job, recovered);
            if (recovered.status === 'allocated') await this.activate(this.store.get(job.orderId)!);
            continue;
          }
          if (this.store.hasUnacknowledgedTransaction()) continue;
          this.store.pinAccount(this.chain.address());
          const network = await this.chain.nonce();
          const nonce = this.store.account()!.nextNonce ?? network.latest;
          if (!dmxAllocationNonceReady(network, nonce)) continue;
          const signed = await this.chain.prepare(job, nonce, this.store.outstandingFeeWei());
          if (!dmxAllocationNonceReady(await this.chain.nonce(), nonce)) continue;
          if (signed.nonce !== nonce || signed.allocatorAddress !== this.chain.address() ||
            !/^0x02[0-9a-f]+$/.test(signed.rawTransaction) || !/^0x[0-9a-f]{64}$/.test(signed.transactionHash) ||
            !/^[1-9][0-9]*$/.test(signed.maximumFeeWei)) throw new Error('Invalid DMX allocation transaction.');
          this.store.persistSigned(job.orderId, signed, this.now());
          await this.send(this.store.get(job.orderId)!);
        } catch (error) {
          const job = this.store.get(candidate.orderId)!;
          const terminal = !job.signed && job.state === 'pending' && error instanceof EthereumApiError && error.code === 'failed-precondition';
          const attention = job.state === 'allocated' && error instanceof EthereumApiError && error.code === 'failed-precondition';
          const observedReason = error instanceof EthereumApiError ? error.message : 'DMX allocation is temporarily unavailable.';
          const reason = job.needsAttention && !attention ? job.error ?? observedReason : observedReason;
          this.store.error(job.orderId, reason, this.now(), terminal, attention);
          if (job.error !== reason || attention && !job.needsAttention) this.report({
            event: terminal ? 'dmx_allocation_failed' : attention ? 'dmx_allocation_attention' : 'dmx_allocation_retry', orderId: job.orderId, reason });
        }
      }
    } finally {
      try {
        await this.publishFulfillments();
      } finally {
        if (this.store.hasWork()) await this.schedule(this.now() + POLL_MS);
      }
    }
  }

  private async publishFulfillments(): Promise<void> {
    const notices = this.store.fulfillmentNotices();
    if (!notices.length) return;
    if (!this.queue) throw new Error('The DMX fulfillment queue is unavailable.');
    const enqueuedAtMs = this.now();
    await this.queue.sendBatch(notices.map(({ job }) => ({
      body: createStripeCheckoutFulfillmentJobV1({ ...job, enqueuedAtMs }),
    })));
    this.store.acknowledgeFulfillment(notices);
  }

  private observe(job: DmxAllocationJob, inspection: DmxAllocationInspection): void {
    if (inspection.status === 'failed') this.store.error(job.orderId, inspection.reason, this.now(), true);
    if (inspection.status === 'allocated') this.store.allocated(job.orderId, inspection.proof, this.now());
    if (inspection.status === 'pending' && inspection.included) this.store.broadcast(job.orderId, this.now(), true);
    if (inspection.status === 'pending' && inspection.recovery) this.store.recovery(job.orderId, inspection.recovery, this.now());
  }

  private async activate(job: DmxAllocationJob): Promise<void> {
    if (!job.proof) throw new Error('Missing finalized allocation.');
    await this.chain.activate({ ...job, proof: job.proof });
    this.store.ready(job.orderId, this.now());
  }

  private async send(job: DmxAllocationJob): Promise<void> {
    if (!job.signed) throw new Error('Missing signed allocation.');
    this.store.broadcast(job.orderId, this.now());
    await this.chain.broadcast({ ...job, signed: job.signed });
    this.store.broadcast(job.orderId, this.now(), true);
  }
}
