import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement, StrictMode, type ComponentProps } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI, dmxSalePaths, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS } from '../../../shared/ethereum/dmxStripe.ts';
import { encodeCall } from '../../../shared/ethereum/abi.ts';
import type DmxSalePage from '../../../src/ethereum/DmxSalePage.tsx';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import { dmxGuestSessionTestHooks } from '../../../src/lib/dmxGuestSession.ts';
import { anonymousSessionTestHooks } from '../../../src/lib/anonymousSession.ts';
import { RouteLoadError } from '../../../src/lib/routeLoading.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { mintAvailabilityText, setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom, captureNavigation } = setupFrontendDom();
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const runtimeUrl = new URL('../../../src/ethereum/DmxSaleRuntime.tsx', import.meta.url).href;
const shellUrl = new URL('../../../src/ethereum/DmxSalePage.tsx', import.meta.url).href;
const productsUrl = new URL('../../../src/shop/productPages.ts', import.meta.url).href;
const bridge = { load: () => Promise.reject(new Error('Missing runtime gate')) as Promise<unknown> };
Object.defineProperty(globalThis, '__dmxLazyRuntimeTest', { configurable: true, value: bridge });
const imports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.split('?')[0].endsWith('/src/ethereum/DmxSalePage.tsx') && specifier === '../shop/productPages') {
      return { url: 'test:dmx-lazy-products', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test:dmx-lazy-products') {
      return { format: 'module', shortCircuit: true, source: `export * from ${JSON.stringify(productsUrl)};
        export const loadDmxSaleRoute = () => globalThis.__dmxLazyRuntimeTest.load();` };
    }
    return nextLoad(url, context);
  },
});
afterEach(() => {
  cleanup();
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  dmxGuestSessionTestHooks.resetValidation();
  anonymousSessionTestHooks.resetValidation();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
});
after(() => { imports.deregister(); Reflect.deleteProperty(globalThis, '__dmxLazyRuntimeTest'); dom.window.close(); });

const buyer = '0x' + '1'.repeat(40);
const controller = '0x' + '2'.repeat(40);
const hash = '0x' + '3'.repeat(64);
const blockHash = '0x' + '4'.repeat(64);
const checkoutUrl = 'https://checkout.stripe.com/c/pay/cs_live_lazy_test';
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
let shellId = 0;

async function fixture(t: TestContext, search = '') {
  installBrowserLocks(t);
  dom.reconfigure({ url: `https://mons.shop/divination_machina_x${search}` });
  const gate = Promise.withResolvers<void>();
  let runtimeLoads = 0;
  bridge.load = async () => { runtimeLoads++; await gate.promise; return import(runtimeUrl); };
  const { default: Page } = await import(`${shellUrl}?lazy-test=${++shellId}`) as { default: typeof DmxSalePage };
  const state = {
    config: { chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: controller,
      remaining: 499, maxQuantity: 15, saleOpen: true, storefrontVisible: true, priceWei: DMX_MAINNET_MINT_PRICE_WEI,
      stripeCheckout: { enabled: true, unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS } } as DmxSaleConfig,
    configReads: 0,
    configGate: undefined as Promise<void> | undefined,
    walletBusy: false,
    stripeBusyChanges: [] as boolean[],
    subject,
    connections: 0,
    reloads: 0,
    sent: [] as Array<{ data: string; value: string }>,
    checkouts: [] as Array<Record<string, unknown>>,
    redirects: [] as string[],
    notices: [] as string[],
  };
  captureNavigation(state.redirects, () => { state.reloads++; });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), dom.window.location.origin).pathname;
    if (path === dmxSalePaths(1).config) {
      state.configReads++;
      if (state.configGate) await state.configGate;
      return Response.json(state.config);
    }
    if (path === dmxSalePaths(11155111).config) return Response.json({ ...state.config, chainId: 11155111 });
    if (path === dmxSalePaths(1).inventory || path === dmxSalePaths(11155111).inventory) {
      return Response.json({ items: [], nextCursor: null, observedBlock: 30, observedBlockHash: blockHash });
    }
    if (path === '/api/auth/dmx/session' || path === '/api/auth/anonymous/session') {
      return Response.json({ subject: state.subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 });
    }
    if (path === '/api/checkout/dmx/history' || path === '/api/checkout/dmx/orders') return Response.json({ orders: [], nextCursor: null });
    if (path === '/api/checkout/session') {
      state.checkouts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 'cs_live_lazy_test', url: checkoutUrl, livemode: true });
    }
    assert.fail('Unexpected request ' + path);
  });
  const wallet: EthereumWallet = { address: buyer, ready: true, status: 'connected', providerAvailability: 'available',
    wallets: [], error: null, connect() { state.connections++; }, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {},
    provider: { request: async ({ method, params }) => {
      if (method === 'eth_accounts') return [buyer];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') return { number: '0x1e', hash: blockHash };
      if (method === 'eth_getTransactionCount') return '0x1';
      if (method === 'eth_estimateGas') return '0x18000';
      if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') return null;
      if (method === 'eth_sendTransaction') {
        assert.ok(Array.isArray(params)); state.sent.push(params[0] as { data: string; value: string }); return hash;
      }
      assert.fail('Unexpected wallet request ' + method);
    } },
  };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false,
    inventoryEmptyStateVisibility: 'visible' as const };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const props: ComponentProps<typeof DmxSalePage> = { chainId: 1, wallet, inventory, header: createElement('header', null, 'Header'),
    blocked: false, suspended: false, onWalletBusyChange: busy => { state.walletBusy = busy; },
    onStripeBusyChange: busy => state.stripeBusyChanges.push(busy),
    purchaseNotices: null, showToast: message => state.notices.push(message) };
  const page = () => createElement(StrictMode, null, createElement(QueryClientProvider, { client },
    createElement(Page, props), createElement('section', { 'aria-label': 'Receipts' }, 'Existing receipts')));
  const view = render(page());
  t.after(async () => { view.unmount(); gate.resolve(); client.clear(); });
  const mint = () => view.getByRole('button', { name: /^(Mint|Minting|Check previous mint)/ }) as HTMLButtonElement;
  const checkout = () => view.getByRole('button', { name: /Checkout|Opening Stripe/ }) as HTMLButtonElement;
  const slider = () => view.getByRole('slider') as HTMLInputElement;
  return { state, view, props, client, mint, checkout, slider, gate, runtimeLoads: () => runtimeLoads,
    release: () => act(async () => { gate.resolve(); await import(runtimeUrl); }), rerender: () => view.rerender(page()) };
}

test('DMX renders its existing mint display before the runtime and preserves controls and quantity when it arrives', async t => {
  const f = await fixture(t);
  const panel = f.view.getByRole('region', { name: 'Divination Machina X mint' });
  const image = f.view.getByRole('img', { name: 'Divination Machina X vending machine' });
  const slider = f.slider(), mint = f.mint(), checkout = f.checkout();
  assert.equal(f.state.configReads, 0);
  assert.equal(f.runtimeLoads(), 1);
  assert.ok(panel.compareDocumentPosition(f.view.getByRole('region', { name: 'Receipts' })) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.match(mint.textContent ?? '', /0\.13 ETH/);
  assert.match(checkout.textContent ?? '', /\$199\.00/);
  fireEvent.change(slider, { target: { value: '4' } });
  assert.match(mint.textContent ?? '', /0\.52 ETH/);
  assert.match(checkout.textContent ?? '', /\$796\.00/);
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.equal(f.slider(), slider);
  assert.equal(slider.value, '4');
  assert.equal(f.mint(), mint);
  assert.equal(f.checkout(), checkout);
  assert.equal(f.view.getByRole('img', { name: 'Divination Machina X vending machine' }), image);
  assert.equal(f.view.getByRole('region', { name: 'Divination Machina X mint' }), panel);
});

test('an early Mint click submits the selected quantity exactly once after the runtime arrives', async t => {
  const f = await fixture(t);
  fireEvent.change(f.slider(), { target: { value: '3' } });
  const mint = f.mint();
  fireEvent.click(mint);
  fireEvent.click(mint);
  assert.equal(mint.disabled, true);
  assert.equal(f.state.sent.length, 0);
  await f.release();
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [3]));
  assert.equal(BigInt(f.state.sent[0].value), BigInt(DMX_MAINNET_MINT_PRICE_WEI) * 3n);
  assert.equal(f.mint(), mint);
});

test('an early Checkout click keeps logout blocked through runtime loading and opens one session for the selected quantity', async t => {
  const f = await fixture(t);
  fireEvent.change(f.slider(), { target: { value: '3' } });
  const checkout = f.checkout();
  const beforeCheckout = f.state.stripeBusyChanges.length;
  fireEvent.click(checkout);
  fireEvent.click(checkout);
  assert.equal(checkout.disabled, true);
  assert.equal(f.state.checkouts.length, 0);
  assert.equal(f.state.stripeBusyChanges.at(-1), true);
  await f.release();
  await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
  assert.equal(f.state.checkouts.length, 1);
  assert.equal(f.state.checkouts[0].quantity, 3);
  assert.equal(f.checkout(), checkout);
  assert.equal(checkout.disabled, true);
  assert.deepEqual(f.state.stripeBusyChanges.slice(beforeCheckout), [true]);
  act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(checkout.disabled, false);
  assert.equal(f.state.stripeBusyChanges.at(-1), false);
});

test('an early Mint click connects a disconnected wallet once and continues with the original quantity', async t => {
  const f = await fixture(t);
  const connectedWallet = f.props.wallet;
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: 'disconnected', connect() {
    f.state.connections++;
    f.props.wallet.status = 'connecting';
  } };
  f.rerender();
  fireEvent.change(f.slider(), { target: { value: '3' } });
  fireEvent.click(f.mint());
  assert.equal(f.state.connections, 0);
  await f.release();
  await waitFor(() => assert.equal(f.state.connections, 1));
  assert.equal(f.state.sent.length, 0);
  f.props.wallet = connectedWallet;
  f.rerender();
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  assert.equal(f.state.connections, 1);
  assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [3]));
});

for (const status of ['connecting', 'choosing'] as const) for (const started of ['before', 'after'] as const) {
  test(`cancelling a wallet flow (${status}, started ${started} queued Mint) does not reconnect`, async t => {
    const f = await fixture(t);
    f.props.wallet = { ...f.props.wallet, address: null, provider: null, status: started === 'before' ? status : 'disconnected' };
    f.rerender();
    fireEvent.change(f.slider(), { target: { value: '3' } });
    fireEvent.click(f.mint());
    if (started === 'after') {
      f.props.wallet = { ...f.props.wallet, status };
      f.rerender();
    }
    f.props.wallet = { ...f.props.wallet, status: 'disconnected', error: status === 'choosing' ? null : 'Wallet connection was cancelled.' };
    f.rerender();
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    assert.equal(f.state.connections, 0);
    assert.deepEqual(f.state.sent, []);
    assert.equal(f.mint().disabled, false);
    assert.equal(f.slider().value, '3');
  });
}

for (const source of ['header', 'restored'] as const) test(`a successful ${source} connection preserves a queued Mint click and its quantity`, async t => {
  const f = await fixture(t);
  const connectedWallet = f.props.wallet;
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: source === 'header' ? 'disconnected' : 'restoring' };
  f.rerender();
  fireEvent.change(f.slider(), { target: { value: '4' } });
  fireEvent.click(f.mint());
  if (source === 'header') {
    f.props.wallet = { ...f.props.wallet, status: 'connecting' };
    f.rerender();
  }
  f.props.wallet = connectedWallet;
  f.rerender();
  await f.release();
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  assert.equal(f.state.connections, 0);
  assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [4]));
  assert.equal(BigInt(f.state.sent[0].value), BigInt(DMX_MAINNET_MINT_PRICE_WEI) * 4n);
});

for (const change of ['account', 'provider'] as const) test(`a queued Mint binds its first connected wallet before a later ${change} change`, async t => {
  const f = await fixture(t);
  const connectedWallet = f.props.wallet;
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: 'connecting' };
  f.rerender();
  fireEvent.click(f.mint());
  f.props.wallet = connectedWallet;
  f.rerender();
  f.props.wallet = change === 'account'
    ? { ...connectedWallet, address: controller }
    : { ...connectedWallet, provider: { request: connectedWallet.provider!.request } };
  f.rerender();
  assert.ok(f.state.notices.includes('Your Ethereum wallet changed. Try again.'));
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.deepEqual(f.state.sent, []);
  assert.equal(f.state.connections, 0);
  assert.equal(f.mint().disabled, false);
});

test('disconnecting the first restored wallet cancels a queued Mint without reconnecting', async t => {
  const f = await fixture(t);
  const connectedWallet = f.props.wallet;
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: 'restoring' };
  f.rerender();
  fireEvent.click(f.mint());
  f.props.wallet = connectedWallet;
  f.rerender();
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: 'disconnected' };
  f.rerender();
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.deepEqual(f.state.sent, []);
  assert.equal(f.state.connections, 0);
  assert.equal(f.mint().disabled, false);
});

test('a queued Mint keeps its original wallet while the runtime takes over an open wallet picker', async t => {
  const f = await fixture(t);
  const connected = f.props.wallet;
  fireEvent.click(f.mint());
  f.props.wallet = { ...connected, status: 'choosing' };
  f.rerender();
  await f.release();
  await waitFor(() => assert.equal(f.state.walletBusy, true));
  f.props.wallet = { ...connected, provider: { request: connected.provider!.request } };
  f.rerender();
  await waitFor(() => assert.ok(f.state.notices.includes('Your Ethereum wallet changed. Try again.')));
  await assertMintRequiresNewClick(f);
});

for (const reason of ['blocked', 'suspended'] as const) test(`a ${reason} queue accepts only the new action after resuming`, async t => {
  const f = await fixture(t);
  fireEvent.click(f.mint());
  f.props[reason] = true;
  f.rerender();
  f.props[reason] = false;
  f.rerender();
  fireEvent.change(f.slider(), { target: { value: '4' } });
  fireEvent.click(f.checkout());
  await f.release();
  await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
  assert.deepEqual(f.state.checkouts.map(row => row.quantity), [4]);
  assert.deepEqual(f.state.sent, []);
});

test('a Stripe success return blocks purchases through runtime and guest loading without consuming its URL early', async t => {
  const sessionId = 'cs_live_returning_buyer';
  const search = `?keep=1&stripe_checkout=success&session_id=${sessionId}&dmx_checkout=returning-operation#cards`;
  const f = await fixture(t, search);
  const guestGate = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let guestStarted = false;
  const lookedUp: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), dom.window.location.origin).pathname;
    if (path === '/api/auth/dmx/session') {
      guestStarted = true;
      await guestGate.promise;
    }
    if (path === '/api/checkout/dmx/orders') lookedUp.push(...JSON.parse(String(init?.body)).sessionIds);
    return fetch(input, init);
  });
  t.after(() => guestGate.resolve());
  assert.equal(f.mint().disabled, true);
  assert.equal(f.checkout().disabled, true);
  fireEvent.click(f.mint());
  fireEvent.click(f.checkout());
  assert.equal(window.location.search + window.location.hash, search);
  await f.release();
  await waitFor(() => assert.equal(guestStarted, true));
  assert.equal(window.location.search + window.location.hash, '?keep=1#cards');
  assert.equal(f.mint().disabled, true);
  assert.equal(f.checkout().disabled, true);
  fireEvent.click(f.mint());
  fireEvent.click(f.checkout());
  await act(async () => guestGate.resolve());
  await waitFor(() => assert.equal(f.mint().disabled || f.checkout().disabled, false));
  assert.ok(lookedUp.includes(sessionId));
  assert.deepEqual(f.state.sent, []);
  assert.deepEqual(f.state.checkouts, []);
  assert.deepEqual(f.state.redirects, []);
});

for (const action of ['mint', 'checkout'] as const) {
  for (const search of [
    '?stripe_checkout=cancel&dmx_checkout=cancelled-operation',
    '?stripe_checkout=cancel&session_id=cs_live_cancelled',
    '?stripe_checkout=success',
    '?stripe_checkout=success&session_id=cs_test_wrong_network',
  ]) test(`cleaning up an inactive Stripe return preserves a queued ${action}: ${search}`, async t => {
    const f = await fixture(t, search);
    assert.equal(f[action]().disabled, false);
    fireEvent.change(f.slider(), { target: { value: '3' } });
    fireEvent.click(f[action]());
    assert.equal(f[action]().disabled, true);
    assert.equal(window.location.search, search);
    await f.release();
    if (action === 'checkout') {
      await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
      assert.deepEqual(f.state.checkouts.map(row => row.quantity), [3]);
      assert.deepEqual(f.state.sent, []);
    } else {
      await waitFor(() => assert.equal(f.state.sent.length, 1));
      assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [3]));
      assert.deepEqual(f.state.checkouts, []);
      assert.deepEqual(f.state.redirects, []);
    }
    assert.equal(window.location.search, '');
  });

  test(`a query change before Stripe cancellation cleanup discards a queued ${action}`, async t => {
    const f = await fixture(t, '?item=2&stripe_checkout=cancel&dmx_checkout=cancelled-operation');
    fireEvent.click(f[action]());
    assert.equal(f[action]().disabled, true);
    visitHistoryEntry('?item=1');
    assert.equal(f[action]().disabled, false);
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    assert.deepEqual(f.state.sent, []);
    assert.deepEqual(f.state.checkouts, []);
    assert.deepEqual(f.state.redirects, []);
  });
}

for (const action of ['mint', 'checkout'] as const) test(`an early ${action} requires a new click when the displayed price changes during runtime loading`, async t => {
  const f = await fixture(t);
  fireEvent.change(f.slider(), { target: { value: '2' } });
  fireEvent.click(f[action]());
  f.state.config.priceWei = (BigInt(DMX_MAINNET_MINT_PRICE_WEI) + 1n).toString();
  f.state.config.stripeCheckout = { enabled: true, unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS + 1 };
  await f.release();
  await waitFor(() => assert.ok(f.state.notices.some(message => /price changed/i.test(message)), f.state.notices.join('; ')));
  assert.equal(f.state.sent.length, 0);
  assert.equal(f.state.checkouts.length, 0);
  assert.equal(f.slider().value, '2');
  assert.equal(f[action]().disabled, false);
  fireEvent.change(f.slider(), { target: { value: '4' } });
  if (action === 'checkout') assert.match(f.checkout().textContent ?? '', /\$796\.04/);
  fireEvent.click(f[action]());
  if (action === 'mint') {
    await waitFor(() => assert.equal(f.state.sent.length, 1));
    assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [4]));
    assert.equal(BigInt(f.state.sent[0].value), BigInt(f.state.config.priceWei) * 4n);
    assert.deepEqual(f.state.checkouts, []);
  } else {
    await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
    assert.deepEqual(f.state.checkouts.map(row => row.quantity), [4]);
    assert.deepEqual(f.state.sent, []);
  }
});

for (const action of ['mint', 'checkout'] as const) for (const availability of ['paused', 'sold out', 'low stock'] as const) {
  test(`an early ${action} does not buy from a ${availability} sale after runtime loading`, async t => {
    const f = await fixture(t);
    fireEvent.change(f.slider(), { target: { value: '3' } });
    fireEvent.click(f[action]());
    f.state.config.saleOpen = availability !== 'paused';
    f.state.config.remaining = availability === 'low stock' ? 1 : availability === 'sold out' ? 0 : 499;
    await f.release();
    await waitFor(() => assert.ok(f.state.notices.some(message => /unavailable|quantity is no longer/i.test(message)), f.state.notices.join('; ')));
    assert.deepEqual(f.state.sent, []);
    assert.deepEqual(f.state.checkouts, []);
  });
}

test('an early Mint click does not automatically start recovery for an existing wallet request', async t => {
  const f = await fixture(t);
  fireEvent.click(f.mint());
  window.localStorage.setItem(`ethereum111k:dmx-sale:1:${DMX_MAINNET_COLLECTION}:${controller}:${buyer}:purchase:wallet-intent`,
    JSON.stringify({ id: 'earlier-request', quantity: 1, submittedAt: Date.now(), firstBlock: 30, nonceFloor: '0x1' }));
  await f.release();
  await f.view.findByRole('button', { name: /Check previous mint/ });
  await waitFor(() => assert.ok(f.state.notices.some(message => /Check previous mint/.test(message)), f.state.notices.join('; ')));
  assert.equal(f.view.queryByRole('dialog', {name: 'Check previous mint'}), null);
  assert.deepEqual(f.state.sent, []);
});

test('a queued Mint with a lost wallet reply restores its original quote after leaving and reopening DMX', async t => {
  const f = await fixture(t);
  const provider = f.props.wallet.provider!;
  const request = provider.request;
  const reply = Promise.withResolvers<void>();
  t.after(() => reply.resolve());
  t.mock.method(provider, 'request', async (args: Parameters<typeof request>[0]) => {
    const result = await request(args);
    if (args.method !== 'eth_sendTransaction') return result;
    await reply.promise;
    throw new Error('Wallet disconnected');
  });
  fireEvent.change(f.slider(), { target: { value: '3' } });
  fireEvent.click(f.mint());
  await f.release();
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  assert.equal(f.checkout().disabled, true);
  f.view.rerender(null);
  await act(async () => reply.resolve());
  f.state.config.priceWei = '150000000000000000';
  f.rerender();
  const recover = await f.view.findByRole('button', { name: /Check previous mint/ });
  assert.equal(f.view.queryByRole('dialog'), null);
  fireEvent.click(recover);
  const dialog = await f.view.findByRole('dialog', { name: 'Check previous mint' });
  assert.match(dialog.textContent ?? '', /3 cards · 0\.39 ETH/);
  assert.equal(f.state.sent.length, 1);
  assert.deepEqual(f.state.checkouts, []);
});

for (const outcome of ['completion', 'a peer update']) test(`recovery restores focus after ${outcome}`, async t => {
  const f = await fixture(t);
  const key = `ethereum111k:dmx-sale:1:${DMX_MAINNET_COLLECTION}:${controller}:${buyer}:purchase:wallet-intent`;
  const intent = {id: 'pending', quantity: 1, submittedAt: Date.now(), firstBlock: 30, nonceFloor: '0x1'};
  window.localStorage.setItem(key, JSON.stringify(intent));
  await f.release();
  const opener = await f.view.findByRole('button', {name: /Check previous mint/});
  opener.focus();
  fireEvent.click(opener);
  const choice = await f.view.findByRole('combobox', {name: 'What happened?'});
  if (outcome === 'completion') {
    fireEvent.change(choice, {target: {value: 'unsent'}});
    fireEvent.click(f.view.getByRole('button', {name: 'Review request'}));
    fireEvent.click(await f.view.findByRole('button', {name: 'Clear unsent request'}));
  } else {
    window.localStorage.setItem(key, JSON.stringify({...intent, walletHash: hash}));
    await act(async () => { window.dispatchEvent(new window.StorageEvent('storage', {key, storageArea: window.localStorage})); });
  }
  await waitFor(() => assert.ok(!f.view.queryByRole('dialog', {name: 'Check previous mint'})));
  assert.ok(f.mint() === opener && !f.mint().disabled);
  assert.ok(document.activeElement === opener);
  assert.deepEqual(f.state.sent, []);
});

for (const mode of ['recovery', 'paused inventory', 'sold-out inventory'] as const) test(`${mode} wallet action is disabled during checkout and resumes after checkout fails`, async t => {
  const f = await fixture(t);
  if (mode === 'recovery') {
    window.localStorage.setItem(`ethereum111k:dmx-sale:1:${DMX_MAINNET_COLLECTION}:${controller}:${buyer}:purchase:wallet-intent`,
      JSON.stringify({ id: 'earlier-request', quantity: 1, submittedAt: Date.now(), firstBlock: 30, nonceFloor: '0x1' }));
  } else {
    f.props.wallet = { ...f.props.wallet, address: null, provider: null, status: 'disconnected' };
    f.rerender();
  }
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  const gate = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let checkoutStarted = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input), dom.window.location.origin).pathname === '/api/checkout/session') {
      checkoutStarted = true;
      await gate.promise;
      return Response.json({ ok: false, error: { code: 'failed-precondition', message: 'Checkout failed' } }, { status: 409 });
    }
    return fetch(input, init);
  });
  t.after(() => gate.resolve());
  fireEvent.click(f.checkout());
  await waitFor(() => assert.equal(checkoutStarted, true));
  if (mode !== 'recovery') {
    f.state.config = { ...f.state.config, saleOpen: mode !== 'paused inventory', remaining: mode === 'sold-out inventory' ? 0 : 499 };
    act(() => f.client.setQueryData(['dmx-sale', 'config', 1], f.state.config));
  }
  const action = await f.view.findByRole('button', { name: mode === 'recovery' ? /Check previous mint/ : 'Connect wallet' }) as HTMLButtonElement;
  assert.equal(action.disabled, true);
  fireEvent.click(action);
  assert.equal(f.view.queryByRole('dialog', {name: 'Check previous mint'}), null);
  assert.equal(f.state.connections, 0);
  await act(async () => gate.resolve());
  await waitFor(() => assert.ok(f.state.notices.includes('Checkout failed')));
  assert.equal(action.disabled, false);
  fireEvent.click(action);
  if (mode === 'recovery') {
    const dialog = await f.view.findByRole('dialog', {name: 'Check previous mint'});
    fireEvent.keyDown(dialog, {key: 'Escape'});
    assert.equal(f.view.queryByRole('dialog', {name: 'Check previous mint'}), null);
    assert.equal(action.disabled, false);
    await waitFor(() => assert.ok(document.activeElement === action));
  } else await waitFor(() => assert.equal(f.state.connections, 1));
  assert.deepEqual(f.state.sent, []);
});

test('an early Mint click cannot follow a wallet change while the runtime loads', async t => {
  const f = await fixture(t);
  fireEvent.click(f.mint());
  f.props.wallet = { ...f.props.wallet, address: controller };
  f.rerender();
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.equal(f.state.sent.length, 0);
  await waitFor(() => assert.equal(f.mint().disabled, false));
});

test('an early Mint click cannot follow a chain change while the runtime loads', async t => {
  const f = await fixture(t);
  fireEvent.change(f.slider(), { target: { value: '3' } });
  fireEvent.click(f.mint());
  f.props.chainId = 11155111;
  f.rerender();
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.equal(f.state.sent.length, 0);
  assert.equal(f.slider().value, '1');
  assert.equal(f.mint().disabled, false);
});

test('an early Checkout click cannot follow a guest account change while the runtime loads', async t => {
  const f = await fixture(t);
  const session = (value: string) => {
    window.localStorage.setItem(dmxGuestSessionTestHooks.storageKey,
      JSON.stringify({ subject: value, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 }));
    dmxGuestSessionTestHooks.resetValidation();
  };
  session(subject);
  fireEvent.click(f.checkout());
  f.state.subject = 'anon:123e4567-e89b-42d3-a456-426614174001';
  session(f.state.subject);
  await f.release();
  await waitFor(() => assert.ok(f.state.notices.some(message => /session changed|authentication changed/i.test(message)), f.state.notices.join('; ')));
  assert.deepEqual(f.state.checkouts, []);
  assert.deepEqual(f.state.redirects, []);
});

function visitHistoryEntry(url: string) {
  act(() => {
    window.history.pushState(null, '', url);
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
}

async function goBack() {
  await act(async () => {
    const popped = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
    window.history.back();
    await popped;
  });
}

for (const action of ['mint', 'checkout'] as const) {
  test(`Back after a silent query change cancels a queued DMX ${action}`, async t => {
    const f = await fixture(t, '?item=1');
    window.history.pushState(null, '', '?item=2');
    fireEvent.click(f[action]());
    assert.equal(f[action]().disabled, true);
    await goBack();
    const blockedAfterBack = f[action]().disabled;
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    assert.equal(window.location.search, '?item=1');
    assert.equal(blockedAfterBack, false);
    assert.deepEqual(f.state.sent, []);
    assert.deepEqual(f.state.checkouts, []);
    assert.deepEqual(f.state.redirects, []);
  });

  test(`leaving in the same event as a loaded ${action} click cancels the action`, async t => {
    const f = await fixture(t);
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    await act(async () => {
      f[action]().click();
      window.history.pushState(null, '', '?item=2');
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
    assert.equal(f[action]().disabled, false);
    assert.deepEqual(f.state.sent, []);
    assert.deepEqual(f.state.checkouts, []);
  });

  test(`a loaded ${action} click excludes the other payment path before the next render`, async t => {
    const f = await fixture(t);
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    await act(async () => {
      f[action]().click();
      f[action === 'mint' ? 'checkout' : 'mint']().click();
    });
    await waitFor(() => assert.equal(f.state.sent.length + f.state.checkouts.length, 1));
    assert.equal(f.state.sent.length, action === 'mint' ? 1 : 0);
  });
}

async function mintWaitingOnConfig(t: TestContext, stage: 'initial config' | 'config recheck', silentQuery?: string) {
  const f = await fixture(t, silentQuery ? '?item=1' : '?item=2');
  if (stage === 'config recheck') {
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
  }
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  f.state.configGate = gate.promise;
  const reads = f.state.configReads;
  if (silentQuery) window.history.pushState(null, '', silentQuery);
  fireEvent.click(f.mint());
  if (stage === 'initial config') await f.release();
  await waitFor(() => assert.ok(f.state.configReads > reads && f.state.walletBusy));
  return { ...f, releaseConfig: () => act(async () => gate.resolve()) };
}

async function assertMintRequiresNewClick(f: Awaited<ReturnType<typeof fixture>>) {
  await waitFor(() => assert.equal(f.state.walletBusy, false));
  assert.equal(f.state.sent.length, 0);
  assert.equal(f.mint().disabled, false);
  fireEvent.change(f.slider(), { target: { value: '2' } });
  fireEvent.click(f.mint());
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [2]));
}

for (const stage of ['initial config', 'config recheck'] as const) {
  test(`Back to another DMX query cancels Mint while the runtime waits for ${stage}`, async t => {
    const f = await mintWaitingOnConfig(t, stage);
    visitHistoryEntry('?item=1');
    await f.releaseConfig();
    await f.view.findByText(mintAvailabilityText('499 left'));
    await assertMintRequiresNewClick(f);
  });
}

test('Back after a silent query change cancels Mint during the config recheck', async t => {
  const f = await mintWaitingOnConfig(t, 'config recheck', '?item=2');
  await goBack();
  assert.equal(window.location.search, '?item=1');
  await f.releaseConfig();
  await assertMintRequiresNewClick(f);
});

test('Back to another DMX query cancels Mint while the runtime connects a wallet', async t => {
  const f = await fixture(t, '?item=2');
  const connectedWallet = f.props.wallet;
  f.props.wallet = { ...connectedWallet, address: null, provider: null, status: 'disconnected', connect() {
    f.state.connections++;
    f.props.wallet.status = 'connecting';
  } };
  f.rerender();
  fireEvent.click(f.mint());
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  assert.equal(f.state.connections, 1);
  visitHistoryEntry('?item=1');
  f.props.wallet = connectedWallet;
  f.rerender();
  await assertMintRequiresNewClick(f);
});

for (const change of ['account', 'provider'] as const) {
  test(`a temporary ${change} change during the DMX config recheck requires another click`, async t => {
    const f = await mintWaitingOnConfig(t, 'config recheck');
    const original = f.props.wallet;
    f.props.wallet = change === 'account' ? { ...original, address: controller }
      : { ...original, provider: { request: original.provider!.request } };
    f.rerender();
    f.props.wallet = original;
    f.rerender();
    await f.releaseConfig();
    await assertMintRequiresNewClick(f);
  });
}

for (const query of [undefined, '?item=2']) {
  test(`a fragment change preserves Mint during the DMX config recheck${query ? ' after a silent query change' : ''}`, async t => {
    const f = await mintWaitingOnConfig(t, 'config recheck', query);
    visitHistoryEntry('#inventory');
    await f.releaseConfig();
    await waitFor(() => assert.equal(f.state.sent.length, 1));
  });
}

async function loadedMint(t: TestContext) {
  const f = await fixture(t, '?item=2');
  await f.release();
  await f.view.findByText(mintAvailabilityText('499 left'));
  const { dmxControllerScope, dmxPurchases } = await import('../../../src/ethereum/dmxSale.ts');
  const { hasDmxIntent, subscribeDmxIntent } = await import('../../../src/ethereum/dmxPurchaseJournal.ts');
  const scope = dmxControllerScope(f.state.config) + ':' + buyer;
  return { ...f, hasIntent: () => hasDmxIntent(scope), purchases: () => dmxPurchases(scope),
    onIntent: (listener: () => void) => subscribeDmxIntent(scope, listener) };
}

test('leaving DMX between saving the intent and wallet dispatch clears only the unsent mint', async t => {
  const f = await loadedMint(t);
  const stop = f.onIntent(() => {
    if (!f.hasIntent()) return;
    stop();
    window.history.pushState(null, '', '?item=1');
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  t.after(stop);
  fireEvent.click(f.mint());
  await waitFor(() => assert.equal(window.location.search, '?item=1'));
  await waitFor(() => assert.equal(f.state.walletBusy, false));
  assert.equal(f.hasIntent(), false);
  assert.deepEqual(f.purchases(), []);
  assert.deepEqual(f.state.notices, []);
  await assertMintRequiresNewClick(f);
});

for (const method of ['eth_estimateGas', 'eth_sendTransaction'] as const) {
  test(`Back while waiting for ${method} respects the DMX wallet dispatch boundary`, async t => {
    const f = await loadedMint(t);
    const provider = f.props.wallet.provider!;
    const request = provider.request;
    const reply = Promise.withResolvers<void>();
    t.after(() => reply.resolve());
    let waiting = false;
    t.mock.method(provider, 'request', async (args: Parameters<typeof request>[0]) => {
      if (args.method === method && !waiting) {
        waiting = true;
        await reply.promise;
      }
      return request(args);
    });
    fireEvent.click(f.mint());
    await waitFor(() => assert.ok(waiting));
    visitHistoryEntry('?item=1');
    const dispatched = method === 'eth_sendTransaction';
    await waitFor(() => assert.equal(f.state.walletBusy, dispatched));
    assert.equal(f.hasIntent(), dispatched);
    await act(async () => reply.resolve());
    if (dispatched) {
      await waitFor(() => assert.equal(f.state.walletBusy, false));
      assert.equal(f.state.sent.length, 1);
      assert.deepEqual(f.purchases().map(row => row.hash), [hash]);
      assert.equal(f.hasIntent(), false);
    } else {
      await assertMintRequiresNewClick(f);
    }
  });
}

for (const action of ['mint', 'checkout'] as const) {
  for (const status of ['connected', 'disconnected'] as const) {
    test(`Back to another DMX query cancels a queued ${action} with a ${status} wallet`, async t => {
      const f = await fixture(t, '?item=2');
      if (status === 'disconnected') {
        f.props.wallet = { ...f.props.wallet, address: null, provider: null, status };
        f.rerender();
      }
      fireEvent.click(f[action]());
      assert.equal(f[action]().disabled, true);
      visitHistoryEntry('?item=1');
      const blockedAfterBack = f[action]().disabled;
      if (action === 'checkout') assert.equal(f.state.stripeBusyChanges.at(-1), false);
      await f.release();
      await f.view.findByText(mintAvailabilityText('499 left'));
      assert.equal(f.state.connections, 0);
      assert.equal(f.state.sent.length, 0);
      assert.equal(f.state.checkouts.length, 0);
      assert.deepEqual(f.state.redirects, []);
      assert.equal(blockedAfterBack, false);

      fireEvent.change(f.slider(), { target: { value: '2' } });
      fireEvent.click(f[action]());
      if (action === 'checkout') {
        await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
        assert.deepEqual(f.state.checkouts.map(row => row.quantity), [2]);
      } else if (status === 'disconnected') {
        await waitFor(() => assert.equal(f.state.connections, 1));
      } else {
        await waitFor(() => assert.equal(f.state.sent.length, 1));
        assert.equal(f.state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [2]));
      }
    });
  }

  test(`a fragment change preserves a queued DMX ${action} while the runtime loads`, async t => {
    const f = await fixture(t, '?item=2');
    fireEvent.click(f[action]());
    visitHistoryEntry('#inventory');
    assert.equal(f[action]().disabled, true);
    await f.release();
    if (action === 'checkout') await waitFor(() => assert.deepEqual(f.state.redirects, [checkoutUrl]));
    else await waitFor(() => assert.equal(f.state.sent.length, 1));
  });
}

for (const event of ['navigate', 'beforeunload', 'pagehide']) {
  test(`a queued Mint is discarded on ${event} before the DMX runtime arrives`, async t => {
    const navigation = new dom.window.EventTarget();
    Object.defineProperty(dom.window, 'navigation', { configurable: true, value: navigation });
    t.after(() => Reflect.deleteProperty(dom.window, 'navigation'));
    const f = await fixture(t);
    fireEvent.click(f.mint());
    assert.equal(f.mint().disabled, true);
    act(() => {
      if (event === 'navigate') {
        navigation.dispatchEvent(Object.assign(new dom.window.Event(event), { destination: { sameDocument: false } }));
      } else {
        window.dispatchEvent(new dom.window.Event(event));
      }
    });
    assert.equal(f.mint().disabled, false);
    await f.release();
    await f.view.findByText(mintAvailabilityText('499 left'));
    assert.equal(f.state.connections, 0);
    assert.deepEqual(f.state.sent, []);
  });
}

test('leaving DMX discards an early click instead of submitting after the runtime loads', async t => {
  const f = await fixture(t);
  fireEvent.click(f.mint());
  f.view.unmount();
  await f.release();
  assert.equal(f.state.configReads, 0);
  assert.deepEqual(f.state.sent, []);
  assert.deepEqual(f.state.checkouts, []);
});

test('a failed runtime download keeps the mint display and can recover despite an early click', async t => {
  const f = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const panel = f.view.getByRole('region', { name: 'Divination Machina X mint' });
  fireEvent.click(f.mint());
  await act(async () => f.gate.reject(new RouteLoadError(new Error('Runtime download failed'))));
  assert.equal(f.view.getByRole('region', { name: 'Divination Machina X mint' }), panel);
  await waitFor(() => assert.equal(f.state.reloads, 1), { timeout: 2_000 });
  assert.deepEqual(f.state.sent, []);
  assert.deepEqual(f.state.checkouts, []);
});
