import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import type { FulfillmentOrder, FulfillmentOrdersCursor } from '../../../src/types.ts';
import type { StatusSaveResult } from '../../../src/fulfillment/orderTracking.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useFulfillmentOrders } = await import('../../../src/fulfillment/useFulfillmentOrders.ts');
const { loadAllFulfillmentOrders } = await import('../../../src/fulfillment/orderPages.ts');

type Options = Parameters<typeof useFulfillmentOrders>[0];
type Api = NonNullable<Parameters<typeof useFulfillmentOrders>[1]>;
type OrdersResponse = Awaited<ReturnType<Api['listFulfillmentOrders']>>;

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

function createApi() {
  const orderCalls: Array<{
    args: Parameters<Api['listFulfillmentOrders']>[0];
    signal?: AbortSignal;
    pending: ReturnType<typeof deferred<OrdersResponse>>;
  }> = [];
  const api: Api = {
    listFulfillmentOrders(args, signal) {
      const pending = deferred<OrdersResponse>();
      orderCalls.push({ args, pending, signal });
      return pending.promise;
    },
  };
  return { api, orderCalls };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    walletAddress: 'wallet-a',
    enabled: true,
    dropIds: ['drop-a'],
    orderVisibilityFilter: 'not_shipped',
    pendingStatusUpdates: [],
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

function cursor(id: string): FulfillmentOrdersCursor {
  return { id, processedAt: { seconds: 100, nanos: 0 } };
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

test('complete exports use one shared cursor and retain first-seen orders across dated and undated pages', async () => {
  const dropIds = ['drop-b', 'drop-a'];
  const calls: Parameters<Api['listFulfillmentOrders']>[0][] = [];
  const progress: number[] = [];
  const dated = { ...cursor('9'), dropId: 'drop-b' };
  const undated = { id: '7', dropId: 'drop-a', processedAt: null };
  const rows = await loadAllFulfillmentOrders({
    dropIds, orderVisibilityFilter: 'not_shipped', isCurrentScope: () => true,
    onProgress: count => progress.push(count),
  }, async request => {
    calls.push(request);
    if (!request.cursor) return {
      orders: [
        order('drop-b', 1), order('drop-a', 1), order('drop-a', 1, 999),
        { ...order('drop-a', 2), fulfillmentStatus: 'Shipped' },
        { ...order('drop-a', 3), source: 'admin_irl_redeem' },
      ],
      nextCursor: dated,
    };
    if (request.cursor.processedAt) return { orders: [], nextCursor: undated };
    return { orders: [order('drop-a', 2), order('drop-a', 4, 100)], nextCursor: null };
  });
  assert.deepEqual(calls.map(call => call.cursor), [null, dated, undated]);
  for (const call of calls) {
    assert.deepEqual([...(call.dropIds ?? [])].sort(), ['drop-a', 'drop-b']);
    assert.equal(call.dropId, undefined);
    assert.equal(call.visibility, 'not_shipped');
    assert.equal(call.includeUndated, true);
    assert.equal(call.limit, 1000);
  }
  assert.deepEqual(keys(rows), ['drop-b:1', 'drop-a:1', 'drop-a:4']);
  assert.equal(rows[1].createdAt, 1);
  assert.deepEqual(progress, [2, 2, 3]);
});

test('complete exports reject failed, incomplete or repeating pages without returning partial orders', async () => {
  const options = { dropIds: ['drop-a'], orderVisibilityFilter: 'all' as const, isCurrentScope: () => true };
  for (const failure of ['request', 'missing', 'repeated']) {
    let calls = 0;
    const result = loadAllFulfillmentOrders(options, async ({ dropId, dropIds }) => {
      assert.equal(dropId, 'drop-a');
      assert.equal(dropIds, undefined);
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

test('multi-drop exports reject unscoped, foreign and non-advancing continuation cursors', async () => {
  const scope = { dropIds: ['drop-a', 'drop-b'], orderVisibilityFilter: 'all' as const, isCurrentScope: () => true };
  const first = { ...cursor('9'), dropId: 'drop-a' };
  for (const invalid of [cursor('8'), { ...cursor('8'), dropId: 'drop-c' }, first, { ...cursor('1'), dropId: 'drop-b' }]) {
    let calls = 0;
    const result = loadAllFulfillmentOrders(scope, async () => {
      calls++;
      return { orders: [], nextCursor: calls === 1 ? first : calls === 2 ? invalid : null };
    });
    await assert.rejects(result, /cursor/);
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

test('initial load preserves Worker order and deduplicates across drops', async (t) => {
  const { api, orderCalls } = createApi();
  const onReset = t.mock.fn();
  const { result } = mount(options({ dropIds: ['drop-b', 'drop-a', 'drop-c'], onReset }), api);

  assert.equal(result.current.loading, true);
  assert.equal(onReset.mock.callCount(), 1);
  assert.equal(orderCalls.length, 1);
  const { dropIds, ...request } = orderCalls[0].args;
  assert.deepEqual([...(dropIds ?? [])].sort(), ['drop-a', 'drop-b', 'drop-c']);
  assert.deepEqual(request, { cursor: null, includeUndated: true, visibility: 'not_shipped', limit: 100 });
  await act(async () => {
    orderCalls[0].pending.resolve({
      orders: [
        order('drop-b', 2, 400), order('drop-b', 1, 200), order('drop-a', 2, 200),
        order('drop-a', 1, 100), order('drop-a', 1, 999),
      ],
      nextCursor: null,
    });
  });

  const expected = ['drop-b:2', 'drop-b:1', 'drop-a:2', 'drop-a:1'];
  assert.equal(result.current.orders.at(-1)?.createdAt, 100);
  assert.deepEqual(keys(result.current.orders), expected);
  assert.deepEqual(result.current.orderPageKeys, [expected]);
  assert.equal(result.current.ordersError, null);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.hasMore, false);
});

test('one busy drop can fill the first page before another drop contributes any orders', async () => {
  const { api, orderCalls } = createApi();
  const dropIds = ['drop-a', 'drop-b'];
  const { result } = mount(options({ dropIds }), api);
  const newest = Array.from({ length: 100 }, (_, index) => order('drop-a', 200 - index));
  const nextCursor = { ...cursor('101'), dropId: 'drop-a' };
  await act(async () => { orderCalls[0].pending.resolve({ orders: newest, nextCursor }); });
  assert.deepEqual(result.current.orders, newest);
  let page!: Promise<void>;
  act(() => { page = result.current.loadMore(); });
  assert.deepEqual(orderCalls[1].args, { dropIds, limit: 100, visibility: 'not_shipped', includeUndated: true, cursor: nextCursor });
  const tail = [order('drop-a', 100), order('drop-b', 1)];
  await act(async () => {
    orderCalls[1].pending.resolve({ orders: tail, nextCursor: null });
    await page;
  });
  assert.deepEqual(result.current.orders, [...newest, ...tail]);
  assert.deepEqual(result.current.orderPageKeys, [keys(newest), keys(tail)]);
  assert.equal(orderCalls.length, 2);
  assert.equal(result.current.hasMore, false);
});

test('cross-drop pagination prevents overlap and preserves page boundaries and local edits', async (t) => {
  const { api, orderCalls } = createApi();
  const onReset = t.mock.fn();
  const initial = options({ dropIds: ['drop-a', 'drop-b'], onReset });
  const { result, rerender } = mount(initial, api);
  const first = { ...cursor('9'), dropId: 'drop-b' };
  const second = { id: '5', processedAt: null, dropId: 'drop-a' };
  await act(async () => { await result.current.loadMore(); });
  assert.equal(orderCalls.length, 1);
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-a', 1, 300), order('drop-b', 1, 200)], nextCursor: first });
  });
  rerender({ ...initial, dropIds: [...initial.dropIds] });
  assert.equal(onReset.mock.callCount(), 1);
  assert.equal(orderCalls.length, 1);

  let page!: Promise<void>;
  act(() => {
    const loadMore = result.current.loadMore;
    page = loadMore();
    void loadMore();
  });
  assert.equal(result.current.loadingMore, true);
  assert.equal(orderCalls.length, 2);
  assert.deepEqual(orderCalls[1].args, { ...orderCalls[0].args, cursor: first });
  act(() => result.current.updateOrder('drop-a:1', (current) => ({
    ...current,
    fulfillmentStatus: 'Shipped',
    shipstationShipmentId: 'shipment-local',
    address: { ...current.address, full: 'Corrected address' },
  })));
  await act(async () => {
    orderCalls[1].pending.resolve({
      orders: [order('drop-a', 1, 300), order('drop-a', 2, 500), order('drop-a', 2, 999)],
      nextCursor: second,
    });
    await page;
  });
  assert.deepEqual(keys(result.current.orders), ['drop-a:1', 'drop-b:1', 'drop-a:2']);
  assert.deepEqual(result.current.orderPageKeys, [['drop-a:1', 'drop-b:1'], ['drop-a:2']]);
  assert.equal(result.current.orders[0].fulfillmentStatus, 'Shipped');
  assert.equal(result.current.orders[0].shipstationShipmentId, 'shipment-local');
  assert.equal(result.current.orders[0].address.full, 'Corrected address');
  assert.equal(result.current.orders[2].createdAt, 500);
  assert.equal(onReset.mock.callCount(), 1);

  act(() => { page = result.current.loadMore(); });
  assert.deepEqual(orderCalls[2].args, { ...orderCalls[0].args, cursor: second });
  await act(async () => {
    orderCalls[2].pending.resolve({ orders: [order('drop-a', 2)], nextCursor: null });
    await page;
  });
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.loadingMore, false);
  assert.deepEqual(result.current.orderPageKeys, [['drop-a:1', 'drop-b:1'], ['drop-a:2']]);
  await act(async () => { await result.current.loadMore(); });
  assert.equal(orderCalls.length, 3);
});

test('a failed cross-drop page retains all rows and retries the same cursor', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { api, orderCalls } = createApi();
  const { result } = mount(options({ dropIds: ['drop-a', 'drop-b'] }), api);
  const nextCursor = { ...cursor('9'), dropId: 'drop-a' };
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-a', 1), order('drop-b', 1)], nextCursor });
  });
  const originalOrders = result.current.orders;
  const originalPages = result.current.orderPageKeys;
  let page!: Promise<void>;
  act(() => { page = result.current.loadMore(); });
  await act(async () => {
    orderCalls[1].pending.reject(new Error('Orders unavailable'));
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
  assert.equal(orderCalls.length, 3);
  assert.deepEqual(orderCalls[2].args, { ...orderCalls[0].args, cursor: nextCursor });
  assert.deepEqual(orderCalls[2].args, orderCalls[1].args);
  await act(async () => {
    orderCalls[2].pending.resolve({ orders: [order('drop-a', 2), order('drop-b', 2)], nextCursor: null });
    await page;
  });
  assert.equal(result.current.orders.length, 4);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.ordersLoadError, null);
  assert.equal(result.current.ordersError, 'Export failed');
});

test('changing visibility cancels pagination and starts fresh with the new filter', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  await act(async () => {
    orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: { id: '12', processedAt: null } });
  });
  const old = result.current;
  let page!: Promise<void>;
  act(() => { page = old.loadMore(); });
  assert.deepEqual(orderCalls[1].args.cursor, { id: '12', processedAt: null });
  rerender({ ...initial, orderVisibilityFilter: 'redeemed_for_irl' });
  assert.equal(orderCalls[1].signal?.aborted, true);
  assert.deepEqual(orderCalls[2].args, {
    dropId: 'drop-a', visibility: 'redeemed_for_irl', limit: 100, cursor: null, includeUndated: true,
  });
  assert.deepEqual(result.current.orders, []);
  assert.deepEqual(result.current.orderPageKeys, []);
  assert.equal(old.isCurrentScope(), false);
  await act(async () => {
    orderCalls[2].pending.resolve({ orders: [{ ...order('drop-a', 2), source: 'admin_irl_redeem' }], nextCursor: null });
    orderCalls[1].pending.resolve({ orders: [order('drop-a', 3)], nextCursor: null });
    await page;
    await old.loadMore();
  });
  assert.equal(orderCalls.length, 3);
  assert.deepEqual(keys(result.current.orders), ['drop-a:2']);
});

test('only the latest filter waits for relevant status saves before reading its first page', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null }); });
  const save = deferred<StatusSaveResult>();
  const pendingStatusUpdates = [
    { dropId: 'drop-a', walletAddress: initial.walletAddress, request: save.promise },
    { dropId: 'drop-b', walletAddress: initial.walletAddress, request: deferred<StatusSaveResult>().promise },
  ];
  rerender({ ...initial, pendingStatusUpdates });
  assert.deepEqual(keys(result.current.orders), ['drop-a:1']);
  rerender({ ...initial, pendingStatusUpdates, orderVisibilityFilter: 'shipped' });
  rerender({ ...initial, pendingStatusUpdates, orderVisibilityFilter: 'all' });
  assert.equal(result.current.loading, true);
  assert.equal(orderCalls.length, 1);
  await act(async () => { save.reject(new Error('Save failed')); });
  assert.equal(orderCalls.length, 2);
  assert.equal(orderCalls[1].args.visibility, 'all');
  assert.equal(result.current.ordersError, 'Save failed');
  await act(async () => { orderCalls[1].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null }); });
  assert.deepEqual(keys(result.current.orders), ['drop-a:1']);
});

test('overlapping status errors appear as each save fails and survive visibility changes', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1), order('drop-a', 2)], nextCursor: null }); });
  const first = deferred<StatusSaveResult>();
  const second = deferred<StatusSaveResult>();
  const writes = [first, second].map(save => ({
    dropId: 'drop-a', walletAddress: initial.walletAddress, request: save.promise,
  }));
  rerender({ ...initial, pendingStatusUpdates: writes, orderVisibilityFilter: 'shipped' });
  await act(async () => { first.reject(new Error('First failed.')); });
  assert.equal(result.current.ordersError, 'First failed.');
  assert.equal(orderCalls.length, 1);

  rerender({ ...initial, pendingStatusUpdates: [writes[1]], orderVisibilityFilter: 'all' });
  await act(async () => { second.reject(new Error('Second failed.')); });
  assert.equal(result.current.ordersError, 'First failed. Second failed.');
  assert.equal(orderCalls.length, 2);
  assert.equal(orderCalls[1].args.visibility, 'all');
  rerender(initial);
  assert.equal(result.current.ordersError, 'First failed. Second failed.');
  act(() => result.current.setOrdersError(null));
  assert.equal(result.current.ordersError, null);
});

for (const change of ['wallet', 'drop', 'access'] as const) {
  test(`status errors clear when the ${change} changes`, () => {
    const initial = options();
    const { result, rerender } = mount(initial, createApi().api);
    act(() => result.current.setOrdersError('Save failed'));
    rerender({
      ...initial,
      ...(change === 'wallet' ? { walletAddress: 'wallet-b' } : {}),
      ...(change === 'drop' ? { dropIds: ['drop-b'] } : {}),
      ...(change === 'access' ? { enabled: false } : {}),
    });
    assert.equal(result.current.ordersError, null);
    rerender(initial);
    assert.equal(result.current.ordersError, null);
  });
}

test('a dismissed status error is kept out of the next staff wallet', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  const save = deferred<StatusSaveResult>();
  rerender({ ...initial, walletAddress: 'wallet-b',
    pendingStatusUpdates: [{ dropId: 'drop-a', walletAddress: initial.walletAddress, request: save.promise }] });
  await act(async () => { save.reject(new Error('Previous wallet error')); });
  await act(async () => { orderCalls[1].pending.resolve({ orders: [], nextCursor: null }); });
  assert.equal(result.current.ordersError, null);
  assert.equal(result.current.loading, false);
});

test('only the latest filter reports a pending carrier retry for the current wallet', async () => {
  const { api, orderCalls } = createApi();
  const initial = options();
  const { result, rerender } = mount(initial, api);
  const own = deferred<StatusSaveResult>();
  const other = deferred<StatusSaveResult>();
  const pendingStatusUpdates = [
    { dropId: 'drop-a', walletAddress: initial.walletAddress, request: own.promise },
    { dropId: 'drop-a', walletAddress: 'wallet-b', request: other.promise },
  ];
  rerender({ ...initial, pendingStatusUpdates, orderVisibilityFilter: 'shipped' });
  rerender({ ...initial, pendingStatusUpdates, orderVisibilityFilter: 'all' });
  await act(async () => {
    own.resolve({ response: { deliveryId: 1, fulfillmentStatus: 'Shipped' }, carrierRetry: 'Retry order 1.' });
  });
  assert.equal(result.current.ordersError, 'Retry order 1.');
  assert.equal(orderCalls.length, 1);
  await act(async () => {
    other.resolve({ response: { deliveryId: 2, fulfillmentStatus: 'Shipped' }, carrierRetry: 'Retry order 2.' });
  });
  assert.equal(result.current.ordersError, 'Retry order 1.');
  assert.equal(orderCalls.length, 2);
  assert.equal(orderCalls[1].args.visibility, 'all');
});

for (const scope of ['wallet', 'drop', 'access', 'filter'] as const) {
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
        ...(scope === 'filter' ? { orderVisibilityFilter: 'shipped' as const } : {}),
      };
      rerender(next);
      assert.equal(oldGuard(), false);
      assert.equal(orderCalls[0].signal?.aborted, true);
      if (scope === 'filter') assert.equal(orderCalls[1].args.visibility, 'shipped');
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
        const updated = order(next.dropIds[0], 1);
        if (scope === 'filter') updated.fulfillmentStatus = 'Shipped';
        orderCalls[1].pending.resolve({ orders: [updated], nextCursor: null });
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
  await act(async () => { orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null }); });
  const old = result.current;
  rerender({ ...initial, walletAddress: 'wallet-b' });
  rerender(initial);
  await act(async () => { orderCalls[2].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null }); });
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
  await act(async () => { orderCalls[1].pending.resolve({ orders: [order('drop-a', 99)], nextCursor: null }); });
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
    orderCalls[1].pending.resolve({ orders: [order('drop-a', 1), order('drop-a', 2)], nextCursor: null });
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
  await act(async () => { orderCalls[1].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null }); });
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
      if (outcome === 'success') orderCalls[0].pending.resolve({ orders: [order('drop-a', 1)], nextCursor: null });
      else orderCalls[0].pending.reject(new Error('Unmounted request'));
    });
    assert.equal(guard(), false);
    assert.equal(reset.mock.callCount(), 1);
  });
}
