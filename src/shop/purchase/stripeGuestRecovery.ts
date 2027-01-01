import type { ShipmentHistoryPage } from '../../../shared/shipmentHistory';
import { isRetryableApiError } from '../../lib/apiErrors';
import { pendingStripeCheckoutRecoverySessionIds, stripeCheckoutRetryDelay } from '../../lib/stripeCheckoutRecovery';
import type { StripeRecoveryRuntime } from './stripeRecoveryRuntime';

type GuestScope = {
  subject: string;
  selectors: string[];
  returnSessionId?: string;
  showHistory: boolean;
  stopAt: number;
};

export type GuestHistory = ShipmentHistoryPage & {
  updatedAt: number;
  visible: boolean;
  initialLoading: boolean;
  waitingForFulfillment: boolean;
  error: Error | null;
};

export const hiddenGuestHistory: GuestHistory = {
  orders: [], nextCursor: null, updatedAt: 0, visible: false,
  initialLoading: false, waitingForFulfillment: false, error: null,
};

type ReadResult = 'done' | 'pending' | 'retryable-error';

function poll(
  runtime: StripeRecoveryRuntime,
  stopAt: number,
  kind: 'history' | 'presence',
  read: (signal: AbortSignal) => Promise<ReadResult>,
) {
  const controller = new AbortController();
  let due = 0;
  let retries = 0;
  let running = false;
  let done = false;
  let cancel: (() => void) | undefined;

  function resume() {
    cancel?.();
    cancel = undefined;
    if (done || running || !runtime.available()) return;
    const start = runtime.now();
    if (start < due) {
      cancel = runtime.schedule(resume, due - start);
      return;
    }
    running = true;
    void read(controller.signal).then(result => {
      running = false;
      if (done) return;
      const final = start >= stopAt;
      const retryLateHistory = kind === 'history' && result === 'retryable-error' && retries === 0;
      if (result === 'done' || (final && !retryLateHistory)) {
        done = true;
        unsubscribe();
        return;
      }
      const now = runtime.now();
      const delay = final ? 1_000 : stripeCheckoutRetryDelay({
        hasPendingWork: true, retryable: true, now, stopAt, retryIndex: retries,
      });
      due = now + (delay ?? 0);
      retries++;
      resume();
    });
  }

  const unsubscribe = runtime.subscribeAvailability(resume);
  queueMicrotask(resume);
  return () => {
    if (done) return;
    done = true;
    cancel?.();
    unsubscribe();
    controller.abort();
  };
}

export function startStripeGuestRecovery(
  runtime: StripeRecoveryRuntime,
  { subject, selectors, returnSessionId, showHistory, stopAt }: GuestScope,
  previousHistory: GuestHistory,
  publish: (history: GuestHistory) => void,
  confirm: () => void,
) {
  const { orders, nextCursor, updatedAt } = previousHistory;
  let cached = !showHistory ? undefined : updatedAt ? { page: { orders, nextCursor }, updatedAt } : runtime.cachedHistory(subject);
  let matches: string[] | undefined;
  let retryingPresence = false;
  let stopHistory: (() => void) | undefined;
  let fetching = false;
  let error: Error | null = null;

  function view(): GuestHistory {
    if (!showHistory) return hiddenGuestHistory;
    const polling = runtime.now() < stopAt;
    const orders = cached?.page.orders ?? [];
    const verified = returnSessionId ? matches?.includes(returnSessionId) : matches?.length;
    return {
      orders, nextCursor: cached?.page.nextCursor ?? null, updatedAt: cached?.updatedAt ?? 0, error,
      visible: polling || orders.length > 0,
      initialLoading: polling && !cached && (!stopHistory || fetching),
      waitingForFulfillment: polling && Boolean(verified) && !orders.length && !error,
    };
  }

  function update() {
    publish(view());
  }

  async function readHistory(signal: AbortSignal): Promise<ReadResult> {
    fetching = true;
    update();
    if (signal.aborted) return 'done';
    try {
      const page = await runtime.history(subject, signal);
      if (signal.aborted) return 'done';
      const updatedAt = Math.max(runtime.now(), (cached?.updatedAt ?? 0) + 1);
      cached = { page, updatedAt };
      runtime.saveHistory(subject, page, updatedAt);
      error = null;
      return retryingPresence ? 'pending' : 'done';
    } catch (cause) {
      if (signal.aborted) return 'done';
      error = cause instanceof Error ? cause : new Error('Unable to refresh shipments.');
      return isRetryableApiError(cause) ? 'retryable-error' : 'done';
    } finally {
      if (!signal.aborted) {
        fetching = false;
        update();
      }
    }
  }

  async function readPresence(signal: AbortSignal): Promise<ReadResult> {
    const previous = matches;
    const wasRetrying = retryingPresence;
    try {
      const result = await runtime.presence({ scope: 'anonymous', stripeSessionIds: selectors }, subject, signal);
      if (signal.aborted) return 'done';
      matches = result.stripeSessionIds;
      retryingPresence = false;
    } catch (cause) {
      if (signal.aborted) return 'done';
      retryingPresence = isRetryableApiError(cause);
      if (!retryingPresence) {
        refreshHistory();
        return 'done';
      }
    }
    if (!retryingPresence && returnSessionId && matches?.includes(returnSessionId)) confirm();
    if (signal.aborted) return 'done';
    if (!stopHistory || previous?.join('|') !== matches?.join('|') || wasRetrying !== retryingPresence) refreshHistory();
    if (retryingPresence) return 'retryable-error';
    return pendingStripeCheckoutRecoverySessionIds(selectors, matches ?? []).length ? 'pending' : 'done';
  }

  function refreshHistory() {
    if (!showHistory) return;
    stopHistory?.();
    fetching = true;
    stopHistory = poll(runtime, stopAt, 'history', readHistory);
    update();
  }

  const stopPresence = poll(runtime, stopAt, 'presence', readPresence);
  const expire = showHistory && stopAt > runtime.now() ? runtime.schedule(update, stopAt - runtime.now()) : undefined;
  return {
    initial: view(),
    stop() {
      expire?.();
      stopPresence();
      stopHistory?.();
    },
  };
}
