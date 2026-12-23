import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import type { FulfillmentManualReviewCheckout, FulfillmentOrder, FulfillmentOrdersCursor } from '../src/types.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

setupFrontendDom();

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useFulfillmentOrders } = await import('../src/fulfillment/useFulfillmentOrders.ts');
const { loadAllFulfillmentOrders } = await import('../src/fulfillment/orderPages.ts');

type Options = Parameters<typeof useFulfillmentOrders>[0];
type Api = NonNullable<Parameters<typeof useFulfillmentOrders>[1]>;
type OrdersResponse = Awaited<ReturnType<Api['listFulfillmentOrders']>>;
type ReviewResponse = Awaited<ReturnType<Api['listFulfillmentManualReviewCheckouts']>>;

afterEach(() => {
  cleanup();
  mock.restoreAll();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function createApi(deferReviews = false) {
  const orderCalls: Array<{
    args: Parameters<Api['listFulfillmentOrders']>[0];
    pending: ReturnType<typeof deferred<OrdersResponse>>;
  }> = [];
  const reviewCalls: Array<{
    args: Parameters<Api['listFulfillmentManualReviewCheckouts']>[0];
    pending: ReturnType<typeof deferred<ReviewResponse>>;
  }> = [];
  const api: Api = {
    listFulfillmentOrders(args) {
      const pending = deferred<OrdersResponse>();
      orderCalls.push({ args, pending });
      return pending.promise;
    },
    listFulfillmentManualReviewCheckouts(args) {
      const pending = deferred<ReviewResponse>();
      reviewCalls.push({ args, pending });
      if (!deferReviews) pending.resolve({ checkouts: [], nextCursor: null });
      return pending.promise;
    },
  };
  return { api, orderCalls, reviewCalls };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    walletAddress: 'wallet-a',
    enabled: true,
    dropIds: ['drop-a'],
    onReset: () => undefined,
    ...overrides,
  };
}

function order(dropId: string, deliveryId: number, createdAt = deliveryId): FulfillmentOrder {
  return {
    dropId,
    deliveryId,
    owner: `owner-${deliveryId}`,
    status: 'processed',
    fulfillmentStatus: 'Preparing',
    createdAt,
    address: { full: `Owner ${deliveryId}\n${deliveryId} Main Street` },
    boxes: [],
    looseDudes: [],
    relics: [],
    cardClaims: [],
  };
}

function checkout(dropId: string, sessionId: string, failedAt: number): FulfillmentManualReviewCheckout {
  return { dropId, sessionId, failedAt, owner: `owner-${sessionId}`, address: {} };
}

function cursor(id: string): FulfillmentOrdersCursor {
  return { id, processedAt: { seconds: 100, nanos: 0 } };
}

function reviewCursor(dropId: string, sessionId: string): NonNullable<ReviewResponse['nextCursor']> {
  return { version: 1, dropId, sessionId, sortAtMs: 100, documentPath: `drops/${dropId}/stripeCheckouts/${sessionId}` };
}

test('manual-review pages are independent, bounded, deduplicated, and retry only failed drops', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const { api, orderCalls, reviewCalls } = createApi(true);
  const { result } = mount(options({ dropIds: ['drop-a', 'drop-b'] }), api);
  await act(async () => {
    orderCalls.forEach(({ pending }) => pending.resolve({ orders: [], nextCursor: null }));
  });
  assert.equal(result.current.loading, false);
  assert.equal(result.current.manualReviewLoading, true);
  assert.ok(reviewCalls.every(({ args }) => args.limit === 25 && args.cursor === null));
  const next = reviewCursor('drop-a', 'cs_next');
  await act(async () => {
    reviewCalls[0].pending.resolve({ checkouts: [checkout('drop-a', 'cs_one', 300)], nextCursor: next });
    reviewCalls[1].pending.reject(new Error('Review unavailable'));
  });
  assert.equal(result.current.manualReviewError, 'Review unavailable');
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, null);
  let page!: Promise<void>;
  act(() => { page = result.current.loadMoreManualReview(); void result.current.loadMoreManualReview(); });
  assert.equal(reviewCalls.length, 4);
  assert.deepEqual(reviewCalls[2].args.cursor, next);
  assert.equal(reviewCalls[3].args.cursor, null);
  await act(async () => {
    reviewCalls[2].pending.resolve({ checkouts: [checkout('drop-a', 'cs_one', 300), checkout('drop-a', 'cs_two', 200)], nextCursor: null });
    reviewCalls[3].pending.reject(new Error('Still unavailable'));
    await page;
  });
  assert.deepEqual(result.current.manualReviewCheckouts.map((entry) => entry.sessionId), ['cs_one', 'cs_two']);
  act(() => { page = result.current.loadMoreManualReview(); });
  assert.equal(reviewCalls.length, 5);
  assert.equal(reviewCalls[4].args.dropId, 'drop-b');
  await act(async () => { reviewCalls[4].pending.resolve({ checkouts: [], nextCursor: null }); await page; });
  assert.equal(result.current.manualReviewError, null);
  assert.equal(result.current.manualReviewHasMore, false);
  assert.equal(orderCalls.length, 2);
});

test('empty manual-review pages retain a usable cursor and partial count', async () => {
  const { api, reviewCalls } = createApi(true);
  const { result } = mount(options(), api);
  await act(async () => { reviewCalls[0].pending.resolve({ checkouts: [], nextCursor: reviewCursor('drop-a', 'cs_filtered') }); });
  assert.equal(result.current.manualReviewCheckouts.length, 0);
  assert.equal(result.current.manualReviewHasMore, true);
  let page!: Promise<void>;
  act(() => { page = result.current.loadMoreManualReview(); });
  await act(async () => { reviewCalls[1].pending.resolve({ checkouts: [checkout('drop-a', 'cs_valid', 1)], nextCursor: null }); await page; });
  assert.equal(result.current.manualReviewCheckouts.length, 1);
  assert.equal(result.current.manualReviewHasMore, false);
});

for (const scope of ['wallet', 'drop', 'access'] as const) {
  test(`manual-review pagination ignores stale ${scope} results and callbacks`, async () => {
    const { api, reviewCalls } = createApi(true);
    const initial = options();
    const { result, rerender } = mount(initial, api);
    await act(async () => { reviewCalls[0].pending.resolve({ checkouts: [], nextCursor: reviewCursor('drop-a', 'cs_next') }); });
    let page!: Promise<void>;
    const oldLoad = result.current.loadMoreManualReview;
    act(() => { page = oldLoad(); });
    rerender({ ...initial,
      ...(scope === 'wallet' ? { walletAddress: 'wallet-b' } : {}),
      ...(scope === 'drop' ? { dropIds: ['drop-b'] } : {}),
      ...(scope === 'access' ? { enabled: false } : {}),
    });
    await act(async () => {
      reviewCalls[1].pending.resolve({ checkouts: [checkout('drop-a', 'cs_old', 1)], nextCursor: null });
      await page;
      await oldLoad();
    });
    assert.deepEqual(result.current.manualReviewCheckouts, []);
    assert.equal(result.current.manualReviewError, null);
    assert.equal(result.current.manualReviewLoading, scope !== 'access');
    assert.equal(reviewCalls.length, scope === 'access' ? 2 : 3);
  });
}

function keys(orders: readonly FulfillmentOrder[]): string[] {
  return orders.map((entry) => `${entry.dropId}:${entry.deliveryId}`);
}

function mount(initialProps: Options, api: Api, strict = false) {
  return renderHook((props: Options) => useFulfillmentOrders(props, api), {
    initialProps,
    reactStrictMode: strict,
  });
}

test('complete exports traverse all drops independently of scrolling, filtering after deduplication', async () => {
  const calls: [string, string | null][] = [];
  const progress: number[] = [];
  const rows = await loadAllFulfillmentOrders({
    dropIds: ['drop-b', 'drop-a'], orderVisibilityFilter: 'not_shipped', isCurrentScope: () => true,
    onProgress: count => progress.push(count),
  }, async ({ dropId, cursor: after, includeUndated, limit }) => {
    calls.push([dropId, after?.id ?? null]);
    assert.equal(includeUndated, true);
    assert.equal(limit, 1000);
    if (dropId === 'drop-b') return { orders: [order(dropId, 1)], nextCursor: null };
    if (!after) return {
      orders: [
        order(dropId, 1), order(dropId, 1, 999),
        { ...order(dropId, 2), fulfillmentStatus: 'Shipped' },
        { ...order(dropId, 3), source: 'admin_irl_redeem' },
      ],
      nextCursor: cursor('a'),
    };
    if (after.id === 'a') return { orders: [], nextCursor: { id: '9', processedAt: null } };
    return { orders: [order(dropId, 2), order(dropId, 4, 100)], nextCursor: null };
  });
  assert.deepEqual(calls, [['drop-b', null], ['drop-a', null], ['drop-a', 'a'], ['drop-a', '9']]);
  assert.deepEqual(keys(rows), ['drop-a:1', 'drop-b:1', 'drop-a:4']);
  assert.equal(rows[0].createdAt, 1);
  assert.deepEqual(progress, [2, 2, 3]);
});

test('complete exports reject failed, incomplete or repeating pages without returning partial orders', async () => {
  const options = { dropIds: ['drop-a'], orderVisibilityFilter: 'all' as const, isCurrentScope: () => true };
  for (const failure of ['request', 'missing', 'repeated']) {
    let calls = 0;
    const result = loadAllFulfillmentOrders(options, async ({ dropId }) => {
      if (++calls === 1) return { orders: [order(dropId, 1)], nextCursor: cursor('a') };
      if (failure === 'request') throw new Error('Page unavailable');
      if (failure === 'missing') return { orders: [] };
      if (calls === 2) return { orders: [], nextCursor: cursor('a') };
      return { orders: [], nextCursor: null };
    });
    await assert.rejects(result, /Page unavailable|last page|cursor/);
    assert.equal(calls, 2);
  }
});

test('complete exports stop before accepting pages from a previous fulfillment scope', async () => {
  const { api, orderCalls } = createApi();
  const original = options();
  const { result, rerender } = mount(original, api);
  const staleOptions = {
    dropIds: original.dropIds, orderVisibilityFilter: 'all' as const, isCurrentScope: result.current.isCurrentScope,
    onProgress: () => assert.fail('stale export updated progress'),
  };
  const pending = loadAllFulfillmentOrders(staleOptions, api.listFulfillmentOrders);
  assert.equal(orderCalls.length, 2);
  rerender({ ...original, enabled: false });
  orderCalls[1].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: cursor('a') });
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(loadAllFulfillmentOrders(staleOptions, api.listFulfillmentOrders), { name: 'AbortError' });
  assert.equal(orderCalls.length, 2);
});

test('initial load sorts and deduplicates every drop while manual-review failure stays optional', async (t) => {
  const { api, orderCalls, reviewCalls } = createApi(true);
  const onReset = t.mock.fn();
  const warning = t.mock.method(console, 'warn', () => undefined);
  const { result } = mount(options({ dropIds: ['drop-b', 'drop-a', 'drop-c'], onReset }), api);

  assert.equal(result.current.loading, true);
  assert.equal(onReset.mock.callCount(), 1);
  assert.deepEqual(orderCalls.map(({ args }) => args.dropId), ['drop-b', 'drop-a', 'drop-c']);
  assert.ok(orderCalls.every(({ args }) => args.cursor === null));
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-b', 1, 100), order('drop-b', 2, 400)] });
    orderCalls[1].pending.resolve({ orders: [order('drop-a', 1, 200), order('drop-a', 2, 200), order('drop-a', 1, 999)] });
    orderCalls[2].pending.resolve({ orders: [] });
    reviewCalls[0].pending.resolve({ checkouts: [checkout('drop-b', 'same-session', 200)], nextCursor: null });
    reviewCalls[1].pending.resolve({ checkouts: [checkout('drop-a', 'same-session', 300), checkout('drop-a', 'old', 100), checkout('drop-a', 'old', 900)], nextCursor: null });
    reviewCalls[2].pending.reject(new Error('Manual review unavailable'));
  });

  const expected = ['drop-b:2', 'drop-a:2', 'drop-a:1', 'drop-b:1'];
  assert.deepEqual(keys(result.current.orders), expected);
  assert.deepEqual(result.current.orderPageKeys, [expected]);
  assert.deepEqual(result.current.manualReviewCheckouts.map((entry) => `${entry.dropId}:${entry.sessionId}`), [
    'drop-a:same-session', 'drop-b:same-session', 'drop-a:old',
  ]);
  assert.equal(result.current.ordersError, null);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.hasMore, false);
  assert.equal(warning.mock.callCount(), 1);
});

test('pagination uses remaining drop cursors, prevents overlap, and preserves page boundaries and local edits', async (t) => {
  const { api, orderCalls, reviewCalls } = createApi();
  const onReset = t.mock.fn();
  const initial = options({ dropIds: ['drop-a', 'drop-b'], onReset });
  const { result, rerender } = mount(initial, api);
  await act(async () => { await result.current.loadMore(); });
  assert.equal(orderCalls.length, 2);
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-a', 1, 300)], nextCursor: cursor('a-next') });
    orderCalls[1].pending.resolve({ orders: [order('drop-b', 1, 200)], nextCursor: null });
  });
  rerender({ ...initial, dropIds: [...initial.dropIds] });
  assert.equal(onReset.mock.callCount(), 1);
  assert.equal(orderCalls.length, 2);

  let page!: Promise<void>;
  act(() => {
    const loadMore = result.current.loadMore;
    page = loadMore();
    void loadMore();
  });
  assert.equal(result.current.loadingMore, true);
  assert.equal(orderCalls.length, 3);
  assert.equal(orderCalls[2].args.dropId, 'drop-a');
  assert.deepEqual(orderCalls[2].args.cursor, cursor('a-next'));
  act(() => result.current.updateOrder('drop-a:1', (current) => ({
    ...current,
    fulfillmentStatus: 'Shipped',
    shipstationShipmentId: 'shipment-local',
    address: { ...current.address, full: 'Corrected address' },
  })));
  await act(async () => {
    orderCalls[2].pending.resolve({
      orders: [order('drop-a', 1, 300), order('drop-a', 2, 500), order('drop-a', 2, 999)],
      nextCursor: cursor('a-final'),
    });
    await page;
  });
  assert.deepEqual(keys(result.current.orders), ['drop-a:1', 'drop-b:1', 'drop-a:2']);
  assert.deepEqual(result.current.orderPageKeys, [['drop-a:1', 'drop-b:1'], ['drop-a:2']]);
  assert.equal(result.current.orders[0].fulfillmentStatus, 'Shipped');
  assert.equal(result.current.orders[0].shipstationShipmentId, 'shipment-local');
  assert.equal(result.current.orders[0].address.full, 'Corrected address');
  assert.equal(onReset.mock.callCount(), 1);
  assert.equal(reviewCalls.length, 2);

  act(() => { page = result.current.loadMore(); });
  assert.deepEqual(orderCalls[3].args.cursor, cursor('a-final'));
  await act(async () => {
    orderCalls[3].pending.resolve({ orders: [order('drop-a', 2)], nextCursor: null });
    await page;
  });
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.loadingMore, false);
  assert.deepEqual(result.current.orderPageKeys, [['drop-a:1', 'drop-b:1'], ['drop-a:2']]);
  await act(async () => { await result.current.loadMore(); });
  assert.equal(orderCalls.length, 4);
});

test('a failed pagination batch retains all rows and cursors for retry', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { api, orderCalls } = createApi();
  const { result } = mount(options({ dropIds: ['drop-a', 'drop-b'] }), api);
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: cursor('a-next') });
    orderCalls[1].pending.resolve({ orders: [order('drop-b', 1)], nextCursor: cursor('b-next') });
  });
  const originalOrders = result.current.orders;
  const originalPages = result.current.orderPageKeys;
  let page!: Promise<void>;
  act(() => { page = result.current.loadMore(); });
  await act(async () => {
    orderCalls[2].pending.resolve({ orders: [order('drop-a', 2)], nextCursor: null });
    orderCalls[3].pending.reject(new Error('Orders unavailable'));
    await page;
  });
  assert.equal(result.current.orders, originalOrders);
  assert.equal(result.current.orderPageKeys, originalPages);
  assert.equal(result.current.ordersLoadError, 'Orders unavailable');
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.hasMore, true);
  act(() => result.current.setOrdersError('Export failed'));
  assert.equal(result.current.ordersLoadError, 'Orders unavailable');

  act(() => { page = result.current.loadMore(); });
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, 'Export failed');
  assert.deepEqual(orderCalls.slice(4).map(({ args }) => [args.dropId, args.cursor]), [
    ['drop-a', cursor('a-next')], ['drop-b', cursor('b-next')],
  ]);
  await act(async () => {
    orderCalls[4].pending.resolve({ orders: [order('drop-a', 2)], nextCursor: null });
    orderCalls[5].pending.resolve({ orders: [order('drop-b', 2)], nextCursor: null });
    await page;
  });
  assert.equal(result.current.orders.length, 4);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, 'Export failed');
});

for (const scope of ['wallet', 'drop', 'access'] as const) {
  for (const outcome of ['success', 'failure'] as const) {
    test(`${scope} changes ignore stale initial ${outcome} and completion`, async (t) => {
      t.mock.method(console, 'error', () => undefined);
      const { api, orderCalls } = createApi();
      const reset = t.mock.fn();
      const initial = options({ onReset: reset });
      const { result, rerender } = mount(initial, api);
      const oldGuard = result.current.isCurrentScope;
      const next = {
        ...initial,
        ...(scope === 'wallet' ? { walletAddress: 'wallet-b' } : {}),
        ...(scope === 'drop' ? { dropIds: ['drop-b'] } : {}),
        ...(scope === 'access' ? { enabled: false } : {}),
      };
      rerender(next);
      assert.equal(oldGuard(), false);
      assert.equal(reset.mock.callCount(), 2);
      await act(async () => {
        if (outcome === 'success') orderCalls[0].pending.resolve({ orders: [order('drop-a', 99)], nextCursor: cursor('old') });
        else orderCalls[0].pending.reject(new Error('Old request failed'));
      });
      assert.deepEqual(result.current.orders, []);
      assert.deepEqual(result.current.orderPageKeys, []);
      assert.equal(result.current.ordersLoadError, null);
      assert.equal(result.current.ordersError, null);
      assert.equal(result.current.loading, scope !== 'access');
      if (scope === 'access') {
        assert.equal(result.current.hasMore, false);
        assert.equal(result.current.isCurrentScope(), false);
        assert.equal(orderCalls.length, 1);
        return;
      }
      await act(async () => {
        orderCalls[1].pending.resolve({ orders: [order(next.dropIds[0], 1)], nextCursor: null });
      });
      assert.deepEqual(keys(result.current.orders), [`${next.dropIds[0]}:1`]);
      assert.equal(result.current.loading, false);
    });
  }
}

test('old pagination cannot change a new scope or release its active pagination lock', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: cursor('old') }); });
  let oldPage!: Promise<void>;
  act(() => { oldPage = result.current.loadMore(); });
  rerender({ ...initial, walletAddress: 'wallet-b' });
  await act(async () => { orderCalls[2].pending.resolve({ orders: [order('drop-a', 2)], nextCursor: cursor('new') }); });
  let newPage!: Promise<void>;
  act(() => { newPage = result.current.loadMore(); });
  await act(async () => {
    orderCalls[1].pending.reject(new Error('Old page failed'));
    await oldPage;
  });
  assert.equal(result.current.loadingMore, true);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, null);
  assert.deepEqual(keys(result.current.orders), ['drop-a:2']);
  act(() => { void result.current.loadMore(); });
  assert.equal(orderCalls.length, 4);
  await act(async () => {
    orderCalls[3].pending.resolve({ orders: [order('drop-a', 3)], nextCursor: null });
    await newPage;
  });
  assert.deepEqual(keys(result.current.orders), ['drop-a:2', 'drop-a:3']);
  assert.equal(result.current.loadingMore, false);
});

test('captured guards and setters reject old writes even when the same wallet returns', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender, unmount } = mount(initial, api);
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)] }); });
  const old = result.current;
  rerender({ ...initial, walletAddress: 'wallet-b' });
  rerender(initial);
  await act(async () => { orderCalls[2].pending.resolve({ orders: [order('drop-a', 1)] }); });
  assert.equal(old.isCurrentScope(), false);
  let staleParentWrites = 0;
  act(() => {
    old.updateOrder('drop-a:1', (current) => ({ ...current, fulfillmentStatus: 'Shipped' }));
    old.updateOrder('drop-a:1', (current) => ({ ...current, address: { full: 'Stale address' } }));
    old.updateOrder('drop-a:1', (current) => ({ ...current, shipstationShipmentId: 'stale-shipment' }));
    old.setOrdersError('Stale error');
    if (old.isCurrentScope()) staleParentWrites += 1;
  });
  assert.equal(staleParentWrites, 0);
  assert.equal(result.current.orders[0].fulfillmentStatus, 'Preparing');
  assert.equal(result.current.orders[0].address.full, 'Owner 1\n1 Main Street');
  assert.equal(result.current.orders[0].shipstationShipmentId, undefined);
  assert.equal(result.current.ordersError, null);
  act(() => {
    result.current.updateOrder('drop-a:1', (current) => ({ ...current, shipstationShipmentId: 'current-shipment' }));
    result.current.setOrdersError('Current error');
  });
  assert.equal(result.current.orders[0].shipstationShipmentId, 'current-shipment');
  assert.equal(result.current.ordersError, 'Current error');
  const currentGuard = result.current.isCurrentScope;
  unmount();
  assert.equal(currentGuard(), false);
  await act(async () => { orderCalls[1].pending.resolve({ orders: [order('drop-a', 99)] }); });
});

test('scope resets close the active editor while pagination preserves it', async () => {
  const { api, orderCalls } = createApi();
  let activeEditor: string | null = 'stale:1';
  const initial = options({ onReset() { activeEditor = null; } });
  const { result, rerender } = mount(initial, api);
  assert.equal(activeEditor, null);
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: cursor('next') }); });
  activeEditor = 'drop-a:1';
  let page!: Promise<void>;
  act(() => { page = result.current.loadMore(); });
  await act(async () => {
    orderCalls[1].pending.resolve({ orders: [order('drop-a', 1), order('drop-a', 2)] });
    await page;
  });
  assert.equal(activeEditor, 'drop-a:1');
  rerender({ ...initial, enabled: false });
  assert.equal(activeEditor, null);
});

test('StrictMode cleanup invalidates its first request while the replacement stays active', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { api, orderCalls } = createApi();
  const { result, unmount } = mount(options(), api, true);
  assert.equal(orderCalls.length, 2);
  await act(async () => { orderCalls[0].pending.reject(new Error('Discarded StrictMode request')); });
  assert.equal(result.current.loading, true);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, null);
  assert.equal(result.current.isCurrentScope(), true);
  await act(async () => { orderCalls[1].pending.resolve({ orders: [order('drop-a', 1)] }); });
  assert.deepEqual(keys(result.current.orders), ['drop-a:1']);
  assert.equal(result.current.loading, false);
  const guard = result.current.isCurrentScope;
  unmount();
  assert.equal(guard(), false);
});

for (const outcome of ['success', 'failure'] as const) {
  test(`unmount ignores late ${outcome} without notifying the parent`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const { api, orderCalls } = createApi();
    const reset = t.mock.fn();
    const { result, unmount } = mount(options({ onReset: reset }), api);
    const guard = result.current.isCurrentScope;
    unmount();
    await act(async () => {
      if (outcome === 'success') orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)] });
      else orderCalls[0].pending.reject(new Error('Unmounted request'));
    });
    assert.equal(guard(), false);
    assert.equal(reset.mock.callCount(), 1);
  });
}
