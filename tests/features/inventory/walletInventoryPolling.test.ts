import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { createElement, type PropsWithChildren } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { resolvePreorderInventoryAssets, upsertPreorderRecovery } from '../../../src/lib/preorderRecovery.ts';
import { registerRecentExpectedInventoryAssets } from '../../../src/lib/recentExpectedInventoryAssets.ts';
import { SHOP_INVENTORY_STREAM_TYPE } from '../../../shared/shopApi.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { WalletContext } = await import('@solana/wallet-adapter-react');
const { useInventory } = await import('../../../src/hooks/useInventory.ts');
const { usePendingOpenBoxes } = await import('../../../src/hooks/usePendingOpenBoxes.ts');
const { useStripeCheckoutInventoryRecovery } = await import('../../../src/hooks/useStripeCheckoutInventoryRecovery.ts');
const { useShopInventoryQueries } = await import('../../../src/shop/inventory/useShopInventoryQueries.ts');
const { useShopInventorySource, useShopInventoryMaintenance } = await import('../../../src/shop/inventory/useShopInventorySource.ts');
const { revokePreorderInventoryAssets } = await import('../../../src/lib/inventoryQuery.ts');

const address = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed)).toBase58();
const owner = address(1);
const pack = { id: address(2), dropId: 'mi_note_cards', kind: 'box', name: 'Pack #1', boxId: '1' };
const pending = { dropId: pack.dropId, pendingPda: address(3), boxAssetId: pack.id, dudeAssetIds: [address(4), address(5)] };
const preorder = { id: address(7), dropId: 'mi_note_cards_devnet', kind: 'preorder', name: 'Preorder #1', preorderId: 1 };
const page = (items: unknown[]) => new TextEncoder().encode(JSON.stringify({ ok: true, items }) + '\n');
afterEach(() => {
  cleanup();
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  Reflect.deleteProperty(document, 'visibilityState');
});
after(() => dom.window.close());

function setup(t: TestContext, { retry = false, mockTimeouts = false }: { retry?: boolean | number; mockTimeouts?: boolean } = {}) {
  t.mock.timers.enable({ apis: mockTimeouts ? ['Date', 'setInterval', 'setTimeout'] : ['Date', 'setInterval'], now: Date.now() });
  const client = new QueryClient({ defaultOptions: { queries: { retry, gcTime: Infinity } } });
  const wallet = {
    autoConnect: false, wallets: [], wallet: null, publicKey: new PublicKey(owner) as PublicKey | null,
    connecting: false, connected: true, disconnecting: false,
    select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  };
  const wrap = (queryClient = client) => ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: queryClient },
    createElement(WalletContext.Provider, { value: wallet }, children));
  const counts = { inventory: 0, pending: 0 };
  const responses = { inventory: [] as typeof pack[], pending: [] as typeof pending[], fail: false, stream: false };
  const network = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const key = String(input).endsWith('/inventory') ? 'inventory' : 'pending';
    counts[key]++;
    if (responses.fail) return Response.json({ ok: false, error: 'provider-timeout' }, { status: 504 });
    if (key === 'inventory' && responses.stream) {
      return new Response([responses.inventory, [preorder]].map(items => JSON.stringify({ ok: true, items }) + '\n').join(''),
        { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } });
    }
    return Response.json({ ok: true, items: responses[key] });
  });
  type Scope = { walletOwner?: string; includeDevnet?: boolean };
  const mount = (initialProps: Scope = {}, queryClient = client) => renderHook(({ walletOwner = owner, includeDevnet }: Scope) => ({
    inventory: useInventory(walletOwner, { includeDevnet, useRecentExpectedAssets: true, usePreorderRecovery: false }),
    pending: usePendingOpenBoxes(walletOwner, { includeDevnet }),
  }), { initialProps, wrapper: wrap(queryClient) });
  const tick = async (ms: number) => act(async () => {
    t.mock.timers.tick(ms);
    if (!mockTimeouts) await new Promise(resolve => setTimeout(resolve, 0));
  });
  const cachedIds = () => client.getQueryData<{ id: string }[]>(['inventory', owner, false])?.map(item => item.id);
  return { mount, tick, counts, responses, client, cachedIds, network, wallet, wrapper: wrap() };
}

test('reconnecting a restored owner immediately retries unresolved mint hints without changing query scope', async t => {
  const { mount, tick, counts, network, wallet } = setup(t);
  wallet.connected = false;
  wallet.publicKey = null;
  registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [pack.id]);
  const view = mount();
  await tick(0);
  const bodies = () => network.mock.calls.filter(call => String(call.arguments[0]).endsWith('/inventory'))
    .map(call => JSON.parse(String(call.arguments[1]?.body)));
  assert.deepEqual(bodies(), [{ owner }]);
  wallet.connected = true;
  wallet.publicKey = new PublicKey(owner);
  view.rerender({});
  await tick(0);
  assert.deepEqual(bodies(), [{ owner }, { owner, expectedAssetIds: { 'mainnet-beta': [pack.id] } }]);
  await tick(45_000);
  assert.deepEqual(counts, { inventory: 3, pending: 1 });
});

test('only a mint refresh can finish on a validated mainnet preview while optional preorders continue', async t => {
  const { mount, tick, network, client, cachedIds } = setup(t);
  const view = mount();
  await tick(0);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  network.mock.mockImplementation(async () => new Response(
    new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } }),
    { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } },
  ));
  const key = ['inventory', owner, false];
  registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [pack.id]);
  let mintReady = false;
  const mint = view.result.current.inventory.refreshInventoryAfterMint().then(() => { mintReady = true; });
  await tick(0);
  assert.equal(mintReady, false);
  controller.enqueue(page([pack]));
  await tick(0);
  assert.equal(mintReady, true);
  assert.equal(client.getQueryState(key)?.fetchStatus, 'fetching');
  assert.deepEqual(cachedIds(), [pack.id]);
  controller.enqueue(page([preorder]));
  await tick(0);
  assert.deepEqual(cachedIds(), [pack.id, address(7)]);
  const before = client.getQueryState(key)!;
  await tick(1_000);
  let refreshed = false;
  const full = view.result.current.inventory.refetch().then(() => { refreshed = true; });
  await tick(0);
  controller.enqueue(page([pack]));
  await tick(50);
  const preview = { state: client.getQueryState(key)!, refreshed, ids: cachedIds() };
  controller.enqueue(page([]));
  controller.close();
  await act(async () => { await Promise.all([mint, full]); });
  assert.equal(preview.refreshed, false);
  assert.deepEqual(preview.ids, [pack.id, address(7)]);
  assert.equal(preview.state.dataUpdatedAt, before.dataUpdatedAt);
  assert.equal(preview.state.dataUpdateCount, before.dataUpdateCount);
  assert.equal(client.getQueryState(key)?.dataUpdateCount, before.dataUpdateCount + 1);
  assert.ok(client.getQueryState(key)!.dataUpdatedAt > before.dataUpdatedAt);
  assert.equal(refreshed, true);
  assert.equal(client.getQueryState(key)?.status, 'success');
  assert.deepEqual(cachedIds(), [pack.id]);
});

test('a lost devnet frame retries after 45 seconds and only a complete scan clears cached preorders', async t => {
  const { mount, tick, network, client, cachedIds } = setup(t, { retry: 3 });
  const key = ['inventory', owner, false];
  const frame = (items: unknown[]) => JSON.stringify({ ok: true, items }) + '\n';
  const headers = { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE };
  let inventoryCalls = 0;
  network.mock.mockImplementation(async (input: RequestInfo | URL) => {
    if (!String(input).endsWith('/inventory')) return Response.json({ ok: true, items: [] });
    const call = inventoryCalls++;
    if (call === 0) return new Response(frame([]), { headers });
    if (call === 1) return new Response(frame([]) + frame([preorder]), { headers });
    if (call === 2) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame([pack]))); },
      pull(controller) { controller.error(new Error('connection lost')); },
    }), { headers });
    return new Response(frame([pack]) + frame([]), { headers });
  });
  const view = mount();
  await tick(0);
  assert.equal(client.getQueryState(key)?.status, 'error');
  await tick(44_999);
  assert.equal(inventoryCalls, 1);
  await tick(1);
  assert.deepEqual(cachedIds(), [preorder.id]);
  await act(async () => { await view.result.current.inventory.refetch(); });
  assert.equal(client.getQueryState(key)?.status, 'error');
  assert.deepEqual(cachedIds(), [pack.id, preorder.id]);
  await tick(45_000);
  assert.equal(inventoryCalls, 4);
  assert.equal(client.getQueryState(key)?.status, 'success');
  assert.deepEqual(cachedIds(), [pack.id]);
});

test('a legacy JSON mint refresh waits for the complete inventory response', async t => {
  const { mount, tick, network, client, cachedIds } = setup(t);
  const view = mount();
  await tick(0);
  const response = Promise.withResolvers<Response>();
  network.mock.mockImplementation(async () => response.promise);
  let ready = false;
  const mint = view.result.current.inventory.refreshInventoryAfterMint().then(() => { ready = true; });
  await tick(0);
  assert.equal(ready, false);
  await act(async () => {
    response.resolve(Response.json({ ok: true, items: [pack] }));
    await mint;
  });
  assert.equal(ready, true);
  assert.equal(client.getQueryState(['inventory', owner, false])?.fetchStatus, 'idle');
  assert.deepEqual(cachedIds(), [pack.id]);
});

test('unchanged wallets refresh every five minutes, pause while hidden, and refresh on focus', async t => {
  const { mount, tick, counts, responses, cachedIds } = setup(t);
  responses.stream = true;
  responses.inventory = [pack];
  const hook = mount();
  await tick(0);
  assert.deepEqual(cachedIds(), [pack.id, address(7)]);
  assert.deepEqual(counts, { inventory: 1, pending: 1 });
  await tick(299_999);
  assert.deepEqual(counts, { inventory: 1, pending: 1 });
  await tick(1);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  await tick(299_999);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await tick(300_001);
  window.dispatchEvent(new dom.window.Event('focus'));
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => {
    document.dispatchEvent(new dom.window.Event('visibilitychange', { bubbles: true }));
    window.dispatchEvent(new dom.window.Event('focus'));
  });
  assert.deepEqual(counts, { inventory: 3, pending: 3 });
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.deepEqual(counts, { inventory: 4, pending: 4 });
  hook.unmount();
  window.dispatchEvent(new dom.window.Event('focus'));
  await tick(300_000);
  assert.deepEqual(counts, { inventory: 4, pending: 4 });
});

function useShopInventoryForWallet(wallet: string) {
  const queries = useShopInventoryQueries(wallet, false, false);
  const source = useShopInventorySource({
    ...queries, owner: wallet, connectedWallet: wallet, localAccountWallet: wallet, isViewerMode: false,
    requireKnownDropConfig: () => assert.fail('Unexpected drop lookup'),
  });
  useShopInventoryMaintenance(source, { inventoryView: queries.inventory, pendingOpenBoxesView: queries.pendingOpenBoxes, revealOverlay: null });
  return source;
}

for (const finishFirst of ['mint', 'preorder']) test(`mint and preorder share one inventory poll until both settle (${finishFirst} first)`, async t => {
  installBrowserLocks(t);
  const { wrapper, tick, counts, responses } = setup(t);
  const view = renderHook(useShopInventoryForWallet, { initialProps: owner, wrapper });
  await tick(0);
  await act(async () => { view.result.current.actions.addLocalMintedBoxes(1, pack.dropId, [pack.id]); });
  assert.equal(counts.inventory, 2);
  await tick(1_000);
  await act(async () => upsertPreorderRecovery({
    orderId: 'polling-order', preorderId: 'mi_note_cards', buyer: owner, ethereumAddress: null,
    cardIds: [1], assets: [{ id: 1, address: preorder.id }], status: 'succeeded', expiresAtMs: 1,
    signature: '1'.repeat(64), confirmedSlot: 100,
  }));
  assert.ok(view.result.current.queries.inventory.some(item => item.id === preorder.id));
  assert.equal(counts.inventory, 2);
  await tick(2_000);
  assert.equal(counts.inventory, 3);
  await tick(1_000);
  assert.equal(counts.inventory, 3);
  const resolvePreorder = () => act(async () => resolvePreorderInventoryAssets(owner, [preorder.id]));
  if (finishFirst === 'mint') responses.inventory = [pack];
  else await resolvePreorder();
  await tick(2_000);
  await tick(0);
  assert.equal(counts.inventory, 4);
  assert.equal(view.result.current.localMintedBoxes.length, finishFirst === 'mint' ? 0 : 1);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await tick(3_000);
  assert.equal(counts.inventory, 4);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')); });
  assert.equal(counts.inventory, 5);
  if (finishFirst === 'preorder') responses.inventory = [pack];
  await tick(3_000);
  await tick(0);
  assert.equal(counts.inventory, 6);
  if (finishFirst === 'mint') await resolvePreorder();
  assert.equal(view.result.current.localMintedBoxes.length, 0);
  await tick(44_999);
  assert.equal(counts.inventory, 6);
  await tick(1);
  assert.equal(counts.inventory, 7);
});

test('inventory reconciliation shares in-flight reads and releases polling on wallet changes and unmount', async t => {
  const { wrapper, tick, network, counts, wallet } = setup(t);
  const view = renderHook(useShopInventoryForWallet, { initialProps: owner, wrapper });
  await tick(0);
  const held = Promise.withResolvers<Response>();
  network.mock.mockImplementationOnce(() => held.promise);
  act(() => { view.result.current.actions.addLocalMintedBoxes(1, pack.dropId, [pack.id]); });
  await tick(6_000);
  assert.equal(network.mock.callCount(), 3);
  assert.equal(network.mock.calls[2].arguments[1]?.signal?.aborted, false);
  await act(async () => held.resolve(Response.json({ ok: true, items: [] })));
  wallet.publicKey = new PublicKey(address(6));
  view.rerender(address(6));
  await tick(0);
  await tick(45_000);
  assert.equal(counts.inventory, 2);
  view.unmount();
  await tick(300_000);
  assert.equal(counts.inventory, 2);
});

test('pending box polls only rerender the shop when the boxes change', async t => {
  const { wrapper, tick, responses, network, client } = setup(t);
  responses.pending = [pending];
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useShopInventoryQueries(owner, false, true);
  }, { wrapper });
  const poll = async (ms: number) => {
    await tick(ms);
    await tick(0);
  };
  await poll(0);
  assert.equal(result.current.pendingOpenBoxesSuccess, true);
  assert.deepEqual(result.current.pendingOpenBoxes, [pending]);
  const initialRenders = renders;
  const response = Promise.withResolvers<Response>();
  network.mock.mockImplementationOnce(() => response.promise);
  const key = ['pendingOpenBoxes', owner, false];
  await poll(20_000);
  const inFlight = { status: client.getQueryState(key)?.fetchStatus, renders };
  await act(async () => response.resolve(Response.json({ ok: true, items: [pending] })));
  await tick(0);
  assert.deepEqual(inFlight, { status: 'fetching', renders: initialRenders });
  assert.equal(client.getQueryState(key)?.fetchStatus, 'idle');
  assert.equal(renders, initialRenders);
  responses.pending = [];
  await poll(20_000);
  assert.deepEqual(result.current.pendingOpenBoxes, []);
});

test('explicit refreshes stay fast through delayed indexing then return to idle', async t => {
  const { mount, tick, counts } = setup(t);
  const { result } = mount();
  await tick(0);
  await act(async () => {
    await Promise.all([result.current.inventory.refetch(), result.current.pending.refetch()]);
  });
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 2, pending: 3 });
  await tick(20_000);
  await tick(5_000);
  assert.deepEqual(counts, { inventory: 3, pending: 4 });
  for (let i = 0; i < 20; i++) await tick(5_000);
  assert.deepEqual(counts, { inventory: 5, pending: 8 });
  await tick(120_000);
  assert.deepEqual(counts, { inventory: 5, pending: 8 });
});

test('explicit refreshes still pick up delayed items after switching to devnet and back', async t => {
  const { mount, tick, responses, client, cachedIds } = setup(t);
  const view = mount();
  await tick(0);
  await act(async () => {
    await Promise.all([view.result.current.inventory.refetch(), view.result.current.pending.refetch()]);
  });
  view.rerender({ includeDevnet: true });
  await tick(0);
  view.rerender({ includeDevnet: false });
  await tick(0);
  responses.inventory = [pack];
  responses.pending = [pending];
  const cachedBoxes = () => client.getQueryData(['pendingOpenBoxes', owner, false]);
  await tick(19_999);
  assert.deepEqual(cachedBoxes(), []);
  await tick(1);
  assert.deepEqual(cachedBoxes(), [pending]);
  await tick(24_999);
  assert.deepEqual(cachedIds(), []);
  await tick(1);
  assert.deepEqual(cachedIds(), [pack.id]);
});

test('returning to a cached network detects changed holdings and cleared pending boxes without an action', async t => {
  const { mount, tick, counts, responses, client, cachedIds } = setup(t);
  responses.pending = [pending];
  const view = mount();
  await tick(0);
  responses.inventory = [pack];
  responses.pending = [];
  view.rerender({ includeDevnet: true });
  await tick(0);
  view.rerender({ includeDevnet: false });
  await tick(0);
  assert.deepEqual(cachedIds(), [pack.id]);
  assert.deepEqual(client.getQueryData(['pendingOpenBoxes', owner, false]), []);
  await tick(19_999);
  assert.deepEqual(counts, { inventory: 3, pending: 3 });
  await tick(1);
  assert.deepEqual(counts, { inventory: 3, pending: 4 });
  await tick(24_999);
  assert.deepEqual(counts, { inventory: 3, pending: 5 });
  await tick(1);
  assert.deepEqual(counts, { inventory: 4, pending: 5 });
});

test('preorder revocation after a failed first read keeps polling after an empty refresh', async t => {
  const { mount, tick, responses, client, cachedIds, counts } = setup(t);
  responses.fail = true;
  mount();
  await tick(0);
  assert.equal(client.getQueryState(['inventory', owner, false])?.status, 'error');
  responses.fail = false;
  await act(async () => { await revokePreorderInventoryAssets(client, owner, [address(7)]); });
  assert.deepEqual(cachedIds(), []);
  responses.inventory = [pack];
  await tick(44_999);
  assert.equal(counts.inventory, 2);
  await tick(1);
  assert.deepEqual(cachedIds(), [pack.id]);
});

test('invalidating in-flight first reads keeps both wallet queries polling fast after success', async t => {
  const { mount, client, counts, tick } = setup(t);
  mount();
  assert.equal(client.getQueryState(['inventory', owner, false])?.status, 'pending');
  await act(async () => { await client.invalidateQueries(); });
  assert.deepEqual(counts, { inventory: 1, pending: 1 });
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 1, pending: 2 });
  await tick(20_000);
  await tick(5_000);
  assert.deepEqual(counts, { inventory: 2, pending: 3 });
});

function useCheckoutInventory(recovered: boolean, includeDevnet = false) {
  useShopInventoryQueries(owner, includeDevnet, false);
  return useStripeCheckoutInventoryRecovery({ owner, recoveredProfile: recovered ? { owner, key: 'checkout' } : null });
}

function setupHeldInventory(t: TestContext) {
  const context = setup(t, { mockTimeouts: true });
  const reads: { init?: RequestInit; resolve: (response: Response) => void }[] = [];
  context.network.mock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/inventory')) return Response.json({ ok: true, items: [] });
    const response = Promise.withResolvers<Response>();
    reads.push({ init, resolve: response.resolve });
    return response.promise;
  });
  const releaseStale = (items: unknown[]) => act(async () => {
    for (const read of reads.slice(0, -1)) {
      assert.ok(read.init?.signal?.aborted);
      read.resolve(Response.json({ ok: true, items }));
    }
  });
  return { ...context, reads, releaseStale };
}

test('unchanged inventory does not rerender the shop during a background refresh', async t => {
  const { client, reads, tick, wrapper } = setupHeldInventory(t);
  const key = ['inventory', owner, false];
  client.setQueryData(key, []);
  client.setQueryData(['pendingOpenBoxes', owner, false], []);
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useShopInventoryQueries(owner, false, true);
  }, { wrapper });
  await tick(1);
  await act(async () => reads[0].resolve(Response.json({ ok: true, items: [] })));
  await tick(1);
  const baseline = renders;
  const refresh = result.current.refetchInventory();
  await tick(1);
  assert.equal(client.getQueryState(key)?.fetchStatus, 'fetching');
  assert.equal(renders, baseline);
  await act(async () => {
    reads[1].resolve(Response.json({ ok: true, items: [] }));
    await refresh;
  });
  await tick(1);
  assert.equal(client.getQueryState(key)?.fetchStatus, 'idle');
  assert.equal(renders, baseline);
});

test('overlapping mint refreshes share the latest valid preview even when the cache stays empty', async t => {
  const { client, mount, reads, releaseStale, tick } = setupHeldInventory(t);
  const key = ['inventory', owner, false];
  client.setQueryData(key, []);
  const view = mount();
  await tick(1);
  const before = client.getQueryState(key)!.dataUpdateCount;
  let ready = 0;
  const refresh = () => view.result.current.inventory.refreshInventoryAfterMint().then(() => { ready++; });
  const mints = [refresh(), refresh()];
  await releaseStale([pack]);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  reads.at(-1)!.resolve(new Response(new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } }),
    { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } }));
  await tick(1);
  assert.equal(ready, 0);
  controller.enqueue(page([]));
  await tick(1);
  assert.equal(ready, 2);
  assert.equal(client.getQueryState(key)?.dataUpdateCount, before);
  assert.equal(client.getQueryState(key)?.fetchStatus, 'fetching');
  controller.enqueue(page([]));
  controller.close();
  await act(async () => { await Promise.all(mints); });
});

for (const cached of [false, true]) {
  const cache = cached ? 'cached' : 'no';
  for (const format of ['stream', 'JSON']) test(`a mint waits for Stripe's replacement ${format} with ${cache} inventory`, async t => {
    const { wrapper, tick, client, cachedIds, reads, releaseStale } = setupHeldInventory(t);
    const key = ['inventory', owner, false];
    if (cached) client.setQueryData(key, []);
    const view = renderHook((recovered: boolean) => {
      const query = useShopInventoryQueries(owner, false, false);
      const recovering = useStripeCheckoutInventoryRecovery({
        owner, recoveredProfile: recovered ? { owner, key: 'checkout' } : null,
      });
      return { recovering, refreshInventoryAfterMint: query.refreshInventoryAfterMint };
    }, { initialProps: false, wrapper });
    await tick(1);
    registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [pack.id]);
    let ready = false;
    const mint = view.result.current.refreshInventoryAfterMint().then(() => { ready = true; });
    await tick(1);
    assert.equal(reads.length, 2);
    assert.equal(ready, false);
    view.rerender(true);
    await tick(1);
    assert.equal(reads.length, 3);
    const replacement = reads[2];
    assert.deepEqual(JSON.parse(String(replacement.init?.body)).expectedAssetIds, { 'mainnet-beta': [pack.id] });
    await releaseStale([]);
    assert.equal(ready, false);
    assert.deepEqual(cachedIds(), cached ? [] : undefined);
    if (format === 'stream') {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      replacement.resolve(new Response(new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } }),
        { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } }));
      await tick(1);
      assert.equal(ready, false);
      controller.enqueue(page([pack]));
      await tick(1);
      assert.equal(ready, true);
      assert.deepEqual(cachedIds(), [pack.id]);
      assert.equal(client.getQueryState(key)?.fetchStatus, 'fetching');
      assert.equal(view.result.current.recovering, true);
      controller.enqueue(page([preorder]));
      controller.close();
    } else {
      replacement.resolve(Response.json({ ok: true, items: [pack, preorder] }));
    }
    await tick(1);
    assert.equal(ready, true);
    await mint;
    assert.deepEqual(cachedIds(), [pack.id, preorder.id]);
    assert.equal(view.result.current.recovering, false);
  });

  for (const shared of [true, false]) test(`preorder rollback during Stripe recovery ${shared ? 'at' : 'after'} mount with ${cache} inventory`, async t => {
    const { wrapper, tick, network, client, cachedIds, reads, releaseStale } = setupHeldInventory(t);
    const warn = t.mock.method(console, 'warn', () => undefined);
    if (cached) client.setQueryData(['inventory', owner, false], [preorder]);
    const view = renderHook(useCheckoutInventory, { initialProps: shared, wrapper });
    await tick(1);
    if (!shared) {
      view.rerender(true);
      await tick(1);
    }
    assert.equal(view.result.current, true);
    assert.equal(reads.length, shared ? 1 : 2);
    const rollback = revokePreorderInventoryAssets(client, owner, [preorder.id]);
    await tick(1);
    const requests = network.mock.callCount();
    assert.equal(reads.length, shared ? 2 : 3);
    const replacement = reads.at(-1)!;
    await releaseStale([preorder]);
    await tick(5_000);
    assert.deepEqual({
      recovering: view.result.current,
      warnings: warn.mock.callCount(),
      extraRequests: network.mock.callCount() - requests,
    }, { recovering: true, warnings: 0, extraRequests: 0 });
    assert.deepEqual(cachedIds(), cached ? [] : undefined);
    await act(async () => {
      replacement.resolve(Response.json({ ok: true, items: [pack] }));
      await rollback;
    });
    await tick(1);
    assert.equal(view.result.current, false);
    assert.deepEqual(cachedIds(), [pack.id]);
  });
}

test('a newer pre-checkout devnet cache cannot settle Stripe recovery after both network reads fail', async t => {
  const { wrapper, tick, client, reads } = setupHeldInventory(t);
  t.mock.method(console, 'warn', () => undefined);
  client.setQueryData(['inventory', owner, false], [], { updatedAt: Date.now() - 2_000 });
  client.setQueryData(['inventory', owner, true], [], { updatedAt: Date.now() - 1_000 });
  const view = renderHook((devnet: boolean) => useCheckoutInventory(true, devnet), { initialProps: false, wrapper });
  const fail = async (index: number) => {
    await act(async () => reads[index].resolve(Response.json({ ok: false, error: 'provider-timeout' }, { status: 504 })));
    await tick(0);
    assert.equal(view.result.current, true);
  };
  await tick(1);
  await fail(0);
  view.rerender(true);
  await tick(0);
  await fail(1);
  await tick(4_999);
  assert.equal(reads.length, 2);
  await tick(1);
  assert.equal(reads.length, 3);
  assert.partialDeepStrictEqual(JSON.parse(String(reads[2].init?.body)), { owner, includeDevnet: true });
  assert.equal(view.result.current, true);
  await act(async () => reads[2].resolve(Response.json({ ok: true, items: [pack] })));
  await tick(1);
  assert.equal(view.result.current, false);
});

for (const delay of [1, 5_001]) test(`a failed Stripe read does not interrupt a ${delay}ms refresh on the next network`, async t => {
  const { wrapper, tick, network, reads } = setupHeldInventory(t);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const view = renderHook((devnet: boolean) => useCheckoutInventory(true, devnet), { initialProps: false, wrapper });
  await tick(1);
  await act(async () => reads[0].resolve(Response.json({ ok: false, error: 'provider-timeout' }, { status: 504 })));
  await tick(1);
  assert.equal(warn.mock.callCount(), 1);
  view.rerender(true);
  await tick(1);
  const replacement = reads[1];
  const requests = network.mock.callCount();
  await tick(delay);
  assert.equal(view.result.current, true);
  assert.equal(replacement.init?.signal?.aborted, false);
  await act(async () => replacement.resolve(Response.json({ ok: true, items: [pack] })));
  await tick(1);
  assert.equal(view.result.current, false);
  await tick(5_000);
  assert.equal(network.mock.callCount(), requests);
});

for (const shared of [false, true]) {
  const timing = shared ? 'at mount' : 'after mount';
  for (const delay of [1, 5_001]) test(`Stripe recovery ${timing} follows a cached network switch with a ${delay}ms read`, async t => {
    const { wrapper, tick, network, client, reads, releaseStale } = setupHeldInventory(t);
    const warn = t.mock.method(console, 'warn', () => undefined);
    for (const devnet of [false, true]) {
      client.setQueryData(['inventory', owner, devnet], []);
      client.setQueryData(['pendingOpenBoxes', owner, devnet], []);
    }
    const view = renderHook(({ recovered, includeDevnet }) => useCheckoutInventory(recovered, includeDevnet),
      { initialProps: { recovered: shared, includeDevnet: false }, wrapper });
    await tick(1);
    if (!shared) {
      view.rerender({ recovered: true, includeDevnet: false });
      await tick(1);
    }
    assert.equal(view.result.current, true);
    assert.equal(reads.length, shared ? 1 : 2);
    view.rerender({ recovered: true, includeDevnet: true });
    await tick(1);
    assert.equal(reads.length, shared ? 2 : 3);
    const replacement = reads.at(-1)!;
    assert.partialDeepStrictEqual(JSON.parse(String(replacement.init?.body)), { owner, includeDevnet: true });
    const requests = network.mock.callCount();
    await releaseStale([]);
    await tick(delay);
    assert.equal(view.result.current, true);
    assert.equal(replacement.init?.signal?.aborted, false);
    await act(async () => replacement.resolve(Response.json({ ok: true, items: [pack] })));
    await tick(1);
    assert.equal(view.result.current, false);
    assert.deepEqual(client.getQueryData<{ id: string }[]>(['inventory', owner, true])?.map(item => item.id), [pack.id]);
    await tick(5_000);
    assert.deepEqual({
      extraRequests: network.mock.callCount() - requests,
      warnings: warn.mock.callCount(),
    }, { extraRequests: 0, warnings: 0 });
  });

  for (const cached of [false, true]) test(`Stripe recovery ${timing} waits for mint hints on reconnect with ${cached ? 'cached' : 'no'} inventory`, async t => {
    const { wrapper, tick, network, wallet, client, cachedIds, reads, releaseStale } = setupHeldInventory(t);
    const warn = t.mock.method(console, 'warn', () => undefined);
    wallet.connected = false;
    wallet.publicKey = null;
    registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [pack.id]);
    if (cached) client.setQueryData(['inventory', owner, false], []);
    const view = renderHook(useCheckoutInventory, { initialProps: shared, wrapper });
    await tick(1);
    if (!shared) {
      view.rerender(true);
      await tick(1);
    }
    assert.equal(view.result.current, true);
    assert.equal(reads.length, shared ? 1 : 2);
    assert.ok(reads.every(read => !JSON.parse(String(read.init?.body)).expectedAssetIds));
    wallet.connected = true;
    wallet.publicKey = new PublicKey(owner);
    view.rerender(true);
    await tick(1);
    await releaseStale([]);
    assert.equal(reads.length, shared ? 2 : 3);
    const replacement = reads.at(-1)!;
    assert.partialDeepStrictEqual(JSON.parse(String(replacement.init?.body)), { owner, expectedAssetIds: { 'mainnet-beta': [pack.id] } });
    assert.deepEqual(cachedIds(), cached ? [] : undefined);
    assert.equal(view.result.current, true);
    const requests = network.mock.callCount();
    await act(async () => replacement.resolve(Response.json({ ok: true, items: [pack] })));
    await tick(1);
    assert.equal(view.result.current, false);
    assert.deepEqual(cachedIds(), [pack.id]);
    await tick(5_000);
    assert.equal(network.mock.callCount(), requests);
    assert.equal(warn.mock.callCount(), 0);
  });
}

for (const cached of [false, true]) test(`Stripe recovery shares ${cached ? 'cached' : 'initial'} reads started with the recovered wallet`, async t => {
  const { wrapper, tick, counts, network, client } = setup(t);
  if (cached) {
    client.setQueryData(['inventory', owner, false], []);
    client.setQueryData(['pendingOpenBoxes', owner, false], []);
  }
  const view = renderHook(useCheckoutInventory, { initialProps: true, wrapper });
  await tick(0);
  assert.deepEqual(counts, { inventory: 1, pending: 1 });
  assert.ok(network.mock.calls.every(call => !call.arguments[1]?.signal?.aborted));
  assert.equal(view.result.current, false);
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 1, pending: 2 });
});

test('Stripe recovery waits for the surviving wallet reads across StrictMode effect replay', async t => {
  const { wrapper, tick, network, client } = setup(t);
  client.setQueryData(['inventory', owner, false], []);
  client.setQueryData(['pendingOpenBoxes', owner, false], []);
  const fresh = Promise.withResolvers<void>();
  const warn = t.mock.method(console, 'warn', () => undefined);
  network.mock.mockImplementation(async () => {
    await fresh.promise;
    return Response.json({ ok: true, items: [] });
  });
  const view = renderHook(useCheckoutInventory, { initialProps: true, wrapper, reactStrictMode: true });
  await tick(0);
  assert.equal(view.result.current, true);
  assert.equal(network.mock.calls.filter(call => !call.arguments[1]?.signal?.aborted).length, 2);
  await act(async () => fresh.resolve());
  assert.equal(view.result.current, false);
  assert.equal(warn.mock.callCount(), 0);
});

test('Stripe recovery keeps new devnet queries polling for the recovered wallet', async t => {
  const { wrapper, tick, counts, mount } = setup(t);
  const checkout = renderHook(useCheckoutInventory, { initialProps: true, wrapper });
  await tick(0);
  checkout.unmount();
  mount({ includeDevnet: true });
  await tick(0);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 2, pending: 3 });
  await tick(25_000);
  assert.deepEqual(counts, { inventory: 3, pending: 4 });
});

test('Stripe polling expires after two minutes and stays local to the owner and query client', async t => {
  const { wrapper, tick, counts, mount, client } = setup(t);
  const checkout = renderHook(useCheckoutInventory, { initialProps: true, wrapper });
  await tick(0);
  checkout.unmount();
  mount({ walletOwner: address(6) });
  mount({}, new QueryClient({ defaultOptions: client.getDefaultOptions() }));
  await tick(0);
  await tick(45_000);
  assert.deepEqual(counts, { inventory: 3, pending: 3 });
  await tick(75_001);
  mount({ includeDevnet: true });
  await tick(0);
  await tick(45_000);
  assert.deepEqual(counts, { inventory: 4, pending: 4 });
});

test('returning to a cached network after Stripe polling expires refreshes once and stays idle', async t => {
  const { mount, tick, counts, wrapper } = setup(t);
  const devnet = mount({ includeDevnet: true });
  await tick(0);
  devnet.unmount();
  const checkout = renderHook(useCheckoutInventory, { initialProps: true, wrapper });
  await tick(0);
  checkout.unmount();
  await tick(120_001);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  mount({ includeDevnet: true });
  await tick(0);
  assert.deepEqual(counts, { inventory: 3, pending: 3 });
  await tick(299_999);
  assert.deepEqual(counts, { inventory: 3, pending: 3 });
  await tick(1);
  assert.deepEqual(counts, { inventory: 4, pending: 4 });
});

for (const cached of [false, true]) test(`Stripe recovery restarts fast polling after errors with ${cached ? 'cached' : 'no'} inventory`, async t => {
  const { wrapper, tick, network, counts, client, cachedIds } = setup(t);
  const inventoryKey = ['inventory', owner, false];
  const boxesKey = ['pendingOpenBoxes', owner, false];
  if (cached) {
    client.setQueryData(inventoryKey, []);
    client.setQueryData(boxesKey, []);
  }
  const frame = (items: unknown[]) => JSON.stringify({ ok: true, items }) + '\n';
  network.mock.mockImplementation(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/inventory')) {
      const call = ++counts.inventory;
      return new Response(frame(call >= 3 ? [pack] : []) + (call === 1 ? '' : frame([])),
        { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } });
    }
    if (++counts.pending === 1) return Response.json({ ok: false, error: 'provider-timeout' }, { status: 504 });
    return Response.json({ ok: true, items: [] });
  });
  const view = renderHook(useCheckoutInventory, { initialProps: false, wrapper });
  await tick(0);
  assert.equal(client.getQueryState(inventoryKey)?.status, 'error');
  assert.equal(client.getQueryState(boxesKey)?.status, 'error');
  view.rerender(true);
  await tick(0);
  assert.equal(view.result.current, false);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  assert.deepEqual(cachedIds(), []);
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 2, pending: 3 });
  await tick(20_000);
  await tick(5_000);
  assert.deepEqual(counts, { inventory: 3, pending: 4 });
  assert.deepEqual(cachedIds(), [pack.id]);
});

for (const cached of [false, true]) test(`Stripe recovery replaces earlier ${cached ? 'cached' : 'initial'} reads once and waits for fresh inventory`, async t => {
  const { wrapper, tick, network, counts, cachedIds, client } = setup(t);
  if (cached) {
    client.setQueryData(['inventory', owner, false], []);
    client.setQueryData(['pendingOpenBoxes', owner, false], []);
  }
  const stale = Promise.withResolvers<void>();
  const inventory = Promise.withResolvers<void>();
  const boxes = Promise.withResolvers<void>();
  network.mock.mockImplementation(async (input: RequestInfo | URL) => {
    const key = String(input).endsWith('/inventory') ? 'inventory' : 'pending';
    if (++counts[key] === 1) {
      await stale.promise;
      return Response.json({ ok: true, items: [] });
    }
    await (key === 'inventory' ? inventory : boxes).promise;
    return Response.json({ ok: true, items: key === 'inventory' ? [pack] : [] });
  });
  const view = renderHook(useCheckoutInventory, { initialProps: false, wrapper });
  await tick(1);
  assert.deepEqual(counts, { inventory: 1, pending: 1 });
  view.rerender(true);
  view.rerender(true);
  await act(async () => stale.resolve());
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  assert.ok(network.mock.calls.slice(0, 2).every(call => call.arguments[1]?.signal?.aborted));
  assert.deepEqual(cachedIds(), cached ? [] : undefined);
  assert.equal(view.result.current, true);
  await act(async () => inventory.resolve());
  assert.equal(view.result.current, false);
  assert.deepEqual(cachedIds(), [pack.id]);
  await act(async () => boxes.resolve());
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 2, pending: 3 });
  await tick(20_000);
  await tick(5_000);
  assert.deepEqual(counts, { inventory: 3, pending: 4 });
});

test('Stripe recovery replaces an older inventory stream and a pending box retry', async t => {
  const { wrapper, tick, network, client, cachedIds, responses } = setup(t, { retry: 1 });
  const preview = new TextEncoder().encode(JSON.stringify({ ok: true, items: [pack] }) + '\n');
  network.mock.mockImplementationOnce(async () => new Response(
    new ReadableStream({ start(controller) { controller.enqueue(preview); } }),
    { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } },
  ));
  responses.fail = true;
  const view = renderHook(useCheckoutInventory, { initialProps: false, wrapper });
  await tick(1);
  assert.deepEqual(cachedIds(), [pack.id]);
  assert.equal(client.getQueryState(['inventory', owner, false])?.fetchStatus, 'fetching');
  assert.equal(client.getQueryState(['pendingOpenBoxes', owner, false])?.fetchFailureCount, 1);
  responses.fail = false;
  view.rerender(true);
  await tick(0);
  assert.equal(network.mock.callCount(), 4);
  assert.ok(network.mock.calls[0].arguments[1]?.signal?.aborted);
  assert.deepEqual(cachedIds(), []);
  assert.equal(client.getQueryState(['pendingOpenBoxes', owner, false])?.status, 'success');
  assert.equal(view.result.current, false);
});

test('pending boxes and unresolved mint hints stay fast across reloads and are scoped to the owner', async t => {
  const { mount, tick, counts, responses } = setup(t);
  registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [pack.id]);
  responses.pending = [pending];
  const view = mount();
  for (let i = 0; i < 37; i++) await tick(i === 0 ? 0 : 5_000);
  assert.deepEqual(counts, { inventory: 5, pending: 10 });
  responses.pending = [];
  view.rerender({ walletOwner: address(6) });
  await tick(0);
  await tick(90_000);
  assert.deepEqual(counts, { inventory: 6, pending: 11 });
});

test('changed holdings, failures and explicit invalidations keep their original retry cadence', async t => {
  const { mount, tick, counts, responses, client } = setup(t);
  responses.fail = true;
  mount();
  await tick(0);
  responses.fail = false;
  await tick(20_000);
  await tick(25_000);
  assert.deepEqual(counts, { inventory: 2, pending: 2 });
  responses.inventory = [pack];
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  await tick(45_000);
  assert.deepEqual(counts, { inventory: 4, pending: 3 });
  await act(async () => { await client.invalidateQueries({ queryKey: ['pendingOpenBoxes', owner] }); });
  await tick(20_000);
  assert.deepEqual(counts, { inventory: 4, pending: 5 });
});
