import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import type { FulfillmentManualReviewCheckout } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { focusManager, onlineManager, QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useFulfillmentManualReview } = await import('../../../src/fulfillment/useFulfillmentManualReview.ts');
const { ProfileApiError } = await import('../../../src/api/transport.ts');
type Options = Parameters<typeof useFulfillmentManualReview>[0];
type Api = NonNullable<Parameters<typeof useFulfillmentManualReview>[1]>;
type Count = Awaited<ReturnType<Api['getFulfillmentManualReviewCount']>>;
type Page = Awaited<ReturnType<Api['listFulfillmentManualReviewCheckouts']>>;
const dropIds = ['drop-a', 'drop-b'];
const initial: Options = { walletAddress: 'wallet-a', enabled: true, dropIds, open: false };
const next = {
  version: 1 as const, dropId: 'drop-a', sessionId: 'cs_one', sortAtMs: 100, documentPath: 'drops/drop-a/stripeCheckouts/cs_one',
};
const first: FulfillmentManualReviewCheckout = { dropId: 'drop-a', sessionId: 'cs_one', failedAt: 100, owner: 'buyer', address: {} };

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
});

function fixture() {
  const counts: { dropIds: readonly string[]; signal?: AbortSignal; pending: PromiseWithResolvers<Count> }[] = [];
  const pages: { request: Parameters<Api['listFulfillmentManualReviewCheckouts']>[0]; signal?: AbortSignal; pending: PromiseWithResolvers<Page> }[] = [];
  const api: Api = {
    getFulfillmentManualReviewCount(dropIds, signal) {
      const pending = Promise.withResolvers<Count>();
      counts.push({ dropIds, signal, pending });
      return pending.promise;
    },
    listFulfillmentManualReviewCheckouts(request, signal) {
      const pending = Promise.withResolvers<Page>();
      pages.push({ request, signal, pending });
      return pending.promise;
    },
  };
  const client = new QueryClient();
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook((options: Options) => useFulfillmentManualReview(options, api), { wrapper, initialProps: initial });
  const open = async (count = 2) => {
    await act(async () => counts[0].pending.resolve({ count, dropIds }));
    await waitFor(() => assert.equal(view.result.current.count, count));
    assert.equal(pages.length, 0);
    view.rerender({ ...initial, open: true });
  };
  return { ...view, counts, pages, open };
}

test('one count feeds the badge, then a single shared cursor pages and retries without losing loaded reviews', async () => {
  const { counts, pages, open, result, rerender } = fixture();
  assert.deepEqual(counts.map(call => call.dropIds), [dropIds]);
  await open();
  assert.equal(result.current.visible, true);
  assert.deepEqual(pages.map(call => call.request), [{ dropIds, limit: 25, cursor: null }]);
  await act(async () => pages[0].pending.resolve({ checkouts: [first], nextCursor: next }));
  await waitFor(() => assert.equal(result.current.hasMore, true));
  act(() => { void result.current.loadMore(); void result.current.loadMore(); });
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[1].request.cursor, next);
  await act(async () => {
    onlineManager.setOnline(false);
    pages[1].pending.reject(new ProfileApiError({ status: 503, code: 'unavailable', message: 'Review unavailable' }));
  });
  await waitFor(() => assert.equal(result.current.error, 'Review unavailable'));
  assert.deepEqual(result.current.checkouts, [first]);
  await act(async () => {
    onlineManager.setOnline(true);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  rerender(initial);
  rerender({ ...initial, open: true });
  assert.equal(pages.length, 2);
  assert.equal(result.current.error, 'Review unavailable');
  act(() => { void result.current.loadMore(); });
  assert.deepEqual(pages[2].request, pages[1].request);
  const other = { ...first, dropId: 'drop-b' };
  await act(async () => pages[2].pending.resolve({ checkouts: [first, other], nextCursor: null }));
  await waitFor(() => assert.equal(result.current.hasMore, false));
  assert.deepEqual(result.current.checkouts, [first, other]);
  assert.equal(result.current.error, null);
  rerender(initial);
  rerender({ ...initial, dropIds: [...dropIds], open: true });
  assert.equal(counts.length, 1);
  assert.equal(pages.length, 3);
});

test('equal loaded and reported counts stay partial through retries until duplicate rows are exhausted', async () => {
  const { counts, pages, open, result } = fixture();
  await open(1);
  await act(async () => pages[0].pending.resolve({ checkouts: [first, first], nextCursor: next }));
  await waitFor(() => assert.equal(result.current.hasMore, true));
  assert.equal(result.current.count, 1);
  assert.equal(result.current.partial, true);
  act(() => { void result.current.loadMore(); });
  await act(async () => pages[1].pending.reject(new Error('Retry later')));
  await waitFor(() => assert.equal(result.current.error, 'Retry later'));
  assert.equal(result.current.count, 1);
  assert.equal(result.current.partial, true);
  act(() => { void result.current.loadMore(); });
  await act(async () => pages[2].pending.resolve({ checkouts: [first], nextCursor: null }));
  await waitFor(() => assert.equal(result.current.hasMore, false));
  assert.equal(result.current.count, 1);
  assert.equal(result.current.partial, false);
  assert.equal(counts.length, 1);
});

test('count errors offer a retry without requesting Stripe details or treating failures as zero', async () => {
  const { counts, pages, result, rerender } = fixture();
  await act(async () => counts[0].pending.reject(new ProfileApiError({ status: 404, code: 'http-404', message: 'Count unavailable' })));
  await waitFor(() => assert.equal(result.current.visible, true));
  assert.equal(result.current.count, undefined);
  assert.equal(result.current.error, 'Count unavailable');
  rerender({ ...initial, open: true });
  act(() => { void result.current.loadMore(); });
  await act(async () => counts[1].pending.resolve({ dropIds, count: 0 }));
  await waitFor(() => assert.equal(result.current.count, 0));
  assert.equal(result.current.visible, false);
  assert.equal(pages.length, 0);
});

test('a failed first page waits for retry, and an empty filtered page still offers the next cursor', async () => {
  const { result, pages, open, rerender } = fixture();
  await open(1);
  await act(async () => pages[0].pending.reject(new Error('Page unavailable')));
  await waitFor(() => assert.equal(result.current.error, 'Page unavailable'));
  rerender(initial);
  rerender({ ...initial, open: true });
  assert.equal(pages.length, 1);
  assert.equal(result.current.count, 1);
  act(() => { void result.current.loadMore(); });
  assert.equal(pages[1].request.cursor, null);
  await act(async () => pages[1].pending.resolve({ checkouts: [], nextCursor: next }));
  await waitFor(() => assert.equal(result.current.hasMore, true));
  assert.equal(result.current.visible, true);
  act(() => { void result.current.loadMore(); });
  assert.deepEqual(pages[2].request.cursor, next);
  await act(async () => pages[2].pending.resolve({ checkouts: [first], nextCursor: null }));
  await waitFor(() => assert.deepEqual(result.current.checkouts, [first]));
});

for (const error of [
  new TypeError('Failed to fetch'),
  new ProfileApiError({ code: 'unavailable', status: 200, details: new TypeError('Connection lost'), message: 'Interrupted body' }),
  new ProfileApiError({ code: 'deadline-exceeded', message: 'Profile timeout' }),
]) test(`reconnect resumes only the interrupted page (${error.message})`, async () => {
  const { result, pages, open } = fixture();
  await open(3);
  const second = { ...first, sessionId: 'cs_two', failedAt: 90 };
  const cursor = { ...next, sortAtMs: 90, sessionId: second.sessionId, documentPath: 'drops/drop-a/stripeCheckouts/cs_two' };
  await act(async () => pages[0].pending.resolve({ checkouts: [first], nextCursor: next }));
  await waitFor(() => assert.equal(result.current.hasMore, true));
  act(() => { void result.current.loadMore(); });
  await act(async () => pages[1].pending.resolve({ checkouts: [second], nextCursor: cursor }));
  await waitFor(() => assert.equal(result.current.checkouts.length, 2));
  act(() => { void result.current.loadMore(); });
  await act(async () => {
    onlineManager.setOnline(false);
    pages[2].pending.reject(error);
  });
  await waitFor(() => assert.equal(result.current.paused, true));
  assert.deepEqual(result.current.checkouts, [first, second]);
  await act(async () => onlineManager.setOnline(true));
  assert.deepEqual(pages.map(page => page.request.cursor), [null, next, cursor, cursor]);
  await act(async () => pages[3].pending.resolve({ checkouts: [], nextCursor: null }));
  await waitFor(() => assert.equal(result.current.hasMore, false));
  assert.equal(result.current.error, null);
});

test('a disconnected count resumes once and leaves a second failure for manual retry', async () => {
  const { result, counts, pages } = fixture();
  const disconnect = (index: number) => act(async () => {
    onlineManager.setOnline(false);
    counts[index].pending.reject(new TypeError('Failed to fetch'));
  });
  await disconnect(0);
  await waitFor(() => assert.equal(result.current.paused, true));
  await act(async () => onlineManager.setOnline(true));
  await disconnect(1);
  await waitFor(() => assert.equal(result.current.error, 'Failed to fetch'));
  await act(async () => onlineManager.setOnline(true));
  assert.equal(counts.length, 2);
  assert.equal(pages.length, 0);
});

for (const [boundary, change] of [
  ['wallet', { walletAddress: 'wallet-b' }],
  ['drops', { dropIds: ['drop-b'] }],
  ['access', { enabled: false }],
  ['close', { open: false }],
] as const) {
  test(`manual review cancels pending work and ignores stale callbacks on ${boundary}`, async () => {
    const { result, pages, open, counts, rerender } = fixture();
    await open();
    await act(async () => pages[0].pending.resolve({ checkouts: [first], nextCursor: next }));
    await waitFor(() => assert.equal(result.current.hasMore, true));
    const load = result.current.loadMore;
    act(() => { void load(); });
    assert.equal(pages[1].signal?.aborted, false);
    rerender({ ...initial, open: true, ...change });
    assert.equal(pages[1].signal?.aborted, true);
    await act(async () => {
      pages[1].pending.resolve({ checkouts: [{ ...first, sessionId: 'stale' }], nextCursor: null });
      await load();
    });
    assert.deepEqual(result.current.checkouts, boundary === 'close' ? [first] : []);
    assert.equal(result.current.error, null);
    assert.equal(pages.length, 2);
    assert.equal(counts.length, boundary === 'wallet' || boundary === 'drops' ? 2 : 1);
  });
}

test('switching drops cancels a pending badge count', async () => {
  const { counts, pages, result, rerender } = fixture();
  rerender({ ...initial, dropIds: ['drop-b'] });
  assert.equal(counts[0].signal?.aborted, true);
  await act(async () => {
    counts[1].pending.resolve({ count: 0, dropIds: ['drop-b'] });
    counts[0].pending.resolve({ count: 1, dropIds });
  });
  await waitFor(() => assert.equal(result.current.count, 0));
  assert.equal(result.current.visible, false);
  assert.equal(pages.length, 0);
});
