import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement, lazy, useLayoutEffect } from 'react';
import type { Connection, VersionedTransaction } from '@solana/web3.js';
import { captureNfcScan } from '../../../src/ethereum/nfcScan.ts';
import { routeLoader } from '../../../src/lib/routeLoading.ts';
import { ethereumOperation } from '../../../src/ethereum/wallet.ts';
import { useShopActionContinuation } from '../../../src/shop/account/useShopActionContinuation.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const bridge = { reloads: 0 };
const routeLoadingUrl = new URL('../../../src/lib/routeLoading.ts', import.meta.url).href;
Object.defineProperty(globalThis, '__lazyRouteRecoveryTest', { configurable: true, value: bridge });
const imports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/src/components/LazyRoute.tsx') && specifier === '../lib/routeLoading') {
      return { url: 'test:lazy-route-recovery', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test:lazy-route-recovery') {
      return { format: 'module', shortCircuit: true, source: `export * from ${JSON.stringify(routeLoadingUrl)};
        import { scheduleRouteReload as schedule } from ${JSON.stringify(routeLoadingUrl)};
        export const scheduleRouteReload = () => schedule(() => { globalThis.__lazyRouteRecoveryTest.reloads += 1; });` };
    }
    return nextLoad(url, context);
  },
});
const { LazyRoute } = await import('../../../src/components/LazyRoute.tsx');
afterEach(() => { cleanup(); window.sessionStorage.clear(); bridge.reloads = 0; });
after(() => { imports.deregister(); Reflect.deleteProperty(globalThis, '__lazyRouteRecoveryTest'); dom.window.close(); });

let now = 1_800_000_000_000;
function clock(t: TestContext) {
  now += 120_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.mock.method(console, 'error', () => {});
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
}

function mount(route: 'solana' | 'product') {
  const completion = Promise.withResolvers<void>();
  const Product = lazy(routeLoader(async () => { throw new TypeError('Product chunk unavailable'); }));
  function Parent({ route }: { route: 'solana' | 'product' }) {
    const continuation = useShopActionContinuation({
      connectedWallet: 'holder', scopeKey: route,
      ensureSignedIn: async () => true, ensureWalletConnected: async () => 'holder', showToast() {},
    });
    return createElement('div', null,
      createElement('button', { onClick: () => { void continuation.run({
        key: 'mint', requirement: 'wallet', cancelled: undefined, execute: () => completion.promise,
      }); } }, 'Mint'),
      createElement('span', { role: 'status' }, continuation.pendingAction?.phase ?? 'idle'),
      route === 'product' ? createElement(LazyRoute, {
        recoveryBlocked: Boolean(continuation.pendingAction),
        fallback: createElement('span', null, 'Header'),
        children: createElement(Product),
      }) : null,
    );
  }
  const view = render(createElement(Parent, { route }));
  return { view, completion, navigate: (route: 'solana' | 'product') => view.rerender(createElement(Parent, { route })) };
}

test('a memory-only scan retries once on reconnect and prevents a reload until navigation', async t => {
  clock(t);
  const browser: Parameters<typeof captureNfcScan>[0] = window;
  t.after(() => {
    delete browser.nfcUnsavedCodes;
    window.history.replaceState(null, '', '/');
  });
  window.history.replaceState(null, '', `/nfc?tokenId=1&code=${crypto.randomUUID()}`);
  const blocked = t.mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Full', 'QuotaExceededError'); });
  captureNfcScan(browser);
  blocked.mock.restore();
  const load = t.mock.fn(async () => { throw new TypeError('Chunk unavailable'); });
  const Failed = lazy(routeLoader(load));
  const page = () => createElement(LazyRoute, { children: createElement(Failed) });
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(page()); });
  assert.equal(load.mock.callCount(), 1);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(load.mock.callCount(), 2);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(bridge.reloads, 0);
  assert.equal(window.sessionStorage.getItem('mons.shop.route-reload-at'), null);
  window.history.replaceState(null, '', '/nfc?tokenId=2');
  view.rerender(page());
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(bridge.reloads, 1);
});

test('product recovery waits for a running mutation retained across a route change', async t => {
  clock(t);
  const rig = mount('solana');
  try {
    await act(async () => { fireEvent.click(rig.view.getByRole('button', { name: 'Mint' })); });
    assert.equal(rig.view.getByRole('status').textContent, 'running');
    await act(async () => { rig.navigate('product'); });
    assert.equal(rig.view.getByRole('status').textContent, 'running');
    rig.view.getByText('Header');
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.equal(bridge.reloads, 0);
    await act(async () => { rig.completion.resolve(); });
    assert.equal(rig.view.getByRole('status').textContent, 'idle');
    await act(async () => { t.mock.timers.tick(999); });
    assert.equal(bridge.reloads, 0);
    await act(async () => { t.mock.timers.tick(1); });
    assert.equal(bridge.reloads, 1);
  } finally { await act(async () => { rig.completion.resolve(); rig.view.unmount(); }); }
});

test('starting a mutation cancels an already scheduled product recovery', async t => {
  clock(t);
  let rig!: ReturnType<typeof mount>;
  await act(async () => { rig = mount('product'); });
  try {
    await act(async () => { t.mock.timers.tick(500); });
    await act(async () => { fireEvent.click(rig.view.getByRole('button', { name: 'Mint' })); });
    assert.equal(rig.view.getByRole('status').textContent, 'running');
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.equal(bridge.reloads, 0);
    await act(async () => { rig.completion.resolve(); });
    assert.equal(rig.view.getByRole('status').textContent, 'idle');
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.equal(bridge.reloads, 1);
  } finally { await act(async () => { rig.completion.resolve(); rig.view.unmount(); }); }
});

for (const outcome of ['success', 'failure'] as const) {
  test(`root recovery waits for Solana submission handling after unmount until ${outcome}`, async t => {
    clock(t);
    const reply = Promise.withResolvers<string>();
    const handled = Promise.withResolvers<void>();
    let broadcasts = 0;
    let saved: string | undefined;
    let work: Promise<void> | undefined;
    const wallet = { signTransaction: async <T,>(tx: T) => tx } as Parameters<typeof useWalletTransactions>[0];
    const connection = { sendRawTransaction: async () => { broadcasts++; return reply.promise; } } as unknown as Connection;
    const transaction = { serialize: () => new Uint8Array([1]) } as VersionedTransaction;
    function PurchasePage() {
      const sends = useWalletTransactions(wallet, () => {});
      const continuation = useShopActionContinuation({
        connectedWallet: 'holder', scopeKey: 'solana',
        ensureSignedIn: async () => true, ensureWalletConnected: async () => 'holder', showToast() {},
      });
      return createElement('button', { onClick: () => { void continuation.run({
        key: 'mint', requirement: 'wallet', cancelled: undefined,
        execute: () => work = (async () => {
          const signature = await sends.signAndSendViaConnection(transaction, connection);
          await handled.promise;
          saved = signature ?? undefined;
        })(),
      }).catch(() => {}); } }, 'Mint');
    }
    const FailedRoute = lazy(routeLoader(async () => { throw new TypeError('Chunk unavailable'); }));
    const view = render(createElement(PurchasePage));
    try {
      await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Mint' })); });
      assert.equal(broadcasts, 1);
      await act(async () => { view.rerender(createElement(LazyRoute, { children: createElement(FailedRoute) })); });
      await act(async () => { t.mock.timers.tick(60_000); });
      assert.equal(bridge.reloads, 0);
      await act(async () => { reply.resolve('signature'); });
      await act(async () => { t.mock.timers.tick(60_000); });
      assert.equal(bridge.reloads, 0);
      assert.equal(saved, undefined);
      await act(async () => {
        if (outcome === 'success') handled.resolve();
        else handled.reject(new Error('Confirmation failed'));
        await work?.catch(() => {});
      });
      assert.equal(saved, outcome === 'success' ? 'signature' : undefined);
      await act(async () => { t.mock.timers.tick(1_000); });
      assert.equal(bridge.reloads, 1);
    } finally {
      await act(async () => { reply.resolve('signature'); handled.resolve(); await work?.catch(() => {}); view.unmount(); });
    }
  });
}

function walletRequest() {
  const reply = Promise.withResolvers<string>();
  const dispatched = Promise.withResolvers<void>();
  const address = `0x${'11'.repeat(20)}`;
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [address];
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_sendTransaction') { dispatched.resolve(); return reply.promise; }
    throw new Error(`Unexpected method: ${method}`);
  } };
  const operation = ethereumOperation(() => ({ address, provider }), { chainId: 1, chainName: 'Ethereum', walletRpcUrl: '', explorerUrl: '' });
  return { reply, dispatched, operation, transaction: { to: address, data: '0x', value: '0x0', chainId: 1 } };
}

for (const outcome of ['confirmed', 'rejected'] as const) {
  test(`root recovery waits for a ${outcome} Ethereum request after its page unmounts`, async t => {
    clock(t);
    const rig = walletRequest();
    const hash = `0x${'ab'.repeat(32)}`;
    let savedHash: string | undefined;
    function PurchasePage() {
      useLayoutEffect(() => () => rig.operation.dispose(), []);
      return null;
    }
    const FailedRoute = lazy(routeLoader(async () => { throw new TypeError('Chunk unavailable'); }));
    const view = render(createElement(PurchasePage));
    const submission = rig.operation.send(rig.transaction).then(result => {
      if (result.status === 'submitted') savedHash = result.hash;
    });
    try {
      await act(async () => { await rig.dispatched.promise; });
      await act(async () => {
        view.rerender(createElement(LazyRoute, { children: createElement(FailedRoute) }));
      });
      await act(async () => { t.mock.timers.tick(60_000); });
      assert.equal(bridge.reloads, 0);
      assert.equal(savedHash, undefined);
      await act(async () => {
        if (outcome === 'confirmed') rig.reply.resolve(hash);
        else rig.reply.reject(Object.assign(new Error('Rejected'), { code: 4001 }));
        await submission;
      });
      assert.equal(savedHash, outcome === 'confirmed' ? hash : undefined);
      await act(async () => { t.mock.timers.tick(1_000); });
      assert.equal(bridge.reloads, 1);
    } finally {
      await act(async () => { rig.reply.resolve(hash); await submission; view.unmount(); rig.operation.dispose(); });
    }
  });
}

test('route recovery waits for the post-dispatch journal write before disposal', async t => {
  clock(t);
  const rig = walletRequest();
  const persisted = Promise.withResolvers<void>();
  const hash = `0x${'ab'.repeat(32)}`;
  let savedHash: string | undefined;
  const submission = rig.operation.send(rig.transaction).then(async result => {
    assert.equal(result.status, 'submitted');
    await persisted.promise;
    savedHash = result.hash;
  }).finally(() => rig.operation.dispose());
  const FailedRoute = lazy(routeLoader(async () => { throw new TypeError('Chunk unavailable'); }));
  try {
    await act(async () => {
      render(createElement(LazyRoute, { children: createElement(FailedRoute) }));
      await rig.dispatched.promise;
      rig.reply.resolve(hash);
    });
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.equal(bridge.reloads, 0);
    assert.equal(savedHash, undefined);
    await act(async () => { persisted.resolve(); await submission; });
    assert.equal(savedHash, hash);
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.equal(bridge.reloads, 1);
  } finally {
    await act(async () => { rig.reply.resolve(hash); persisted.resolve(); await submission; });
  }
});
