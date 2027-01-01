import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement, type ReactNode } from 'react';
import type { DeliveryOrderSummary } from '../../../shared/contracts.ts';
import { encodeDmxRedeem } from '../../../shared/ethereum/dmx.ts';
import type { DmxRedemptionPrepareRequest, DmxRedemptionPrepareResponse, DmxRedemptionStatus } from '../../../shared/ethereum/dmxRedemption.ts';
import { DMX_MAINNET_COLLECTION, dmxSalePaths, type DmxSaleChainId, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxStripeNetwork } from '../../../shared/ethereum/dmxStripe.ts';
import { ethereumAssetId } from '../../../shared/ethereum/protocol.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render, renderHook, waitFor, within } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider, notifyManager, defaultScheduler } = await import('@tanstack/react-query');
const { ethereumApi, EthereumApiError } = await import('../../../src/ethereum/api.ts');
const { saveEthereumSession } = await import('../../../src/ethereum/state.ts');
const { checkedDmxRedemption, dmxRedemptionApi, dmxRedemptionScope, dmxRedemptionStorageKey, readDmxRedemptionState, writeDmxRedemptionState } = await import('../../../src/ethereum/dmxRedemption.ts');
const { useDmxRedemption } = await import('../../../src/ethereum/useDmxRedemption.ts');
const { DmxRedemptionShipments } = await import('../../../src/ethereum/DmxRedemptionShipments.tsx');
const { default: DmxSalePage } = await import('../../../src/ethereum/DmxSalePage.tsx');
const { dmxControllerScope, dmxInventoryKey } = await import('../../../src/ethereum/dmxSale.ts');
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); window.localStorage.clear(); window.sessionStorage.clear(); });
after(() => dom.window.close());

const owner = '0x' + '1'.repeat(40);
const other = '0x' + '2'.repeat(40);
const hash = '0x' + 'ab'.repeat(32);
const address = { formatted: 'Buyer\n1 Main Street\nNew York, NY 10001\nUnited States', country: 'United States', countryCode: 'US', email: 'buyer@example.com' };
const requestId = '11111111-1111-4111-8111-111111111111';

function sale(chainId: DmxSaleChainId = 11155111): DmxSaleConfig {
  return { chainId, collectionAddress: chainId === 1 ? DMX_MAINNET_COLLECTION : '0x' + '3'.repeat(40),
    controllerAddress: '0x' + '4'.repeat(40), priceWei: '1000000000000000', maxQuantity: 15, remaining: 499, saleOpen: true };
}

function prepared(config: DmxSaleConfig, tokenIds = ['7', '8'], id = requestId): DmxRedemptionPrepareResponse {
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const quote = { orderId: 42, wallet: owner, recipient: owner, fee: 0 as const, deadline, configId: 0 as const };
  const signature = '0x' + 'ab'.repeat(65);
  return { orderId: 42, requestId: id, expiresAtMs: deadline * 1000, quote, signature,
    transaction: { to: config.collectionAddress, chainId: config.chainId, value: '0x0', data: encodeDmxRedeem(tokenIds.map(BigInt), [], quote, signature) } };
}

function fixture(t: TestContext, chainId: DmxSaleChainId = 11155111) {
  installBrowserLocks(t);
  const config = sale(chainId);
  const scope = dmxRedemptionScope(config, owner);
  const saved = { token: 'session', address: owner, chainId, dropId: dmxStripeNetwork(chainId).dropId, expiresAtMs: Date.now() + 3_600_000 };
  saveEthereumSession(scope, saved);
  const state = { sent: [] as Record<string, string>[], prepares: [] as DmxRedemptionPrepareRequest[], addresses: 0,
    status: null as DmxRedemptionStatus | null, orders: [] as DeliveryOrderSummary[], notices: [] as string[],
    walletChain: chainId, send: async () => hash, beforePrepare: async () => {}, alter: (value: DmxRedemptionPrepareResponse) => value };
  const wallet: EthereumWallet = { address: owner, ready: true, status: 'connected', providerAvailability: 'available', wallets: [], error: null,
    connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {},
    provider: { request: async ({ method, params }) => {
      if (method === 'eth_accounts') return [owner];
      if (method === 'eth_chainId') return '0x' + state.walletChain.toString(16);
      if (method === 'eth_estimateGas') return '0x30d40';
      if (method === 'eth_sendTransaction') {
        assert.ok(Array.isArray(params));
        const journal = readDmxRedemptionState(scope).active;
        assert.equal(journal?.attempted, true);
        assert.ok(journal?.prepared);
        state.sent.push(params[0] as Record<string, string>);
        return state.send();
      }
      throw new Error(method);
    } } };
  mockMethod(t, ethereumApi, 'profile', async () => ({ wallet: owner, addresses: [], email: address.email }));
  mockMethod(t, ethereumApi, 'saveAddress', async input => {
    state.addresses++;
    assert.notEqual(input.encrypted, address.formatted);
    return { address: { ...input, id: 'a'.repeat(20) } };
  });
  const shipments = mockMethod(t, ethereumApi, 'shipments', async () => ({ orders: state.orders, nextCursor: null }));
  const prepare = mockMethod(t, dmxRedemptionApi, 'prepare', async body => {
    state.prepares.push(body);
    const result = prepared(config, body.tokenIds, body.requestId);
    state.status ??= { chainId, orderId: 42, requestId: body.requestId, tokenIds: body.tokenIds, state: 'prepared',
      expiresAtMs: result.expiresAtMs, transactionHash: null, finalized: false, orderPublished: false };
    await state.beforePrepare();
    return state.alter(result);
  });
  const statusRead = mockMethod(t, dmxRedemptionApi, 'status', async () => {
    if (!state.status) throw new EthereumApiError(404, 'Not found');
    return state.status;
  });
  const confirm = mockMethod(t, dmxRedemptionApi, 'confirm', async () => {
    assert.ok(state.status);
    if (state.status.state === 'prepared') state.status = { ...state.status, state: 'pending', transactionHash: hash };
    return state.status;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const mount = () => renderHook(({ currentWallet }) => useDmxRedemption(config, currentWallet, message => state.notices.push(message)),
    { initialProps: { currentWallet: wallet }, wrapper });
  const finalize = () => {
    assert.ok(state.status);
    state.status = { ...state.status, state: 'confirmed', transactionHash: hash, finalized: true, orderPublished: true };
    state.orders = [{ dropId: saved.dropId, deliveryId: 42, status: 'ready_to_ship', createdAt: Date.now(),
      fulfillmentStatus: 'Preparing', items: state.status.tokenIds.map(id => ({ kind: 'dude', refId: Number(id) })) }];
  };
  return { config, scope, saved, wallet, state, client, wrapper, mount, finalize, prepare, statusRead, confirm, shipments };
}

test('prepared redemption validates exact selected-card calldata and zero-value holder receipt delivery', () => {
  const config = sale();
  const value = prepared(config);
  assert.deepEqual(checkedDmxRedemption(value, config, owner, ['7', '8'], requestId), value.transaction);
  for (const altered of [
    { ...value, requestId: 'other' }, { ...value, quote: { ...value.quote, recipient: other } },
    { ...value, transaction: { ...value.transaction, to: other } }, { ...value, transaction: { ...value.transaction, value: '0x1' } },
    { ...value, transaction: { ...value.transaction, data: encodeDmxRedeem([7], [], value.quote, value.signature) } },
    { ...value, transaction: { ...value.transaction, data: encodeDmxRedeem([7, 8], [778], value.quote, value.signature) } },
  ]) assert.throws(() => checkedDmxRedemption(altered, config, owner, ['7', '8'], requestId));
  assert.throws(() => checkedDmxRedemption(value, config, owner, Array.from({ length: 25 }, (_, i) => String(i + 1)), requestId));
});

test('dispatch rechecks the current wallet and rejects a quote that expired since preparation', t => {
  const config = sale();
  const value = prepared(config);
  const check = (wallet: string) => checkedDmxRedemption(value, config, wallet, ['7', '8'], requestId);
  assert.deepEqual(check(owner), value.transaction);
  assert.throws(() => check(other), /DMX service returned an invalid response/);
  t.mock.method(Date, 'now', () => value.expiresAtMs);
  assert.throws(() => check(owner), /DMX service returned an invalid response/);
});

test('redemption errors retain the shipment fallback and the rejected session token', async t => {
  const session = { token: 'session', address: owner, chainId: 11155111, dropId: 'divination_machina_x_testnet' as const, expiresAtMs: Date.now() + 60_000 };
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  await assert.rejects(dmxRedemptionApi.status({ chainId: 11155111, requestId, tokenIds: ['7'] }, session),
    error => error instanceof EthereumApiError && error.status === 401 && error.rejectedSessionToken === session.token &&
      error.message === 'Could not prepare your shipment. Please try again.');
});

test('status parser rejects foreign requests, selections, networks and unfinalized publication', async t => {
  const expected = { chainId: 11155111 as const, requestId, tokenIds: ['7'] };
  const value: DmxRedemptionStatus = { ...expected, orderId: 42, state: 'pending', expiresAtMs: Date.now() + 60_000,
    transactionHash: hash, finalized: false, orderPublished: false };
  let returned: unknown = value;
  t.mock.method(globalThis, 'fetch', async () => Response.json(returned));
  const session = { token: 'session', address: owner, chainId: 11155111, dropId: 'divination_machina_x_testnet' as const, expiresAtMs: Date.now() + 60_000 };
  assert.deepEqual(await dmxRedemptionApi.status(expected, session), value);
  for (const patch of [{ chainId: 1 }, { requestId: crypto.randomUUID() }, { tokenIds: ['8'] }, { orderPublished: true }, { transactionHash: 'bad' }]) {
    returned = { ...value, ...patch };
    await assert.rejects(dmxRedemptionApi.status(expected, session));
  }
});

for (const chainId of [11155111, 1] as const) {
  test(`one ${chainId} transaction burns the selected batch, persists recovery before dispatch and refreshes shipments`, async t => {
    const f = fixture(t, chainId);
    f.config.saleOpen = false;
    f.config.remaining = 0;
    const view = f.mount();
    await act(async () => { assert.equal(await view.result.current.submit(['8', '7'], address), true); });
    assert.equal(f.state.sent.length, 1);
    assert.equal(f.state.sent[0].value, '0x0');
    assert.equal(f.state.sent[0].to, f.config.collectionAddress);
    assert.equal(f.state.sent[0].chainId, '0x' + chainId.toString(16));
    assert.deepEqual(f.state.prepares[0].tokenIds, ['7', '8']);
    assert.ok(view.result.current.pendingIds.has(ethereumAssetId(chainId, f.config.collectionAddress, '7')));
    assert.doesNotMatch(JSON.stringify(readDmxRedemptionState(f.scope)), /Main Street|buyer@example/);
    await act(async () => { f.finalize(); await f.client.invalidateQueries({ queryKey: ['dmx-redemption-status', f.scope] }); });
    await waitFor(() => assert.equal(view.result.current.history.orders.length, 1));
    assert.equal(readDmxRedemptionState(f.scope).active, null);
    assert.deepEqual([...view.result.current.hiddenIds], ['7', '8']);
    assert.equal(f.state.sent.length, 1);
  });
}

for (const code of [4001, -32602]) test(`DMX wallet rejection ${code} allows retrying the same order without locking the cards`, async t => {
  const f = fixture(t);
  f.state.send = async () => { throw Object.assign(new Error('Rejected'), { code }); };
  const view = f.mount();
  await act(async () => { await assert.rejects(view.result.current.submit(['7'], address), /Rejected/); });
  const first = readDmxRedemptionState(f.scope).active!;
  assert.equal(first.attempted, false);
  assert.equal(view.result.current.pendingIds.size, 0);
  f.state.send = async () => hash;
  await act(async () => { await view.result.current.submit(['7'], address); });
  assert.equal(f.state.addresses, 1);
  assert.equal(f.state.prepares[0].requestId, f.state.prepares[1].requestId);
  assert.equal(f.state.sent.length, 2);
});

test('ambiguous wallet submission recovers by stable order after reload without resending', async t => {
  const f = fixture(t);
  f.state.send = async () => { throw new Error('Wallet disconnected after submission'); };
  let view = f.mount();
  await act(async () => { assert.equal(await view.result.current.submit(['7'], address), true); });
  assert.equal(readDmxRedemptionState(f.scope).active?.attempted, true);
  assert.equal(readDmxRedemptionState(f.scope).active?.transactionHash, undefined);
  view.unmount();
  f.finalize();
  view = f.mount();
  await waitFor(() => assert.equal(readDmxRedemptionState(f.scope).active, null));
  await waitFor(() => assert.equal(view.result.current.history.orders.length, 1));
  assert.equal(f.state.sent.length, 1);
});

test('a wallet switch during preparation preserves the original journal and sends nothing', async t => {
  const f = fixture(t);
  let release!: () => void;
  f.state.beforePrepare = () => new Promise<void>(resolve => { release = resolve; });
  const view = f.mount();
  let pending!: Promise<boolean>;
  await act(async () => { pending = view.result.current.submit(['7'], address); });
  await waitFor(() => assert.ok(release));
  view.rerender({ currentWallet: { ...f.wallet, address: other } });
  await act(async () => { release(); await assert.rejects(pending, /wallet changed/); });
  assert.equal(f.state.sent.length, 0);
  assert.equal(readDmxRedemptionState(f.scope).active?.attempted, false);
  assert.equal(view.result.current.journal, null);
});

test('a stale missing-order response cannot erase a shipment prepared by another tab', async t => {
  const f = fixture(t);
  writeDmxRedemptionState(f.scope, { burnedIds: [], active: { requestId, tokenIds: ['7'], addressId: 'a'.repeat(20),
    addressFingerprint: 'a'.repeat(64), createdAt: Date.now(), attempted: false } });
  const pendingRead = Promise.withResolvers<DmxRedemptionStatus>();
  f.statusRead.mock.mockImplementation(() => pendingRead.promise);
  const view = f.mount();
  await waitFor(() => assert.equal(f.statusRead.mock.calls.length, 1));
  const peerPrepared = prepared(f.config, ['7']);
  await act(async () => {
    const latest = readDmxRedemptionState(f.scope);
    writeDmxRedemptionState(f.scope, { ...latest, active: { ...latest.active!, prepared: peerPrepared } });
    pendingRead.reject(new EthereumApiError(404, 'Not found'));
  });
  await waitFor(() => assert.ok(view.result.current.statusError));
  assert.deepEqual(readDmxRedemptionState(f.scope).active?.prepared, peerPrepared);
  assert.equal(f.state.sent.length, 0);
});

test('a peer missing-order response preserves the live preparation until its creator sends', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const originalPrepare = dmxRedemptionApi.prepare;
  mockMethod(t, dmxRedemptionApi, 'prepare', async (...args) => {
    entered.resolve();
    await resume.promise;
    return originalPrepare(...args);
  });
  const creator = f.mount();
  let sending!: Promise<boolean>;
  await act(async () => {
    sending = creator.result.current.submit(['7'], address);
    await entered.promise;
  });
  const reserved = readDmxRedemptionState(f.scope).active;
  assert.ok(reserved);
  assert.equal(f.state.status, null);
  const peerClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(peerClient);
  const peer = renderHook(() => useDmxRedemption(f.config, f.wallet, () => {}), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: peerClient }, children),
  });
  await waitFor(() => assert.ok(peer.result.current.statusError instanceof EthereumApiError));
  assert.deepEqual(readDmxRedemptionState(f.scope).active, reserved);
  await act(async () => { resume.resolve(); assert.equal(await sending, true); });
  assert.equal(readDmxRedemptionState(f.scope).active?.requestId, reserved.requestId);
  assert.equal(readDmxRedemptionState(f.scope).active?.transactionHash, hash);
  await act(async () => { await assert.rejects(peer.result.current.submit(['7'], address), /still confirming/); });
  assert.equal(f.state.prepares.length, 1);
  assert.equal(f.state.sent.length, 1);
});

for (const changedDetails of [false, true]) {
  test(`an interrupted preparation ${changedDetails ? 'restarts with changed details' : 'resumes its saved request and address'} after reload`, async t => {
    const f = fixture(t);
    const originalPrepare = dmxRedemptionApi.prepare;
    let interrupted = true;
    mockMethod(t, dmxRedemptionApi, 'prepare', async (...args) => {
      if (interrupted) throw new Error('Connection lost');
      return originalPrepare(...args);
    });
    let view = f.mount();
    await act(async () => { await assert.rejects(view.result.current.submit(['7'], address), /Connection lost/); });
    const reserved = readDmxRedemptionState(f.scope).active;
    assert.ok(reserved);
    assert.equal(reserved.prepared, undefined);
    assert.equal(f.state.status, null);
    view.unmount();
    view = f.mount();
    await waitFor(() => assert.ok(view.result.current.statusError instanceof EthereumApiError));
    assert.deepEqual(readDmxRedemptionState(f.scope).active, reserved);
    interrupted = false;
    const tokenIds = changedDetails ? ['8'] : ['7'];
    const nextAddress = changedDetails ? { ...address, email: 'other@example.com' } : address;
    await act(async () => { assert.equal(await view.result.current.submit(tokenIds, nextAddress), true); });
    assert.equal(f.state.prepares.length, 1);
    assert.deepEqual(f.state.prepares[0].tokenIds, tokenIds);
    if (changedDetails) assert.notEqual(f.state.prepares[0].requestId, reserved.requestId);
    else {
      assert.equal(f.state.prepares[0].requestId, reserved.requestId);
      assert.equal(f.state.prepares[0].addressId, reserved.addressId);
    }
    assert.equal(f.state.addresses, changedDetails ? 2 : 1);
    assert.equal(f.state.sent.length, 1);
  });
}

for (const attempted of [false, true]) {
  test(`a missing ${attempted ? 'submitted' : 'prepared'} order stays reserved without another wallet dispatch`, async t => {
    const f = fixture(t);
    const view = f.mount();
    if (!attempted) f.state.send = async () => { throw Object.assign(new Error('Rejected'), { code: 4001 }); };
    await act(async () => {
      const sending = view.result.current.submit(['7'], address);
      if (attempted) assert.equal(await sending, true);
      else await assert.rejects(sending, /Rejected/);
    });
    const reserved = readDmxRedemptionState(f.scope).active;
    assert.ok(reserved?.prepared);
    assert.equal(reserved.attempted, attempted);
    f.state.status = null;
    f.confirm.mock.mockImplementation(async () => { throw new EthereumApiError(404, 'Not found'); });
    await act(async () => { await f.client.invalidateQueries({ queryKey: ['dmx-redemption-status', f.scope] }); });
    await waitFor(() => assert.ok(view.result.current.statusError instanceof EthereumApiError));
    await act(async () => {
      await assert.rejects(view.result.current.submit(['7'], address), /Not found/);
      await assert.rejects(view.result.current.submit(['8'], { ...address, email: 'other@example.com' }), /Not found/);
    });
    assert.deepEqual(readDmxRedemptionState(f.scope).active, reserved);
    assert.equal(f.state.prepares.length, 1);
    assert.equal(f.state.sent.length, 1);
  });
}

test('two controller scopes cannot concurrently prepare or replace one collection redemption', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const originalPrepare = dmxRedemptionApi.prepare;
  mockMethod(t, dmxRedemptionApi, 'prepare', async (...args) => {
    entered.resolve();
    await resume.promise;
    return originalPrepare(...args);
  });
  const first = f.mount();
  const changedController = { ...f.config, controllerAddress: other };
  const second = renderHook(() => useDmxRedemption(changedController, f.wallet, () => {}), { wrapper: f.wrapper });
  let sending!: Promise<boolean>;
  await act(async () => {
    sending = first.result.current.submit(['7'], address);
    await entered.promise;
  });
  const reserved = readDmxRedemptionState(f.scope).active;
  assert.ok(reserved);
  assert.equal(f.state.status, null);
  await act(async () => {
    await assert.rejects(second.result.current.submit(['8'], { ...address, email: 'other@example.com' }), /already in progress/);
  });
  assert.deepEqual(readDmxRedemptionState(f.scope).active, reserved);
  await act(async () => { resume.resolve(); assert.equal(await sending, true); });
  assert.equal(f.state.prepares.length, 1);
  assert.equal(f.state.sent.length, 1);
  assert.equal(readDmxRedemptionState(f.scope).active?.requestId, reserved.requestId);
  assert.equal(readDmxRedemptionState(f.scope).active?.transactionHash, hash);
});

type SalePageProps = Parameters<typeof DmxSalePage>[0];

async function redemptionPage(t: TestContext, overrides: Partial<SalePageProps> = {}) {
  const f = fixture(t);
  const clearSolanaSelection = t.mock.fn();
  const previews: Array<Parameters<NonNullable<SalePageProps['openImageViewer']>>> = [];
  const ownedIds = Array.from({ length: 25 }, (_, i) => i + 1);
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === dmxSalePaths(11155111).config) return Response.json(f.config);
    if (url.pathname === dmxSalePaths(11155111).inventory) return Response.json({ items: ownedIds.map(tokenId => ({ tokenId })), nextCursor: null, observedBlock: 30 });
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const inventory: SalePageProps['inventory'] = { inventoryItems: [], selected: new Set(), toggleSelected() {}, pendingRevealIds: new Set(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' };
  const props: SalePageProps = {
    config: f.config, configError: false, chainId: 11155111, wallet: f.wallet, header: null, inventory, suspended: false, blocked: false,
    purchaseNotices: null, openImageViewer: (...args) => { previews.push(args); return true; },
    clearSolanaSelection, showToast: message => f.state.notices.push(message), ...overrides,
  };
  const tree = () => createElement(QueryClientProvider, { client: f.client }, createElement(DmxSalePage, props));
  const view = render(tree());
  await waitFor(() => assert.equal(view.container.querySelectorAll('.inventory__item').length, 25));
  const actions = () => [...document.querySelectorAll('.selection-panel--inventory button')].map(button => button.textContent);
  return { f, view, inventory, clearSolanaSelection, previews, actions, update(next: Partial<SalePageProps>) {
    Object.assign(props, next);
    view.rerender(tree());
  } };
}

test('DMX selection limits View to a single card, respects Escape in Shipment and resets across wallets', async t => {
  const viewed: string[] = [];
  const { f, view, actions, update } = await redemptionPage(t, { onViewCard: card => { viewed.push(card.id); return true; } });
  const [first, second] = view.container.querySelectorAll('.inventory__item');
  assert.deepEqual(actions(), []);
  fireEvent.click(first);
  assert.deepEqual(actions(), ['Cancel', 'View', 'Send']);
  update({ blocked: true });
  for (const name of ['View', 'Send']) assert.equal((view.getByRole('button', { name }) as HTMLButtonElement).disabled, true);
  fireEvent.click(second);
  assert.equal(second.getAttribute('aria-pressed'), 'false');
  update({ blocked: false });
  fireEvent.click(view.getByRole('button', { name: 'View' }));
  assert.deepEqual(viewed, [first.getAttribute('data-inventory-id')]);
  assert.deepEqual(actions(), []);
  fireEvent.click(second);
  fireEvent.click(first);
  assert.deepEqual(actions(), ['Cancel', 'Send']);
  fireEvent.click(view.getByRole('button', { name: 'Send' }));
  const dialog = await view.findByRole('dialog', { name: 'Shipment' });
  assert.ok(within(dialog).getByText('Cards: #1, #2'));
  fireEvent.keyDown(dialog, { key: 'Escape' });
  assert.equal(view.queryByRole('dialog'), null);
  assert.deepEqual(actions(), ['Cancel', 'Send']);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.deepEqual(actions(), []);
  fireEvent.click(first);
  update({ wallet: { ...f.wallet, address: other } });
  await waitFor(() => assert.equal(view.container.querySelectorAll('.inventory__item').length, 25));
  assert.deepEqual(actions(), []);
  update({ wallet: f.wallet });
  assert.deepEqual(actions(), []);
});

test('DMX prunes missing cards and hands Solana selection back without exposing extra controls', async t => {
  const { f, view, inventory, actions, update } = await redemptionPage(t);
  const toggled: string[] = [];
  update({ inventory: { ...inventory, toggleSelected: id => toggled.push(id),
    inventoryItems: [{ id: 'solana', dropId: 'card_nft_2', kind: 'box', name: 'Solana pack', image: 'pack.webp' }] } });
  const [first, second] = view.container.querySelectorAll('.inventory__item');
  fireEvent.click(first);
  assert.deepEqual(actions(), ['Cancel', 'Send']);
  fireEvent.click(second);
  const inventoryKey = dmxInventoryKey(`${dmxControllerScope(f.config)}:${owner}`);
  act(() => f.client.setQueryData(inventoryKey, [2]));
  await waitFor(() => assert.equal(document.querySelectorAll('.selection-panel__thumb').length, 1));
  act(() => f.client.setQueryData(inventoryKey, [1, 2]));
  await waitFor(() => assert.equal(view.container.querySelectorAll('.inventory__item').length, 3));
  assert.equal(second.getAttribute('aria-pressed'), 'true');
  assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 1);
  fireEvent.click(view.container.querySelector('[data-inventory-id="solana"]')!);
  assert.deepEqual(toggled, ['solana']);
  assert.deepEqual(actions(), []);
});

test('DMX cards use the existing multi-select, Shipment form and shipment rows with no receipt cards', async t => {
  const { f, view, clearSolanaSelection, previews, actions } = await redemptionPage(t);
  for (const card of view.container.querySelectorAll('.inventory__item')) fireEvent.click(card);
  assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 24);
  assert.equal(clearSolanaSelection.mock.callCount(), 25);
  assert.deepEqual(actions(), ['Cancel', 'Send']);
  assert.equal(document.querySelectorAll('.selection-panel__thumb').length, 5);
  assert.ok(view.getByText('+19'));
  fireEvent.click(view.getByRole('button', { name: /^Send$/ }));
  const dialog = await view.findByRole('dialog', { name: 'Shipment' });
  assert.ok(await within(dialog).findByText('Free shipping'));
  assert.ok(within(dialog).getByText('Sending permanently burns these card NFTs and gives you a receipt NFT for each card.'));
  assert.ok(within(dialog).getByText('Cards: ' + Array.from({ length: 24 }, (_, index) => `#${index + 1}`).join(', ')));
  for (const [label, value] of [['Full name', 'Buyer'], ['Address line 1', '1 Main Street'], ['City', 'New York'], ['State / Region', 'NY'], ['Postal code', '10001']]) {
    fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
  }
  fireEvent.click(within(dialog).getByRole('button', { name: /^Send$/ }));
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  await waitFor(() => assert.equal(view.queryByRole('dialog', { name: 'Shipment' }), null));
  assert.deepEqual(actions(), []);
  assert.ok(view.getByText('Processing'));
  assert.equal(view.container.querySelectorAll('.shipments-section .figure-tile').length, 24);
  assert.doesNotMatch(view.getByRole('region', {name: 'Shipments'}).textContent || '', /Card #|You can close this page/);
  const pendingCard = view.getByRole('button', {name: 'View Card #1'});
  fireEvent.click(pendingCard);
  assert.equal(previews.length, 1);
  assert.equal(previews[0][0].dropId, f.saved.dropId);
  assert.equal(previews[0][0].image, 'https://cdn.lil.org/nft/dmx/cards/1.webp');
  assert.equal(previews[0][2]?.size, 'shipment-figure');
  assert.equal(previews[0][2]?.sourceElement, pendingCard);
  f.state.orders = [{ dropId: f.saved.dropId, deliveryId: 42, status: 'ready_to_ship', createdAt: Date.now(),
    items: f.state.status!.tokenIds.map(id => ({ kind: 'dude', refId: Number(id) })) }];
  await act(async () => { await f.client.invalidateQueries({ queryKey: ['dmx-redemption-shipments', f.scope] }); });
  await view.findByText('Preparing');
  await waitFor(() => assert.equal(view.container.querySelectorAll('.shipments-section .figure-tile').length, 24));
  assert.equal(readDmxRedemptionState(f.scope).active?.status?.state, 'pending');
  assert.equal(view.queryByText('Processing'), null);
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 1);
  const shippedCard = view.getByRole('button', {name: 'View Card #1'});
  fireEvent.keyDown(shippedCard, {key: 'Enter'});
  assert.equal(previews.length, 2);
  assert.equal(previews[1][0].id, `shipment:${f.saved.dropId}:42:dude:1`);
  assert.equal(previews[1][2]?.sourceElement, shippedCard);
  assert.notEqual(previews[0][0].id, previews[1][0].id);
  assert.equal(f.state.sent.length, 1);
  await act(async () => { f.finalize(); await f.client.invalidateQueries({ queryKey: ['dmx-redemption-status', f.scope] }); });
  await waitFor(() => assert.equal(view.container.querySelectorAll('.shipments-section .figure-tile').length, 24));
  assert.equal(view.container.querySelectorAll('.inventory__item').length, 1);
  assert.equal(view.container.querySelectorAll('.inventory__item--receipt').length, 0);
  assert.equal(view.queryByText('Use the link on each physical card to claim it when it arrives.'), null);
});

test('a finalized failure remains visible after reload and allows another shipment', async t => {
  const f = fixture(t);
  let view = f.mount();
  await act(async () => { await view.result.current.submit(['7'], address); });
  assert.ok(f.state.status);
  await act(async () => {
    f.state.status = { ...f.state.status!, state: 'failed', finalized: true, orderPublished: false };
    await f.client.invalidateQueries({ queryKey: ['dmx-redemption-status', f.scope] });
  });
  await waitFor(() => assert.equal(view.result.current.journal, null));
  assert.equal(view.result.current.pendingIds.size, 0);
  assert.equal(view.result.current.hiddenIds.size, 0);
  const failure = 'Your shipment did not complete. Select your cards to try again.';
  assert.equal(view.result.current.failure, failure);
  assert.equal(f.state.notices.at(-1), failure);
  assert.equal(readDmxRedemptionState(f.scope).failedRequestId, f.state.prepares[0].requestId);
  view.unmount();
  view = f.mount();
  const shipments = render(createElement(DmxRedemptionShipments, { redemption: view.result.current }));
  assert.equal(shipments.getByRole('status').textContent, failure);
  assert.equal(shipments.queryByText('No shipments yet.'), null);
  f.state.status = null;
  await act(async () => { assert.equal(await view.result.current.submit(['7'], address), true); });
  assert.equal(f.state.sent.length, 2);
  assert.notEqual(f.state.prepares[1].requestId, f.state.prepares[0].requestId);
  assert.equal(view.result.current.failure, null);
  assert.equal(readDmxRedemptionState(f.scope).failedRequestId, undefined);
});

test('a throttled second shipment page delays manual retries and polling across all pages', async t => {
  notifyManager.setScheduler(queueMicrotask);
  t.after(() => notifyManager.setScheduler(defaultScheduler));
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  const f = fixture(t);
  const cursor = { version: 1 as const, owner, sortAtMs: start - 1, documentPath: `drops/${f.saved.dropId}/deliveryOrders/40` };
  const pageReads: number[] = [];
  f.shipments.mock.mockImplementation(async (_session, _signal, page) => {
    if (!page?.cursor) return { orders: [], nextCursor: cursor };
    pageReads.push(Date.now() - start);
    if (pageReads.length === 2) throw new EthereumApiError(429, 'Busy', 'resource-exhausted', null, 60_000);
    return { orders: [], nextCursor: null };
  });
  const view = f.mount();
  const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
  await act(async () => {});
  await act(async () => { await view.result.current.history.fetchMore(); });
  await tick(30_000);
  assert.deepEqual(pageReads, [0, 30_000]);
  assert.ok(view.result.current.history.error instanceof EthereumApiError);
  const calls = f.shipments.mock.callCount();
  await act(async () => { await view.result.current.history.retry(); });
  await tick(30_000);
  assert.equal(f.shipments.mock.callCount(), calls);
  await tick(30_000);
  assert.deepEqual(pageReads, [0, 30_000, 90_000]);
  assert.equal(view.result.current.history.error, null);
});

test('a settled shipment cooldown survives page eviction, remount, retry and invalidation until its deadline', async t => {
  notifyManager.setScheduler(queueMicrotask);
  t.after(() => notifyManager.setScheduler(defaultScheduler));
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: start });
  const f = fixture(t);
  const key = ['dmx-redemption-shipments', f.scope, f.saved.expiresAtMs];
  const reads: number[] = [];
  f.shipments.mock.mockImplementation(async (_session, _signal, page) => {
    reads.push(Date.now() - start);
    if (page?.cursor) throw new EthereumApiError(429, 'Busy', 'resource-exhausted', null, 60_000);
    return { orders: [], nextCursor: { version: 1 as const, owner, sortAtMs: start,
      documentPath: `drops/${f.saved.dropId}/deliveryOrders/40` } };
  });
  const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
  const view = f.mount();
  await act(async () => {});
  await act(async () => { await view.result.current.history.fetchMore(); });
  assert.equal(view.result.current.history.error?.message, 'Busy');
  view.unmount();
  await tick(45_000);
  assert.equal(f.client.getQueryState(key), undefined);
  const remounted = f.mount();
  await act(async () => {});
  await act(async () => {
    await remounted.result.current.history.retry();
    await f.client.invalidateQueries({ queryKey: key });
  });
  await tick(14_999);
  assert.deepEqual(reads, [0, 0]);
  await tick(1);
  assert.deepEqual(reads, [0, 0, 60_000]);
  assert.equal(remounted.result.current.history.ready, true);
});

for (const switchWallet of [false, true]) {
  test(`confirmation waits for shipment pagination and refreshes only the current wallet (switch=${switchWallet})`, async t => {
    const f = fixture(t);
    const confirmed = Promise.withResolvers<DmxRedemptionStatus>();
    f.statusRead.mock.mockImplementation(() => confirmed.promise);
    writeDmxRedemptionState(f.scope, { burnedIds: [], active: { requestId, tokenIds: ['7'], addressId: 'a'.repeat(20),
      addressFingerprint: 'a'.repeat(64), createdAt: Date.now(), attempted: true } });
    const older = Promise.withResolvers<{ orders: DeliveryOrderSummary[]; nextCursor: null }>();
    const row = (deliveryId: number): DeliveryOrderSummary => ({
      dropId: f.saved.dropId, deliveryId, status: 'ready_to_ship', items: [{ kind: 'dude', refId: deliveryId }],
    });
    const cursor = { version: 1 as const, owner, sortAtMs: 40, documentPath: `drops/${f.saved.dropId}/deliveryOrders/40` };
    const reads: (number | null)[] = [];
    let pageSignal: AbortSignal | undefined;
    f.shipments.mock.mockImplementation(async (_session, signal, page) => {
      reads.push(page?.cursor?.sortAtMs ?? null);
      if (!page?.cursor) return { orders: reads.length === 1 ? [row(40)] : [row(42), row(40)], nextCursor: cursor };
      pageSignal ??= signal;
      return older.promise;
    });
    const view = f.mount();
    await waitFor(() => assert.equal(view.result.current.history.hasMore, true));
    let pagination!: Promise<void>;
    await act(async () => { pagination = view.result.current.history.fetchMore(); });
    await act(async () => {
      confirmed.resolve({ chainId: f.config.chainId, orderId: 42, requestId, tokenIds: ['7'], state: 'confirmed',
        finalized: true, orderPublished: true, transactionHash: hash, expiresAtMs: Date.now() + 60_000 });
    });
    await waitFor(() => assert.equal(readDmxRedemptionState(f.scope).active, null));
    assert.equal(pageSignal?.aborted, false);
    assert.deepEqual(reads, [null, 40]);
    if (switchWallet) view.rerender({ currentWallet: { ...f.wallet, address: other } });
    await act(async () => { older.resolve({ orders: [row(1)], nextCursor: null }); await pagination; });
    if (switchWallet) {
      assert.equal(pageSignal?.aborted, true);
      assert.deepEqual(reads, [null, 40]);
      assert.deepEqual(view.result.current.history.orders, []);
    } else {
      await waitFor(() => assert.deepEqual(view.result.current.history.orders.map(order => order.deliveryId), [42, 40, 1]));
      assert.deepEqual(reads, [null, 40, null, 40]);
      assert.equal(view.result.current.history.hasMore, false);
    }
  });
}

test('a late rate limit from cancelled shipment pagination does not delay a remount', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers<never>();
  let pageSignal: AbortSignal | undefined;
  let firstPages = 0;
  f.shipments.mock.mockImplementation(async (_session, signal, page) => {
    if (page?.cursor) {
      pageSignal = signal;
      return pending.promise;
    }
    firstPages++;
    return { orders: [], nextCursor: { version: 1 as const, owner, sortAtMs: Date.now(),
      documentPath: `drops/${f.saved.dropId}/deliveryOrders/40` } };
  });
  const view = f.mount();
  await waitFor(() => assert.equal(view.result.current.history.hasMore, true));
  let loading!: Promise<void>;
  await act(async () => { loading = view.result.current.history.fetchMore(); });
  assert.equal(pageSignal?.aborted, false);
  view.unmount();
  assert.equal(pageSignal.aborted, true);
  await act(async () => {
    pending.reject(new EthereumApiError(429, 'Busy', 'resource-exhausted', null, 60_000));
    await loading;
  });
  f.mount();
  await waitFor(() => assert.equal(firstPages, 2));
});

for (const signIn of [true, false]) {
  test(`an old pagination 401 preserves a newer ${signIn ? 'authenticated' : 'cached'} session`, async t => {
    const f = fixture(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.saved.expiresAtMs = now + 15_000;
    saveEthereumSession(f.scope, f.saved);
    const nextSession = { ...f.saved, token: 'new-session', expiresAtMs: now + 3_600_000 };
    const request = f.wallet.provider!.request;
    f.wallet.provider!.request = async input => input.method === 'personal_sign' ? '0x1234' : request(input);
    mockMethod(t, ethereumApi, 'challenge', async () => ({ challengeId: 'new-challenge', message: 'Sign in', expiresAtMs: now + 60_000 }));
    mockMethod(t, ethereumApi, 'verify', async () => nextSession);
    const oldPage = Promise.withResolvers<{ orders: DeliveryOrderSummary[]; nextCursor: null }>();
    let pageRequested = false;
    f.shipments.mock.mockImplementation(async (session, _signal, page) => {
      if (page?.cursor) {
        assert.equal(session.token, f.saved.token);
        pageRequested = true;
        return oldPage.promise;
      }
      return { orders: [], nextCursor: session.token === f.saved.token
        ? { version: 1 as const, owner, sortAtMs: now - 1, documentPath: `drops/${f.saved.dropId}/deliveryOrders/40` } : null };
    });
    const view = f.mount();
    await waitFor(() => assert.equal(view.result.current.history.hasMore, true));
    let loading!: Promise<void>;
    await act(async () => { loading = view.result.current.history.fetchMore(); });
    await waitFor(() => assert.equal(pageRequested, true));
    now += 16_000;
    if (signIn) {
      await act(async () => { assert.equal(await view.result.current.signIn(), true); });
      await waitFor(() => assert.equal(view.result.current.session?.token, nextSession.token));
    } else saveEthereumSession(f.scope, nextSession);
    await act(async () => { oldPage.reject(new EthereumApiError(401, 'Session expired')); await loading; });
    await waitFor(() => assert.equal(view.result.current.session?.token, nextSession.token));
    const stored = JSON.parse(window.sessionStorage.getItem(`ethereum111k:${f.scope}:session`)!);
    assert.equal(stored.token, nextSession.token);
  });
}

for (const returnToOriginalWallet of [false, true]) {
  test(`an earlier wallet shipment completion preserves the ${returnToOriginalWallet ? 'original' : 'other'} wallet's new selection`, async t => {
    const f = fixture(t);
    const sendGate = Promise.withResolvers<string>();
    f.state.send = () => sendGate.promise;
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === dmxSalePaths(11155111).config) return Response.json(f.config);
      if (url.pathname === dmxSalePaths(11155111).inventory) return Response.json({
        items: (url.searchParams.get('wallet') === owner ? [7, 9] : [8]).map(tokenId => ({ tokenId })), nextCursor: null, observedBlock: 30,
      });
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
      canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
    const props = { config: f.config, configError: false, chainId: 11155111 as const, header: null, inventory,
      suspended: false, blocked: false, purchaseNotices: null, showToast: (message: string) => f.state.notices.push(message) };
    const page = (wallet: EthereumWallet) => createElement(QueryClientProvider, { client: f.client },
      createElement(DmxSalePage, { ...props, wallet }));
    const view = render(page(f.wallet));
    await waitFor(() => assert.equal(view.container.querySelectorAll('.inventory__item').length, 2));
    fireEvent.click(view.container.querySelector('img[alt="Card #7"]')!.closest('.inventory__item')!);
    fireEvent.click(view.getByRole('button', { name: /^Send$/ }));
    const dialog = await view.findByRole('dialog', { name: 'Shipment' });
    await within(dialog).findByLabelText('Full name');
    for (const [label, value] of [['Full name', 'Buyer'], ['Address line 1', '1 Main Street'], ['City', 'New York'], ['State / Region', 'NY'], ['Postal code', '10001']]) {
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
    }
    fireEvent.click(within(dialog).getByRole('button', { name: /^Send$/ }));
    await waitFor(() => assert.equal(f.state.sent.length, 1));
    view.rerender(page({ ...f.wallet, address: other }));
    await waitFor(() => assert.equal(view.queryByRole('dialog', { name: 'Shipment' }), null));
    await waitFor(() => assert.ok(view.container.querySelector('img[alt="Card #8"]')));
    if (returnToOriginalWallet) {
      view.rerender(page(f.wallet));
      await waitFor(() => assert.ok(view.container.querySelector('img[alt="Card #9"]')));
    }
    const selectedCard = returnToOriginalWallet ? 9 : 8;
    fireEvent.click(view.container.querySelector(`img[alt="Card #${selectedCard}"]`)!.closest('.inventory__item')!);
    assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 1);
    await act(async () => { sendGate.resolve(hash); });
    await waitFor(() => assert.equal(readDmxRedemptionState(f.scope).active?.status?.state, 'pending'));
    assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 1);
    assert.ok(view.container.querySelector(`.inventory__item--selected img[alt="Card #${selectedCard}"]`));
    assert.equal(f.state.sent.length, 1);
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 0);
  });
}


test('a delayed wallet response accepts a shipment finalized by another tab', async t => {
  const f = fixture(t);
  const sent = Promise.withResolvers<string>();
  f.state.send = () => sent.promise;
  const creator = f.mount();
  await act(async () => { await creator.result.current.openShipment(); });
  assert.equal(creator.result.current.open, true);
  let submission!: Promise<boolean>;
  await act(async () => { submission = creator.result.current.submit(['7'], address); });
  await waitFor(() => assert.equal(f.state.sent.length, 1));
  const peerClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(peerClient);
  f.finalize();
  renderHook(() => useDmxRedemption(f.config, f.wallet, () => {}), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: peerClient }, children),
  });
  await waitFor(() => assert.equal(readDmxRedemptionState(f.scope).active, null));
  const completed = readDmxRedemptionState(f.scope);
  assert.deepEqual(completed.burnedIds, ['7']);
  await act(async () => { sent.resolve(hash); assert.equal(await submission, true); });
  await waitFor(() => assert.equal(creator.result.current.open, false));
  await waitFor(() => assert.equal(creator.result.current.history.orders.length, 1));
  assert.deepEqual(readDmxRedemptionState(f.scope), completed);
  assert.equal(f.state.sent.length, 1);
});


test('redemption polling respects Retry-After across refreshes and resumes at the original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const f = fixture(t);
  f.statusRead.mock.restore();
  writeDmxRedemptionState(f.scope, { burnedIds: [], active: { requestId, tokenIds: ['7'], addressId: 'a'.repeat(20),
    addressFingerprint: 'a'.repeat(64), createdAt: Date.now(), attempted: true, prepared: prepared(f.config, ['7']) } });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: {
    code: 'resource-exhausted', message: 'Busy', details: { retryAfterMs: 5_000 },
  } }, { status: 429, headers: { 'Retry-After': '60' } }));
  const view = f.mount();
  const queryKey = ['dmx-redemption-status', f.scope, requestId];
  await act(async () => { await assert.rejects(f.client.getQueryCache().find({ queryKey })!.promise!, EthereumApiError); });
  const error = f.client.getQueryState(queryKey)?.error;
  assert.ok(error instanceof EthereumApiError);
  assert.equal(error.retryAtMs, Date.now() + 60_000);
  await act(async () => {
    t.mock.timers.tick(30_000);
    view.result.current.refresh();
    await f.client.invalidateQueries({ queryKey });
    await assert.rejects(view.result.current.submit(['7'], address), cause => cause === error);
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(f.state.prepares.length, 0);
  fetch.mock.mockImplementation(async () => Response.json({ chainId: f.config.chainId, requestId, tokenIds: ['7'],
    orderId: 42, state: 'pending', expiresAtMs: Date.now() + 30_000, transactionHash: hash, finalized: false, orderPublished: false }));
  await act(async () => { t.mock.timers.tick(30_000); });
  await waitFor(() => assert.equal(view.result.current.journal?.transactionHash, hash));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(f.state.sent.length, 0);
});

test('throttled preparation delays status checks and preserves the request for a manual retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const f = fixture(t);
  const limited = new EthereumApiError(429, 'Busy', 'resource-exhausted', null, 60_000);
  f.prepare.mock.mockImplementationOnce(async () => { throw limited; });
  const view = f.mount();
  const submit = () => view.result.current.submit(['7'], address);
  await act(async () => { await assert.rejects(submit(), error => error === limited); });
  const reserved = readDmxRedemptionState(f.scope).active;
  assert.ok(reserved && !reserved.prepared && !reserved.attempted);
  assert.equal(f.statusRead.mock.callCount(), 0);
  await act(async () => {
    t.mock.timers.tick(30_000);
    view.result.current.refresh();
    await assert.rejects(submit(), error => error === limited);
  });
  await act(async () => { t.mock.timers.tick(25_000); });
  assert.equal(f.statusRead.mock.callCount(), 0);
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(f.statusRead.mock.callCount(), 1);
  assert.equal(f.prepare.mock.callCount(), 1);
  assert.equal(f.state.sent.length, 0);
  assert.deepEqual(readDmxRedemptionState(f.scope).active, reserved);
  await act(async () => { assert.equal(await submit(), true); });
  assert.equal(f.state.prepares[0].requestId, reserved.requestId);
  assert.equal(f.state.addresses, 1);
  assert.equal(f.state.sent.length, 1);
});

test('a throttled initial redemption confirmation delays follow-up checks without resending', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const f = fixture(t);
  f.confirm.mock.mockImplementationOnce(async () => {
    throw new EthereumApiError(503, 'Busy', 'unavailable', null, 60_000);
  });
  const view = f.mount();
  await act(async () => { assert.equal(await view.result.current.submit(['7'], address), true); });
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(f.confirm.mock.callCount(), 1);
  f.finalize();
  await act(async () => { t.mock.timers.tick(30_000); });
  await waitFor(() => assert.equal(view.result.current.journal, null));
  assert.equal(f.confirm.mock.callCount(), 2);
  assert.equal(f.state.sent.length, 1);
});

test('missing unsubmitted preparations pause polling and resume when a peer prepares them', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  writeDmxRedemptionState(f.scope, { burnedIds: [], active: { requestId, tokenIds: ['7'], addressId: 'a'.repeat(20),
    addressFingerprint: 'a'.repeat(64), createdAt: Date.now(), attempted: false } });
  const view = f.mount();
  await flush();
  assert.equal(f.statusRead.mock.callCount(), 1);
  assert.ok(view.result.current.statusError instanceof EthereumApiError);
  await act(async () => { t.mock.timers.tick(60_000); });
  await flush();
  assert.equal(f.statusRead.mock.callCount(), 1);
  assert.equal(readDmxRedemptionState(f.scope).active?.requestId, requestId);
  await act(async () => { view.result.current.refresh(); });
  await flush();
  assert.equal(f.statusRead.mock.callCount(), 2);
  await act(async () => {
    const local = readDmxRedemptionState(f.scope);
    writeDmxRedemptionState(f.scope, { ...local, active: { ...local.active!, prepared: prepared(f.config, ['7']) } });
  });
  await act(async () => { t.mock.timers.tick(5_000); });
  await flush();
  assert.equal(f.statusRead.mock.callCount(), 3);
  await act(async () => { t.mock.timers.tick(5_000); });
  await flush();
  assert.equal(f.statusRead.mock.callCount(), 4);
});


for (const authenticated of [false, true]) for (const failure of ['shape', 'json', 'null', 'read']) {
  test(`an unreadable shipment (${failure}) stays visible and disables card selection ${authenticated ? 'after sign-in' : 'before sign-in'}`, async t => {
    const f = fixture(t);
    if (!authenticated) window.sessionStorage.clear();
    const storageKey = `ethereum111k:${dmxRedemptionStorageKey(f.scope)}`;
    const saved = failure === 'shape' ? JSON.stringify({ active: { requestId, tokenIds: ['7'], attempted: true }, burnedIds: [] })
      : JSON.stringify({ active: { requestId, tokenIds: ['7'], attempted: true, addressId: 'a'.repeat(20),
        addressFingerprint: 'a'.repeat(64), createdAt: Date.now(), transactionHash: hash }, burnedIds: [] });
    const stored = failure === 'json' ? saved.slice(0, -1) : failure === 'null' ? 'null' : saved;
    window.localStorage.setItem(storageKey, stored);
    const getItem = window.Storage.prototype.getItem;
    if (failure === 'read') t.mock.method(window.Storage.prototype, 'getItem', function (this: Storage, key: string) {
      if (this === window.localStorage && key === storageKey) throw new Error('Storage unavailable');
      return getItem.call(this, key);
    });
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === dmxSalePaths(11155111).config) return Response.json(f.config);
      if (url.pathname === dmxSalePaths(11155111).inventory) return Response.json({ items: [{ tokenId: 7 }], nextCursor: null, observedBlock: 30 });
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
      canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
    const view = render(createElement(QueryClientProvider, { client: f.client }, createElement(DmxSalePage,
      { config: f.config, configError: false, chainId: 11155111, wallet: f.wallet, header: null, inventory, suspended: false, blocked: false,
        purchaseNotices: null, clearSolanaSelection() {}, showToast: message => f.state.notices.push(message) })));
    await waitFor(() => assert.equal(view.container.querySelectorAll('.inventory__item').length, 1));
    const message = view.getByText('Your saved shipment could not be read. Check your wallet activity before continuing.');
    assert.equal(message.getAttribute('role'), 'status');
    const shipments = message.closest('.shipments-section');
    assert.ok(shipments instanceof HTMLElement);
    assert.equal(within(shipments).queryByText('No shipments yet.'), null);
    fireEvent.click(view.container.querySelector('.inventory__item')!);
    assert.equal(view.container.querySelectorAll('.inventory__item--selected').length, 0);
    assert.equal(view.container.querySelectorAll('.inventory__item--selectable').length, 0);
    assert.equal(view.queryByRole('dialog', { name: 'Shipment' }), null);
    assert.equal(getItem.call(window.localStorage, storageKey), stored);
    assert.equal(f.state.prepares.length, 0);
    assert.equal(f.state.sent.length, 0);
  });
}


test('a malformed journal blocks submission and reacts to storage recovery', async t => {
  const f = fixture(t);
  const view = f.mount();
  const storageKey = `ethereum111k:${dmxRedemptionStorageKey(f.scope)}`;
  assert.equal(view.result.current.error, null);
  await act(async () => {
    window.localStorage.setItem(storageKey, '{"active":');
    window.dispatchEvent(new window.StorageEvent('storage', { key: storageKey }));
  });
  assert.match(view.result.current.error!, /saved shipment could not be read/);
  await act(async () => { await assert.rejects(view.result.current.submit(['8'], address), /saved shipment could not be read/); });
  assert.equal(window.localStorage.getItem(storageKey), '{"active":');
  assert.equal(f.state.prepares.length, 0);
  assert.equal(f.state.sent.length, 0);
  await act(async () => {
    window.localStorage.removeItem(storageKey);
    window.dispatchEvent(new window.StorageEvent('storage', { key: storageKey }));
  });
  assert.equal(view.result.current.error, null);
  assert.equal(view.result.current.journal, null);
});
