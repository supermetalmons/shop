import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, mock, type TestContext } from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { Connection, PublicKey } from '@solana/web3.js';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { ConnectionContext, WalletContext, type WalletContextState } from '@solana/wallet-adapter-react';
import { WalletModalContext } from '@solana/wallet-adapter-react-ui';
import { useAppRoute } from '../../../src/hooks/useAppRoute.ts';
import type { useSolanaAuth } from '../../../src/hooks/useSolanaAuth.ts';
import { resolveAppRoute, type ResolvedAppRoute } from '../../../src/routes.ts';
import { resolveTarotConfig, tarotReceiptTokenId } from '../../../shared/ethereum/tarot.ts';
import { dmxSalePaths, DMX_MAINNET_COLLECTION, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../../shared/ethereum/dmxStripe.ts';
import { DEFAULT_SHIPMENT_PAGE_LIMIT, type ShipmentHistoryPage, type ShipmentPageRequest } from '../../../shared/shipmentHistory.ts';
import { dmxSaleConfigKey } from '../../../src/ethereum/dmxSale.ts';
import { tarotApi, TarotApiError } from '../../../src/ethereum/tarotApi.ts';
import { FULFILLMENT_ADMIN_WALLET_ADDRESSES } from '../../../shared/fulfillmentAccess.ts';
import { anonymousSessionTestHooks } from '../../../src/lib/anonymousSession.ts';
import { dmxGuestSessionTestHooks } from '../../../src/lib/dmxGuestSession.ts';
import { completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted } from '../../../src/lib/stripeCheckoutMarkers.ts';
import { consumeStripeCheckoutReturnFromUrl } from '../../../src/lib/stripeCheckoutReturn.ts';
import { mintAvailabilityText, setupFrontendDom } from '../../helpers/frontendDom.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';

const { dom, captureNavigation } = setupFrontendDom();
function blockLocalStorage(): never { throw new DOMException('Storage unavailable', 'SecurityError'); }
const startupStorage = mock.getter(window, 'localStorage', blockLocalStorage);
Object.defineProperty(globalThis, 'Event', { configurable: true, value: dom.window.Event });
const { act, cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react');
const { BackgroundBlurProvider } = await import('../../../src/components/BackgroundBlurLayer.tsx');
const accountError = 'Unable to refresh profile';
const auth: ReturnType<typeof useSolanaAuth> = {
  profile: null, shipments: [], shipmentsNextCursor: null, shipmentsRevision: 0,
  sessionWallet: null, authenticated: false, loading: false, profileReady: false, shipmentsReady: false,
  profileError: null, shipmentsError: null, deliveryRecoveryNextCheckAt: null, sessionResolution: 'settled',
  intentCancellationSignal: new AbortController().signal, authSubject: null, error: accountError,
  signIn: async () => ({ wallet: '' }), signOut: async () => {}, reconcileProfile: async () => null,
  refreshProfileState: async () => false, awaitWalletSessionRestoration: async () => 'sign-in-required',
  beginDeliveryRecoveryScheduleUpdate: () => () => false, hasAuthenticatedWalletSession: () => false,
};
let activeAuth = auth;
const bridgeKey = '__nfcAppIsolationTest';
Object.defineProperty(globalThis, bridgeKey, { configurable: true, value: { useSolanaAuth: () => activeAuth } });
const imports = registerHooks({
  load(url, context, nextLoad) {
    const source = url.endsWith('/hooks/useSolanaAuth.ts')
      ? `export const useSolanaAuth = globalThis.${bridgeKey}.useSolanaAuth;`
      : url.endsWith('/lib/discounts.ts')
        ? 'export async function isDiscountListed() { return false; } export async function getDiscountProof() { return null; }'
        : url.endsWith('/lib/SoundPlayer.ts')
          ? 'export const soundPlayer = { isInitialized: false, initializeOnUserInteraction: async () => {}, playSound: async () => {}, preloadSound: async () => {} };'
        : url.endsWith('.css') ? '' : undefined;
    return source === undefined ? nextLoad(url, context) : { format: 'module', source, shortCircuit: true };
  },
});
const { default: App } = await import('../../../src/App.tsx');
const { default: ShopLayout } = await import('../../../src/shop/ui/ShopLayout.tsx');
startupStorage.mock.restore();
imports.deregister();

const config = resolveTarotConfig({ contractAddress: '0x2222222222222222222222222222222222222222', enabled: true, deploymentBlock: 1, testnet: true });
const tarotRoute = resolveAppRoute({ pathname: '/nfc', search: '?code=00000000-0000-4000-8000-000000000001&tokenId=1&testnet=true' });
const wallet: WalletContextState = {
  publicKey: null, autoConnect: false, wallets: [], wallet: null, connecting: false, connected: false, disconnecting: false,
  select: () => {}, connect: async () => {}, disconnect: async () => {}, sendTransaction: async () => '',
  signTransaction: undefined, signAllTransactions: undefined, signMessage: undefined, signIn: undefined,
};

afterEach(() => {
  cleanup();
  mock.restoreAll();
  activeAuth = auth;
  anonymousSessionTestHooks.resetValidation();
  dmxGuestSessionTestHooks.resetValidation();
  window.sessionStorage.clear();
  window.localStorage.clear();
});
after(() => { Reflect.deleteProperty(globalThis, bridgeKey); dom.window.close(); });

function fixture(t: TestContext, setVisible: (visible: boolean) => void = () => {},
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }), walletState = wallet) {
  t.after(() => queryClient.clear());
  const connection = new Connection('http://127.0.0.1:9999');
  function ShopRoute(props: ComponentProps<typeof App>) {
    return createElement(App, { ...props, suspended: props.route.kind === 'wip' });
  }
  return (route: ResolvedAppRoute, loaded = true) => createElement(QueryClientProvider, { client: queryClient },
    createElement(ConnectionContext.Provider, { value: { connection } },
      createElement(WalletContext.Provider, { value: walletState },
        createElement(WalletModalContext.Provider, { value: { visible: false, setVisible } },
          createElement(BackgroundBlurProvider, null, createElement(ShopLayout, { route, ShopRoute: loaded ? ShopRoute : undefined }))))));
}

test('the catalog remains interactive and focused while the shop loads', async t => {
  const page = fixture(t);
  const home = resolveAppRoute({ pathname: '/' });
  const view = render(page(home, false));
  const tile = view.getByRole('link', { name: 'Mi Note Cards' });
  const panel = view.container.querySelector('.drops-panel');
  assert.ok(panel);
  assert.equal(view.queryByRole('button', { name: 'Wallet' }), null);
  const header = view.getByRole('banner');
  tile.focus();
  await act(async () => view.rerender(page(home)));
  assert.equal(document.activeElement, tile);
  assert.equal(view.getByRole('link', { name: 'Mi Note Cards' }), tile);
  assert.deepEqual([...view.container.querySelectorAll('.drops-panel')], [panel]);
  assert.equal(view.getByRole('banner'), header);
  assert.ok(view.getByRole('link', { name: 'mons.shop on X' }));
  assert.ok(view.getByRole('button', { name: 'Wallet' }));
  assert.equal(view.container.querySelectorAll('.inventory-section').length, 1);
});

test('keyboard activation of the home link retains focus when the catalog replaces a product', async t => {
  window.history.replaceState(null, '', '/tbd');
  const page = fixture(t);
  function RoutedApp() { return page(useAppRoute()); }
  const view = render(createElement(RoutedApp));
  const home = view.getByRole('link', { name: 'Go to mons.shop home' });
  home.focus();
  await act(async () => fireEvent.click(home, { detail: 0 }));
  assert.equal(window.location.pathname, '/');
  assert.ok(view.getByRole('link', { name: 'Mi Note Cards' }));
  assert.ok(document.activeElement === home);
  assert.ok(view.getByRole('link', { name: 'Go to mons.shop home' }) === home);
});

function stripeReturnFixture(t: TestContext) {
  const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
  const sessionId = 'cs_test_home_return';
  const session = { subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
  activeAuth = { ...auth, error: null, authSubject: subject };
  window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify(session));
  rememberStripeCheckoutStarted({ sessionId, authSubject: subject, dropId: 'card_nft_2' });
  const writes = t.mock.method(dom.window.Storage.prototype, 'setItem');
  mock.method(globalThis, 'fetch', async (input: unknown) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === '/api/auth/anonymous/session') return Response.json(session);
    if (path === '/api/profile/shipment-presence') return Response.json({ stripeSessionIds: [sessionId], deliveries: [] });
    if (path === '/api/profile/anonymous-stripe-delivery-history') return Response.json({ orders: [], nextCursor: null });
    assert.fail(`Unexpected request: ${path}`);
  });
  const page = fixture(t);
  function RoutedApp({ loaded }: { loaded: boolean }) { return page(useAppRoute(), loaded); }
  return { writes, sessionId, RoutedApp };
}

async function traverseHistory(direction: 'back' | 'forward') {
  await act(async () => {
    const popped = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
    window.history[direction]();
    await popped;
  });
}

test('Back closes a claim link and Forward reopens it with the original code', async t => {
  window.history.replaceState(null, '', '/');
  window.history.pushState(null, '', '/claim?code=123456');
  const page = fixture(t);
  function RoutedApp() { return page(useAppRoute()); }
  const view = render(createElement(RoutedApp));
  const code = await view.findByDisplayValue('123456');
  fireEvent.change(code, { target: { value: 'edited' } });
  await traverseHistory('back');
  assert.equal(view.queryByRole('dialog', { name: 'Secret Code' }), null);
  assert.ok(view.getByRole('link', { name: 'Mi Note Cards' }));
  await traverseHistory('forward');
  assert.ok(within(view.getByRole('dialog', { name: 'Secret Code' })).getByDisplayValue('123456'));
  await act(async () => fireEvent.keyDown(document, { key: 'Escape' }));
  assert.equal(window.location.href, 'https://mons.shop/');
  assert.equal(view.queryByRole('dialog', { name: 'Secret Code' }), null);
});

test('a WIP preview suspends a manually opened claim and preserves its draft on return', async t => {
  const page = fixture(t);
  const home = resolveAppRoute({ pathname: '/' });
  const view = render(page(home));
  fireEvent.click(view.getByRole('button', { name: 'Enter code' }));
  const dialog = view.getByRole('dialog', { name: 'Secret Code' });
  fireEvent.change(await within(dialog).findByPlaceholderText('Code'), { target: { value: 'draft' } });
  await act(async () => view.rerender(page(resolveAppRoute({ pathname: '/mi_note_cards/wip' }))));
  assert.ok(dialog.hasAttribute('inert'));
  fireEvent.keyDown(document, { key: 'Escape' });
  await act(async () => view.rerender(page(home)));
  assert.equal(view.getByRole('dialog', { name: 'Secret Code' }), dialog);
  assert.ok(!dialog.hasAttribute('inert'));
  assert.ok(within(dialog).getByDisplayValue('draft'));
});

test('a Stripe return to home stays reloadable and completes once before the first tile click', async t => {
  const { writes, sessionId, RoutedApp } = stripeReturnFixture(t);
  window.history.replaceState({ retained: true }, '', `/?keep=1&stripe_checkout=success&session_id=${sessionId}#inventory`);
  const view = render(createElement(RoutedApp, { loaded: false }), { reactStrictMode: true });
  assert.equal(new URLSearchParams(window.location.search).get('session_id'), sessionId);
  assert.equal(view.queryByRole('link', { name: 'Drifella Shirt' }), null);
  await act(async () => { window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: false })); });
  assert.ok(view.getByRole('status').textContent?.includes('Loading'));
  assert.equal(window.location.pathname, '/');
  assert.equal(new URLSearchParams(window.location.search).get('session_id'), sessionId);
  await act(async () => view.rerender(createElement(RoutedApp, { loaded: true })));
  assert.equal(window.location.href, 'https://mons.shop/?keep=1#inventory');
  assert.equal(loadStripeCheckoutMarkers()[0]?.status, 'completed');
  await view.findByText('Stripe checkout completed.');
  await act(async () => fireEvent.click(view.getByRole('link', { name: 'Drifella Shirt' })));
  assert.equal(window.location.pathname, '/drifella_shirt');
  assert.equal(window.location.search, '');
  await traverseHistory('back');
  assert.equal(window.location.href, 'https://mons.shop/?keep=1#inventory');
  assert.deepEqual(window.history.state, { retained: true });
  assert.equal(writes.mock.calls.filter(call => call.arguments[1].includes(sessionId)).length, 1);
});

test('a Stripe confirmation waits for both the transfer dialog and the receipt viewer to close', async t => {
  const publicKey = new PublicKey(new Uint8Array(32).fill(1));
  const page = fixture(t, undefined, undefined, {
    ...wallet, connected: true, publicKey, signTransaction: async transaction => transaction,
    wallet: { adapter: { publicKey, supportedTransactionVersions: new Set([0]) } } as unknown as WalletContextState['wallet'],
  });
  const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
  const refreshProfileState = t.mock.fn(async () => true);
  activeAuth = { ...auth, authenticated: true, sessionWallet: publicKey.toBase58(), authSubject: subject, error: null, refreshProfileState };
  const presence = Promise.withResolvers<void>();
  const sessionId = 'cs_test_receipt_transfer';
  const receipt = {
    id: new PublicKey(new Uint8Array(32).fill(2)).toBase58(), kind: 'certificate', dropId: 'card_nft_2', name: 'Card #1', dudeId: 1,
  };
  mock.method(globalThis, 'fetch', async (input: unknown) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === '/inventory') return Response.json({ ok: true, items: [receipt] });
    if (path === '/pending-open-boxes') return Response.json({ ok: true, items: [] });
    if (path === '/api/preorders/status') return Response.json({ order: null, recoveries: [], nextRecoveryCursor: null });
    if (path === '/api/auth/anonymous/session') return Response.json({ subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 });
    if (path === '/api/profile/shipment-presence') {
      await presence.promise;
      return Response.json({ stripeSessionIds: [sessionId], deliveries: [] });
    }
    assert.fail(`Unexpected request: ${path}`);
  });
  window.history.replaceState(null, '', `/?stripe_checkout=success&session_id=${sessionId}`);
  const view = render(page(resolveAppRoute({ pathname: '/' })));
  fireEvent.click(await view.findByRole('button', { name: 'View Card #1' }));
  fireEvent.click(view.getByRole('button', { name: 'Transfer' }));
  const transfer = view.getByRole('dialog', { name: 'Transfer receipt: Card #1' });
  await act(async () => presence.resolve());
  await waitFor(() => assert.equal(refreshProfileState.mock.callCount(), 1));
  assert.ok(!document.querySelector('.success-hud'));
  assert.ok(!view.queryByText('Stripe checkout completed.'));
  fireEvent.click(within(transfer).getByRole('button', { name: 'Cancel' }));
  const viewer = view.getByRole('dialog', { name: 'Card #1 viewer' });
  assert.ok(!document.querySelector('.success-hud'));
  assert.ok(!view.queryByText('Stripe checkout completed.'));
  fireEvent.keyDown(document, { key: 'Escape' });
  await view.findByText('Stripe checkout completed.');
  assert.equal(viewer.isConnected, false);
  assert.equal(document.querySelectorAll('.success-hud').length, 1);
});

for (const path of ['/', '/drifella_shirt']) {
  test(`Forward restores a Stripe return at ${path} after the shop loaded on a different history entry`, async t => {
    const { writes, sessionId, RoutedApp } = stripeReturnFixture(t);
    window.history.replaceState(null, '', '/?previous=1');
    window.history.pushState({ retained: true }, '', `${path}?keep=1&stripe_checkout=success&session_id=${sessionId}#inventory`);
    const view = render(createElement(RoutedApp, { loaded: false }), { reactStrictMode: true });
    await traverseHistory('back');
    await act(async () => view.rerender(createElement(RoutedApp, { loaded: true })));
    const home = view.getByRole('link', { name: 'Go to mons.shop home' });
    assert.ok(view.getByRole('button', { name: 'Wallet' }));
    assert.equal(loadStripeCheckoutMarkers()[0]?.status, 'started');
    assert.equal(view.queryByText('Stripe checkout completed.'), null);
    await traverseHistory('forward');
    assert.equal(window.location.href, `https://mons.shop${path}?keep=1#inventory`);
    assert.deepEqual(window.history.state, { retained: true });
    assert.equal(view.getByRole('link', { name: 'Go to mons.shop home' }), home);
    assert.equal(loadStripeCheckoutMarkers()[0]?.status, 'completed');
    await view.findByText('Stripe checkout completed.');
    await traverseHistory('back');
    await traverseHistory('forward');
    assert.equal(writes.mock.calls.filter(call => call.arguments[1].includes(sessionId)).length, 1);
  });
}

for (const back of [false, true]) {
  test(`a cancellation on home waits for checkout recovery ${back ? 'unless Back changes the entry' : 'before enabling links'}`, async t => {
    const url = '/?stripe_checkout=cancel&keep=yes';
    window.history.replaceState(null, '', '/?keep=yes');
    window.history.pushState(null, '', url);
    const page = fixture(t);
    function RoutedApp({ loaded }: { loaded: boolean }) { return page(useAppRoute(), loaded); }
    const view = render(createElement(RoutedApp, { loaded: false }));
    assert.equal(view.queryByRole('link', { name: 'Go to mons.shop home' }), null);
    assert.equal(view.queryByRole('link', { name: 'Divination Machina X' }), null);
    assert.match(view.getByRole('status').textContent ?? '', /loading/i);
    assert.equal(window.location.pathname + window.location.search, url);
    if (back) {
      window.addEventListener('popstate', () => flushSync(() => {}), { once: true });
      await traverseHistory('back');
      assert.ok(view.getByRole('link', { name: 'Divination Machina X' }));
    }
    await act(async () => view.rerender(createElement(RoutedApp, { loaded: true })));
    assert.equal(window.location.href, 'https://mons.shop/?keep=yes');
    assert.ok(view.getByRole('link', { name: 'Divination Machina X' }));
    assert.equal(view.queryByText('Stripe checkout completed.'), null);
  });
}

test('a direct DMX return keeps the home link unavailable until its own checkout handler consumes the URL', async () => {
  const path = '/divination_machina_x?stripe_checkout=success&session_id=cs_live_pending';
  window.history.replaceState(null, '', path);
  const route = resolveAppRoute(window.location);
  const view = render(createElement(ShopLayout, { route }));
  assert.equal(view.queryByRole('link', { name: 'Go to mons.shop home' }), null);
  assert.match(view.getByRole('status').textContent ?? '', /loading/i);
  view.rerender(createElement(ShopLayout, { route, ShopRoute: () => null }));
  assert.equal(view.queryByRole('link', { name: 'Go to mons.shop home' }), null);
  assert.equal(window.location.pathname + window.location.search, path);
  await act(async () => {
    assert.deepEqual(consumeStripeCheckoutReturnFromUrl(), { status: 'success', sessionId: 'cs_live_pending' });
  });
  assert.ok(view.getByRole('link', { name: 'Go to mons.shop home' }));
});

test('a scanned card reaches Claim when the browser denies local storage', async t => {
  mock.getter(window, 'localStorage', blockLocalStorage);
  const status = mock.method(tarotApi, 'status', async (request: Parameters<typeof tarotApi.status>[0]) => ({
    config, tokenId: request.tokenId, receiptTokenId: tarotReceiptTokenId(request.tokenId), claimed: false,
    observedBlock: 10, observedTimestamp: 1, blockHash: `0x${'b'.repeat(64)}`,
  }));
  const page = fixture(t);
  function RoutedApp() { return page(useAppRoute()); }
  const code = crypto.randomUUID();
  window.history.replaceState(null, '', `/nfc?code=${code}&tokenId=1&testnet=true`);
  const view = render(createElement(RoutedApp));
  await view.findByRole('button', { name: 'Claim' }, { timeout: 3000 });
  assert.equal(window.location.search, '?tokenId=1&testnet=true');
  assert.deepEqual(status.mock.calls[0].arguments[0], { code, tokenId: 1, testnet: true });
});

test('Tarot renders the standard header and artwork before validation and preserves both afterward', async t => {
  const validation = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.status>>>();
  const service = mock.method(tarotApi, 'status', () => validation.promise);
  const setVisible = mock.fn();
  const page = fixture(t, setVisible);
  window.history.replaceState(null, '', '/nfc');
  const view = render(page(tarotRoute));
  const banner = view.getByRole('banner');
  const header = within(banner);
  const home = header.getByRole('link', { name: 'Go to mons.shop home' });
  assert.equal(header.getByRole('heading', { name: 'mons.shop' }).textContent, 'mons.shop');
  assert.ok(home.querySelector('img.brand-icon'));
  assert.ok(header.getByRole('link', { name: 'mons.shop on X' }));
  assert.equal(view.container.querySelector('.top__wallet-button'), null);
  assert.equal(view.container.querySelector('.top__actions'), null);
  const artwork = within(await view.findByRole('main', { name: 'Tarot card' })).getByRole('img', { name: 'Mutating Card' });
  assert.equal(artwork.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/1.webp');
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
  assert.equal(setVisible.mock.callCount(), 0);
  await waitFor(() => assert.equal(service.mock.callCount(), 1));
  await act(async () => validation.resolve({ config, tokenId: 1, receiptTokenId: 778, claimed: true,
    observedBlock: 10, observedTimestamp: 1, blockHash: `0x${'b'.repeat(64)}` }));
  await waitFor(() => assert.ok(view.queryByRole('main', { name: 'Tarot card' })));
  assert.equal(view.getByRole('banner'), banner);
  const main = view.getByRole('main', { name: 'Tarot card' });
  assert.equal(within(main).getAllByRole('img').length, 1);
  assert.equal(within(main).getByRole('img', { name: 'Mutating Card' }), artwork);
  assert.equal(within(main).queryByRole('button'), null);
  assert.equal(view.queryByText(accountError), null);
  assert.equal(within(main).queryByRole('heading'), null);
  assert.equal(view.container.querySelector('.top__wallet-button'), null);
  await act(async () => fireEvent.click(home));
  assert.equal(window.location.pathname, '/');
  await act(async () => view.rerender(page(resolveAppRoute({ pathname: '/' }))));
  assert.ok(view.getByRole('button', { name: 'Wallet' }));
  assert.equal(view.getByText(accountError).className, 'error');
});

test('NFC validation failures remain silent alongside public artwork and the standard header', async t => {
  mock.method(tarotApi, 'status', async () => { throw new TarotApiError('This Tarot claim link is invalid.', 401); });
  const view = render(fixture(t)(tarotRoute));
  const image = within(await view.findByRole('main', { name: 'Tarot card' })).getByRole('img');
  await act(async () => undefined);
  assert.equal(within(view.getByRole('main', { name: 'Tarot card' })).getByRole('img'), image);
  assert.equal(view.queryByRole('alert'), null);
  assert.ok(view.getByRole('banner'));
  assert.equal(view.queryByText(accountError), null);
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
});

test('eligible NFC claim appears without the Solana header wallet', async t => {
  const validation = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.status>>>();
  const service = mock.method(tarotApi, 'status', () => validation.promise);
  const view = render(fixture(t)(tarotRoute));
  const header = view.getByRole('banner');
  assert.equal(view.container.querySelector('.top__wallet-button'), null);
  await act(async () => validation.resolve({ config, tokenId: 1, receiptTokenId: 778, claimed: false,
    observedBlock: 10, observedTimestamp: 1, blockHash: `0x${'b'.repeat(64)}` }));
  await view.findByRole('button', { name: 'Claim' }, { timeout: 3000 });
  assert.equal(view.getByRole('banner'), header);
  assert.equal(view.container.querySelector('.top__wallet-button'), null);
  assert.equal(service.mock.callCount(), 1);
});

test('NFC hides the staff menu and closes it when entering from another page', async t => {
  activeAuth = { ...auth, authenticated: true, sessionWallet: FULFILLMENT_ADMIN_WALLET_ADDRESSES[0], error: null };
  mock.method(globalThis, 'fetch', async (input: unknown) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === '/api/auth/anonymous/session') return Response.json({
      subject: 'anon:123e4567-e89b-42d3-a456-426614174000',
      refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000,
    });
    if (path === '/api/preorders/status') return Response.json({ order: null, recoveries: [], nextRecoveryCursor: null });
    assert.fail(`Unexpected request: ${path}`);
  });
  const page = fixture(t);
  const view = render(page(resolveAppRoute({ pathname: '/' })));
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'App menu' })));
  assert.ok(view.getByRole('menu', { name: 'App menu' }));

  await act(async () => view.rerender(page(resolveAppRoute({ pathname: '/nfc', search: '?tokenId=777' }))));
  assert.equal(view.container.querySelector('.top__actions'), null);
  assert.equal(view.container.querySelector('.top__wallet-button'), null);
  assert.ok(view.getByRole('link', { name: 'mons.shop on X' }));

  await act(async () => view.rerender(page(resolveAppRoute({ pathname: '/' }))));
  assert.equal(view.getByRole('button', { name: 'App menu' }).getAttribute('aria-expanded'), 'false');
  assert.equal(view.queryByRole('menu', { name: 'App menu' }), null);
});

test('public artwork navigation keeps the standard header and requires no Tarot backend request', async t => {
  const service = mock.method(tarotApi, 'status');
  const page = fixture(t);
  const route = resolveAppRoute({ pathname: '/nfc', search: '?tokenId=777' });
  const view = render(page(route));
  const artwork = within(await view.findByRole('main', { name: 'Tarot card' })).getByRole('img');
  assert.equal(artwork.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/777.webp');
  await act(async () => view.rerender(page(resolveAppRoute({ pathname: '/nfc', search: '?tokenId=777&code=wrong&testnet=true' }))));
  assert.ok(view.getByRole('banner'));
  assert.equal(within(view.getByRole('main', { name: 'Tarot card' })).getByRole('img').getAttribute('src'), artwork.getAttribute('src'));
  assert.equal(service.mock.callCount(), 0);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
});

const mainnetDmxRoute = resolveAppRoute({pathname: '/divination_machina_x'});
const sepoliaDmxRoute = resolveAppRoute({pathname: '/divination_machina_x_testnet'});
const mainnetSale: DmxSaleConfig = {chainId: 1, storefrontVisible: true, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: '0x' + '2'.repeat(40),
  priceWei: '1000000000000000', remaining: 499, maxQuantity: 15, saleOpen: true};
const sepoliaSale: DmxSaleConfig = {...mainnetSale, chainId: 11155111, collectionAddress: '0x' + '3'.repeat(40)};
const buyer = '0x' + 'a'.repeat(40);

function installBuyerWallet(t: TestContext) {
  const requests: string[] = [];
  Object.defineProperty(window, 'ethereum', {configurable: true, value: {request: async ({method}: {method: string}) => {
    requests.push(method);
    if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [buyer];
    if (method === 'eth_chainId') return '0x1';
    throw new Error('Unexpected wallet request ' + method);
  }}});
  t.after(() => {Reflect.deleteProperty(window, 'ethereum');});
  return requests;
}

function saleFixture(t: TestContext) {
  const client = new QueryClient({defaultOptions: {queries: {retryDelay: 0, gcTime: Infinity}}});
  const state = {mainnet: async () => Response.json(mainnetSale), subscriptions: [] as unknown[], paths: [] as string[]};
  mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), window.location.origin).pathname;
    state.paths.push(path);
    if (path === dmxSalePaths(1).config) return state.mainnet();
    if (path === '/api/auth/dmx/session' || path === '/api/auth/anonymous/session') return Response.json({subject: 'anon:123e4567-e89b-42d3-a456-426614174000',
      refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
    if (path === '/api/preorders/status') return Response.json({order: null, recoveries: [], nextRecoveryCursor: null});
    if (path === '/api/checkout/dmx/history') return Response.json({orders: [], nextCursor: null});
    if (path === '/api/checkout/session') return Response.json({id: 'cs_live_dmx', url: 'https://checkout.stripe.com/c/pay/cs_live_dmx', livemode: true});
    if (path === '/api/checkout/dmx/orders') return Response.json({orders: []});
    if (path === dmxSalePaths(11155111).config) return Response.json(sepoliaSale);
    if (path === dmxSalePaths(1).inventory) return Response.json({items: [{tokenId: 17}], nextCursor: null, observedBlock: 30,
      observedBlockHash: '0x' + '4'.repeat(64)});
    if (path === '/notifications/subscribe') {
      state.subscriptions.push(JSON.parse(String(init?.body)));
      return Response.json({subscribed: true});
    }
    return Response.json({});
  });
  const refreshMainnet = () => act(async () => {await client.invalidateQueries({queryKey: dmxSaleConfigKey(1)});});
  return {page: fixture(t, undefined, client), refreshMainnet, state, client};
}

test('DMX navigation preserves older shipment pages while mainnet hides testnet orders', async t => {
  installBuyerWallet(t);
  window.localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({type: 'legacy'}));
  const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
  const sessionId = 'cs_test_older_solana';
  activeAuth = {...auth, authSubject: subject, error: null,
    reconcileProfile: async () => assert.fail('An unbound anonymous session must not merge orders')};
  const session = {subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000};
  window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify(session));
  rememberStripeCheckoutStarted({sessionId, authSubject: subject, dropId: 'card_nft_2', createdAt: Date.now() - 600_000});
  completeStripeCheckoutMarker({sessionId, authSubject: subject, completedAt: Date.now() - 600_000});
  const firstPage: ShipmentHistoryPage = {
    orders: Array.from({length: DEFAULT_SHIPMENT_PAGE_LIMIT}, (_, index) => ({dropId: DMX_STRIPE_DROP_ID,
      deliveryId: index + 1, status: 'ready_to_ship', createdAt: 2_100 - index, items: [{kind: 'dude', refId: index + 1}]})),
    nextCursor: {version: 1, owner: `anonymous:${subject}`, sortAtMs: 2_051,
      documentPath: `drops/${DMX_STRIPE_DROP_ID}/deliveryOrders/50`},
  };
  const olderPage: ShipmentHistoryPage = {orders: [{dropId: 'card_nft_2', deliveryId: 51,
    stripeCheckoutSessionId: sessionId, status: 'ready_to_ship', createdAt: 1_000, items: [{kind: 'box', refId: 1}]}],
  nextCursor: null};
  const historyRequests: ShipmentPageRequest[] = [];
  mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === dmxSalePaths(1).config) return Response.json(mainnetSale);
    if (path === dmxSalePaths(11155111).config) return Response.json(sepoliaSale);
    if (path === dmxSalePaths(1).inventory || path === dmxSalePaths(11155111).inventory) {
      return Response.json({items: [], nextCursor: null, observedBlock: 30});
    }
    if (path === '/api/auth/anonymous/session' || path === '/api/auth/dmx/session') return Response.json(session);
    if (path === '/api/checkout/dmx/history') return Response.json({orders: firstPage.orders, nextCursor: null});
    if (path === '/api/profile/shipment-presence') return Response.json({stripeSessionIds: [sessionId], deliveries: []});
    if (path === '/api/profile/anonymous-stripe-delivery-history') {
      const {shipmentsPage} = JSON.parse(String(init?.body)) as {shipmentsPage: ShipmentPageRequest};
      assert.equal(shipmentsPage.limit, DEFAULT_SHIPMENT_PAGE_LIMIT);
      historyRequests.push(shipmentsPage);
      return Response.json(shipmentsPage.cursor ? olderPage : firstPage);
    }
    if (path === '/api/preorders/status') return Response.json({order: null, recoveries: [], nextRecoveryCursor: null});
    assert.fail(`Unexpected request: ${path}`);
  });
  window.history.replaceState(null, '', '/divination_machina_x');
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  const page = fixture(t, undefined, client);
  const view = render(page(mainnetDmxRoute));
  await view.findByText(mintAvailabilityText('499 left'));
  await view.findByRole('button', {name: 'Sign in to view shipments'});
  const loadMore = await view.findByRole('button', {name: 'Load older shipments'});
  assert.equal(view.container.querySelectorAll('.shipments-section').length, 1);
  assert.equal(view.container.querySelectorAll('.delivery-row').length, 0);
  fireEvent.click(loadMore);
  await waitFor(() => assert.equal(view.container.querySelectorAll('.delivery-row').length, 1));
  assert.equal(view.container.querySelectorAll('.shipments-section').length, 1);
  assert.deepEqual(historyRequests.find(request => request.cursor)?.cursor, firstPage.nextCursor);
  assert.ok(view.getByRole('region', {name: 'Shipments'}));
  assert.equal(view.queryByRole('img', {name: 'Card #1'}), null);
  assert.equal(view.queryByRole('button', {name: 'Load older shipments'}), null);
  window.history.replaceState(null, '', '/divination_machina_x_testnet');
  view.rerender(page(sepoliaDmxRoute));
  await view.findByRole('img', {name: 'Card #1'});
  assert.equal(view.container.querySelectorAll('.shipments-section').length, 1);
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 51);
  assert.equal(view.getAllByText('Shipments').length, 1);
  assert.equal(view.queryByText('No shipments yet.'), null);
  assert.equal(view.queryByText('Card #1'), null);
  assert.equal(view.getAllByRole('region', {name: 'Shipments'}).length, 1);
  window.history.replaceState(null, '', '/');
  await act(async () => { view.rerender(page(resolveAppRoute({pathname: '/'}))); });
  const historyKey = ['shipmentHistory', JSON.stringify([subject, null, 'anonymous', subject])];
  assert.equal(client.getQueryData<InfiniteData<ShipmentHistoryPage>>(historyKey)?.pages.length, 2);
  assert.equal(view.container.querySelectorAll('.delivery-row').length, 51);
});

test('the mainnet DMX mint page enables initial controls and disables unavailable configurations', async t => {
  const {page, state, client, refreshMainnet} = saleFixture(t);
  const pending = Promise.withResolvers<Response>();
  state.mainnet = () => pending.promise;
  client.setQueryData(dmxSaleConfigKey(1), mainnetSale);
  client.setQueryData(dmxSaleConfigKey(11155111), sepoliaSale);
  const view = render(page(mainnetDmxRoute));
  const loading = view.getByRole('status', {name: 'Loading availability'});
  assert.equal(loading.querySelectorAll('.mint-panel__digit-placeholder[aria-hidden="true"]').length, 3);
  assert.equal(loading.closest('.mint-panel__availability')?.textContent, ' left');
  assert.equal(view.queryByRole('button', {name: 'Notify Me'}), null);
  assert.equal(view.getByRole('slider').hasAttribute('disabled'), false);
  assert.equal(view.getByRole('button', {name: /Mint.*0\.13 ETH/}).hasAttribute('disabled'), false);
  assert.equal(view.getByRole('button', {name: /Checkout.*\$199\.00/}).hasAttribute('disabled'), false);
  await act(async () => {pending.resolve(Response.json({}, {status: 503}));});
  await waitFor(() => assert.equal(client.getQueryState(dmxSaleConfigKey(1))?.status, 'error'));
  for (const reply of [
    {...mainnetSale, controllerAddress: null, saleOpen: false, remaining: 0, priceWei: '0'},
    {...mainnetSale, saleOpen: false, remaining: 73}, sepoliaSale, {...mainnetSale, collectionAddress: sepoliaSale.collectionAddress},
    {...mainnetSale, saleOpen: false, hasPurchases: false}, {...mainnetSale, saleOpen: false, hasPurchases: 'true'},
    {...mainnetSale, saleOpen: false, priceWei: '0', hasPurchases: true},
    {...mainnetSale, controllerAddress: null},
  ]) {
    state.mainnet = async () => Response.json(reply);
    await refreshMainnet();
    assert.equal(view.queryByRole('button', {name: 'Notify Me'}), null);
    assert.equal(view.queryByText('Soon'), null);
    const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
    assert.ok(mint.disabled || mint.textContent?.includes('Connect wallet'));
  }
});

test('the mainnet storefront switch overrides an open contract, purchase history and Stripe return URLs', async t => {
  const {page, state, refreshMainnet} = saleFixture(t);
  const config = {...mainnetSale, priceWei: '130000000000000000', remaining: 467, hasPurchases: true, stripeCheckout: {enabled: true, unitAmountCents: 19900}};
  window.history.replaceState(null, '', '/divination_machina_x?stripe_checkout=success&session_id=cs_live_pending');
  state.mainnet = async () => Response.json({...config, storefrontVisible: false});
  const view = render(page(mainnetDmxRoute));
  const assertHidden = () => {
    assert.ok(view.getByText('Mint unavailable'));
    assert.equal(view.queryByRole('button', {name: 'Notify Me'}), null);
    assert.ok(view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!.disabled);
    assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  };
  await refreshMainnet();
  await waitFor(assertHidden);
  assert.equal(new URL(window.location.href).searchParams.get('stripe_checkout'), null);
  state.mainnet = async () => Response.json({...config, storefrontVisible: true});
  await refreshMainnet();
  assert.ok(await view.findByText(mintAvailabilityText('467 left')));
  state.mainnet = async () => Response.json({...config, storefrontVisible: undefined});
  await refreshMainnet();
  await waitFor(assertHidden);
  state.mainnet = async () => Response.json({...config, storefrontVisible: false});
  await refreshMainnet();
  await waitFor(assertHidden);
});

test('the mainnet mint page shows initial controls, preserves checkout during refetch and separates route sessions', async t => {
  const {page, state, refreshMainnet} = saleFixture(t);
  const view = render(page(sepoliaDmxRoute));
  assert.ok(await view.findByText(mintAvailabilityText('499 left')));
  const pending = Promise.withResolvers<Response>();
  state.mainnet = () => pending.promise;
  view.rerender(page(mainnetDmxRoute));
  assert.ok(view.getByRole('status', {name: 'Loading availability'}));
  assert.equal(view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!.disabled, false);
  assert.equal(view.queryByText('Soon'), null);
  await act(async () => {pending.resolve(Response.json({...mainnetSale, remaining: 73}));});
  assert.ok(await view.findByText(mintAvailabilityText('073 left')));
  const slider = view.getByRole('slider') as HTMLInputElement;
  fireEvent.change(slider, {target: {value: '3'}});
  const refetch = Promise.withResolvers<Response>();
  state.mainnet = () => refetch.promise;
  const invalidation = refreshMainnet();
  assert.equal(view.getByRole('slider'), slider);
  refetch.resolve(Response.json({}, {status: 503}));
  await invalidation;
  assert.equal(view.getByRole('slider'), slider);
  assert.equal(slider.value, '3');
  state.mainnet = async () => Response.json(sepoliaSale);
  await refreshMainnet();
  assert.ok(await view.findByText('Unavailable'));
  assert.equal(view.queryByText('Soon'), null);
  state.mainnet = async () => Response.json({}, {status: 503});
  await refreshMainnet();
  assert.ok(await view.findByText('Unavailable'));
  assert.equal(view.queryByText('Soon'), null);
  state.mainnet = async () => Response.json(mainnetSale);
  await refreshMainnet();
  assert.ok(await view.findByText(mintAvailabilityText('499 left')));
  state.mainnet = async () => Response.json({...mainnetSale, saleOpen: false});
  await refreshMainnet();
  assert.ok(await view.findByText('Minting is paused'));
  assert.ok(view.getByRole('button', {name: 'Connect wallet'}));
  view.rerender(page(sepoliaDmxRoute));
  assert.equal((await view.findByRole('slider') as HTMLInputElement).value, '1');
  const anotherVisit = Promise.withResolvers<Response>();
  state.mainnet = () => anotherVisit.promise;
  view.rerender(page(mainnetDmxRoute));
  assert.ok(view.container.querySelector('#dmx-sale-mint'));
  assert.equal(view.queryByText('Soon'), null);
  await act(async () => {anotherVisit.resolve(Response.json({...mainnetSale, saleOpen: false}));});
  assert.ok(await view.findByText('Minting is paused'));
  assert.ok(view.getByRole('button', {name: 'Connect wallet'}));
});

test('invalid mainnet configuration clears an active offer and disables mint and checkout', async t => {
  const {page, state, refreshMainnet} = saleFixture(t);
  state.mainnet = async () => Response.json({...mainnetSale, stripeCheckout: {enabled: true, unitAmountCents: 19900}});
  const view = render(page(mainnetDmxRoute));
  assert.ok(await view.findByText(mintAvailabilityText('499 left')));
  assert.equal(view.getByRole('button', {name: /Checkout/}).hasAttribute('disabled'), false);
  state.mainnet = async () => Response.json({error: {code: 'failed-precondition'}}, {status: 409});
  await refreshMainnet();
  assert.ok(await view.findByText('Unavailable'));
  assert.equal(view.queryByText(mintAvailabilityText('499 left')), null);
  assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  assert.ok(view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!.disabled);
  assert.equal(view.queryByText('Soon'), null);
  state.mainnet = async () => Response.json({...mainnetSale, saleOpen: false});
  await refreshMainnet();
  assert.equal(view.queryByText('Soon'), null);
  assert.ok(await view.findByText('Minting is paused'));
});

test('a deployment mismatch cancels a waiting mint and recovery requires another click', async t => {
  installBrowserLocks(t);
  const connection = Promise.withResolvers<string[]>();
  const requests: string[] = [];
  Object.defineProperty(window, 'ethereum', {configurable: true, value: {request: async ({method}: {method: string}) => {
    requests.push(method);
    if (method === 'eth_requestAccounts') return connection.promise;
    if (method === 'eth_accounts') return [];
    if (method === 'eth_chainId') return '0x1';
    throw new Error('Unexpected wallet request ' + method);
  }}});
  t.after(() => {Reflect.deleteProperty(window, 'ethereum');});
  const {page, state, refreshMainnet} = saleFixture(t);
  const view = render(page(mainnetDmxRoute));
  const mint = () => view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
  await view.findByText(mintAvailabilityText('499 left'));
  await waitFor(() => assert.equal(mint().disabled, false));
  fireEvent.click(mint());
  await waitFor(() => assert.ok(requests.includes('eth_requestAccounts')));
  state.mainnet = async () => Response.json({error: {code: 'failed-precondition'}}, {status: 409});
  await refreshMainnet();
  await view.findByText('Unavailable');
  await waitFor(() => assert.doesNotMatch(mint().textContent ?? '', /Minting/));
  await act(async () => {connection.resolve([buyer]);});
  state.mainnet = async () => Response.json(mainnetSale);
  await refreshMainnet();
  await view.findByText(mintAvailabilityText('499 left'));
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.deepEqual(requests, ['eth_requestAccounts']);
});

test('a clean browser can connect for inventory while a mainnet controller with verified prior purchases is paused', async t => {
  const requests = installBuyerWallet(t);
  const {page, state, refreshMainnet} = saleFixture(t);
  state.mainnet = async () => Response.json({...mainnetSale, remaining: 36, saleOpen: false, hasPurchases: true});
  const view = render(page(mainnetDmxRoute));
  assert.ok(await view.findByText('Minting is paused'));
  const connect = await view.findByRole('button', {name: 'Connect wallet'});
  await waitFor(() => assert.equal((connect as HTMLButtonElement).disabled, false));
  fireEvent.click(connect);
  assert.ok(await view.findByRole('img', {name: 'Card #17'}));
  const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
  assert.ok(mint.disabled);
  fireEvent.click(mint);
  assert.ok(requests.includes('eth_requestAccounts'));
  assert.equal(requests.includes('eth_sendTransaction'), false);
  state.mainnet = async () => Response.json({...mainnetSale, controllerAddress: '0x' + '9'.repeat(40), remaining: 36, saleOpen: false});
  await refreshMainnet();
  assert.ok(view.container.querySelector('#dmx-sale-mint'));
  assert.equal(view.queryByText('Soon'), null);
  assert.ok(await view.findByText('Minting is paused'));
});

for (const history of ['purchase', 'wallet-intent'] as const) {
  test(`a paused mainnet sale restores inventory and protects checkout after reload with a scoped ${history}`, async t => {
    installBrowserLocks(t);
    const {page, state, client, refreshMainnet} = saleFixture(t);
    const requests = installBuyerWallet(t);
    const hash = '0x' + '7'.repeat(64);
    const suffix = history === 'purchase' ? hash : history;
    const record = history === 'purchase' ? {hash, quantity: 1, cardIds: [17], settled: true, submittedAt: 1000}
      : {id: 'guarded', quantity: 1, submittedAt: 1000, firstBlock: 30, nonceFloor: '0x1'};
    const key = `ethereum111k:dmx-sale:1:${DMX_MAINNET_COLLECTION}:${mainnetSale.controllerAddress}:${buyer}:purchase:${suffix}`;
    const otherKey = key.replace(mainnetSale.controllerAddress!, '0x' + '9'.repeat(40));
    window.localStorage.setItem(key, JSON.stringify(record));
    if (history === 'purchase') window.localStorage.setItem(otherKey, JSON.stringify({}));
    window.localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({type: 'legacy'}));
    state.mainnet = async () => Response.json({...mainnetSale, controllerAddress: '0x' + '9'.repeat(40), saleOpen: false});
    const view = render(page(mainnetDmxRoute));
    await waitFor(() => assert.equal(client.getQueryState(dmxSaleConfigKey(1))?.status, 'success'));
    assert.ok(view.container.querySelector('#dmx-sale-mint'));
    assert.equal(view.queryByText('Soon'), null);
    state.mainnet = async () => Response.json({...mainnetSale, saleOpen: false});
    await refreshMainnet();
    assert.ok(await view.findByRole('img', {name: 'Card #17'}));
    assert.ok(view.getByText('Minting is paused'));
    if (history === 'wallet-intent') {
      fireEvent.click(view.getByRole('button', {name: /Check previous mint/i}));
      fireEvent.change(await view.findByRole('combobox', {name: 'What happened?'}), {target: {value: 'unsent'}});
      fireEvent.click(view.getByRole('button', {name: 'Review request'}));
      fireEvent.click(await view.findByRole('button', {name: 'Clear unsent request'}));
      await waitFor(() => assert.equal(window.localStorage.getItem(key), null));
    }
    const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
    assert.ok(mint.disabled);
    fireEvent.click(mint);
    assert.equal(requests.includes('eth_sendTransaction'), false);
  });
}


test('closed mainnet V2 keeps purchases unavailable with USD 200 Stripe config and cached testnet activity', async t => {
  const {page, state, client, refreshMainnet} = saleFixture(t);
  state.mainnet = async () => Response.json({...mainnetSale, priceWei: '120000000000000000', saleOpen: false,
    stripeCheckout: {enabled: false, unitAmountCents: 20000}});
  const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
  const saved = {subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000};
  window.localStorage.setItem(dmxGuestSessionTestHooks.storageKey, JSON.stringify(saved));
  const storage = {getItem: (key: string) => window.localStorage.getItem(`dmx:${key}`),
    setItem: (key: string, value: string) => window.localStorage.setItem(`dmx:${key}`, value),
    removeItem: (key: string) => window.localStorage.removeItem(`dmx:${key}`)};
  rememberStripeCheckoutStarted({sessionId: 'cs_test_old_dmx', dropId: DMX_STRIPE_DROP_ID, authSubject: subject,
    createdAt: Date.now(), quantity: 2}, storage);
  client.setQueryData(dmxSaleConfigKey(1), {...mainnetSale, stripeCheckout: {enabled: true, unitAmountCents: 20000}});
  client.setQueryData(['dmx-stripe-orders', 11155111, subject, ['cs_test_old_dmx']],
    [{sessionId: 'cs_test_old_dmx', quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}]);
  const paths = state.paths;
  window.history.replaceState(null, '', `/${DMX_MAINNET_STRIPE_DROP_ID}?stripe_checkout=success&session_id=cs_test_old_dmx`);
  const view = render(page(mainnetDmxRoute));
  assert.equal(view.queryByText('Soon'), null);
  await refreshMainnet();
  assert.equal(view.queryByText('Soon'), null);
  assert.ok(await view.findByText('Minting is paused'));
  assert.equal(Boolean(view.queryByRole('button', {name: /Checkout/})), false);
  const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
  assert.ok(mint.disabled || mint.textContent?.includes('Connect wallet'));
  assert.equal(Boolean(view.queryByRole('region', {name: 'Shipments'})), false);
  assert.equal(Boolean(view.queryByRole('img', {name: 'Card #17'})), false);
  assert.equal(paths.some(path => path === '/api/checkout/session' || path === '/api/checkout/dmx/orders'), false);
  assert.equal(new URL(window.location.href).searchParams.get('stripe_checkout'), null);
});


test('DMX checkout and Solana logout cannot interrupt each other', async t => {
  installBrowserLocks(t);
  mock.method(Connection.prototype, 'getAccountInfo', async () => null);
  const logout = Promise.withResolvers<void>();
  const signOut = mock.fn(() => logout.promise);
  activeAuth = { ...auth, authenticated: true, sessionWallet: '11111111111111111111111111111111', error: null, signOut };
  const redirects: string[] = [];
  captureNavigation(redirects);
  t.after(() => { Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window }); });
  window.history.replaceState(null, '', '/divination_machina_x');
  const { page, state } = saleFixture(t);
  state.mainnet = async () => Response.json({ ...mainnetSale, stripeCheckout: { enabled: true, unitAmountCents: 19900 } });
  function RoutedApp() { return page(useAppRoute()); }
  const view = render(createElement(RoutedApp));
  await view.findByText(mintAvailabilityText('499 left'));
  fireEvent.click(view.getByRole('button', { name: /Checkout/ }));
  await waitFor(() => assert.equal(redirects.length, 1));
  const disconnect = () => {
    fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
    return view.getByRole('button', { name: 'Disconnect Solana' });
  };
  const blocked = disconnect();
  assert.ok(blocked.hasAttribute('disabled'));
  fireEvent.click(blocked);
  assert.equal(signOut.mock.callCount(), 0);
  fireEvent.click(view.getByRole('link', { name: 'Go to mons.shop home' }));
  fireEvent.click(disconnect());
  assert.equal(signOut.mock.callCount(), 1);
  fireEvent.click(view.getByRole('link', { name: 'Divination Machina X' }));
  assert.ok(view.getByRole('button', { name: /Checkout/ }).hasAttribute('disabled'));
  await act(async () => logout.resolve());
  assert.equal(view.getByRole('button', { name: /Checkout/ }).hasAttribute('disabled'), false);
});

test('the header connects an Ethereum-only holder during an open DMX sale without signing into Solana or buying', async t => {
  const requests = installBuyerWallet(t);
  const signIn = mock.fn(async () => ({ wallet: '' }));
  activeAuth = { ...auth, signIn };
  const { page } = saleFixture(t);
  const view = render(page(mainnetDmxRoute));
  assert.ok(await view.findByText(mintAvailabilityText('499 left')));
  fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
  const popup = view.getByRole('dialog', { name: 'Wallet' });
  assert.ok(within(popup).getByRole('button', { name: 'Connect Solana' }));
  assert.deepEqual(requests, []);
  fireEvent.click(within(popup).getByRole('button', { name: 'Connect Ethereum' }));
  assert.ok(await view.findByRole('img', { name: 'Card #17' }));
  assert.equal(signIn.mock.callCount(), 0);
  assert.deepEqual(requests, ['eth_requestAccounts']);
  assert.ok(view.getByRole('button', { name: 'Disconnect Ethereum' }));
  assert.ok(view.getByRole('button', { name: 'Connect Solana' }));
  fireEvent.click(view.getByRole('button', { name: 'Disconnect Ethereum' }));
  assert.equal(window.localStorage.getItem('mons.shop.mi-note.ethereum-wallet'), null);
  assert.ok(view.getByRole('button', { name: 'Connect Ethereum' }));
  assert.equal(signIn.mock.callCount(), 0);
});


test('header connections reuse exactly one Ethereum picker on DMX and ordinary shop routes', async t => {
  const requests: string[] = [];
  const announce = () => {
    for (const name of ['First wallet', 'Second wallet']) {
      window.dispatchEvent(new dom.window.CustomEvent('eip6963:announceProvider', { detail: {
        info: { uuid: name, name, rdns: `test.${name}`, icon: '' },
        provider: { request: async ({ method }: { method: string }) => {
          requests.push(method);
          assert.equal(method, 'eth_requestAccounts');
          return [buyer];
        } },
      } }));
    }
  };
  window.addEventListener('eip6963:requestProvider', announce);
  t.after(() => window.removeEventListener('eip6963:requestProvider', announce));
  const { page } = saleFixture(t);
  const view = render(page(mainnetDmxRoute));
  assert.ok(await view.findByText(mintAvailabilityText('499 left')));
  fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
  fireEvent.click(view.getByRole('button', { name: 'Connect Ethereum' }));
  let picker = await view.findByRole('dialog', { name: 'Connect wallet' });
  assert.equal(view.getAllByRole('dialog').length, 1);
  fireEvent.keyDown(picker, { key: 'Escape' });
  assert.ok(await view.findByRole('dialog', { name: 'Wallet' }));
  assert.deepEqual(requests, []);
  fireEvent.click(view.getByRole('button', { name: 'Connect Ethereum' }));
  picker = await view.findByRole('dialog', { name: 'Connect wallet' });
  fireEvent.click(within(picker).getByRole('button', { name: 'First wallet' }));
  assert.ok(await view.findByRole('img', { name: 'Card #17' }));
  assert.ok(view.getByRole('dialog', { name: 'Wallet' }));
  fireEvent.click(view.getByRole('button', { name: 'Disconnect Ethereum' }));
  view.rerender(page(resolveAppRoute({ pathname: '/' })));
  fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
  fireEvent.click(view.getByRole('button', { name: 'Connect Ethereum' }));
  picker = await view.findByRole('dialog', { name: 'Connect wallet' });
  assert.equal(view.getAllByRole('dialog').length, 1);
  fireEvent.keyDown(picker, { key: 'Escape' });
  assert.ok(await view.findByRole('dialog', { name: 'Wallet' }));
  assert.deepEqual(requests, ['eth_requestAccounts']);
});


test('leaving inactive NFC artwork restores the remembered Ethereum wallet on home', async t => {
  const requests: string[] = [];
  const rdns = 'test.destination.restore';
  const provider = { request: async ({ method }: { method: string }) => { requests.push(method); return [buyer]; } };
  const announce = () => window.dispatchEvent(new dom.window.CustomEvent('eip6963:announceProvider', { detail: {
    info: { uuid: rdns, name: 'Restored wallet', rdns, icon: '' }, provider,
  } }));
  window.addEventListener('eip6963:requestProvider', announce);
  t.after(() => window.removeEventListener('eip6963:requestProvider', announce));
  window.localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({ type: 'announced', rdns }));
  const { page } = saleFixture(t);
  const view = render(page(resolveAppRoute({ pathname: '/nfc', search: '?tokenId=777' })));
  assert.deepEqual(requests, []);
  view.rerender(page(resolveAppRoute({ pathname: '/' })));
  await waitFor(() => assert.deepEqual(requests, ['eth_accounts']));
  fireEvent.click(view.getByRole('button', { name: 'Wallet' }));
  assert.ok(await view.findByRole('button', { name: 'Disconnect Ethereum' }));
  view.rerender(page(mainnetDmxRoute));
  assert.ok(await view.findByRole('img', { name: 'Card #17' }));
  assert.deepEqual(requests, ['eth_accounts']);
});
