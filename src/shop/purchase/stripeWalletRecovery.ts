import { isRetryableApiError } from '../../lib/apiErrors';
import { stripeCheckoutRetryDelay } from '../../lib/stripeCheckoutRecovery';
import type { StripeRecoveryRuntime } from './stripeRecoveryRuntime';

type WalletRecovery = {
  subject: string;
  wallet: string;
  sessions: string[];
  stopAt: number;
  reconcile(signal: AbortSignal): Promise<boolean>;
  onPresence(matches: string[]): boolean;
  onFallback(): void;
};

export function startStripeWalletRecovery(runtime: StripeRecoveryRuntime, recovery: WalletRecovery) {
  const { wallet, sessions, subject, stopAt } = recovery;
  let reads = new AbortController();
  let cancelRetry: (() => void) | undefined;
  let retries = 0;
  let fallback = false;

  async function check(signal: AbortSignal) {
    const result = await runtime.presence({ scope: 'wallet', expectedWallet: wallet, stripeSessionIds: sessions }, subject, signal);
    return signal.aborted || recovery.onPresence(result.stripeSessionIds);
  }

  function refresh() {
    if (!fallback || reads.signal.aborted) return;
    reads.abort();
    reads = new AbortController();
    const { signal } = reads;
    void check(signal).catch(error => {
      if (!signal.aborted) console.warn('[mons] failed to check Stripe shipment presence after profile refresh', error);
    });
  }

  async function reconcile() {
    const { signal } = reads;
    if (signal.aborted) return;
    let retryable = true;
    try {
      if (await check(signal) || signal.aborted) return;
      const reconciled = await recovery.reconcile(signal);
      if (signal.aborted) return;
      if (reconciled && await check(signal)) return;
      retryable = reconciled;
    } catch (error) {
      if (signal.aborted) return;
      retryable = isRetryableApiError(error);
      console.warn('[mons] failed to reconcile profile after Stripe checkout', error);
    }
    if (signal.aborted) return;
    const delay = stripeCheckoutRetryDelay({ hasPendingWork: true, retryable, now: runtime.now(), stopAt, retryIndex: retries++ });
    if (delay === null) {
      fallback = true;
      recovery.onFallback();
      refresh();
    } else {
      cancelRetry = runtime.schedule(() => { void reconcile(); }, delay);
    }
  }

  queueMicrotask(() => { void reconcile(); });
  return {
    refresh,
    stop() {
      cancelRetry?.();
      reads.abort();
    },
  };
}
