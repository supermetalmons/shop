import type { PreorderOrder, PreorderRecoveryResponse, PreorderStatusResponse } from '../../shared/preorders.ts';
import type { createPreorderApi } from './preorderApi';
import { listPreorderRecoveries, subscribePreorderRecoveries, upsertPreorderRecovery } from './preorderRecovery';
import { runPreorderStatus } from './preorderStatusQueue';

export type PreorderRecoveryApi = ReturnType<typeof createPreorderApi>;

export function startPreorderReconciliation({ buyer, preorderId, api, current, isPending, onTerminal, onActiveOrder }: {
  buyer: string;
  preorderId: string;
  api: PreorderRecoveryApi;
  current: () => boolean;
  isPending: (id: string) => boolean;
  onTerminal: (order: PreorderOrder) => void;
  onActiveOrder: (order: PreorderOrder) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pageGeneration = 0;
  let firstPageRequest: Promise<PreorderRecoveryResponse> | undefined;
  let retryFirstPage = false;
  let discovery: symbol | undefined;
  let discoveryAt = Infinity;
  let discoveryFailures = 0;
  const statusRequests = new Map<string, Promise<PreorderStatusResponse>>();
  const pending = new Set<string>();
  const nextAt = new Map<string, number>();
  const failures = new Map<string, number>();

  async function readPage(cursor?: string, priority: 'foreground' | 'background' = 'background') {
    const generation = pageGeneration;
    const page = await runPreorderStatus(async () => {
      if (!current() || generation !== pageGeneration || document.visibilityState === 'hidden') throw new Error('Recovery scope changed');
      return api.recoveries(preorderId, cursor);
    }, priority);
    const matches = (order: PreorderOrder) => order.buyer === buyer && order.preorderId === preorderId;
    if ((page.order && !matches(page.order)) || !page.recoveries.every(matches)) throw new Error('Recovery wallet does not match');
    for (const order of page.recoveries) {
      if (!current()) break;
      await upsertPreorderRecovery(order);
    }
    return page;
  }

  function readFirstPage(priority: 'foreground' | 'background') {
    if (firstPageRequest) return firstPageRequest;
    const request = readPage(undefined, priority).then(page => {
      if (firstPageRequest === request && current()) {
        if (page.order?.status === 'submitted') onActiveOrder(page.order);
        if (retryFirstPage) void discover(page);
      }
      return page;
    }).finally(() => {
      if (firstPageRequest === request) firstPageRequest = undefined;
    });
    firstPageRequest = request;
    return request;
  }

  async function discover(page?: PreorderRecoveryResponse) {
    if (discovery || !current()) return;
    const scan = Symbol();
    discovery = scan;
    retryFirstPage = false;
    discoveryAt = Infinity;
    const seen = new Set<string>();
    try {
      page ??= await readFirstPage('background');
      while (discovery === scan && current() && page.nextRecoveryCursor) {
        const cursor = page.nextRecoveryCursor;
        if (seen.has(cursor)) throw new Error('Recovery pagination did not advance');
        seen.add(cursor);
        page = await readPage(cursor);
      }
      if (discovery === scan) discoveryFailures = 0;
    } catch {
      if (discovery !== scan) return;
      retryFirstPage = !page;
      discoveryAt = Date.now() + Math.min(15_000, 3_000 * 2 ** discoveryFailures++);
    } finally {
      if (discovery === scan) {
        discovery = undefined;
        tick();
      }
    }
  }

  function readStatus(id: string, priority: 'foreground' | 'background') {
    const running = statusRequests.get(id);
    if (running) return running;
    const request = runPreorderStatus(async () => {
      if (!current() || document.visibilityState === 'hidden' || (!pending.has(id) && !isPending(id))) {
        throw new Error('Recovery scope changed');
      }
      return api.status(preorderId, id);
    }, priority).finally(() => { statusRequests.delete(id); });
    statusRequests.set(id, request);
    return request;
  }

  async function check(order: PreorderOrder) {
    const id = order.orderId;
    pending.add(id);
    try {
      const result = await readStatus(id, 'background');
      if (!current()) return;
      let next = result.order;
      if (!next || next.orderId !== id || next.buyer !== buyer || next.preorderId !== preorderId) throw new Error('Recovery order does not match');
      if (next.confirmedSlot == null) {
        if (!['succeeded', 'failed', 'expired'].includes(next.status)) throw new Error('Recovery confirmation is unavailable');
        next = { ...next, confirmedSlot: order.confirmedSlot };
      }
      await upsertPreorderRecovery(next);
      if (!current()) return;
      failures.delete(id);
      if (next.status === 'submitted') nextAt.set(id, Date.now() + 3_000);
      else onTerminal(next);
    } catch {
      const count = (failures.get(id) ?? 0) + 1;
      failures.set(id, count);
      nextAt.set(id, Date.now() + Math.min(15_000, 3_000 * 2 ** (count - 1)));
    } finally {
      pending.delete(id);
      tick();
    }
  }

  function tick() {
    clearTimeout(timer);
    if (!current() || document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (discoveryAt <= now) void discover();
    let wakeAt = discoveryAt;
    const records = listPreorderRecoveries(buyer).filter(record => record.order.preorderId === preorderId && record.order.status === 'submitted')
      .sort((left, right) => (nextAt.get(left.order.orderId) ?? 0) - (nextAt.get(right.order.orderId) ?? 0));
    for (const { order } of records) {
      if (pending.size >= 2) break;
      if (pending.has(order.orderId)) continue;
      const due = nextAt.get(order.orderId) ?? 0;
      if (due <= now) void check(order);
      else wakeAt = Math.min(wakeAt, due);
    }
    if (wakeAt !== Infinity) timer = setTimeout(tick, Math.max(0, wakeAt - Date.now()));
  }

  const unsubscribe = subscribePreorderRecoveries(tick);
  return {
    invalidateFirstPage(discardedActiveOrder: boolean) {
      if (!firstPageRequest && !discardedActiveOrder) return;
      pageGeneration++;
      firstPageRequest = undefined;
      if (discoveryAt !== Infinity) return;
      discovery = undefined;
      discoveryAt = 0;
      queueMicrotask(tick);
    },
    firstPage() {
      return readFirstPage('foreground');
    },
    async status(id: string) {
      const shared = statusRequests.has(id);
      const result = await readStatus(id, 'foreground');
      // A read started before a marker changed can settle the order, but cannot restore the marker.
      if (shared && (result.order?.status === 'prepared' ||
          (result.order?.status === 'submitted' && result.order.confirmedSlot == null))) return;
      return result;
    },
    refresh() {
      if (!discovery && document.visibilityState !== 'hidden') discoveryAt = 0;
      tick();
    },
    stop() {
      unsubscribe();
      clearTimeout(timer);
    },
  };
}
