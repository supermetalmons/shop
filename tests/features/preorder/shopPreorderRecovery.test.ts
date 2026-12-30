import assert from 'node:assert/strict';
import test, { after, afterEach, beforeEach, type TestContext } from 'node:test';
import { createElement, useEffect, type PropsWithChildren } from 'react';
import bs58 from 'bs58';
import { getPreorderConfig, type PreorderOrder } from '../../../shared/preorders.ts';
import { anonymousSessionTestHooks } from '../../../src/lib/anonymousSession.ts';
import { listPreorderRecoveries, upsertPreorderRecovery } from '../../../src/lib/preorderRecovery.ts';
import { prepareRecentExpectedInventoryAssets, registerRecentExpectedInventoryAssets } from '../../../src/lib/recentExpectedInventoryAssets.ts';
import { TOAST_FADE_MS, TOAST_VISIBLE_MS } from '../../../src/shop/ui/feedback.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider, QueryObserver } = await import('@tanstack/react-query');
const { useShopPreorderRecovery } = await import('../../../src/shop/purchase/useShopPreorderRecovery.ts');
const { useShopFeedback } = await import('../../../src/shop/ui/useShopFeedback.ts');
type Options = Omit<Parameters<typeof useShopPreorderRecovery>[0], 'showRecoveryToast'>;
const clients: InstanceType<typeof QueryClient>[] = [];
const address = (value: number) => bs58.encode(new Uint8Array(32).fill(value));
const buyer = address(31);
const otherBuyer = address(32);
const ethereumAddress = '0x0000000000000000000000000000000000000001';
const mainnet = getPreorderConfig('mi_note_cards')!;
const devnet = getPreorderConfig('mi_note_cards_devnet')!;

beforeEach(t => {
  if ('after' in t) installBrowserLocks(t);
  anonymousSessionTestHooks.resetValidation();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach(client => client.clear());
  window.localStorage.clear();
  window.sessionStorage.clear();
  Reflect.deleteProperty(window, 'ethereum');
});
after(() => dom.window.close());

function order(id: number, preorderId = mainnet.preorderId, status: PreorderOrder['status'] = 'submitted'): PreorderOrder {
  return {
    orderId: `order-${id}`, preorderId, buyer, ethereumAddress, cardIds: [id],
    assets: [{ id, address: address(id) }], status, confirmedSlot: 100 + id,
    signature: bs58.encode(new Uint8Array(64).fill(id)), expiresAtMs: Date.now() + 120_000,
  };
}

function server(t: TestContext, orders: PreorderOrder[] = []) {
  const statusChecks: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'https://mons.shop');
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.pathname === '/api/auth/anonymous/session') return Response.json({
      subject: 'anon:123e4567-e89b-42d3-a456-426614174000',
      refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000,
    });
    if (url.pathname === '/api/preorders/status') {
      if (body.includeRecoveries) return Response.json({ order: null, recoveries: [], nextRecoveryCursor: null });
      if (body.orderId) statusChecks.push(body.preorderId);
      return Response.json({ order: orders.find(order => order.preorderId === body.preorderId && order.orderId === body.orderId) ?? null });
    }
    assert.fail(`Unexpected request: ${url.pathname}`);
  });
  return { statusChecks };
}

function harness(overrides: Partial<Options> = {}, client = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Infinity } },
})) {
  clients.push(client);
  const toasts: string[] = [];
  const options: Options = {
    connectedWallet: buyer, authenticatedWallet: undefined,
    isSignedInWallet: false, isViewerMode: false, statusUiSuspended: false,
    ...overrides,
  };
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook((props: Options) => {
    const feedback = useShopFeedback(props.statusUiSuspended, props.connectedWallet);
    useShopPreorderRecovery({ ...props, showRecoveryToast: feedback.showRecoveryToast });
    useEffect(() => {
      if (feedback.toastVisible && feedback.toast) toasts.push(feedback.toast);
    }, [feedback.toastVisible, feedback.toast]);
    return feedback;
  }, { wrapper, initialProps: options });
  return { ...view, options, client, toasts };
}

test('preorder recovery never requests an Ethereum wallet or purchase endpoint', async t => {
  server(t);
  const providerListeners = new Set<unknown>();
  Object.defineProperty(window, 'ethereum', { configurable: true, value: {
    request: async () => { throw new Error('Recovery must not request the Ethereum wallet'); },
    on: (_event: string, listener: unknown) => providerListeners.add(listener),
    removeListener: (_event: string, listener: unknown) => providerListeners.delete(listener),
  } });
  window.localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({ type: 'legacy' }));
  const view = harness({ isSignedInWallet: true, authenticatedWallet: buyer });
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  view.unmount();
  assert.equal(providerListeners.size, 0);
});

test('both collections share an inventory refresh for an authenticated disconnected owner without replaying success', async t => {
  const pending = [order(1), order(2, devnet.preorderId)];
  for (const value of pending) await upsertPreorderRecovery(value);
  const calls = server(t, pending.map(value => ({ ...value, status: 'succeeded' })));
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } });
  const queryKey = ['inventory', buyer, false];
  client.setQueryData(queryKey, []);
  client.setQueryData(['inventory', buyer, true], []);
  const inventory = Promise.withResolvers<InventoryItem[]>();
  const reads: AbortSignal[] = [];
  const observer = new QueryObserver(client, { queryKey, queryFn: ({ signal }) => {
    reads.push(signal);
    return inventory.promise;
  } });
  t.after(observer.subscribe(() => {}));
  const view = harness({ connectedWallet: undefined, authenticatedWallet: buyer }, client);
  await waitFor(() => assert.equal(listPreorderRecoveries(buyer).filter(record => record.order.status === 'succeeded').length, 2));
  assert.deepEqual(new Set(calls.statusChecks), new Set([mainnet.preorderId, devnet.preorderId]));
  assert.deepEqual(reads.map(signal => signal.aborted), [false]);
  assert.equal(client.getQueryState(['inventory', buyer, true])?.isInvalidated, true);
  inventory.resolve([]);
  await observer.getCurrentQuery().promise;
  view.rerender({ ...view.options, connectedWallet: otherBuyer });
  const checks = calls.statusChecks.length;
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(calls.statusChecks.length, checks);
});

test('settlement invalidates the buyer’s cached inventory while another wallet is on screen', async t => {
  const submitted = order(8);
  await upsertPreorderRecovery(submitted);
  server(t, [{ ...submitted, status: 'succeeded' }]);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } });
  const queryKey = ['inventory', otherBuyer, false];
  client.setQueryData(queryKey, []);
  client.setQueryData(['inventory', buyer, false], []);
  const reads = t.mock.fn(async () => []);
  const observer = new QueryObserver(client, { queryKey, queryFn: reads });
  t.after(observer.subscribe(() => {}));
  harness({ authenticatedWallet: buyer, isSignedInWallet: true, isViewerMode: true }, client);
  await waitFor(() => assert.equal(client.getQueryState(['inventory', buyer, false])?.isInvalidated, true));
  assert.equal(client.getQueryState(queryKey)?.isInvalidated, false);
  assert.equal(reads.mock.callCount(), 0);
});

for (const cached of [false, true]) test(`restoring failed and expired orders restarts a ${cached ? 'cached' : 'first'} inventory read once`, async t => {
  server(t);
  const failures = [order(3, mainnet.preorderId, 'failed'), order(4, devnet.preorderId, 'expired')];
  for (const value of failures) await upsertPreorderRecovery(value);
  const items: InventoryItem[] = [3, 4, 5].map(id => ({ id: address(id), dropId: mainnet.preorderId, kind: 'preorder', name: `Card ${id}` }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const queryKey = ['inventory', buyer, false];
  if (cached) client.setQueryData(queryKey, items);
  client.setQueryData(['inventory', buyer, true], items);
  for (const includeDevnet of [false, true]) client.setQueryData(['inventory', otherBuyer, includeDevnet], items);
  registerRecentExpectedInventoryAssets(buyer, 'mainnet-beta', [address(3), address(5)]);
  registerRecentExpectedInventoryAssets(buyer, 'devnet', [address(4)]);
  const reads: AbortSignal[] = [];
  const response = Promise.withResolvers<InventoryItem[]>();
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: ({ signal }) => {
      reads.push(signal);
      return response.promise;
    },
  });
  t.after(observer.subscribe(() => {}));
  assert.equal(reads.length, 1);
  const view = harness({ statusUiSuspended: true }, client);
  assert.deepEqual(reads.map(signal => signal.aborted), [true, false]);
  assert.deepEqual(client.getQueryData(queryKey), cached ? [items[2]] : undefined);
  assert.deepEqual(client.getQueryData(['inventory', buyer, true]), [items[2]]);
  assert.deepEqual(prepareRecentExpectedInventoryAssets(buyer, true).expectedAssetIds, { 'mainnet-beta': [address(5)] });
  for (const includeDevnet of [false, true]) {
    assert.deepEqual(client.getQueryData(['inventory', otherBuyer, includeDevnet]), items);
  }
  response.resolve([items[2]]);
  await observer.getCurrentQuery().promise;
  assert.deepEqual(client.getQueryData(queryKey), [items[2]]);
  await act(async () => { await upsertPreorderRecovery(order(5, mainnet.preorderId, 'succeeded')); });
  view.rerender({ ...view.options });
  assert.equal(reads.length, 2);
  assert.deepEqual(view.toasts, []);
  assert.ok(listPreorderRecoveries(buyer).every(record => !record.failureNotified));
});

test('failure notices wait for an eligible visible wallet, acknowledge once, and stop on unmount', async t => {
  server(t);
  await upsertPreorderRecovery(order(6, mainnet.preorderId, 'failed'));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  const view = harness({ isSignedInWallet: true, authenticatedWallet: buyer });
  const gates: Partial<Options>[] = [
    { statusUiSuspended: true }, { isViewerMode: true }, { isSignedInWallet: false }, { connectedWallet: undefined },
  ];
  assert.deepEqual(view.toasts, []);
  for (const gate of gates) {
    view.rerender({ ...view.options, ...gate });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'));
      document.dispatchEvent(new dom.window.Event('visibilitychange'));
    });
    assert.deepEqual(view.toasts, []);
    assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  }
  view.rerender({ ...view.options });
  await waitFor(() => assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, true));
  assert.deepEqual(view.toasts, ['A preorder transaction did not finalize.']);
  await act(async () => {
    window.dispatchEvent(new dom.window.Event('focus'));
    document.dispatchEvent(new dom.window.Event('visibilitychange'));
  });
  assert.equal(view.toasts.length, 1);
  view.unmount();
  await upsertPreorderRecovery(order(7, devnet.preorderId, 'expired'));
  window.dispatchEvent(new dom.window.Event('focus'));
  document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.equal(view.toasts.length, 1);
  assert.equal(listPreorderRecoveries(buyer).find(record => record.order.orderId === 'order-7')?.failureNotified, false);
});

test('vending pauses an active wallet warning and defers preorder acknowledgement until both warnings finish', async t => {
  server(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = harness({ isSignedInWallet: true, authenticatedWallet: buyer });
  const { setVendingOpen, showCheckoutError } = view.result.current.dmxPurchaseNotices;
  act(() => view.result.current.showSubmissionWarning('Check wallet'));
  act(() => t.mock.timers.tick(TOAST_VISIBLE_MS - 1));
  act(() => setVendingOpen(true));
  await act(async () => { await upsertPreorderRecovery(order(10, mainnet.preorderId, 'failed')); });
  act(() => t.mock.timers.tick(60_000));
  assert.equal(view.result.current.toast, null);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  act(() => {
    showCheckoutError('Checkout expired');
    setVendingOpen(false);
  });
  assert.equal(view.result.current.toast, 'Check wallet');
  act(() => t.mock.timers.tick(TOAST_VISIBLE_MS - 1));
  assert.equal(view.result.current.toastVisible, true);
  assert.equal(view.result.current.toast, 'Check wallet');
  act(() => t.mock.timers.tick(1));
  assert.equal(view.result.current.toast, 'Checkout expired');
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  await act(async () => t.mock.timers.tick(TOAST_VISIBLE_MS));
  assert.equal(view.result.current.toast, 'A preorder transaction did not finalize.');
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, true);
  act(() => t.mock.timers.tick(TOAST_VISIBLE_MS));
  act(() => t.mock.timers.tick(TOAST_FADE_MS));
  assert.equal(view.result.current.toast, null);
});

test('a deferred mint warning displays before the failed preorder is shown and acknowledged', async t => {
  server(t);
  await upsertPreorderRecovery(order(8, mainnet.preorderId, 'failed'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = harness({ isSignedInWallet: true, authenticatedWallet: buyer, statusUiSuspended: true });
  act(() => view.result.current.showSubmissionWarning('Check wallet'));
  view.rerender({ ...view.options, statusUiSuspended: false });
  await act(async () => {
    window.dispatchEvent(new dom.window.Event('focus'));
    document.dispatchEvent(new dom.window.Event('visibilitychange'));
  });
  assert.deepEqual(view.toasts, ['Check wallet']);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  await act(async () => t.mock.timers.tick(TOAST_VISIBLE_MS));
  await act(async () => t.mock.timers.tick(TOAST_FADE_MS));
  assert.equal(view.result.current.toastVisible, true);
  assert.deepEqual(view.toasts, ['Check wallet', 'A preorder transaction did not finalize.']);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, true);
  act(() => t.mock.timers.tick(TOAST_VISIBLE_MS));
  act(() => t.mock.timers.tick(TOAST_FADE_MS));
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(view.result.current.toast, null);
  assert.equal(view.toasts.length, 2);
});

for (const timing of ['before', 'after'] as const) test(`a mint warning immediately ${timing} focus keeps the preorder pending for its buyer`, async t => {
  server(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await upsertPreorderRecovery(order(9, devnet.preorderId, 'expired'));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  const view = harness({ isSignedInWallet: true, authenticatedWallet: buyer });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => {
    if (timing === 'before') view.result.current.showSubmissionWarning('Check wallet');
    window.dispatchEvent(new dom.window.Event('focus'));
    if (timing === 'after') view.result.current.showSubmissionWarning('Check wallet');
  });
  assert.deepEqual(view.toasts, ['Check wallet']);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  view.rerender({ ...view.options, connectedWallet: otherBuyer, authenticatedWallet: otherBuyer });
  await act(async () => t.mock.timers.tick(TOAST_VISIBLE_MS + TOAST_FADE_MS));
  assert.equal(view.result.current.toast, null);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, false);
  await act(async () => { view.rerender(view.options); });
  assert.deepEqual(view.toasts, ['Check wallet', 'A preorder transaction did not finalize.']);
  assert.equal(listPreorderRecoveries(buyer)[0].failureNotified, true);
});
