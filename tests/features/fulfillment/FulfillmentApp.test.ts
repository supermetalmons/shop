import { DMX_MAINNET_COLLECTION } from '../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, isDmxStripeDropId } from '../../../shared/ethereum/dmxStripe.ts';
import { MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES } from '../../../shared/fulfillmentAccess.ts';
import type { FulfillmentOrdersRequest } from '../../../shared/api/fulfillment.ts';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../shared/fulfillmentDuplicates.ts';
import type { FulfillmentOrderVisibilityFilter } from '../../../shared/fulfillmentOrderVisibility.ts';
import { FULFILLMENT_ORDER_LIMIT } from '../../../shared/fulfillmentOrdersPagination.ts';
import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { createElement, useMemo, useState } from 'react';
import { Connection, PublicKey } from '@solana/web3.js';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WalletContext, type WalletContextState } from '@solana/wallet-adapter-react';
import { WalletModalContext } from '@solana/wallet-adapter-react-ui';
import type { FulfillmentOrder } from '../../../src/types.ts';
import { listFrontendDrops } from '../../../src/config/deployment.ts';
import { listAllowedFulfillmentDropIds } from '../../../src/lib/fulfillmentAccess.ts';
import { readStaffWalletSession, saveStaffWalletSession, clearStaffWalletSession } from '../../../src/lib/staffWalletSession.ts';
import { anonymousSessionTestHooks } from '../../../src/lib/anonymousSession.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const { default: FulfillmentApp } = await import('../../../src/FulfillmentApp.tsx');

const ADMIN = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
const ADDRESS_OPERATOR = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
const ETHEREUM_DROP = '111k_devnet';
const DMX_DROP = 'divination_machina_x_testnet';
const ORDERS_PATH = '/api/fulfillment/orders';
const DUPLICATES_PATH = '/api/fulfillment/duplicate-figures';
const MANUAL_REVIEW_COUNT_PATH = '/api/fulfillment/manual-review-count';
const MANUAL_REVIEW_PATH = '/api/fulfillment/manual-review-checkouts';

Object.defineProperty(globalThis, 'IntersectionObserver', {
  configurable: true,
  value: class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() {}
  },
});

afterEach(async () => {
  cleanup();
  onlineManager.setOnline(true);
  await clearStaffWalletSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  anonymousSessionTestHooks.resetValidation();
  mock.restoreAll();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function order(dropId = 'card_nft_2'): FulfillmentOrder {
  return {
    dropId,
    deliveryId: dropId === ETHEREUM_DROP ? 111 : 7,
    owner: 'owner-wallet',
    status: 'ready_to_ship',
    fulfillmentStatus: 'Preparing',
    address: { full: 'Ada\n123 Main St\nUS', countryCode: 'US' },
    boxes: dropId === ETHEREUM_DROP ? [{ boxId: 5555, claimCode: 'ABCDEF123456', dudeIds: [111111] }] : [],
    looseDudes: [],
    relics: [],
    cardClaims: [],
    ...(dropId === ETHEREUM_DROP ? { source: 'ethereum' as const } : {}),
    ...(isDmxStripeDropId(dropId) ? {source: 'stripe_offchain', fulfillmentMode: 'dmx_physical', looseDudes: [2],
      dmx: {chainId: dropId === DMX_MAINNET_STRIPE_DROP_ID ? 1 as const : 11155111 as const,
        collectionAddress: dropId === DMX_MAINNET_STRIPE_DROP_ID ? DMX_MAINNET_COLLECTION : `0x${'11'.repeat(20)}`, controllerAddress: `0x${'22'.repeat(20)}`,
        orderId: `0x${'33'.repeat(32)}`, transactionHash: `0x${'44'.repeat(32)}`, blockHash: `0x${'55'.repeat(32)}`,
        blockNumber: 99, cardIds: [2]}} : {}),
  };
}

async function installSession(wallet: string) {
  return saveStaffWalletSession({
    wallet,
    token: `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${(wallet === ADMIN ? 'A' : 'B').repeat(43)}`,
    refreshedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  });
}

function AppHarness({ wallet, connecting = false, initialDropId = '', initialVisibility = 'all', onDisconnect }: {
  wallet: string;
  connecting?: boolean;
  initialDropId?: string;
  initialVisibility?: FulfillmentOrderVisibilityFilter;
  onDisconnect?: () => void;
}) {
  const [selectedDropId, setSelectedDropId] = useState(initialDropId);
  const [visibility, setVisibility] = useState(initialVisibility);
  const [disconnectedWallet, setDisconnectedWallet] = useState<string | null>(null);
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  const connected = !connecting && disconnectedWallet !== wallet;
  const walletState = useMemo<WalletContextState>(() => ({
    autoConnect: false, wallets: [], wallet: null, publicKey: connected ? new PublicKey(wallet) : null,
    connecting, connected, disconnecting: false,
    select: () => undefined, connect: async () => undefined,
    disconnect: async () => { onDisconnect?.(); setDisconnectedWallet(wallet); },
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  }), [connected, connecting, onDisconnect, wallet]);
  return createElement(QueryClientProvider, { client: queryClient },
    createElement(WalletContext.Provider, { value: walletState },
    createElement(WalletModalContext.Provider, { value: { visible: false, setVisible: () => undefined } },
      createElement(FulfillmentApp, {
        selectedDropId,
        onSelectedDropIdChange: setSelectedDropId,
        orderVisibilityFilter: visibility,
        onOrderVisibilityFilterChange: setVisibility,
      }))));
}

function interceptRequests(options: {
  ordersPage?: (body: FulfillmentOrdersRequest, signal?: AbortSignal | null) => Response | Promise<Response>;
  duplicates?: (signal?: AbortSignal | null) => Response | Promise<Response>;
  pendingEthereumOrders?: Promise<Response>;
  pendingEthereumReview?: Promise<Response>;
  reviewCount?: (dropIds: readonly string[]) => Response;
  reviewPage?: (continuation: boolean) => Response;
  ethereumPreview?: () => Response | undefined;
  statusUpdate?: (deliveryId: number) => Promise<Response>;
  withManualReview?: boolean;
  withDmxOrder?: boolean;
} = {}) {
  const requests: Array<{ path: string; dropId?: string; dropIds?: readonly string[] }> = [];
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), window.location.origin).pathname;
    const body = JSON.parse(String(init?.body || '{}')) as FulfillmentOrdersRequest;
    requests.push({ path, dropId: body.dropId, dropIds: body.dropIds });
    if (path === '/api/auth/anonymous/session') return Response.json({
      subject: 'anon:123e4567-e89b-42d3-a456-426614174000',
      refreshedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    if (path === '/api/auth/anonymous/logout' || path === '/api/staff/auth/logout') return Response.json({ ok: true });
    if (path === '/api/profile/state') {
      const wallet = readStaffWalletSession()?.wallet ?? null;
      return Response.json({
        responseMode: 'profile-state', sessionWallet: wallet,
        profile: wallet ? { status: 'ready', value: { wallet } } : null,
        shipments: wallet ? { status: 'ready', value: [] } : null, nextCursor: null,
      });
    }
    if (path === '/api/profile/reconcile') return Response.json({ mergedStripeDeliveryOrders: 0 });
    if (path === '/api/fulfillment/order-status' && options.statusUpdate) {
      assert.ok('deliveryId' in body && typeof body.deliveryId === 'number');
      return options.statusUpdate(body.deliveryId);
    }
    if (path === DUPLICATES_PATH) {
      assert.deepEqual(body, { dropId: LITTLE_SWAG_BOXES_DROP_ID });
      return options.duplicates?.(init?.signal) ?? Response.json({ dropId: body.dropId, figures: [] });
    }
    if (path === ORDERS_PATH) {
      assert.equal(body.includeUndated, true);
      assert.ok(body.visibility);
      assert.notEqual(body.dropId === undefined, body.dropIds === undefined);
      if (options.ordersPage) return options.ordersPage(body, init?.signal);
      if (body.dropId === ETHEREUM_DROP && options.pendingEthereumOrders) return options.pendingEthereumOrders;
      const drops = body.dropIds ?? [body.dropId];
      return Response.json({
        orders: drops.filter(id => id === 'card_nft_2' || id === ETHEREUM_DROP || isDmxStripeDropId(id) && options.withDmxOrder)
          .map(id => order(id)),
        nextCursor: null,
      });
    }
    if (path === MANUAL_REVIEW_COUNT_PATH) {
      assert.ok(body.dropIds);
      if (options.reviewCount) return options.reviewCount(body.dropIds);
      if (body.dropIds.includes(ETHEREUM_DROP) && options.pendingEthereumReview) return options.pendingEthereumReview;
      return Response.json({ dropIds: body.dropIds, count: options.withManualReview && body.dropIds.includes('card_nft_2') ? 1 : 0 });
    }
    if (path === MANUAL_REVIEW_PATH) {
      if (options.reviewPage) return options.reviewPage(Boolean(body.cursor));
      if (body.dropIds?.includes('card_nft_2') && options.withManualReview) return Response.json({
        checkouts: [{ dropId: 'card_nft_2', sessionId: 'manual-review', owner: 'owner-wallet', address: {} }],
        nextCursor: null,
      });
      return Response.json({ checkouts: [], nextCursor: null });
    }
    if (path === '/ethereum/111k/metadata') {
      return options.ethereumPreview?.() ?? Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' });
    }
    assert.fail(`Unexpected request: ${path}`);
  });
  return requests;
}

test('orders keep paginating when a saved session loads the first page before the wallet connects', async () => {
  await installSession(ADMIN);
  const cursor = { id: '7', processedAt: { seconds: 100, nanos: 0 } };
  const requested: unknown[] = [];
  interceptRequests({
    ordersPage({ cursor: previous }) {
      requested.push(previous);
      return previous
        ? Response.json({ orders: [{ ...order(), deliveryId: 6 }], nextCursor: null })
        : Response.json({ orders: [order()], nextCursor: cursor });
    },
  });
  const props = { wallet: ADMIN, initialDropId: 'card_nft_2' };
  const view = render(createElement(AppHarness, { ...props, connecting: true }));
  await waitFor(() => assert.deepEqual(requested, [undefined]));
  assert.equal(view.queryByText('Order 7'), null);

  view.rerender(createElement(AppHarness, props));
  assert.ok(view.getByText('Order 7'));
  await view.findByText('Order 6');
  assert.deepEqual(requested, [undefined, cursor]);
});

test('All drops uses one continuation and preserves newer orders from a busy drop ahead of quiet drops', async () => {
  await installSession(ADMIN);
  const cursor = { dropId: 'card_nft_2', id: '10', processedAt: { seconds: 100, nanos: 15 } };
  const pages: FulfillmentOrdersRequest[] = [];
  interceptRequests({
    ordersPage(body) {
      pages.push(body);
      assert.ok(body.dropIds?.includes('card_nft_2'));
      assert.ok(body.dropIds?.includes(LITTLE_SWAG_BOXES_DROP_ID));
      assert.equal(body.limit, 100);
      assert.equal(body.visibility, 'all');
      if (!body.cursor) return Response.json({
        orders: [9, 10].map(deliveryId => ({ ...order(), deliveryId, processedAt: 100_000 })),
        nextCursor: cursor,
      });
      assert.deepEqual(body.cursor, cursor);
      return Response.json({
        orders: [
          { ...order(), deliveryId: 8, processedAt: 90_000 },
          { ...order(LITTLE_SWAG_BOXES_DROP_ID), deliveryId: 6, processedAt: 1_000 },
        ],
        nextCursor: null,
      });
    },
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  await view.findByText('Order 6');
  assert.deepEqual(view.getAllByText(/^Order \d+$/).map(element => element.textContent), ['Order 9', 'Order 10', 'Order 8', 'Order 6']);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[1], { ...pages[0], cursor });
});

test('an empty page keeps loading through undated orders before reporting no matches', async () => {
  await installSession(ADMIN);
  const lastPage = deferred<Response>();
  const cursor = { id: '9', processedAt: null };
  const requests = interceptRequests({
    ordersPage(body) {
      assert.equal(body.visibility, 'shipped');
      assert.equal(body.limit, 100);
      if (!body.cursor) return Response.json({ orders: [], nextCursor: cursor });
      assert.deepEqual(body.cursor, cursor);
      return lastPage.promise;
    },
  });
  const view = render(createElement(AppHarness, {
    wallet: ADMIN, initialDropId: 'card_nft_2', initialVisibility: 'shipped',
  }));
  await waitFor(() => assert.equal(requests.filter(call => call.path === ORDERS_PATH).length, 2));
  assert.equal(view.queryByText('No shipped orders.'), null);
  assert.ok(view.getByText('Loading more…'));
  lastPage.resolve(Response.json({ orders: [{ ...order(), fulfillmentStatus: 'Shipped' }], nextCursor: null }));
  assert.ok(await view.findByText('Order 7'));
  assert.equal(requests.some(call => call.path === DUPLICATES_PATH), false);
});

test('broken order pagination waits for a manual retry and resumes from the last valid cursor', async t => {
  t.mock.method(console, 'error', () => undefined);
  await installSession(ADMIN);
  const cursor = { id: '7', processedAt: { seconds: 100, nanos: 0 } };
  const next = { ...cursor, id: '6' };
  const requested: unknown[] = [];
  interceptRequests({
    ordersPage({ cursor: previous }) {
      requested.push(previous);
      switch (requested.length) {
        case 1: return Response.json({ orders: [], nextCursor: { ...cursor, id: '' } });
        case 2: return Response.json({ orders: [order()], nextCursor: cursor });
        case 3: return Response.json({ orders: [{ ...order(), deliveryId: 6 }], nextCursor: cursor });
        case 4: return Response.json({ orders: [{ ...order(), deliveryId: 6 }], nextCursor: next });
        default: return Response.json({ orders: [{ ...order(), deliveryId: 5 }], nextCursor: null });
      }
    },
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: 'card_nft_2' }));
  const retry = { name: 'Retry loading orders' };
  const firstRetry = await view.findByRole('button', retry);
  assert.equal(view.queryByText('No orders.'), null);
  assert.deepEqual(requested, [undefined]);
  fireEvent.click(firstRetry);
  await view.findByText('Order 7');
  const secondRetry = await view.findByRole('button', retry);
  assert.equal(view.queryByText('Order 6'), null);
  assert.deepEqual(requested, [undefined, undefined, cursor]);
  fireEvent.click(secondRetry);
  await view.findByText('Order 5');
  assert.ok(view.getByText('Order 7'));
  assert.ok(view.getByText('Order 6'));
  assert.equal(view.queryByRole('button', retry), null);
  assert.deepEqual(requested, [undefined, undefined, cursor, cursor, next]);
});

function assertOrdinaryRequests(requests: ReturnType<typeof interceptRequests>, wallet: string) {
  const expected = listAllowedFulfillmentDropIds(wallet, [...listFrontendDrops().map(({ dropId }) => dropId), DMX_DROP, DMX_MAINNET_STRIPE_DROP_ID])
    .filter((dropId) => dropId !== ETHEREUM_DROP).sort();
  const orderReads = requests.filter(request => request.path === ORDERS_PATH);
  assert.equal(orderReads.length, 1);
  assert.equal(orderReads[0].dropId, undefined);
  assert.deepEqual([...(orderReads[0].dropIds ?? [])].sort(), expected);
  const counts = requests.filter(request => request.path === MANUAL_REVIEW_COUNT_PATH);
  assert.equal(counts.length, 1);
  assert.deepEqual([...(counts[0].dropIds ?? [])].sort(), expected);
  assert.equal(requests.some(request => request.path === MANUAL_REVIEW_PATH), false);
  assert.equal(requests.some(({ path, dropId, dropIds }) =>
    path.startsWith('/ethereum/') || dropId === ETHEREUM_DROP || dropIds?.includes(ETHEREUM_DROP)), false);
}

function duplicateFigures(count: number) {
  return Response.json({ dropId: LITTLE_SWAG_BOXES_DROP_ID, figures: [{ figureId: 344, mediaId: 1, count }] });
}

test('duplicate counts can appear while the first order page loads and retries', async t => {
  t.mock.method(console, 'error', () => undefined);
  await installSession(ADMIN);
  const first = deferred<Response>();
  const retry = deferred<Response>();
  let reads = 0;
  interceptRequests({
    ordersPage: () => ++reads === 1 ? first.promise : retry.promise,
    duplicates: () => duplicateFigures(2),
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialVisibility: 'not_shipped' }));
  await view.findByText('1 x 2');
  assert.ok(view.getByText('Loading orders…'));

  first.resolve(Response.json({ error: 'Unavailable' }, { status: 503 }));
  const button = await view.findByRole('button', { name: 'Retry loading orders' });
  assert.equal(view.queryByText('Loading orders…'), null);
  fireEvent.click(button);
  assert.ok(view.getByText('Loading orders…'));
  assert.ok(view.getByText('1 x 2'));

  retry.resolve(Response.json({ orders: [order()], nextCursor: null }));
  await view.findByText('Order 7');
  assert.equal(view.queryByText('Loading orders…'), null);
});

for (const scenario of ['untouched', 'Edit status', 'Print Label', 'closed', 'offscreen', 'retry'] as const) {
  test(`late duplicate tiles preserve the viewport for the current interaction (${scenario})`, async t => {
    if (scenario === 'retry') t.mock.method(console, 'error', () => undefined);
    await installSession(ADDRESS_OPERATOR);
    const summary = deferred<Response>();
    let attempts = 0;
    interceptRequests({
      duplicates: () => scenario === 'retry' && ++attempts === 1
        ? Response.json({ error: 'Unavailable' }, { status: 503 })
        : summary.promise,
    });
    const view = render(createElement(AppHarness, { wallet: ADDRESS_OPERATOR, initialVisibility: 'not_shipped' }));
    const opener = await view.findByRole('button', { name: scenario === 'Print Label' ? 'Print Label' : 'Edit status' });
    const card = opener.closest('.fulfillment-order-section');
    assert.ok(card);
    let top = 150;
    const scroll = t.mock.method(window, 'scrollTo');
    t.mock.method(card, 'getBoundingClientRect', () =>
      new dom.window.DOMRect(0, top + (view.queryByText('New Duplicates') ? 980 : 0), 600, 300));

    if (scenario !== 'untouched') {
      opener.focus();
      fireEvent.click(opener);
      if (scenario === 'closed' || scenario === 'offscreen' || scenario === 'retry') {
        fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
      }
      if (scenario === 'offscreen') top = -400;
      if (scenario === 'retry') fireEvent.click(await view.findByRole('button', { name: 'Retry loading duplicate counts' }));
    }
    summary.resolve(duplicateFigures(2));
    await view.findByText('New Duplicates');
    if (scenario === 'untouched' || scenario === 'offscreen' || scenario === 'retry') {
      assert.equal(scroll.mock.callCount(), 0);
      return;
    }
    assert.deepEqual(scroll.mock.calls.at(-1)?.arguments, [0, 980]);
    if (scenario !== 'closed') fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    assert.equal(document.activeElement, opener);
    assert.deepEqual(scroll.mock.calls.at(-1)?.arguments, [0, 980]);
  });
}

test('All drops reads duplicate counts only for Not shipped and discards stale results', async () => {
  await installSession(ADMIN);
  const stale = deferred<Response>();
  const singleDrop = deferred<Response>();
  const signals: AbortSignal[] = [];
  const requests = interceptRequests({
    ordersPage: () => Response.json({ orders: [], nextCursor: null }),
    duplicates(signal) {
      assert.ok(signal);
      signals.push(signal);
      if (signals.length === 1) return stale.promise;
      return signals.length === 2 ? duplicateFigures(1) : singleDrop.promise;
    },
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialVisibility: 'not_shipped' }));
  await waitFor(() => assert.equal(signals.length, 1));
  assert.equal(view.queryByText('No unshipped orders.'), null);
  const picker = view.getByRole('combobox', { name: 'Order filter' });
  fireEvent.change(picker, { target: { value: 'all' } });
  await view.findByText('No orders.');
  assert.equal(signals[0].aborted, true);
  assert.equal(signals.length, 1);
  fireEvent.change(picker, { target: { value: 'not_shipped' } });
  await view.findByText('1 x 1');
  await act(async () => stale.resolve(duplicateFigures(2)));
  assert.equal(view.queryByText('1 x 2'), null);
  assert.ok(view.getByText('1 x 1'));
  assert.equal(signals.length, 2);
  assert.equal(requests.filter(call => call.path === MANUAL_REVIEW_COUNT_PATH && call.dropIds?.includes(LITTLE_SWAG_BOXES_DROP_ID)).length, 1);
  assert.equal(requests.some(request => request.path === MANUAL_REVIEW_PATH), false);
  const dropPicker = view.getByRole('combobox', { name: 'Drop' });
  fireEvent.change(dropPicker, { target: { value: LITTLE_SWAG_BOXES_DROP_ID } });
  await waitFor(() => assert.equal(signals.length, 3));
  assert.equal(view.queryByText('New Duplicates'), null);
  assert.ok(view.getByText('Loading duplicate counts…'));
  fireEvent.change(dropPicker, { target: { value: 'card_nft_2' } });
  await view.findByText('No unshipped orders.');
  assert.equal(signals[2].aborted, true);
  await act(async () => singleDrop.resolve(duplicateFigures(3)));
  assert.equal(view.queryByText('New Duplicates'), null);
  assert.equal(signals.length, 3);
});

test('duplicate tiles stay mounted through a status save, failed refresh and retry', async t => {
  t.mock.method(console, 'error', () => undefined);
  await installSession(ADMIN);
  const dropId = LITTLE_SWAG_BOXES_DROP_ID;
  const save = deferred<Response>();
  const refresh = deferred<Response>();
  const retry = deferred<Response>();
  let reads = 0;
  interceptRequests({
    ordersPage: () => Response.json({ orders: [{ ...order(dropId), fulfillmentStatus: undefined }], nextCursor: null }),
    duplicates() {
      if (++reads === 1) return duplicateFigures(2);
      return reads === 2 ? refresh.promise : retry.promise;
    },
    statusUpdate: () => save.promise,
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: dropId, initialVisibility: 'not_shipped' }));
  const label = await view.findByText('1 x 2');
  const grid = label.closest('[aria-busy]');
  assert.ok(grid);
  function checkUpdating() {
    assert.ok(label.isConnected);
    assert.equal(label.textContent, '1 x …');
    assert.equal(grid?.getAttribute('aria-busy'), 'true');
    assert.equal(view.queryByText('Loading duplicate counts…'), null);
  }

  fireEvent.click(await view.findByRole('button', { name: 'Set status' }));
  fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Preparing' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  assert.equal(reads, 1);
  checkUpdating();
  save.resolve(Response.json({ deliveryId: 7, fulfillmentStatus: 'Preparing' }));
  await waitFor(() => assert.equal(reads, 2));
  checkUpdating();

  refresh.resolve(Response.json({ error: 'Unavailable' }, { status: 503 }));
  const button = await view.findByRole('button', { name: 'Retry loading duplicate counts' });
  assert.ok(label.isConnected);
  assert.equal(label.textContent, '1 x —');
  assert.equal(grid.getAttribute('aria-busy'), 'false');
  fireEvent.click(button);
  checkUpdating();
  retry.resolve(duplicateFigures(2));
  await view.findByText('1 x 2');
  assert.ok(label.isConnected);
  assert.equal(grid.getAttribute('aria-busy'), 'false');
  assert.equal(reads, 3);
});

test('duplicate counts retry separately, stay stable while scrolling, and refresh after a status save', async t => {
  t.mock.method(console, 'error', () => undefined);
  await installSession(ADMIN);
  const dropId = LITTLE_SWAG_BOXES_DROP_ID;
  const next = deferred<Response>();
  const save = deferred<Response>();
  let reads = 0;
  const calls = interceptRequests({
    ordersPage({ cursor, visibility }) {
      assert.equal(visibility, 'not_shipped');
      return cursor ? next.promise : Response.json({ orders: [order(dropId)], nextCursor: { id: '7', processedAt: null } });
    },
    duplicates() {
      reads++;
      if (reads === 1) return Response.json({ error: 'Unavailable' }, { status: 503 });
      return duplicateFigures(reads === 2 ? 2 : 1);
    },
    statusUpdate: () => save.promise,
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: dropId, initialVisibility: 'not_shipped' }));
  await view.findByText('Order 7');
  fireEvent.click(await view.findByRole('button', { name: 'Retry loading duplicate counts' }));
  await view.findByText('1 x 2');
  next.resolve(Response.json({ orders: [{ ...order(dropId), deliveryId: 6 }], nextCursor: null }));
  await view.findByText('Order 6');
  assert.equal(reads, 2);
  assert.ok(view.getByText('1 x 2'));
  fireEvent.click(view.getAllByRole('button', { name: 'Edit status' })[0]);
  fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  assert.equal(reads, 2);
  save.resolve(Response.json({ deliveryId: 7, fulfillmentStatus: 'Shipped' }));
  await view.findByText('1 x 1');
  assert.equal(reads, 3);
  assert.equal(view.queryByText('Order 7'), null);
  assert.ok(view.getByText('Order 6'));
  assert.equal(calls.filter(call => call.path === ORDERS_PATH).length, 2);
  fireEvent.click(view.getByRole('button', { name: 'Fulfillment export menu' }));
  assert.ok(view.getByRole('menuitemradio', { name: 'Loaded (1)' }));
});

for (const fails of [false, true]) {
  test(`switching filters during a dismissed save waits for ${fails ? 'failure and reports it' : 'success'} before reloading`, async t => {
    if (fails) t.mock.method(console, 'error', () => undefined);
    await installSession(ADMIN);
    const save = deferred<Response>();
    const loads: string[] = [];
    interceptRequests({
      statusUpdate: () => save.promise,
      ordersPage({ visibility }) {
        loads.push(visibility!);
        if (fails && visibility === 'shipped') return Response.json({ orders: [], nextCursor: null });
        const row = visibility === 'shipped' ? { ...order(), fulfillmentStatus: 'Shipped' } : order();
        return Response.json({ orders: [row], nextCursor: null });
      },
    });
    const view = render(createElement(AppHarness, {
      wallet: ADMIN, initialDropId: 'card_nft_2', initialVisibility: 'not_shipped',
    }));
    fireEvent.click(await view.findByRole('button', { name: 'Edit status' }));
    fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    await act(async () => fireEvent.change(view.getByRole('combobox', { name: 'Order filter' }), { target: { value: 'shipped' } }));
    assert.ok(view.getByText('Loading orders…'));
    assert.deepEqual(loads, ['not_shipped']);
    if (fails) {
      save.resolve(Response.json({ error: { code: 'aborted', message: 'Status changed' } }, { status: 409 }));
      await view.findByText('No shipped orders.');
      assert.equal(view.getByRole('alert').textContent, 'Status changed');
    } else {
      save.resolve(Response.json({ deliveryId: 7, fulfillmentStatus: 'Shipped' }));
      await view.findByText('Order 7');
    }
    assert.deepEqual(loads, ['not_shipped', 'shipped']);
  });
}

test('a dismissed save failure stays visible across filter changes while another save finishes', async t => {
  t.mock.method(console, 'error', () => undefined);
  await installSession(ADMIN);
  const first = deferred<Response>();
  const second = deferred<Response>();
  const loads: string[] = [];
  interceptRequests({
    statusUpdate: id => id === 7 ? first.promise : second.promise,
    ordersPage({ visibility }) {
      loads.push(visibility!);
      const other = { ...order(), deliveryId: 8, fulfillmentStatus: visibility === 'all' ? 'Shipped' : 'Preparing' };
      return Response.json({ orders: [order(), other], nextCursor: null });
    },
  });
  const view = render(createElement(AppHarness, {
    wallet: ADMIN, initialDropId: 'card_nft_2', initialVisibility: 'not_shipped',
  }));
  await view.findByText('Order 8');
  for (const index of [0, 1]) {
    fireEvent.click(view.getAllByRole('button', { name: 'Edit status' })[index]);
    fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  }
  const picker = view.getByRole('combobox', { name: 'Order filter' });
  fireEvent.change(picker, { target: { value: 'shipped' } });
  first.resolve(Response.json({ error: { code: 'aborted', message: 'Order 7 failed' } }, { status: 409 }));
  assert.equal((await view.findByRole('alert')).textContent, 'Order 7 failed');
  fireEvent.change(picker, { target: { value: 'all' } });
  assert.equal(view.getByRole('alert').textContent, 'Order 7 failed');
  assert.ok(view.getByText('Loading orders…'));
  assert.deepEqual(loads, ['not_shipped']);
  second.resolve(Response.json({ deliveryId: 8, fulfillmentStatus: 'Shipped' }));
  await view.findByText('Order 8');
  assert.equal(view.getByRole('alert').textContent, 'Order 7 failed');
  assert.deepEqual(loads, ['not_shipped', 'all']);
});

async function startGroupedShipment(wallet: string, first: FulfillmentOrder, second: FulfillmentOrder) {
  await installSession(wallet);
  const save = deferred<Response>();
  interceptRequests({
    ordersPage: () => Response.json({ orders: [first, second], nextCursor: null }),
    statusUpdate: () => save.promise,
  });
  const view = render(createElement(AppHarness, { wallet, initialDropId: first.dropId, initialVisibility: 'not_shipped' }));
  fireEvent.click((await view.findAllByRole('button', { name: 'Edit status' }))[0]);
  fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  const finish = async () => {
    await act(async () => save.resolve(Response.json({ deliveryId: first.deliveryId, fulfillmentStatus: 'Shipped' })));
    assert.equal(view.queryByText(`Order ${first.deliveryId}`), null);
    assert.ok(view.getByText(`Order ${second.deliveryId}`));
  };
  return { view, finish };
}

test('shipping the first grouped order keeps the next 111K crate expanded', async () => {
  const first = order(ETHEREUM_DROP);
  const { view, finish } = await startGroupedShipment(ADMIN, first, {
    ...first, deliveryId: 112, boxes: [{ boxId: 5556, dudeIds: [111110] }],
  });
  fireEvent.click(view.getAllByRole('button', { name: 'Show contents' })[1]);
  assert.ok(view.getByText('Artwork #111110'));
  await finish();
  assert.ok(view.getByText('Artwork #111110'));
});

test('shipping the first grouped order preserves ShipStation focus return on the next order', async () => {
  const { view, finish } = await startGroupedShipment(ADDRESS_OPERATOR, order(), { ...order(), deliveryId: 8 });
  const opener = view.getAllByRole('button', { name: 'Print Label' })[1];
  opener.focus();
  fireEvent.click(opener);
  await finish();
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  assert.ok(document.activeElement === view.getByRole('button', { name: 'Print Label' }));
});

test('ShipStation measurements survive visibility changes and clear when the wallet or drop changes', async () => {
  await installSession(ADDRESS_OPERATOR);
  interceptRequests();
  const view = render(createElement(AppHarness, {
    wallet: ADDRESS_OPERATOR, initialDropId: 'card_nft_2', initialVisibility: 'not_shipped',
  }));
  const openWeight = async () => {
    fireEvent.click(await view.findByRole('button', { name: 'Print Label' }));
    return await view.findByLabelText('Package weight in ounces') as HTMLInputElement;
  };
  const close = () => fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  const weight = await openWeight();
  const original = weight.value;
  fireEvent.change(weight, { target: { value: '27.5' } });
  close();
  fireEvent.change(view.getByRole('combobox', { name: 'Order filter' }), { target: { value: 'all' } });
  assert.equal((await openWeight()).value, '27.5');
  close();

  await act(async () => {
    view.rerender(createElement(AppHarness, { wallet: ADMIN }));
    await installSession(ADMIN);
  });
  const otherWalletWeight = await openWeight();
  assert.equal(otherWalletWeight.value, original);
  fireEvent.change(otherWalletWeight, { target: { value: '18' } });
  close();
  const picker = view.getByRole('combobox', { name: 'Drop' });
  fireEvent.change(picker, { target: { value: LITTLE_SWAG_BOXES_DROP_ID } });
  await view.findByText('No unshipped orders.');
  fireEvent.change(picker, { target: { value: 'card_nft_2' } });
  assert.equal((await openWeight()).value, original);
});

for (const versioned of [false, true]) {
  test(`a dismissed carrier save across filters ${versioned ? 'confirms versioned tracking' : 'warns on an unchanged legacy link'}`, async () => {
    await installSession(ADDRESS_OPERATOR);
    const save = deferred<Response>();
    const tracking = {
      deliveryId: 7, fulfillmentStatus: 'Shipped',
      fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK-1',
    };
    const row = {
      ...order(), ...tracking, fulfillmentTrackingVersion: 2, shipstationShipmentId: 'shipment-1',
      shipstationLabel: { labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed',
        carrierCode: 'stamps_com', trackingNumber: 'TRACK-1' },
    };
    interceptRequests({
      statusUpdate: () => save.promise,
      ordersPage: () => Response.json({ orders: [row], nextCursor: null }),
    });
    const view = render(createElement(AppHarness, {
      wallet: ADDRESS_OPERATOR, initialDropId: 'card_nft_2', initialVisibility: 'shipped',
    }));
    fireEvent.click(await view.findByRole('button', { name: 'Edit status' }));
    fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    fireEvent.change(view.getByRole('combobox', { name: 'Order filter' }), { target: { value: 'all' } });
    assert.ok(view.getByText('Loading orders…'));
    save.resolve(Response.json({ ...tracking, ...(versioned && { fulfillmentTrackingVersion: 3 }) }));
    await view.findByText('Order 7');
    if (versioned) assert.equal(view.queryByRole('alert'), null);
    else assert.match(view.getByRole('alert').textContent!, /order 7.*automatic tracking.*try saving/i);
  });
}

test('the testnet admin can select physical DMX orders without claim-code or label actions', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests({withDmxOrder: true});
  const view = render(createElement(AppHarness, {wallet: ADMIN, initialDropId: DMX_DROP}));
  await view.findByText('Card #2');
  assert.ok(view.getByRole('option', {name: 'Divination Machina X · Ethereum testnet'}));
  assert.equal(view.queryByRole('button', {name: 'Print Label'}), null);
  fireEvent.click(view.getByRole('button', {name: 'Fulfillment export menu'}));
  assert.ok(view.getByRole('menuitem', {name: 'Download Orders'}));
  assert.equal(view.queryByRole('menuitem', {name: 'Download Secret Codes ZIP'}), null);
  assert.deepEqual(requests.filter(request => request.path === ORDERS_PATH).map(request => request.dropId), [DMX_DROP]);
});

test('the DMX admin can open mainnet shipping labels with a distinct network label and no claim-code export', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests({withDmxOrder: true});
  const view = render(createElement(AppHarness, {wallet: ADMIN, initialDropId: DMX_MAINNET_STRIPE_DROP_ID}));
  await view.findByText('Card #2');
  assert.ok(view.getByRole('option', {name: 'Divination Machina X · Ethereum mainnet'}));
  assert.ok(view.getByRole('option', {name: 'Divination Machina X · Ethereum testnet'}));
  fireEvent.click(view.getByRole('button', {name: 'Print Label'}));
  assert.ok(await view.findByRole('dialog', {name: 'Print label · Order 7'}));
  assert.equal(view.getByRole('button', {name: 'Add to ShipStation'}).hasAttribute('disabled'), false);
  fireEvent.click(view.getByRole('button', {name: 'Cancel'}));
  await waitFor(() => assert.equal(view.queryByRole('dialog', {name: 'Print label · Order 7'}), null));
  fireEvent.click(view.getByRole('button', {name: 'Fulfillment export menu'}));
  assert.ok(view.getByRole('menuitem', {name: 'Download Orders'}));
  assert.equal(view.queryByRole('menuitem', {name: 'Download Secret Codes ZIP'}), null);
  assert.deepEqual(requests.filter(request => request.path === ORDERS_PATH).map(request => request.dropId), [DMX_MAINNET_STRIPE_DROP_ID]);
});

async function assertOrdinaryExports(view: ReturnType<typeof render>) {
  const blobs: Blob[] = [];
  mock.method(URL, 'createObjectURL', (blob: Blob) => {
    blobs.push(blob);
    return `blob:fulfillment-test-${blobs.length}`;
  });
  mock.method(dom.window.HTMLAnchorElement.prototype, 'click', () => undefined);
  for (const name of ['Download Orders', 'Download Addresses [SENSITIVE]']) {
    fireEvent.click(view.getByRole('button', { name: 'Fulfillment export menu' }));
    fireEvent.click(view.getByRole('menuitemradio', { name: 'Loaded (1)' }));
    assert.equal(view.getByRole('menuitem', { name: 'Download Secret Codes ZIP' }).hasAttribute('disabled'), true);
    await act(async () => { fireEvent.click(view.getByRole('menuitem', { name })); });
  }
  assert.equal(blobs.length, 2);
  const [orders, addresses] = await Promise.all(blobs.map(async (blob) => JSON.parse(await blob.text())));
  assert.deepEqual(orders.map((entry: { orderId: string }) => entry.orderId), ['card_nft_2:7']);
  assert.deepEqual(Object.keys(addresses), ['card_nft_2:7']);
}

test('a failed review count leaves orders usable and retries independently from the menu', async t => {
  await installSession(ADMIN);
  t.mock.method(console, 'error', () => undefined);
  let attempts = 0;
  const requests = interceptRequests({
    withManualReview: true,
    reviewCount: dropIds => ++attempts === 1
      ? Response.json({ error: { code: 'unavailable', message: 'Count unavailable' } }, { status: 503 })
      : Response.json({ dropIds, count: 1 }),
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  await view.findByText('Order 7');
  fireEvent.click(await view.findByRole('button', { name: 'Needs manual review, count unavailable' }));
  assert.ok(view.getByText('Count unavailable'));
  assert.equal(requests.some(request => request.path === MANUAL_REVIEW_PATH), false);
  fireEvent.click(view.getByRole('button', { name: 'Retry' }));
  await view.findByText('manual-review');
  assert.equal(attempts, 2);
  assert.equal(requests.filter(request => request.path === MANUAL_REVIEW_PATH).length, 1);
  assert.equal(requests.filter(request => request.path === ORDERS_PATH).length, 1);
  assert.ok(view.getByText('Order 7'));
});

for (const offlineAt of ['count', 'first page'] as const) {
  test(`an offline review ${offlineAt} explains the pause and resumes once on reconnect`, async () => {
    await installSession(ADMIN);
    const requests = interceptRequests({ withManualReview: true });
    if (offlineAt === 'count') onlineManager.setOnline(false);
    const view = render(createElement(AppHarness, { wallet: ADMIN }));
    const name = offlineAt === 'count' ? 'Needs manual review, waiting for a connection' : 'Needs manual review, 1 checkout';
    const trigger = await view.findByRole('button', { name });
    assert.equal(trigger.textContent, offlineAt === 'count' ? '?' : '1');
    await act(async () => onlineManager.setOnline(false));
    fireEvent.click(trigger);
    const waiting = await view.findByText(/Waiting for a connection/);
    assert.equal(waiting.getAttribute('role'), 'status');
    assert.equal(view.queryByText('0 checkouts'), null);
    assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_COUNT_PATH).length, offlineAt === 'count' ? 0 : 1);
    assert.equal(requests.some(row => row.path === MANUAL_REVIEW_PATH), false);
    await act(async () => onlineManager.setOnline(true));
    await view.findByText('manual-review');
    assert.equal(trigger.textContent, '1');
    assert.equal(view.queryByText(/Waiting for a connection/), null);
    assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_COUNT_PATH).length, 1);
    assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_PATH).length, 1);
  });
}

test('closing a paused review menu cancels the deferred lookup until it reopens', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests({ withManualReview: true });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  const trigger = await view.findByRole('button', { name: 'Needs manual review, 1 checkout' });
  await act(async () => onlineManager.setOnline(false));
  fireEvent.click(trigger);
  await view.findByText(/Waiting for a connection/);
  fireEvent.click(trigger);
  await act(async () => onlineManager.setOnline(true));
  assert.equal(requests.some(row => row.path === MANUAL_REVIEW_PATH), false);
  fireEvent.click(trigger);
  await view.findByText('manual-review');
  assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_PATH).length, 1);
});

test('offline review pagination preserves loaded rows and resumes the same page once', async () => {
  await installSession(ADMIN);
  const dropId = 'card_nft_2';
  const requests = interceptRequests({
    reviewCount: dropIds => Response.json({ dropIds, count: 2 }),
    reviewPage: continuation => Response.json({
      checkouts: [{ dropId, sessionId: continuation ? 'cs_older' : 'cs_newer', owner: 'buyer', address: {} }],
      nextCursor: continuation ? null : {
        version: 1, dropId, sortAtMs: 10, sessionId: 'cs_newer', documentPath: 'drops/card_nft_2/stripeCheckouts/cs_newer',
      },
    }),
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  fireEvent.click(await view.findByRole('button', { name: 'Needs manual review, 2 checkouts' }));
  await view.findByText('cs_newer');
  await act(async () => onlineManager.setOnline(false));
  fireEvent.click(view.getByRole('button', { name: 'Load more' }));
  await view.findByText(/Waiting for a connection/);
  assert.ok(view.getByText('cs_newer'));
  assert.equal(view.queryByRole('button', { name: 'Load more' }), null);
  assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_PATH).length, 1);
  await act(async () => onlineManager.setOnline(true));
  await view.findByText('cs_older');
  assert.ok(view.getByText('cs_newer'));
  assert.equal(view.queryByText(/Waiting for a connection/), null);
  assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_PATH).length, 2);
});

test('a growing review queue shows the same lower bound on the badge and menu until the final page', async () => {
  await installSession(ADMIN);
  const dropId = 'card_nft_2';
  const checkouts = Array.from({ length: 27 }, (_, i) => ({
    dropId, sessionId: 'cs_' + (27 - i), failedAt: 27 - i, owner: 'buyer', address: {},
  }));
  const requests = interceptRequests({
    reviewCount: dropIds => Response.json({ dropIds, count: 1 }),
    reviewPage: continuation => Response.json({
      checkouts: continuation ? checkouts.slice(25) : checkouts.slice(0, 25),
      nextCursor: continuation ? null : {
        version: 1, dropId, sortAtMs: 3, sessionId: 'cs_3', documentPath: 'drops/card_nft_2/stripeCheckouts/cs_3',
      },
    }),
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  const trigger = await view.findByRole('button', { name: 'Needs manual review, 1 checkout' });
  fireEvent.click(trigger);
  await view.findByText('25+ checkouts');
  assert.equal(trigger.textContent, '25+');
  assert.equal(trigger.getAttribute('aria-label'), 'Needs manual review, at least 25 checkouts');
  fireEvent.click(trigger);
  assert.equal(trigger.textContent, '25+');
  fireEvent.click(trigger);
  fireEvent.click(view.getByRole('button', { name: 'Load more' }));
  await view.findByText('27 checkouts');
  assert.equal(trigger.textContent, '27');
  assert.equal(trigger.getAttribute('aria-label'), 'Needs manual review, 27 checkouts');
  assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_COUNT_PATH).length, 1);
  assert.equal(requests.filter(row => row.path === MANUAL_REVIEW_PATH).length, 2);
});

test('All drops reads one badge, loads one review page on demand and keeps it across order filters', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests({ withManualReview: true });
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  const trigger = await view.findByRole('button', { name: 'Needs manual review, 1 checkout' });
  assertOrdinaryRequests(requests, ADMIN);
  fireEvent.click(trigger);
  await view.findByText('manual-review');
  const counts = requests.filter(request => request.path === MANUAL_REVIEW_COUNT_PATH);
  assert.deepEqual(requests.filter(request => request.path === MANUAL_REVIEW_PATH).map(row => row.dropIds), [counts[0].dropIds]);
  fireEvent.change(view.getByRole('combobox', { name: 'Order filter' }), { target: { value: 'not_shipped' } });
  assert.equal(view.queryByRole('dialog', { name: 'Needs manual review' }), null);
  fireEvent.click(trigger);
  await view.findByText('manual-review');
  assert.equal(requests.filter(request => request.path === MANUAL_REVIEW_PATH).length, 1);
  assert.equal(requests.filter(request => request.path === MANUAL_REVIEW_COUNT_PATH).length, 1);
});

for (const menu of [
  { button: 'Fulfillment export menu', role: 'menu', name: 'Fulfillment exports' },
  { button: 'Needs manual review, 1 checkout', role: 'dialog', name: 'Needs manual review' },
]) {
  test(`${menu.name} preserves mouse, touch, and unconsumed Escape dismissal`, async () => {
    await installSession(ADMIN);
    interceptRequests({ withManualReview: true });
    const view = render(createElement(AppHarness, { wallet: ADMIN }));
    await view.findByText('Order 7');
    const trigger = await view.findByRole('button', { name: menu.button });
    const isOpen = () => Boolean(view.queryByRole(menu.role, { name: menu.name }));

    fireEvent.click(trigger);
    const content = view.getByRole(menu.role, { name: menu.name });
    fireEvent.mouseDown(content);
    fireEvent.touchStart(content);
    assert.equal(isOpen(), true);
    fireEvent.mouseDown(document.body);
    assert.equal(isOpen(), false);

    fireEvent.click(trigger);
    fireEvent.touchStart(document.body);
    assert.equal(isOpen(), false);

    fireEvent.click(trigger);
    const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fireEvent(document, escape);
    assert.equal(isOpen(), false);
    assert.equal(escape.defaultPrevented, false);

    fireEvent.click(trigger);
    const handledEscape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    handledEscape.preventDefault();
    fireEvent(document, handledEscape);
    assert.equal(isOpen(), false);
  });
}

for (const [label, wallet] of [
  ['admin', ADMIN],
  ...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES.map((wallet) => [`mainnet admin-shipper ${wallet.slice(0, 4)}`, wallet]),
  ['address operator', ADDRESS_OPERATOR],
]) {
  test(`All drops includes mainnet DMX and excludes 111K for the ${label}`, async () => {
    await installSession(wallet);
    const requests = interceptRequests();
    const view = render(createElement(AppHarness, { wallet }));
    await view.findByText('Order 7');
    assert.equal(Boolean(view.queryByRole('button', { name: 'Edit address for order 7' })), wallet !== ADMIN);
    assert.equal((view.getByRole('combobox', { name: 'Drop' }) as HTMLSelectElement).value, '');
    assert.equal(Boolean(view.queryByRole('option', { name: '111K · Ethereum testnet' })), wallet === ADMIN);
    assert.ok(view.getByRole('option', { name: 'Divination Machina X · Ethereum mainnet' }));
    assert.equal(Boolean(view.queryByRole('option', { name: 'Divination Machina X · Ethereum testnet' })), wallet === ADMIN);
    assert.equal(view.queryByText('111K · Ethereum test order'), null);
    await assertOrdinaryExports(view);
    assertOrdinaryRequests(requests, wallet);
  });
}

test('the admin loads Ethereum only when selected and returning to All drops clears its cards and exports', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests();
  const view = render(createElement(AppHarness, { wallet: ADMIN }));
  await view.findByText('Order 7');
  requests.length = 0;

  fireEvent.change(view.getByRole('combobox', { name: 'Drop' }), { target: { value: ETHEREUM_DROP } });
  await view.findByText('111K · Ethereum test order');
  assert.equal(view.queryByText('Order 7'), null);
  assert.deepEqual(requests.filter(request => request.path === ORDERS_PATH).map(({ dropId }) => dropId), [ETHEREUM_DROP]);
  assert.deepEqual(requests.filter(request => request.path === MANUAL_REVIEW_COUNT_PATH).map(({ dropIds }) => dropIds), [[ETHEREUM_DROP]]);
  assert.equal(requests.some(request => request.path === MANUAL_REVIEW_PATH), false);
  requests.length = 0;

  fireEvent.change(view.getByRole('combobox', { name: 'Drop' }), { target: { value: '' } });
  await view.findByText('Order 7');
  assert.equal(view.queryByText('111K · Ethereum test order'), null);
  await assertOrdinaryExports(view);
  assertOrdinaryRequests(requests, ADMIN);
});

test('fulfillment exposes mainnet wallet balance and disconnect removes its authenticated orders', async () => {
  await installSession(ADMIN);
  const requests = interceptRequests();
  const balances: string[] = [];
  mock.method(Connection.prototype, 'getAccountInfo', async function (this: Connection, address: PublicKey) {
    balances.push(this.rpcEndpoint);
    assert.equal(address.toBase58(), ADMIN);
    return { lamports: 1_234_567_890, owner: new PublicKey(ADMIN), executable: false, data: Buffer.alloc(0), rentEpoch: 0 };
  });
  let disconnects = 0;
  const view = render(createElement(AppHarness, { wallet: ADMIN, onDisconnect: () => { disconnects += 1; } }));
  await view.findByText('Order 7');
  const walletButton = view.getByRole('button', { name: 'Wallet' });
  assert.equal(view.queryByRole('button', { name: 'App menu' }), null);
  assert.equal(balances.length, 0);
  fireEvent.click(walletButton);
  await view.findByText('1.2346 SOL');
  assert.ok(balances.every((endpoint) => endpoint.endsWith('/rpc/mainnet-beta')));
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Disconnect' })));
  assert.equal(disconnects, 1);
  assert.equal(view.queryByText('Order 7'), null);
  assert.equal(readStaffWalletSession(), null);
  assert.ok(requests.some(({ path }) => path === '/api/staff/auth/logout'));
  assert.ok(requests.some(({ path }) => path === '/api/auth/anonymous/logout'));
  assert.ok(view.getByRole('button', { name: 'Wallet' }));
});

for (const outcome of ['succeeds', 'fails']) {
  test(`Disconnect, exports and the pending order's label action wait until the dismissed status save ${outcome}`, async t => {
    if (outcome === 'fails') t.mock.method(console, 'error', () => undefined);
    await installSession(ADMIN);
    const pending = deferred<Response>();
    const requests = interceptRequests({
      statusUpdate: () => pending.promise,
      ordersPage: () => Response.json({
        orders: [
          { ...order(), shipstationShipmentId: 'shipment-7' },
          { ...order(), deliveryId: 6, fulfillmentStatus: undefined, shipstationUnlinkedLabelError: true },
        ],
        nextCursor: null,
      }),
    });
    mock.method(Connection.prototype, 'getAccountInfo', async () => null);
    const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: 'card_nft_2' }));
    await view.findByText('Order 7');
    fireEvent.click(view.getByRole('button', { name: 'Edit status' }));
    fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    assert.ok(requests.some(({ path }) => path === '/api/fulfillment/order-status'));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    const printLabel = () => view.getByRole('button', { name: 'Print Label' }) as HTMLButtonElement;
    const exportButton = view.getByRole('button', { name: 'Fulfillment export menu' }) as HTMLButtonElement;
    assert.equal(exportButton.disabled, true);
    fireEvent.click(exportButton);
    assert.equal(view.queryByRole('menu', { name: 'Fulfillment exports' }), null);
    assert.equal(requests.filter(r => r.path === ORDERS_PATH).length, 1);
    assert.equal(printLabel().disabled, true);
    assert.equal((view.getByRole('button', { name: 'Review label' }) as HTMLButtonElement).disabled, false);
    fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
    assert.equal((view.getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled, true);
    await act(async () => {
      pending.resolve(outcome === 'succeeds'
        ? Response.json({ deliveryId: 7, fulfillmentStatus: 'Shipped' })
        : Response.json({ error: 'Status changed' }, { status: 409 }));
    });
    assert.equal((view.getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled, false);
    assert.equal(printLabel().disabled, false);
    assert.equal(exportButton.disabled, false);
    if (outcome === 'fails') {
      const failure = view.getByRole('alert').textContent;
      assert.ok(failure);
      t.mock.method(URL, 'createObjectURL', () => 'blob:orders');
      t.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', () => undefined);
      fireEvent.click(exportButton);
      fireEvent.click(view.getByRole('menuitem', { name: 'Download Orders' }));
      await view.findByText('Exported 2 matching orders.');
      assert.equal(view.getByRole('alert').textContent, failure);
    }
  });
}

for (const wallet of MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES) {
  test(`the mainnet admin-shipper cannot select or request devnet drops even from a saved selection (${wallet.slice(0, 4)})`, async () => {
    await installSession(wallet);
    const requests = interceptRequests();
    const view = render(createElement(AppHarness, { wallet, initialDropId: 'card_nft_binder_devnet' }));
    await view.findByText('Order 7');
    const selector = view.getByRole('combobox', { name: 'Drop' }) as HTMLSelectElement;
    assert.equal(selector.value, '');
    assert.deepEqual(
      Array.from(selector.options).map((option) => option.value).filter(Boolean).sort(),
      listFrontendDrops().filter((drop) => drop.solanaCluster === 'mainnet-beta').map((drop) => drop.dropId)
        .concat(DMX_MAINNET_STRIPE_DROP_ID).sort(),
    );
    assertOrdinaryRequests(requests, wallet);
  });
}

test('a 111K direct selection resets to All drops for another operator without requesting 111K', async () => {
  await installSession(ADDRESS_OPERATOR);
  const requests = interceptRequests();
  const view = render(createElement(AppHarness, { wallet: ADDRESS_OPERATOR, initialDropId: ETHEREUM_DROP }));
  await view.findByText('Order 7');
  assert.equal((view.getByRole('combobox', { name: 'Drop' }) as HTMLSelectElement).value, '');
  assert.equal(view.queryByRole('option', { name: '111K · Ethereum testnet' }), null);
  assertOrdinaryRequests(requests, ADDRESS_OPERATOR);
});

test('switching from the admin to another operator ignores pending Ethereum orders and manual review', async () => {
  await installSession(ADMIN);
  const pendingOrders = deferred<Response>();
  const pendingReview = deferred<Response>();
  const requests = interceptRequests({
    pendingEthereumOrders: pendingOrders.promise,
    pendingEthereumReview: pendingReview.promise,
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: ETHEREUM_DROP }));
  await waitFor(() => {
    assert.equal(requests.filter(({ path, dropId }) => path === ORDERS_PATH && dropId === ETHEREUM_DROP).length, 1);
    assert.equal(requests.filter(({ path, dropIds }) => path === MANUAL_REVIEW_COUNT_PATH && dropIds?.includes(ETHEREUM_DROP)).length, 1);
  });
  requests.length = 0;

  await act(async () => {
    view.rerender(createElement(AppHarness, { wallet: ADDRESS_OPERATOR }));
    await installSession(ADDRESS_OPERATOR);
  });
  await view.findByText('Order 7');
  assert.equal((view.getByRole('combobox', { name: 'Drop' }) as HTMLSelectElement).value, '');
  assert.equal(view.queryByRole('option', { name: '111K · Ethereum testnet' }), null);
  await act(async () => {
    pendingOrders.resolve(Response.json({ orders: [order(ETHEREUM_DROP)], nextCursor: null }));
    pendingReview.resolve(Response.json({ dropIds: [ETHEREUM_DROP], count: 1 }));
  });
  assert.equal(view.queryByText('111K · Ethereum test order'), null);
  assert.equal(view.queryByRole('button', { name: /Needs manual review/ }), null);
  await assertOrdinaryExports(view);
  assertOrdinaryRequests(requests, ADDRESS_OPERATOR);
});

test('All matching reads fresh pages, refuses a partial download and restarts from the beginning', async t => {
  await installSession(ADMIN);
  const blobs: Blob[] = [];
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    blobs.push(blob);
    return 'blob:download';
  });
  t.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', () => undefined);
  const cursor = { id: '7', processedAt: null };
  const pages: unknown[] = [];
  const lastPage = deferred<Response>();
  interceptRequests({
    ordersPage({ cursor: previous, limit, visibility }) {
      assert.equal(visibility, 'all');
      if (limit !== FULFILLMENT_ORDER_LIMIT) return Response.json({ orders: [order()], nextCursor: null });
      pages.push(previous);
      if (!previous) return Response.json({ orders: [order()], nextCursor: cursor });
      if (pages.length === 2) return Response.json({ orders: [] });
      return lastPage.promise;
    },
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: 'card_nft_2' }));
  await view.findByText('Order 7');
  const opener = view.getByRole('button', { name: 'Fulfillment export menu' });
  const start = () => {
    fireEvent.click(opener);
    assert.ok(view.getByRole('menuitemradio', { name: 'All matching', checked: true }));
    assert.ok(view.getByRole('menuitemradio', { name: 'Loaded (1)', checked: false }));
    assert.equal(view.getByRole('menuitem', { name: 'Download Secret Codes ZIP' }).hasAttribute('disabled'), false);
    fireEvent.click(view.getByRole('menuitem', { name: 'Download Addresses [SENSITIVE]' }));
  };
  start();
  await view.findByRole('alert');
  assert.equal(document.activeElement, opener);
  assert.deepEqual(pages, [undefined, cursor]);
  assert.equal(blobs.length, 0);
  start();
  await view.findByText('1 found');
  assert.ok(view.getByRole('button', { name: 'Cancel export' }));
  assert.equal(blobs.length, 0);
  lastPage.resolve(Response.json({ orders: [{ ...order(), deliveryId: 6 }], nextCursor: null }));
  await view.findByText('Exported 2 matching orders.');
  assert.equal(document.activeElement, opener);
  assert.deepEqual(pages, [undefined, cursor, undefined, cursor]);
  assert.equal(blobs.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(await blobs[0].text())), ['card_nft_2:7', 'card_nft_2:6']);
  assert.equal(view.queryByText('Order 6'), null);
});

test('cancelling a throttled 111K code PNG restores focus and unlocks other exports', async () => {
  await installSession(ADMIN);
  let previews = 0;
  interceptRequests({
    ethereumPreview: () => ++previews === 1 ? undefined : new Response(null, { status: 429 }),
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: ETHEREUM_DROP }));
  await view.findByRole('img', { name: /crate receipt/ });
  const png = view.getByRole('button', { name: 'Download code PNG' });
  png.focus();
  fireEvent.click(png);
  await waitFor(() => assert.equal(previews, 2));
  const dialog = view.getByRole('dialog', { name: 'Export progress' });
  assert.ok(dialog.contains(view.getByText('Preparing secret code PNG…')));
  const cancel = view.getByRole('button', { name: 'Cancel export' });
  assert.equal(document.activeElement, cancel);
  await act(async () => { fireEvent.click(cancel, { detail: 1 }); });
  assert.equal(view.queryByRole('dialog', { name: 'Export progress' }), null);
  assert.equal(document.activeElement, png);
  fireEvent.click(view.getByRole('button', { name: 'Fulfillment export menu' }));
  assert.equal(view.getByRole('menuitem', { name: 'Download Orders' }).hasAttribute('disabled'), false);
});

test('the progress dialog keeps focus, Escape cancels pending reads and returns focus to the export button', async t => {
  await installSession(ADMIN);
  const download = t.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', () => undefined);
  const signals: AbortSignal[] = [];
  interceptRequests({
    ordersPage({ limit }, signal) {
      if (limit !== FULFILLMENT_ORDER_LIMIT) return Response.json({ orders: [order()], nextCursor: null });
      assert.ok(signal);
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const view = render(createElement(AppHarness, { wallet: ADMIN, initialDropId: 'card_nft_2' }));
  await view.findByText('Order 7');
  const opener = view.getByRole('button', { name: 'Fulfillment export menu' });
  fireEvent.click(opener);
  fireEvent.click(view.getByRole('menuitem', { name: 'Download Orders' }));
  const cancel = await view.findByRole('button', { name: 'Cancel export' });
  await waitFor(() => assert.equal(signals.length, 1));
  assert.equal(document.activeElement, cancel);
  const dialog = view.getByRole('dialog', { name: 'Export progress' });
  fireEvent.click(dialog.parentElement!, { detail: 2 });
  assert.equal(signals[0].aborted, false);
  fireEvent.click(cancel, { detail: 2 });
  assert.equal(signals[0].aborted, false);
  assert.equal(fireEvent.keyDown(cancel, { key: 'Enter', repeat: true }), false);
  assert.equal(fireEvent.keyDown(cancel, { key: 'Enter' }), true);
  assert.equal(document.activeElement, cancel);
  for (const shiftKey of [true, false]) {
    assert.equal(fireEvent.keyDown(cancel, { key: 'Tab', shiftKey }), false);
    assert.equal(document.activeElement, cancel);
  }
  act(() => view.getByRole('link', { name: 'Go to mons.shop home' }).focus());
  assert.equal(document.activeElement, cancel);
  await act(async () => { fireEvent.keyDown(cancel, { key: 'Escape' }); });
  assert.equal(view.queryByRole('dialog', { name: 'Export progress' }), null);
  assert.equal(signals[0].aborted, true);
  assert.equal(document.activeElement, opener);
  assert.equal(download.mock.callCount(), 0);
  assert.equal(view.queryByRole('alert'), null);
});
