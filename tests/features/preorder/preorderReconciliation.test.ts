import assert from 'node:assert/strict';
import test, { after, afterEach, beforeEach } from 'node:test';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { getPreorderConfig, type PreorderOrder, type PreorderRecoveryResponse } from '../../../shared/preorders.ts';
import type { PreorderRecoveryApi } from '../../../src/lib/preorderReconciliation.ts';
import { acknowledgePreorderFailure, listPreorderRecoveries, resolvePreorderInventoryAssets, upsertPreorderRecovery } from '../../../src/lib/preorderRecovery.ts';
import { runPreorderStatus } from '../../../src/lib/preorderStatusQueue.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { usePreorderRecovery } = await import('../../../src/hooks/usePreorderRecovery.ts');
const config = getPreorderConfig('mi_note_cards_devnet')!;
const buyer = Keypair.generate().publicKey.toBase58();
const ethereumAddress = '0x0000000000000000000000000000000000000001';
const signature = bs58.encode(new Uint8Array(64).fill(1));

beforeEach(t => {
  if ('after' in t) installBrowserLocks(t);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});
afterEach(() => { cleanup(); window.localStorage.clear(); window.sessionStorage.clear(); });
after(() => dom.window.close());

function fixture(id: number, status: PreorderOrder['status'] = 'submitted'): PreorderOrder {
  return { orderId: `order-${id}`, preorderId: config.preorderId, buyer, ethereumAddress,
    cardIds: [id], assets: [{ id, address: Keypair.generate().publicKey.toBase58() }], status,
    confirmedSlot: status === 'prepared' ? null : 100 + id, signature: status === 'prepared' ? null : signature,
    expiresAtMs: Date.now() + 120_000 };
}

function saveSubmission(orderId?: string) {
  const key = `mons:preorder:v1:${config.cluster}:${config.collection}:${buyer}`;
  window.localStorage.setItem(key, JSON.stringify({ requestId: 'saved', cardIds: [1], ethereumAddress, submittedAttempt: true, orderId }));
  return key;
}

async function visibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')); });
}

function runtime() {
  const orders = new Map<string, PreorderOrder>();
  const settled: PreorderOrder[] = [];
  const api: PreorderRecoveryApi = {
    cancel: async input => ({ order: { ...orders.get(input.orderId)!, status: 'cancelled' } }),
    status: async (_id, orderId) => ({ order: orderId ? orders.get(orderId) ?? null : null }),
    recoveries: async () => ({ order: null, recoveries: [], nextRecoveryCursor: null }),
  };
  const options = { config, buyer, signedIn: true, authenticatedBuyer: buyer,
    onSettled: (value: PreorderOrder) => { settled.push(value); } };
  return { api, options, orders, settled };
}

test('reload restores confirmed artwork and quietly finalizes without replaying success', async () => {
  const { api, options, orders, settled } = runtime();
  const confirmed = fixture(1);
  await upsertPreorderRecovery(confirmed);
  orders.set(confirmed.orderId, { ...confirmed, status: 'succeeded' });
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await waitFor(() => assert.equal(settled.length, 1));
  assert.equal(result.current.pending, null);
  const asset = confirmed.assets[0].address;
  await act(async () => { await resolvePreorderInventoryAssets(buyer, [asset]); });
  assert.deepEqual(listPreorderRecoveries(buyer)[0].resolvedAssetIds, [asset]);
  await act(async () => { await upsertPreorderRecovery(confirmed); });
  assert.equal(listPreorderRecoveries(buyer)[0].order.status, 'succeeded');
  assert.deepEqual(listPreorderRecoveries(buyer)[0].resolvedAssetIds, [asset]);
});

test('paginated discovery restores multiple orders without local storage and repeats on focus', async () => {
  const { api, options, orders } = runtime();
  const first = fixture(1);
  const second = fixture(2);
  orders.set(first.orderId, first);
  orders.set(second.orderId, second);
  const cursors: (string | undefined)[] = [];
  api.recoveries = async (_id, cursor) => {
    cursors.push(cursor);
    return { order: null, recoveries: cursor ? [second] : [first], nextRecoveryCursor: cursor ? null : 'page-2' };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await waitFor(() => assert.equal(listPreorderRecoveries(buyer).length, 2));
  assert.deepEqual(cursors, [undefined, 'page-2']);
  const initialRequests = cursors.length;
  assert.equal(result.current.pending, null);
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  await waitFor(() => assert.equal(cursors.length, initialRequests + 2));
});

for (const initialResult of ['complete', 'failed'] as const) {
  test(`hidden tabs pause ${initialResult} discovery and refresh on becoming visible`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    const { api, options } = runtime();
    let requests = 0;
    api.recoveries = async () => {
      requests++;
      if (initialResult === 'failed' && requests === 1) throw new Error('Unavailable');
      return { order: null, recoveries: [], nextRecoveryCursor: null };
    };
    const view = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    assert.equal(requests, 1);
    await visibility('hidden');
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.equal(requests, 1);
    await visibility('visible');
    assert.equal(requests, 2);
    await act(async () => { window.dispatchEvent(new dom.window.Event('online')); });
    assert.equal(requests, 2);
    view.unmount();
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'));
      document.dispatchEvent(new dom.window.Event('visibilitychange'));
      t.mock.timers.tick(60_000);
    });
    assert.equal(requests, 2);
  });
}

test('returning to a visible tab discovers new confirmations during a slow order check', async () => {
  const { api, options } = runtime();
  const saved = fixture(1, 'succeeded');
  const other = fixture(2);
  saveSubmission(saved.orderId);
  const response = Promise.withResolvers<{ order: PreorderOrder }>();
  let checks = 0;
  api.status = async (_id, id) => {
    if (id !== saved.orderId) return { order: other };
    checks++;
    return response.promise;
  };
  renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  assert.equal(checks, 1);
  await visibility('hidden');
  api.recoveries = async () => ({ order: null, recoveries: [other], nextRecoveryCursor: null });
  await visibility('visible');
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  await act(async () => { response.resolve({ order: saved }); });
  assert.equal(checks, 1);
  assert.deepEqual(listPreorderRecoveries(buyer).map(({ order }) => order.orderId), [saved.orderId, other.orderId]);
});

test('idle recovery reads each collection once and schedules no polling', async t => {
  const { api, options } = runtime();
  const requests: string[] = [];
  const intervals = t.mock.method(globalThis, 'setInterval');
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  api.recoveries = async id => {
    requests.push(id);
    return { order: null, recoveries: [], nextRecoveryCursor: null };
  };
  const mainnet = getPreorderConfig('mi_note_cards')!;
  renderHook(() => {
    usePreorderRecovery(options, api);
    usePreorderRecovery({ ...options, config: mainnet }, api);
  }, { reactStrictMode: true });
  await act(async () => {});
  assert.deepEqual(requests, [config.preorderId, mainnet.preorderId]);
  assert.equal(intervals.mock.callCount(), 0);
  assert.equal(timeouts.mock.calls.filter(call => Number(call.arguments[1]) > 0).length, 0);
});

test('foreground discovery backs off on errors, then continues pagination once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const { api, options } = runtime();
  const cursors: (string | undefined)[] = [];
  api.recoveries = async (_id, cursor) => {
    cursors.push(cursor);
    if (cursors.length <= 2) throw new Error('Offline');
    return { order: null, recoveries: [], nextRecoveryCursor: cursor ? null : 'page-2' };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  const tick = async (ms: number) => act(async () => { t.mock.timers.tick(ms); });
  await tick(999);
  assert.equal(cursors.length, 1);
  await tick(1);
  await tick(1_999);
  assert.equal(cursors.length, 2);
  await tick(1);
  assert.equal(result.current.recoveryReady, true);
  assert.equal(result.current.error, null);
  await tick(60_000);
  assert.deepEqual(cursors, [undefined, undefined, undefined, 'page-2']);
});

test('a failed first page still retries history after another tab saves an order ID', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, orders, settled } = runtime();
  const saved = fixture(1, 'succeeded');
  const other = fixture(2);
  orders.set(saved.orderId, saved);
  orders.set(other.orderId, { ...other, status: 'succeeded' });
  let requests = 0;
  api.recoveries = async () => {
    if (++requests === 1) throw new Error('Offline');
    return { order: null, recoveries: [other], nextRecoveryCursor: null };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  assert.ok(result.current.error);
  await act(async () => {
    t.mock.timers.tick(500);
    const key = saveSubmission(saved.orderId);
    window.dispatchEvent(new dom.window.StorageEvent('storage', { key }));
  });
  assert.equal(result.current.pending, null);
  assert.equal(result.current.error, null);
  await act(async () => { t.mock.timers.tick(2_499); });
  assert.equal(requests, 1);
  await act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(settled.map(order => order.orderId), [saved.orderId, other.orderId]);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(requests, 2);
});

test('adopting a replacement before its storage event keeps the history retry and shares the status check', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, settled } = runtime();
  const key = saveSubmission('previous');
  const replacement = fixture(1, 'succeeded');
  const previous = Promise.withResolvers<{ order: null }>();
  const pending = Promise.withResolvers<{ order: PreorderOrder }>();
  const checks: (string | undefined)[] = [];
  api.status = async (_id, id) => {
    checks.push(id);
    return id === 'previous' ? previous.promise : pending.promise;
  };
  const history = t.mock.method(api, 'recoveries');
  history.mock.mockImplementationOnce(async () => { throw new Error('Offline'); });
  renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  await act(async () => {
    t.mock.timers.tick(500);
    saveSubmission(replacement.orderId);
    previous.resolve({ order: null });
  });
  assert.deepEqual(checks, ['previous', replacement.orderId]);
  await act(async () => { window.dispatchEvent(new dom.window.StorageEvent('storage', { key })); });
  await act(async () => { pending.resolve({ order: replacement }); });
  assert.deepEqual(checks, ['previous', replacement.orderId]);
  assert.deepEqual(settled.map(order => order.orderId), [replacement.orderId]);
  await act(async () => { t.mock.timers.tick(2_499); });
  assert.equal(history.mock.callCount(), 1);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(history.mock.callCount(), 2);
});

for (const outcome of ['failed', 'submitted'] as const) {
  test(`clearing a known order shares the running status check when it returns ${outcome}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options, settled } = runtime();
    const submitted = { ...fixture(1), confirmedSlot: null };
    const key = saveSubmission(submitted.orderId);
    const oldValue = window.localStorage.getItem(key);
    const held = Promise.withResolvers<void>();
    const checks: (string | undefined)[] = [];
    api.status = async (_id, id) => {
      checks.push(id);
      const status = checks.length === 1 ? outcome : 'failed';
      await held.promise;
      return { order: { ...submitted, status } };
    };
    const { result } = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    let unrelatedStarted = false;
    await act(async () => {
      window.localStorage.removeItem(key);
      window.dispatchEvent(new dom.window.StorageEvent('storage', { key, oldValue, newValue: null, storageArea: window.localStorage }));
      void runPreorderStatus(async () => { unrelatedStarted = true; });
    });
    await act(async () => { t.mock.timers.tick(3_000); });
    const inFlight = { checks: [...checks], unrelatedStarted };
    await act(async () => { held.resolve(); });
    assert.deepEqual(inFlight, { checks: [submitted.orderId], unrelatedStarted: true });
    assert.equal(window.localStorage.getItem(key), null);
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.deepEqual(checks, outcome === 'failed' ? [submitted.orderId] : [submitted.orderId, submitted.orderId]);
    assert.equal(result.current.pending, null);
    assert.deepEqual(settled.map(order => order.status), ['failed']);
  });
}

test('clearing a queued submission keeps its status check and discards the obsolete history read', async t => {
  const { api, options, orders, settled } = runtime();
  const failed = { ...fixture(1, 'failed'), confirmedSlot: null };
  orders.set(failed.orderId, failed);
  const key = saveSubmission(failed.orderId);
  const oldValue = window.localStorage.getItem(key);
  const blocked = Promise.withResolvers<void>();
  const busy = [runPreorderStatus(() => blocked.promise), runPreorderStatus(() => blocked.promise)];
  const status = t.mock.method(api, 'status');
  const history = t.mock.method(api, 'recoveries');
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  await act(async () => {
    window.localStorage.removeItem(key);
    window.dispatchEvent(new dom.window.StorageEvent('storage', { key, oldValue, newValue: null, storageArea: window.localStorage }));
    blocked.resolve();
    await Promise.all(busy);
  });
  assert.equal(history.mock.callCount(), 1);
  assert.equal(status.mock.callCount(), 1);
  assert.deepEqual(settled, [failed]);
  assert.equal(result.current.pending, null);
});

test('an invalidated first page recovers the active order only after a fresh scan', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, orders, settled } = runtime();
  const confirmed = fixture(1);
  const active = { ...fixture(2), confirmedSlot: null };
  orders.set(confirmed.orderId, { ...confirmed, status: 'succeeded' });
  orders.set(active.orderId, { ...active, status: 'succeeded', confirmedSlot: 102 });
  const initial = Promise.withResolvers<PreorderRecoveryResponse>();
  const fresh = Promise.withResolvers<PreorderRecoveryResponse>();
  let requests = 0;
  api.recoveries = async () => ++requests === 1 ? initial.promise : fresh.promise;
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  assert.equal(requests, 1);
  const key = saveSubmission(confirmed.orderId);
  await act(async () => { window.dispatchEvent(new dom.window.StorageEvent('storage', { key })); });
  await act(async () => { initial.resolve({ order: active, recoveries: [confirmed], nextRecoveryCursor: null }); });
  await act(async () => { t.mock.timers.tick(3_000); });
  assert.equal(result.current.order?.orderId, confirmed.orderId);
  assert.equal(window.localStorage.getItem(key), null);
  assert.equal(requests, 2);
  await act(async () => { fresh.resolve({ order: active, recoveries: [], nextRecoveryCursor: null }); });
  assert.equal(JSON.parse(window.localStorage.getItem(key)!).orderId, active.orderId);
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(settled.at(-1)?.orderId, active.orderId);
  assert.equal(window.localStorage.getItem(key), null);
});

test('a late invalidated page cannot cancel a newer history retry or install its stale order', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, orders } = runtime();
  const previous = fixture(1, 'succeeded');
  const stale = { ...fixture(2), confirmedSlot: null };
  const fresh = { ...fixture(3), confirmedSlot: null };
  orders.set(previous.orderId, previous);
  const initial = Promise.withResolvers<PreorderRecoveryResponse>();
  const pages: number[] = [];
  api.recoveries = async () => {
    pages.push(Date.now());
    if (pages.length === 1) return initial.promise;
    if (pages.length === 2) throw new Error('Offline');
    return { order: fresh, recoveries: [], nextRecoveryCursor: null };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  const key = saveSubmission(previous.orderId);
  await act(async () => { window.dispatchEvent(new dom.window.StorageEvent('storage', { key })); });
  assert.deepEqual(pages, [0, 0]);
  await act(async () => { t.mock.timers.tick(500); });
  await act(async () => { initial.resolve({ order: stale, recoveries: [], nextRecoveryCursor: 'stale-page-2' }); });
  await act(async () => { t.mock.timers.tick(2_499); });
  const beforeRetry = result.current;
  assert.equal(beforeRetry.pending, null);
  assert.equal(window.localStorage.getItem(key), null);
  await act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(pages, [0, 0, 3_000]);
  assert.equal(result.current.pending?.orderId, fresh.orderId);
});

test('a background retry saves a matching submission ID before it disappears from history', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, orders, settled } = runtime();
  const key = saveSubmission();
  const active = { ...fixture(1), confirmedSlot: null };
  orders.set(active.orderId, { ...active, status: 'succeeded', confirmedSlot: 101 });
  const status = t.mock.method(api, 'status');
  const pages: number[] = [];
  api.recoveries = async () => {
    pages.push(Date.now());
    if (Date.now() < 9_000) throw new Error('Offline');
    return { order: Date.now() === 9_000 ? active : null, recoveries: [], nextRecoveryCursor: null };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  for (const ms of [1_000, 2_000, 4_000, 2_000]) await act(async () => { t.mock.timers.tick(ms); });
  assert.deepEqual(JSON.parse(window.localStorage.getItem(key)!), {
    requestId: 'saved', cardIds: [1], ethereumAddress, submittedAttempt: true, orderId: active.orderId,
  });
  assert.equal(result.current.error, null);
  assert.equal(result.current.recoveryReady, true);
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(result.current.pending, null);
  assert.equal(window.localStorage.getItem(key), null);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.deepEqual(pages, [0, 1_000, 3_000, 7_000, 9_000]);
  assert.deepEqual(status.mock.calls.map(call => call.arguments[1]), [active.orderId]);
  assert.deepEqual(settled.map(order => order.orderId), [active.orderId]);
});

for (const mismatch of ['cards', 'Ethereum address']) {
  test(`a background retry preserves an uncertain submission on a mismatch in ${mismatch}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options } = runtime();
    const key = saveSubmission();
    const saved = window.localStorage.getItem(key);
    const active = { ...fixture(mismatch === 'cards' ? 2 : 1), confirmedSlot: null,
      ...(mismatch === 'Ethereum address' && { ethereumAddress: '0x0000000000000000000000000000000000000002' }) };
    const status = t.mock.method(api, 'status');
    api.recoveries = async () => {
      if (Date.now() < 9_000) throw new Error('Offline');
      return { order: active, recoveries: [], nextRecoveryCursor: null };
    };
    const { result } = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    for (const ms of [1_000, 2_000, 4_000, 2_000, 6_000, 1_000]) await act(async () => { t.mock.timers.tick(ms); });
    assert.equal(status.mock.callCount(), 0);
    assert.equal(window.localStorage.getItem(key), saved);
    assert.deepEqual(result.current.pending, JSON.parse(saved!));
  });
}

test('adopting a saved confirmation still recovers a different unconfirmed server order', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options, orders } = runtime();
  const confirmed = fixture(1);
  const active = { ...fixture(2), confirmedSlot: null };
  saveSubmission(confirmed.orderId);
  await upsertPreorderRecovery(confirmed);
  orders.set(confirmed.orderId, confirmed);
  orders.set(active.orderId, active);
  const history = t.mock.fn(async () => ({ order: active, recoveries: [confirmed], nextRecoveryCursor: null }));
  api.recoveries = history;
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(result.current.pending?.orderId, active.orderId);
  orders.set(active.orderId, { ...active, status: 'succeeded', confirmedSlot: 102 });
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(result.current.pending, null);
  assert.equal(history.mock.callCount(), 1);
  assert.deepEqual(listPreorderRecoveries(buyer).map(({ order }) => [order.orderId, order.status]),
    [[confirmed.orderId, 'submitted'], [active.orderId, 'succeeded']]);
});

for (const lookup of ['empty', 'prepared']) {
  test(`a server submission supersedes a local preparation when status is ${lookup}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options, orders, settled } = runtime();
    const submitted = { ...fixture(1), confirmedSlot: null };
    const key = `mons:preorder:v1:${config.cluster}:${config.collection}:${buyer}`;
    window.localStorage.setItem(key, JSON.stringify({ requestId: 'saved', orderId: submitted.orderId, cardIds: [1], ethereumAddress }));
    if (lookup === 'prepared') orders.set(submitted.orderId, { ...submitted, status: 'prepared', signature: null });
    api.recoveries = async () => ({ order: submitted, recoveries: [], nextRecoveryCursor: null });
    const { result } = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    assert.equal(result.current.pending?.submittedAttempt, true);
    assert.equal(JSON.parse(window.localStorage.getItem(key)!).orderId, submitted.orderId);
    orders.set(submitted.orderId, { ...submitted, status: 'succeeded', confirmedSlot: 101 });
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.deepEqual(settled.map(order => order.orderId), [submitted.orderId]);
    assert.equal(window.localStorage.getItem(key), null);
  });

  test(`a submission reported by history survives an initial ${lookup} status and reload`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options, orders, settled } = runtime();
    const previous = fixture(1, 'succeeded');
    const active = { ...fixture(2), confirmedSlot: null };
    const key = saveSubmission(previous.orderId);
    orders.set(previous.orderId, previous);
    if (lookup === 'prepared') orders.set(active.orderId, { ...active, status: 'prepared', signature: null });
    const status = t.mock.method(api, 'status');
    api.recoveries = async () => ({ order: active, recoveries: [], nextRecoveryCursor: null });
    const view = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    assert.equal(JSON.parse(window.localStorage.getItem(key)!).orderId, active.orderId);
    await act(async () => { t.mock.timers.tick(1_000); });
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.deepEqual(status.mock.calls.map(call => call.arguments[1]), [previous.orderId, active.orderId, active.orderId]);
    assert.equal(view.result.current.pending?.orderId, active.orderId);
    assert.equal(view.result.current.pending?.submittedAttempt, true);
    assert.deepEqual(JSON.parse(window.localStorage.getItem(key)!), view.result.current.pending);
    view.unmount();
    api.recoveries = async () => ({ order: null, recoveries: [], nextRecoveryCursor: null });
    orders.set(active.orderId, { ...active, status: 'succeeded', confirmedSlot: 102 });
    const restored = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    assert.equal(restored.result.current.pending, null);
    assert.equal(window.localStorage.getItem(key), null);
    assert.deepEqual(settled.map(order => order.orderId), [previous.orderId, active.orderId]);
  });
}

for (const first of ['history', 'status']) {
  test(`a different submission is checked by ID when ${first} arrives first`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options, settled } = runtime();
    const previous = fixture(1, 'succeeded');
    const active = { ...fixture(2), confirmedSlot: null };
    const delayed = Promise.withResolvers<void>();
    saveSubmission(previous.orderId);
    const statusIds: (string | undefined)[] = [];
    api.status = async (_id, id) => {
      statusIds.push(id);
      if (id === previous.orderId) {
        if (first === 'history') await delayed.promise;
        return { order: previous };
      }
      return { order: { ...active, status: 'succeeded', confirmedSlot: 102 } };
    };
    const history = t.mock.fn(async () => {
      if (first === 'status') await delayed.promise;
      return { order: active, recoveries: [], nextRecoveryCursor: null };
    });
    api.recoveries = history;
    renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    await act(async () => { delayed.resolve(); });
    await act(async () => { t.mock.timers.tick(1_000); });
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.deepEqual(statusIds, [previous.orderId, active.orderId]);
    assert.deepEqual(settled.map(order => order.orderId), statusIds);
    assert.equal(history.mock.callCount(), 1);
  });
}

test('a failed history page retries the scan without blocking or replaying foreground recovery', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { api, options } = runtime();
  const cursors: (string | undefined)[] = [];
  api.recoveries = async (_id, cursor) => {
    cursors.push(cursor);
    if (cursors.length === 2) throw new Error('Offline');
    return { order: null, recoveries: [], nextRecoveryCursor: cursor ? null : 'page-2' };
  };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  assert.equal(result.current.recoveryReady, true);
  assert.equal(result.current.error, null);
  await act(async () => { t.mock.timers.tick(2_999); });
  assert.deepEqual(cursors, [undefined, 'page-2']);
  await act(async () => { t.mock.timers.tick(1); });
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.deepEqual(cursors, [undefined, 'page-2', undefined, 'page-2']);
});

for (const failures of [0, 4]) {
  const behavior = failures ? 'preserves history retry delays' : 'skips completed history pages';
  test(`polling a submission without an order ID ${behavior}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { api, options } = runtime();
    saveSubmission();
    const firstPages: number[] = [];
    const attempts: number[] = [];
    api.recoveries = async (_id, cursor) => {
      if (!cursor) firstPages.push(Date.now());
      else {
        attempts.push(Date.now());
        if (attempts.length <= failures) throw new Error('Offline');
      }
      return { order: null, recoveries: [], nextRecoveryCursor: cursor ? null : 'page-2' };
    };
    const { result } = renderHook(() => usePreorderRecovery(options, api));
    await act(async () => {});
    for (let second = 1; second <= 37; second++) await act(async () => { t.mock.timers.tick(1_000); });
    assert.deepEqual(firstPages, Array.from({ length: 38 }, (_, second) => second * 1_000));
    assert.deepEqual(attempts, failures ? [0, 3_000, 9_000, 21_000, 36_000] : [0]);
    assert.equal(result.current.pending?.submittedAttempt, true);
    assert.equal(result.current.error, null);
  });
}

test('newly stored confirmations wake idle history and retry only when each check is due', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const { api, options, settled } = runtime();
  const confirmed = fixture(1);
  let checks = 0;
  api.status = async () => {
    if (++checks < 3) throw new Error('Offline');
    return { order: { ...confirmed, status: 'succeeded' } };
  };
  renderHook(() => usePreorderRecovery(options, api));
  await act(async () => { await upsertPreorderRecovery(confirmed); });
  assert.equal(checks, 1);
  await act(async () => { t.mock.timers.tick(3_000); });
  assert.equal(checks, 2);
  await act(async () => { t.mock.timers.tick(5_999); });
  assert.equal(checks, 2);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(checks, 3);
  assert.equal(settled.length, 1);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(checks, 3);
});

test('discovery arriving after a buyer switch cannot populate the new wallet recovery', async () => {
  const { api, options } = runtime();
  const first = fixture(1);
  let finish!: (page: PreorderRecoveryResponse) => void;
  let calls = 0;
  api.recoveries = async () => ++calls === 1 ? new Promise(resolve => { finish = resolve; }) : { order: null, recoveries: [], nextRecoveryCursor: null };
  const { rerender } = renderHook(owner => usePreorderRecovery({ ...options, buyer: owner, authenticatedBuyer: owner }, api), { initialProps: buyer });
  await waitFor(() => assert.ok(calls >= 1));
  rerender(Keypair.generate().publicKey.toBase58());
  await act(async () => { finish({ order: null, recoveries: [first], nextRecoveryCursor: null }); });
  assert.equal(listPreorderRecoveries().length, 0);
});

test('temporary missing and failed RPC checks keep confirmed cards and inventory recovery intact', async () => {
  const { api, options } = runtime();
  const confirmed = fixture(1);
  await upsertPreorderRecovery(confirmed);
  api.status = async (_id, id) => { if (id) throw new Error('RPC temporarily unavailable'); return { order: null }; };
  const { result } = renderHook(() => usePreorderRecovery(options, api));
  await waitFor(() => assert.equal(result.current.recoveryReady, true));
  assert.equal(listPreorderRecoveries(buyer)[0].order.status, 'submitted');
  assert.equal(result.current.error, null);
});

test('a storage quota failure preserves newer terminal recovery state over the older saved confirmation', async () => {
  const order = fixture(1);
  await upsertPreorderRecovery(order);
  const original = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = () => { throw new Error('Quota exceeded'); };
  try {
    await upsertPreorderRecovery({ ...order, status: 'failed' });
    assert.equal(listPreorderRecoveries(buyer)[0].order.status, 'failed');
  } finally { dom.window.Storage.prototype.setItem = original; }
  await acknowledgePreorderFailure(buyer, config.preorderId, order.orderId);
  assert.equal(listPreorderRecoveries(buyer)[0].order.status, 'failed');
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, true);
});

test('recovery across both collections keeps distinct records and ignores a wallet change', async () => {
  const { api, options } = runtime();
  const mainnet = getPreorderConfig('mi_note_cards')!;
  const devnetOrder = fixture(1);
  const mainnetOrder = { ...fixture(1), preorderId: mainnet.preorderId };
  await upsertPreorderRecovery(devnetOrder);
  await upsertPreorderRecovery(mainnetOrder);
  const checked: string[] = [];
  api.status = async (preorderId, id) => {
    if (!id) return { order: null };
    checked.push(preorderId);
    return { order: { ...(preorderId === mainnet.preorderId ? mainnetOrder : devnetOrder), status: 'succeeded' } };
  };
  const { rerender } = renderHook(owner => {
    usePreorderRecovery({ ...options, buyer: owner, authenticatedBuyer: owner }, api);
    usePreorderRecovery({ ...options, buyer: owner, authenticatedBuyer: owner, config: mainnet }, api);
  }, { initialProps: buyer });
  await waitFor(() => assert.equal(checked.length, 2));
  assert.deepEqual(new Set(checked), new Set([config.preorderId, mainnet.preorderId]));
  assert.equal(listPreorderRecoveries(buyer).length, 2);
  rerender(Keypair.generate().publicKey.toBase58());
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(checked.length, 2);
});

for (const status of ['succeeded', 'failed'] as const) {
  test(`an authenticated disconnected owner quietly recovers ${status} preorders without enabling checkout`, async () => {
    const { api, options, settled, orders } = runtime();
    const confirmed = fixture(1);
    await upsertPreorderRecovery(confirmed);
    orders.set(confirmed.orderId, { ...confirmed, status });
    const { result } = renderHook(() => usePreorderRecovery({ ...options, buyer: undefined, signedIn: false }, api));
    await waitFor(() => assert.equal(listPreorderRecoveries(buyer)[0].order.status, status));
    assert.equal(settled.length, 1);
    assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
    assert.equal(result.current.order, null);
    assert.equal(result.current.pending, null);
  });
}

test('disconnected recovery stops on a mismatched wallet connection and ignores late responses', async () => {
  const { api, options, settled } = runtime();
  const confirmed = fixture(1);
  await upsertPreorderRecovery(confirmed);
  const response = Promise.withResolvers<{ order: PreorderOrder }>();
  let checks = 0;
  api.status = async () => { checks++; return response.promise; };
  const otherBuyer = Keypair.generate().publicKey.toBase58();
  const { rerender } = renderHook((connectedBuyer: string | undefined) => usePreorderRecovery({
    ...options, buyer: connectedBuyer, signedIn: false,
  }, api), { initialProps: undefined as string | undefined });
  await waitFor(() => assert.equal(checks, 1));
  rerender(otherBuyer);
  await act(async () => {
    response.resolve({ order: { ...confirmed, status: 'succeeded' } });
    window.dispatchEvent(new dom.window.Event('focus'));
  });
  assert.equal(listPreorderRecoveries(buyer)[0].order.status, 'submitted');
  assert.equal(settled.length, 0);
  assert.equal(checks, 1);
});

test('slow recovery requests do not starve later orders', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const { api, options } = runtime();
  const orders = [fixture(1), fixture(2), fixture(3)];
  for (const order of orders) await upsertPreorderRecovery(order);
  const started: string[] = [];
  const finish: (() => void)[] = [];
  api.status = async (_id, orderId) => {
    if (!orderId) return { order: null };
    started.push(orderId);
    return new Promise(resolve => { finish.push(() => resolve({ order: orders.find(order => order.orderId === orderId)! })); });
  };
  const view = renderHook(() => usePreorderRecovery(options, api));
  await act(async () => {});
  assert.equal(started.length, 2);
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(started.length, 2);
  await act(async () => { finish.splice(0).forEach(resolve => resolve()); });
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(started[2], 'order-3');
  view.unmount();
  await act(async () => { finish.splice(0).forEach(resolve => resolve()); });
});

test('status work stays bounded at two reads and foreground recovery precedes queued background reads', async () => {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  let running = 0;
  let peak = 0;
  const request = (id: string, priority: 'foreground' | 'background') => runPreorderStatus(async () => {
    started.push(id);
    peak = Math.max(peak, ++running);
    await new Promise<void>(resolve => finish.set(id, resolve));
    running -= 1;
  }, priority);
  const first = request('first', 'background');
  const second = request('second', 'background');
  const background = request('background', 'background');
  const foreground = request('foreground', 'foreground');
  assert.deepEqual(started, ['first', 'second']);
  finish.get('first')!();
  await first;
  assert.equal(started[2], 'foreground');
  finish.get('second')!();
  await second;
  assert.equal(started[3], 'background');
  finish.get('foreground')!();
  finish.get('background')!();
  await Promise.all([foreground, background]);
  assert.equal(peak, 2);
});
