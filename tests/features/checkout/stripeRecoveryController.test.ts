import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import type { ShipmentHistoryPage, ShipmentPresenceRequest, ShipmentPresenceResponse } from '../../../shared/shipmentHistory.ts';
import {
  applyOptimisticStripeCheckoutMintProgress, completeStripeCheckoutMarker, forgetCompletedStripeCheckoutMarkersForAuthSubject,
  loadStripeCheckoutMarkers, rememberStripeCheckoutStarted, saveStripeCheckoutMarkers,
} from '../../../src/lib/stripeCheckoutMarkers.ts';
import type { ReconcileProfileStateRequest } from '../../../src/types.ts';
import { createStripeRecoveryController, visibleStripeRecovery, type StripeRecoveryInput } from '../../../src/shop/purchase/stripeRecoveryController.ts';
import type { StripeRecoveryRuntime } from '../../../src/shop/purchase/stripeRecoveryRuntime.ts';
import { STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS as windowMs } from '../../../src/shop/purchase/stripeReturn.ts';

const subject = 'buyer';
const wallet = 'signed-wallet';
const returned = { status: 'success', sessionId: 'cs_returned' } as const;
const match = { stripeSessionIds: [returned.sessionId], deliveries: [] };
const empty = { stripeSessionIds: [], deliveries: [] };

function harness(t: TestContext) {
  let now = 10_000;
  let online = true;
  const timers = new Map<() => void, number>();
  const listeners = new Set<() => void>();
  const records = new Map<string, string>();
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => { records.set(key, value); },
    removeItem: (key: string) => { records.delete(key); },
  };
  const presence: Array<{
    subject: string; request: ShipmentPresenceRequest; signal: AbortSignal; resolve(value: ShipmentPresenceResponse): void;
  }> = [];
  const history: Array<{ subject: string; signal: AbortSignal; resolve(value: ShipmentHistoryPage): void }> = [];
  const runtime: StripeRecoveryRuntime = {
    now: () => now,
    schedule(run, delay) {
      timers.set(run, now + delay);
      return () => { timers.delete(run); };
    },
    available: () => online,
    subscribeAvailability(run) {
      listeners.add(run);
      return () => { listeners.delete(run); };
    },
    storage,
    presence: (request, subject, signal) => new Promise(resolve => presence.push({ request, subject, signal, resolve })),
    history: (subject, signal) => new Promise(resolve => history.push({ subject, signal, resolve })),
    cachedHistory: () => undefined,
    saveHistory: t.mock.fn(),
    clearHistory: t.mock.fn(),
  };
  const controller = createStripeRecoveryController(runtime);
  t.after(controller.detach);
  const onStatus = t.mock.fn();
  const onCompleted = t.mock.fn();
  const reconcileProfile = t.mock.fn(async (_options?: ReconcileProfileStateRequest) => ({ mergedStripeDeliveryOrders: 0 }));
  const refreshProfileState = t.mock.fn(async () => true);
  const guest: StripeRecoveryInput = {
    auth: { authSubject: subject, authenticated: false, sessionWallet: null, loading: false, sessionResolution: 'settled',
      shipmentsRevision: 0, reconcileProfile, refreshProfileState },
    connectedWallet: undefined, dropId: 'drop', mintStats: undefined, shouldFetchMintStats: false,
    refetchStats: async () => undefined, onCompleted, onStatus,
  };
  const signed = { ...guest, auth: { ...guest.auth, authenticated: true, sessionWallet: wallet } };
  const tick = async (ms: number) => {
    now += ms;
    for (const [run, time] of [...timers]) {
      if (time <= now && timers.delete(run)) run();
    }
    await flush();
  };
  const setOnline = (value: boolean) => {
    online = value;
    for (const run of listeners) run();
  };
  return {
    controller, guest, signed, timers, listeners, tick, setOnline, presence, history, storage,
    onStatus, onCompleted, reconcileProfile, refreshProfileState, markers: () => loadStripeCheckoutMarkers(storage),
  };
}

test('an expired stock adjustment stays expired when the original buyer returns', async t => {
  const f = harness(t);
  f.setOnline(false);
  const buyer = { ...f.guest, mintStats: { total: 5, minted: 4, remaining: 1 } };
  const remaining = () => applyOptimisticStripeCheckoutMintProgress(
    buyer.mintStats, visibleStripeRecovery(f.controller.getSnapshot(), buyer).optimisticMintProgress,
  )?.remaining;
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: returned.sessionId, dropId: 'drop', remainingBeforeCheckout: 1 });
  f.controller.update(buyer, returned);
  assert.equal(remaining(), 0);
  await f.tick(windowMs);
  assert.equal(remaining(), 1);
  f.controller.update({ ...buyer, auth: { ...buyer.auth, authSubject: 'other' } });
  await f.tick(windowMs);
  f.controller.update(buyer);
  assert.equal(remaining(), 1);
});

test('a buyer switch preserves only the remaining time on a stock adjustment', async t => {
  const f = harness(t);
  f.setOnline(false);
  const other = { ...f.guest, auth: { ...f.guest.auth, authSubject: 'other' } };
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: returned.sessionId, dropId: 'drop',
    variantKey: 'M', variantRemainingBeforeCheckout: 1 });
  f.controller.update(f.guest, returned);
  const initial = f.controller.getSnapshot().optimisticMintProgress;
  assert.ok(initial);
  f.controller.update(other);
  assert.equal(f.controller.getSnapshot().optimisticMintProgress, null);
  await f.tick(windowMs - 1);
  f.controller.update(f.guest);
  assert.deepEqual(f.controller.getSnapshot().optimisticMintProgress, initial);
  await f.tick(1);
  assert.equal(f.controller.getSnapshot().optimisticMintProgress, null);
});

test('late buyer validation cannot start a stock adjustment past the original return deadline', async t => {
  const f = harness(t);
  f.setOnline(false);
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: returned.sessionId, dropId: 'drop', remainingBeforeCheckout: 1 });
  f.controller.update({ ...f.guest, auth: { ...f.guest.auth, authSubject: null, sessionResolution: 'resolving' } }, returned);
  await f.tick(windowMs);
  f.controller.update(f.guest);
  assert.equal(f.controller.getSnapshot().optimisticMintProgress, null);
  assert.equal(f.markers()[0].status, 'completed');
  f.setOnline(true);
  f.presence[0].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 1);
});

test('wallet fallback stops on a match even if another tab already removed the marker', async t => {
  const f = harness(t);
  const sessionId = returned.sessionId;
  rememberStripeCheckoutStarted({ authSubject: subject, sessionId, dropId: 'drop', createdAt: 1_000 }, f.storage);
  completeStripeCheckoutMarker({ authSubject: subject, sessionId, completedAt: 2_000 }, f.storage);
  await f.tick(windowMs);
  const refresh = async (shipmentsRevision: number) => {
    f.controller.update({ ...f.signed, auth: { ...f.signed.auth, shipmentsRevision } });
    await flush();
  };
  await refresh(0);
  for (let index = 0; index < 3; index++) {
    f.presence[index].resolve(empty);
    await flush();
  }
  assert.equal(f.controller.getSnapshot().profileRecoveryPending, false);
  forgetCompletedStripeCheckoutMarkersForAuthSubject({ authSubject: subject, sessionIds: [sessionId] }, f.storage);
  await refresh(1);
  f.presence[3].resolve(match);
  await flush();
  assert.deepEqual(f.controller.getSnapshot().recoveredProfile, { owner: wallet, key: subject + ':' + sessionId });
  await refresh(2);
  await refresh(3);
  assert.equal(f.presence.length, 4);
  assert.equal(f.reconcileProfile.mock.callCount(), 1);
});

test('a cross-tab match retires only the confirmed session from the current buyer’s recovery', async t => {
  const f = harness(t);
  const pending = 'cs_waiting';
  for (const [authSubject, sessionId] of [[subject, returned.sessionId], [subject, pending], ['other', returned.sessionId]]) {
    rememberStripeCheckoutStarted({ authSubject, sessionId, dropId: 'drop', createdAt: 1_000 }, f.storage);
    completeStripeCheckoutMarker({ authSubject, sessionId, completedAt: 2_000 }, f.storage);
  }
  f.controller.update(f.signed);
  await flush();
  forgetCompletedStripeCheckoutMarkersForAuthSubject({ authSubject: subject, sessionIds: [returned.sessionId] }, f.storage);
  f.presence[0].resolve(match);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [pending]);
  assert.equal(f.controller.getSnapshot().profileRecoveryPending, true);
  assert.deepEqual(f.controller.getSnapshot().recoveredProfile, { owner: wallet, key: subject + ':' + returned.sessionId });
  f.presence[1].resolve({ ...empty, stripeSessionIds: [pending] });
  await flush();
  assert.equal(f.controller.getSnapshot().profileRecoveryPending, false);
  assert.deepEqual(f.controller.getSnapshot().recoveredProfile, { owner: wallet, key: subject + ':' + pending });
  assert.deepEqual(f.markers().map(entry => [entry.authSubject, entry.sessionId]), [['other', returned.sessionId]]);
  assert.equal(f.onCompleted.mock.callCount(), 0);
});

function walletWithUnwritableMarkers(t: TestContext) {
  const f = harness(t);
  const sessions = [returned.sessionId, 'cs_waiting'];
  for (const sessionId of sessions) {
    rememberStripeCheckoutStarted({ authSubject: subject, sessionId, dropId: 'drop', createdAt: 1_000 }, f.storage);
    completeStripeCheckoutMarker({ authSubject: subject, sessionId, completedAt: 2_000 }, f.storage);
  }
  rememberStripeCheckoutStarted({ authSubject: subject, sessionId: 'cs_started', dropId: 'drop' }, f.storage);
  t.mock.method(f.storage, 'setItem', () => { throw new Error('Storage write failed'); });
  return { ...f, sessions };
}

test('failed marker removals cannot alternate wallet lookups after the deadline', async t => {
  const f = walletWithUnwritableMarkers(t);
  await f.tick(windowMs);
  f.controller.update(f.signed);
  await flush();
  assert.deepEqual(f.presence[0].request.stripeSessionIds, f.sessions);
  f.presence[0].resolve(match);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, ['cs_waiting']);
  f.presence[1].resolve({ stripeSessionIds: ['cs_waiting'], deliveries: [] });
  await flush();
  assert.equal(f.presence.length, 2);
  assert.equal(f.controller.getSnapshot().profileRecoveryPending, false);
  assert.deepEqual(f.controller.getSnapshot().recoveredProfile, { owner: wallet, key: subject + ':cs_waiting' });
  f.controller.update({ ...f.signed, auth: { ...f.signed.auth, shipmentsRevision: 1 } });
  await f.tick(windowMs);
  assert.equal(f.presence.length, 2);
  assert.equal(f.refreshProfileState.mock.callCount(), 2);
  assert.equal(f.reconcileProfile.mock.callCount(), 0);
  assert.equal(f.markers().filter(marker => marker.status === 'completed').length, 2);
});

test('a fresh return verifies only its own session after failed marker removals', async t => {
  const f = walletWithUnwritableMarkers(t);
  f.controller.update(f.signed);
  await flush();
  assert.deepEqual(f.presence[0].request.stripeSessionIds, f.sessions);
  f.presence[0].resolve({ stripeSessionIds: f.sessions, deliveries: [] });
  await flush();
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: 'cs_new', dropId: 'drop' });
  await flush();
  assert.equal(f.presence.length, 1);
  f.controller.update(f.signed, returned);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [returned.sessionId]);
  assert.equal(f.onCompleted.mock.callCount(), 0);
  f.presence[1].resolve(match);
  await f.tick(windowMs);
  assert.equal(f.onCompleted.mock.callCount(), 1);
  assert.equal(f.presence.length, 2);
});

test('wallet confirmations stay with their buyer and the next successful removal clears stale entries', async t => {
  const f = harness(t);
  const other = 'other';
  for (const [authSubject, sessionId] of [[subject, returned.sessionId], [subject, 'cs_waiting'], [other, returned.sessionId]]) {
    rememberStripeCheckoutStarted({ authSubject, sessionId, dropId: 'drop', createdAt: 1_000 }, f.storage);
    completeStripeCheckoutMarker({ authSubject, sessionId, completedAt: 2_000 }, f.storage);
  }
  t.mock.method(f.storage, 'setItem', () => { throw new Error('Storage write failed'); }, { times: 1 });
  f.controller.update(f.signed);
  await flush();
  f.presence[0].resolve(match);
  await flush();
  assert.equal(f.markers().length, 3);
  f.presence[1].resolve({ ...empty, stripeSessionIds: ['cs_waiting'] });
  await flush();
  assert.deepEqual(f.markers().map(m => [m.authSubject, m.sessionId]), [[other, returned.sessionId]]);
  f.controller.update({ ...f.signed, auth: { ...f.signed.auth, authSubject: other } });
  await flush();
  assert.deepEqual(f.presence[2].request.stripeSessionIds, [returned.sessionId]);
  assert.equal(f.presence[2].subject, other);
});

test('starting another checkout persists an earlier unsaved return at its original time', async t => {
  const f = harness(t);
  const earlier = 'cs_earlier';
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: earlier, dropId: 'drop' });
  t.mock.method(f.storage, 'setItem', () => { throw new Error('Storage full'); }, { times: 1 });
  f.controller.update(f.guest, { status: 'success', sessionId: earlier });
  await f.tick(5_000);
  assert.equal(f.markers()[0].status, 'started');
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: returned.sessionId, dropId: 'drop' });
  assert.equal(f.presence[0].signal.aborted, false);
  assert.deepEqual(f.markers().map(m => [m.sessionId, m.status, m.completedAt]), [
    [returned.sessionId, 'started', undefined], [earlier, 'completed', 10_000],
  ]);
});

test('a partial wallet match preserves other unsaved completions after repeated write failures', async t => {
  const f = harness(t);
  const earlier = 'cs_earlier';
  for (const sessionId of [earlier, returned.sessionId]) {
    f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId, dropId: 'drop' });
  }
  const write = t.mock.method(f.storage, 'setItem', () => { throw new Error('Storage full'); });
  f.controller.update(f.guest, { status: 'success', sessionId: earlier });
  await f.tick(5_000);
  f.controller.update(f.signed, returned);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [earlier, returned.sessionId]);
  assert.deepEqual(f.markers().map(m => m.status), ['started', 'started']);
  write.mock.restore();
  f.presence[1].resolve(match);
  await flush();
  assert.deepEqual(f.presence[2].request.stripeSessionIds, [earlier]);
  assert.deepEqual(f.markers().map(m => [m.sessionId, m.status, m.completedAt]), [[earlier, 'completed', 10_000]]);
  f.presence[2].resolve({ ...empty, stripeSessionIds: [earlier] });
  await flush();
  assert.deepEqual(f.markers(), []);
  assert.equal(f.onCompleted.mock.callCount(), 1);
});

test('an unsaved completion cannot restore a deleted marker or complete another buyer’s marker', async t => {
  const f = harness(t);
  const earlier = 'cs_earlier';
  f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: earlier, dropId: 'drop' });
  t.mock.method(f.storage, 'setItem', () => { throw new Error('Storage full'); }, { times: 1 });
  f.controller.update(f.guest, { status: 'success', sessionId: earlier });
  await flush();
  assert.equal(f.markers()[0].status, 'started');
  saveStripeCheckoutMarkers([], f.storage);
  rememberStripeCheckoutStarted({ authSubject: 'other', sessionId: earlier, dropId: 'drop' }, f.storage);
  f.controller.update(f.guest, returned);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [returned.sessionId]);
  assert.deepEqual(f.markers().map(m => [m.authSubject, m.status]), [['other', 'started']]);
});

test('a failed marker read during a new return keeps checking earlier sessions until they match', async t => {
  const f = harness(t);
  const earlier = 'cs_earlier';
  rememberStripeCheckoutStarted({ authSubject: subject, sessionId: earlier, dropId: 'drop', createdAt: 1_000 }, f.storage);
  completeStripeCheckoutMarker({ authSubject: subject, sessionId: earlier, completedAt: 2_000 }, f.storage);
  f.controller.update(f.guest);
  await flush();
  assert.deepEqual(f.presence[0].request.stripeSessionIds, [earlier]);

  const read = t.mock.method(f.storage, 'getItem', () => { throw new Error('Storage temporarily unavailable'); });
  f.controller.update(f.guest, returned);
  read.mock.restore();
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [earlier, returned.sessionId]);
  f.presence[1].resolve(match);
  await f.tick(0);
  await f.tick(3_000);
  assert.deepEqual(f.presence[2].request.stripeSessionIds, [earlier, returned.sessionId]);
  assert.equal(f.onCompleted.mock.callCount(), 1);
  assert.deepEqual(f.markers().map(marker => marker.sessionId), [earlier]);
});

test('a successful empty marker read honors another tab clearing earlier sessions', async t => {
  const f = harness(t);
  const earlier = 'cs_earlier';
  rememberStripeCheckoutStarted({ authSubject: subject, sessionId: earlier, dropId: 'drop', createdAt: 1_000 }, f.storage);
  completeStripeCheckoutMarker({ authSubject: subject, sessionId: earlier, completedAt: 2_000 }, f.storage);
  f.controller.update(f.guest);
  await flush();
  forgetCompletedStripeCheckoutMarkersForAuthSubject({ authSubject: subject, sessionIds: [earlier] }, f.storage);
  f.controller.update(f.guest, returned);
  await flush();
  assert.deepEqual(f.presence[1].request.stripeSessionIds, [returned.sessionId]);
});

for (const unavailable of ['once', 'throughout checkout'] as const) {
  test(`starting checkout keeps pending sessions when marker storage is unreadable ${unavailable}`, async t => {
    const f = harness(t);
    const earlier = 'cs_earlier';
    rememberStripeCheckoutStarted({ authSubject: subject, sessionId: earlier, dropId: 'drop', createdAt: 1_000 }, f.storage);
    completeStripeCheckoutMarker({ authSubject: subject, sessionId: earlier, completedAt: 2_000 }, f.storage);
    f.controller.update(f.guest);
    await flush();
    rememberStripeCheckoutStarted({ authSubject: 'other', sessionId: 'cs_other', dropId: 'drop' }, f.storage);
    const read = t.mock.method(f.storage, 'getItem', () => { throw new Error('Storage unavailable'); },
      unavailable === 'once' ? { times: 1 } : {});
    f.controller.rememberCheckoutStarted({ authSubject: subject, sessionId: returned.sessionId, dropId: 'drop' });
    assert.equal(f.presence[0].signal.aborted, false);
    f.controller.update(f.guest, returned);
    await flush();
    assert.deepEqual(f.presence[1].request.stripeSessionIds, [earlier, returned.sessionId]);
    if (unavailable === 'throughout checkout') {
      f.controller.update(f.guest, { status: 'success', sessionId: 'cs_later' });
      await flush();
      assert.deepEqual(f.presence[2].request.stripeSessionIds, [earlier, 'cs_later', returned.sessionId]);
    }
    read.mock.restore();
    const saved = f.markers();
    assert.ok(saved.some(marker => marker.sessionId === earlier && marker.status === 'completed'));
    assert.ok(saved.some(marker => marker.sessionId === 'cs_other'));
    if (unavailable === 'once') assert.ok(saved.some(marker => marker.sessionId === returned.sessionId && marker.status === 'completed'));
  });
}

test('a return stays unbound through validation and gets exactly one overdue check after reconnecting', async t => {
  const f = harness(t);
  f.setOnline(false);
  f.controller.update({ ...f.guest, auth: { ...f.guest.auth, authSubject: 'cached', sessionResolution: 'resolving' } }, returned);
  await f.tick(windowMs);
  assert.match(f.onStatus.mock.calls[0].arguments[0], /still pending/i);
  f.controller.update(f.guest);
  await flush();
  assert.equal(f.presence.length, 0);
  f.setOnline(true);
  f.setOnline(true);
  assert.equal(f.presence.length, 1);
  assert.equal(f.presence[0].subject, subject);
  f.presence[0].resolve(match);
  await flush();
  f.history[0].resolve({ orders: [], nextCursor: null });
  await f.tick(windowMs);
  f.setOnline(true);
  assert.equal(f.presence.length, 1);
  assert.equal(f.history.length, 1);
  assert.equal(f.onCompleted.mock.callCount(), 1);
  assert.equal(f.onStatus.mock.calls.at(-1)?.arguments[0], null);
  assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.size, 0);
});

test('revisiting the same session discards its earlier reply even if transport ignores cancellation', async t => {
  const f = harness(t);
  f.controller.update(f.guest, returned);
  await flush();
  const pending = f.controller.getSnapshot();
  f.controller.update({ ...f.guest, onCompleted: message => f.onCompleted(message) });
  assert.equal(f.controller.getSnapshot(), pending);
  assert.equal(f.presence.length, 1);
  f.controller.update(f.guest, returned);
  await flush();
  assert.equal(f.presence[0].signal.aborted, true);
  f.presence[0].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 0);
  assert.equal(f.history.length, 0);
  f.presence[1].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 1);
  assert.equal(f.history.length, 1);
  f.controller.detach();
  assert.equal(f.history[0].signal.aborted, true);
  const detached = f.controller.getSnapshot();
  f.history[0].resolve({ orders: [], nextCursor: null });
  await f.tick(windowMs);
  assert.equal(f.controller.getSnapshot(), detached);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.timers.size, 0);
});

test('wallet retries reconcile once with delivery recovery, then only check presence after fallback', async t => {
  const f = harness(t);
  f.controller.rememberCheckoutStarted({ authSubject: subject, dropId: 'drop', sessionId: returned.sessionId });
  f.controller.update(f.signed, returned);
  await flush();
  async function miss(index: number) {
    f.presence[index].resolve(empty);
    await flush();
  }
  await miss(0);
  await miss(1);
  await f.tick(2_999);
  assert.equal(f.presence.length, 2);
  await f.tick(1);
  await miss(2);
  await miss(3);
  await f.tick(windowMs);
  await miss(4);
  await miss(5);
  assert.deepEqual(f.reconcileProfile.mock.calls.map(call => call.arguments[0]), [
    { mergeStripeDeliveryOrders: true, includeDeliveryRecovery: true },
    { mergeStripeDeliveryOrders: true, includeDeliveryRecovery: false },
    { mergeStripeDeliveryOrders: true, includeDeliveryRecovery: false },
  ]);
  assert.equal(f.controller.getSnapshot().profileRecoveryPending, false);
  assert.equal(f.markers().length, 1);
  const refreshed = { ...f.signed, auth: { ...f.signed.auth, shipmentsRevision: 1 } };
  f.controller.update(refreshed);
  assert.equal(f.presence[6].signal.aborted, true);
  f.presence[6].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 0);
  f.presence[7].resolve(match);
  await flush();
  assert.equal(f.reconcileProfile.mock.callCount(), 3);
  assert.equal(f.refreshProfileState.mock.callCount(), 1);
  assert.deepEqual(f.markers(), []);
  assert.equal(f.onCompleted.mock.callCount(), 1);
  const view = visibleStripeRecovery(f.controller.getSnapshot(), refreshed);
  assert.deepEqual(view.recoveredProfile, { owner: wallet, key: subject + ':' + returned.sessionId });
});

test('switching buyers cancels outstanding reads and hides the previous page before the new identity commits', async t => {
  const f = harness(t);
  f.controller.update(f.guest, returned);
  await flush();
  f.presence[0].resolve(empty);
  await flush();
  const order = { dropId: 'drop', deliveryId: 1, status: 'ready_to_ship' as const, items: [] };
  f.history[0].resolve({ orders: [order], nextCursor: null });
  await f.tick(3_000);
  const replacement = { ...f.guest, auth: { ...f.guest.auth, authSubject: 'next-buyer' } };
  const first = f.controller.getSnapshot();
  assert.deepEqual(first.anonymousHistory.orders, [order]);
  assert.deepEqual(visibleStripeRecovery(first, replacement).anonymousHistory.orders, []);
  f.controller.update(replacement);
  assert.equal(f.presence[1].signal.aborted, true);
  f.presence[1].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 0);
  assert.equal(f.history.length, 1);
  assert.equal(f.controller.getSnapshot().anonymousHistory.visible, false);
});

for (const scope of ['guest', 'signed'] as const) {
  test(`a buyer switch during ${scope} confirmation cannot start work for the replacement account`, async t => {
    const f = harness(t);
    const dismiss = t.mock.fn();
    const replacement = { ...f.guest, auth: { ...f.guest.auth, authSubject: 'replacement' } };
    f.controller.update({ ...f[scope], onCompleted() {
      f.controller.update(replacement);
      return dismiss;
    } }, returned);
    await flush();
    f.presence[0].resolve(match);
    await flush();
    assert.equal(f.history.length, 0);
    assert.equal(f.refreshProfileState.mock.callCount(), 0);
    assert.equal(dismiss.mock.callCount(), 1);
    const view = visibleStripeRecovery(f.controller.getSnapshot(), replacement);
    assert.equal(view.recoveredProfile, null);
    assert.equal(view.anonymousHistory.visible, false);
  });
}

test('revalidating the same wallet resumes its attempt without restarting delivery recovery', async t => {
  const f = harness(t);
  f.controller.update(f.signed, returned);
  await flush();
  f.presence[0].resolve(empty);
  await flush();
  assert.equal(f.reconcileProfile.mock.calls[0].arguments[0]?.includeDeliveryRecovery, true);
  f.controller.update({ ...f.signed, auth: { ...f.signed.auth, sessionResolution: 'resolving' } });
  assert.equal(f.presence[1].signal.aborted, true);
  f.controller.update(f.signed);
  await flush();
  f.presence[2].resolve(empty);
  await flush();
  assert.equal(f.reconcileProfile.mock.calls[1].arguments[0]?.includeDeliveryRecovery, false);
  f.presence[3].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 1);
  f.controller.update(f.signed, returned);
  await flush();
  f.presence[4].resolve(empty);
  await flush();
  assert.equal(f.reconcileProfile.mock.calls[2].arguments[0]?.includeDeliveryRecovery, true);
});

test('connecting the restored wallet replaces pending reads but keeps the completed delivery check', async t => {
  const f = harness(t);
  f.controller.update(f.signed, returned);
  await flush();
  f.presence[0].resolve(empty);
  await flush();
  f.controller.update({ ...f.signed, connectedWallet: wallet });
  assert.equal(f.presence[1].signal.aborted, true);
  f.presence[1].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 0);
  f.presence[2].resolve(empty);
  await flush();
  assert.deepEqual(f.reconcileProfile.mock.calls.map(call => call.arguments[0]?.includeDeliveryRecovery), [true, false]);
  f.presence[3].resolve(match);
  await flush();
  assert.equal(f.onCompleted.mock.callCount(), 1);
});
