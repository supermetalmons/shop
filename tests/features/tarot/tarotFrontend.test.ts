import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { after, afterEach, beforeEach, mock, type TestContext } from 'node:test';
import { createElement, Fragment } from 'react';
import { encodeTarotClaim, resolveTarotConfig, tarotReceiptTokenId, type TarotBackendClaim, type TarotClaimRequest, type TarotConfirmRequest, type TarotConfirmResponse, type TarotPrepareResponse, type TarotRequest, type TarotStatus, type TarotStatusRequest } from '../../../shared/ethereum/tarot.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import type { EthereumProviderListener } from '../../../src/wallet/injectedEthereumProviders.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

let { dom, setMediaQueryMatches } = setupFrontendDom();
const { act, cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react');
const { default: NfcPage } = await import('../../../src/components/NfcPage.tsx');
const { resolveNfcLink } = await import('../../../src/ethereum/tarotLink.ts');
const { passkeyApi: walletApi } = await import('../../../src/passkeys/client.ts');
const { tarotApi, TarotApiError } = await import('../../../src/ethereum/tarotApi.ts');
const { useAppRoute } = await import('../../../src/hooks/useAppRoute.ts');
const { useTarotClaim } = await import('../../../src/ethereum/useTarotClaim.ts');
const { useEthereumWallet } = await import('../../../src/ethereum/useEthereumWallet.ts');
const { renderHook } = await import('@testing-library/react');
const code = '00000000-0000-4000-8000-000000000001';
const owner = '0x1111111111111111111111111111111111111111';
const contract = '0x2222222222222222222222222222222222222222';
const transactionHash = `0x${'a'.repeat(64)}`;
const receiptBlockHash = `0x${'d'.repeat(64)}`;
const config = resolveTarotConfig({ contractAddress: contract, enabled: true, deploymentBlock: 1, testnet: true });
const mainnetConfig = resolveTarotConfig({ contractAddress: contract, enabled: true, deploymentBlock: 1, testnet: false });
const request: TarotRequest = { code, tokenId: 1, testnet: true };
const mainnetRequest: TarotRequest = { ...request, testnet: false };
const search = (tokenId = 1) => `?code=${code}&tokenId=${tokenId}&testnet=true`;
const status = (tokenId = 1, claimed = false, testnet = true): TarotStatus => ({
  config: testnet ? config : mainnetConfig, tokenId, receiptTokenId: tarotReceiptTokenId(tokenId), claimed, observedBlock: 5,
  observedTimestamp: Math.floor(Date.now() / 1000), blockHash: `0x${'b'.repeat(64)}`,
});
function prepared(tokenId = 1, testnet = true): TarotPrepareResponse {
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const signature = `0x${'c'.repeat(130)}`;
  return { tokenId, receiptTokenId: tarotReceiptTokenId(tokenId), wallet: owner, deadline, expiresAtMs: deadline * 1000, signature,
    transaction: { to: contract, chainId: testnet ? config.chainId : mainnetConfig.chainId, value: '0x0', data: encodeTarotClaim(tokenId, deadline, signature) } };
}
function confirmed(tokenId = 1, blockNumber = 6): TarotConfirmResponse {
  return { status: 'confirmed', transactionHash, confirmations: 1, tokenId, receiptTokenId: tarotReceiptTokenId(tokenId),
    blockNumber, blockHash: receiptBlockHash, finalized: true };
}
function wallet(connected = false): EthereumWallet {
  return {
    address: connected ? owner : null, status: connected ? 'connected' : 'disconnected', ready: true, providerAvailability: 'available', wallets: [], error: null,
    provider: connected ? { request: mock.fn(async ({ method }) => {
      if (method === 'eth_accounts') return [owner];
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_sendTransaction') return transactionHash;
      assert.fail(`Unexpected wallet method ${method}`);
    }) } : null,
    connect: mock.fn(), chooseWallet: mock.fn(), changeAccount: mock.fn(), checkAccount: mock.fn(), selectWallet: mock.fn(),
    cancel: mock.fn(), disconnect: mock.fn(),
  };
}
function page(linkSearch: string, value = wallet(), presentation: { headerWalletOpen?: boolean; walletModalVisible?: boolean } = {}) {
  return createElement(Fragment, null,
    createElement('header', null, createElement('button', null, 'Shop header')),
    createElement(NfcPage, { link: resolveNfcLink(linkSearch), wallet: value, ...presentation }));
}
function RoutedCard({ value }: { value: EthereumWallet }) {
  const { nfcLink } = useAppRoute();
  assert.ok(nfcLink);
  return createElement(NfcPage, { link: nfcLink, wallet: value });
}
function snapshotTab() {
  return { local: Object.entries(window.localStorage), session: Object.entries(window.sessionStorage), state: window.history.state };
}
function openTab(href: string, { local = [], session = [], state = null }: Partial<ReturnType<typeof snapshotTab>> = {}) {
  dom.window.close();
  ({ dom, setMediaQueryMatches } = setupFrontendDom());
  for (const [key, value] of local) window.localStorage.setItem(key, value);
  for (const [key, value] of session) window.sessionStorage.setItem(key, value);
  window.history.replaceState(state, '', href);
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
}
function cardLayers(root: ParentNode) {
  return Array.from(root.querySelectorAll<HTMLImageElement>('img[src*="/dmx/layers/"]'));
}
function assertArtworkPage(view: ReturnType<typeof render>) {
  const main = view.getByRole('main', { name: 'Tarot card' });
  const card = within(main);
  assert.equal(main.classList.contains('nfc-claim-page--artwork'), true);
  assert.equal(card.getAllByRole('img').length, 1);
  assert.equal(cardLayers(main).length, 0);
  assert.equal(card.queryByRole('button'), null);
  assert.equal(card.queryByRole('heading'), null);
  assert.equal(card.queryByRole('alert'), null);
  assert.ok(view.getByRole('banner'));
  assert.ok(view.getByRole('button', { name: 'Shop header' }));
  assert.equal(card.queryByRole('img', { name: 'NFC Card Receipt' }), null);
  return card;
}
function mockService(claimed = false) {
  const statusMock = mock.method(tarotApi, 'status', async (input: TarotRequest) => status(input.tokenId, claimed, input.testnet));
  const prepareMock = mock.method(tarotApi, 'prepare', async (input: TarotRequest) => prepared(input.tokenId, input.testnet));
  const confirm = mock.method(tarotApi, 'confirm', async (input: TarotConfirmRequest) => confirmed(input.tokenId));
  return { status: statusMock, prepare: prepareMock, confirm };
}

function pendingClaimFixture(t: TestContext, method = 'eth_sendTransaction') {
  const now = 2_000_000_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: now * 1000 });
  const value = wallet(true);
  const provider = value.provider!;
  const originalRequest = provider.request;
  const waits: PromiseWithResolvers<unknown>[] = [];
  const listeners = new Map<string, Set<EthereumProviderListener>>();
  provider.on = (event, listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
  };
  provider.removeListener = (event, listener) => listeners.get(event)?.delete(listener);
  mock.method(provider, 'request', async (input: Parameters<typeof originalRequest>[0]) => {
    if (input.method !== method) return originalRequest(input);
    const wait = Promise.withResolvers<unknown>();
    waits.push(wait);
    return wait.promise;
  });
  let snapshot = { ...status(), observedBlock: 100, observedTimestamp: now - 24 };
  const finalizedState = () => ({ blockNumber: snapshot.observedBlock, blockHash: snapshot.blockHash,
    timestamp: snapshot.observedTimestamp, claimed: snapshot.claimed });
  const service = mock.method(tarotApi, 'status', async (input: TarotStatusRequest): Promise<TarotStatus> => ({ ...snapshot,
    ...(input.includeFinalized ? { finalizedState: finalizedState() } : {}) }));
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const confirm = mock.method(tarotApi, 'confirm', async (input: TarotConfirmRequest): Promise<TarotConfirmResponse> => ({
    status: 'pending', tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), transactionHash: input.transactionHash,
    confirmations: 0, blockNumber: null, blockHash: null, finalized: false, finalizedState: finalizedState(),
  }));
  const mount = (input = value) => renderHook(({ wallet: current }) => useTarotClaim(request, current), { initialProps: { wallet: input } });
  const focus = () => act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  return {
    now, value, waits, prepare, confirm, service, mount, focus,
    key: `mons.shop.tarot.pending:${config.chainId}:${contract}:1`,
    emit(event: string, ...args: unknown[]) { for (const listener of listeners.get(event) ?? []) listener(...args); },
    setSnapshot(next: Partial<TarotStatus>) { snapshot = { ...snapshot, ...next }; },
    async begin() {
      const view = mount();
      await act(async () => undefined);
      assert.ok(view.result.current.status);
      await act(async () => view.result.current.claim());
      assert.equal(waits.length, 1);
      return view;
    },
    async expire() {
      t.mock.timers.setTime((now + 720) * 1000);
      snapshot = { ...snapshot, observedBlock: 160, observedTimestamp: now + 696, blockHash: `0x${'e'.repeat(64)}` };
      await focus();
      await act(async () => t.mock.timers.tick(4_000));
    },
  };
}
beforeEach(async () => {
  dom.window.close();
  ({ dom, setMediaQueryMatches } = setupFrontendDom());
  await once(window, 'pageshow');
});
afterEach(() => { cleanup(); mock.restoreAll(); window.sessionStorage.clear(); window.localStorage.clear(); });
after(() => dom.window.close());

test('wallet success at one confirmation keeps checking through reorg and finality', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ claimed: true, observedBlock: 100, blockHash: receiptBlockHash });
  let receipt: TarotConfirmResponse = { ...confirmed(1, 100), finalized: false };
  f.confirm.mock.mockImplementation(async () => receipt);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.ok(window.sessionStorage.getItem(f.key));
  const reads = f.confirm.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(f.confirm.mock.callCount() > reads);

  f.setSnapshot({ claimed: false, observedBlock: 101, blockHash: `0x${'e'.repeat(64)}` });
  receipt = { ...receipt, status: 'pending', confirmations: 0, blockNumber: null, blockHash: null };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, true);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, transactionHash);

  f.setSnapshot({ claimed: true, observedBlock: 102, blockHash: receiptBlockHash });
  receipt = { ...confirmed(1, 102), finalized: false };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.ok(window.sessionStorage.getItem(f.key));
  f.setSnapshot({ observedBlock: 170 });
  receipt = { ...receipt, finalized: true };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(f.key), null);
  const settledReads = f.confirm.mock.callCount();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(f.confirm.mock.callCount(), settledReads);
});

test('reload restores an already-successful wallet watch past the authorization deadline', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ claimed: true, observedBlock: 100, blockHash: receiptBlockHash });
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 100), finalized: false }));
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now - 1 }));
  const first = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(first.result.current.pending, false);
  assert.ok(window.sessionStorage.getItem(f.key));
  first.unmount();
  const reads = f.confirm.mock.callCount();
  const second = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(second.result.current.status?.claimed, true);
  assert.ok(f.confirm.mock.callCount() > reads);
  assert.ok(window.sessionStorage.getItem(f.key));
  f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('Temporarily unavailable.', 503); });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(second.result.current.status?.claimed, true);
  assert.equal(second.result.current.claimError, null);
  assert.equal(second.result.current.error, null);
  assert.ok(window.sessionStorage.getItem(f.key));
});

for (const reload of [false, true]) test(`wallet preflight success follows reorgs and finality without a submission (reload=${reload})`, async t => {
  const f = pendingClaimFixture(t);
  let snapshot = { ...status(), observedBlock: 100, observedTimestamp: f.now };
  let finalizedState = { blockNumber: 99, blockHash: `0x${'f'.repeat(64)}`, timestamp: f.now - 24, claimed: false };
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => ({ ...snapshot,
    ...(input.includeFinalized ? { finalizedState } : {}) }));
  let view = f.mount();
  await act(async () => undefined);
  assert.equal(view.result.current.status?.claimed, false);
  snapshot = { ...snapshot, claimed: true, observedBlock: 101, blockHash: receiptBlockHash };
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.submitted, false);
  const observer = JSON.parse(window.sessionStorage.getItem(f.key)!);
  assert.equal(typeof observer.id, 'string');
  assert.deepEqual(observer, { id: observer.id, transactionHash: null, settled: true });
  if (reload) {
    await act(async () => view.unmount());
    openTab(window.location.href, snapshotTab());
    view = f.mount(wallet());
    await act(async () => undefined);
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.pending, false);
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), observer);
  }
  const proofReads = () => f.service.mock.calls.filter(call => call.arguments[0].includeFinalized).length;
  const before = proofReads();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(proofReads() > before);
  snapshot = { ...snapshot, claimed: false, observedBlock: 102, blockHash: `0x${'e'.repeat(64)}` };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.submitted, false);
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), observer);
  const dormantReads = f.service.mock.callCount();
  await act(async () => t.mock.timers.tick(12_000));
  assert.equal(f.service.mock.callCount(), dormantReads);
  snapshot = { ...snapshot, claimed: true, observedBlock: 103, blockHash: receiptBlockHash };
  await f.focus();
  assert.equal(view.result.current.status?.claimed, true);
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), observer);
  finalizedState = { blockNumber: snapshot.observedBlock, blockHash: snapshot.blockHash,
    timestamp: snapshot.observedTimestamp, claimed: true };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(f.key), null);
  const completedReads = f.service.mock.callCount();
  await act(async () => t.mock.timers.tick(12_000));
  assert.equal(f.service.mock.callCount(), completedReads);
  assert.equal(f.prepare.mock.callCount(), 0);
  assert.equal(f.waits.length, 0);
  assert.equal(f.confirm.mock.callCount(), 0);
});

test('wallet preflight success permits an explicit retry after a reorg', async t => {
  const f = pendingClaimFixture(t);
  let snapshot = { ...status(), observedBlock: 100, observedTimestamp: f.now };
  f.service.mock.mockImplementation(async () => snapshot);
  const view = f.mount();
  await act(async () => undefined);
  snapshot = { ...snapshot, claimed: true, observedBlock: 101, blockHash: receiptBlockHash };
  await act(async () => view.result.current.claim());
  const observer = JSON.parse(window.sessionStorage.getItem(f.key)!);
  snapshot = { ...snapshot, claimed: false, observedBlock: 102, blockHash: `0x${'e'.repeat(64)}` };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.pending, false);
  assert.equal(f.waits.length, 0);
  await act(async () => view.result.current.claim());
  assert.equal(f.prepare.mock.callCount(), 1);
  assert.equal(f.waits.length, 1);
  assert.equal(view.result.current.pending, true);
  const retry = JSON.parse(window.sessionStorage.getItem(f.key)!);
  assert.notEqual(retry.id, observer.id);
  assert.equal(retry.settled, undefined);
  assert.equal(retry.wallet, owner);
});

test('legacy preflight success creates no card observer or wallet submission', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 } });
  const view = f.mount();
  await act(async () => undefined);
  f.setSnapshot({ claimed: true, observedBlock: 101, blockHash: receiptBlockHash });
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), null);
  const reads = f.service.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(f.service.mock.callCount(), reads);
  assert.equal(f.prepare.mock.callCount(), 0);
  assert.equal(f.waits.length, 0);
  assert.equal(f.confirm.mock.callCount(), 0);
});

test('one-confirmation success retains an unresolved wallet intent for its late hash', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => ({ ...status(1, true),
    observedBlock: 101, blockHash: receiptBlockHash,
    ...(input.includeFinalized ? { finalizedState: { blockNumber: 99, blockHash: `0x${'f'.repeat(64)}`,
      timestamp: f.now - 24, claimed: false } } : {}) }));
  await f.focus();
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, null);
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 101), finalized: false }));
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, transactionHash);
  assert.equal(view.result.current.status?.claimed, true);
  assert.ok(f.confirm.mock.callCount() > 0);
  f.confirm.mock.mockImplementation(async () => confirmed(1, 101));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(f.key), null);
});

async function settledWalletClaimFixture(t: TestContext, outcome: 'rejection' | 'finalized failure') {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  const original = JSON.parse(window.sessionStorage.getItem(f.key)!);
  let snapshot = { ...status(1, true), observedBlock: 101, observedTimestamp: f.now, blockHash: receiptBlockHash };
  let finalizedState = { blockNumber: 99, blockHash: `0x${'f'.repeat(64)}`, timestamp: f.now - 24, claimed: false };
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => ({ ...snapshot,
    ...(input.includeFinalized ? { finalizedState } : {}) }));
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 90), status: 'failed' as const, confirmations: 12,
    finalizedState }));
  await f.focus();
  assert.equal(view.result.current.status?.claimed, true);
  await act(async () => {
    if (outcome === 'rejection') f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 }));
    else f.waits[0].resolve(transactionHash);
  });
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.submitted, false);
  assert.equal(view.result.current.claimError, null);
  const settled = JSON.parse(window.sessionStorage.getItem(f.key)!);
  assert.equal(settled.id, original.id);
  assert.equal(settled.settled, true);
  assert.equal(settled.transactionHash, outcome === 'rejection' ? null : transactionHash);
  return { ...f, view, settled,
    observe(claimed: boolean, block: number) {
      snapshot = { ...snapshot, claimed, observedBlock: block, observedTimestamp: f.now + (block - 101) * 12,
        blockHash: claimed ? receiptBlockHash : `0x${'e'.repeat(64)}` };
    },
    finalize() { finalizedState = { blockNumber: snapshot.observedBlock, blockHash: snapshot.blockHash,
      timestamp: snapshot.observedTimestamp, claimed: true }; },
  };
}

for (const outcome of ['rejection', 'finalized failure'] as const) {
  test(`wallet ${outcome} preserves provisional success through reload, reorg and card finality`, async t => {
    const f = await settledWalletClaimFixture(t, outcome);
    const confirmations = f.confirm.mock.callCount();
    const proofReads = () => f.service.mock.calls.filter(call => call.arguments[0].includeFinalized).length;
    await act(async () => f.view.unmount());
    openTab(window.location.href, snapshotTab());
    const view = f.mount();
    await act(async () => undefined);
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.pending, false);
    assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
    const before = proofReads();
    await act(async () => t.mock.timers.tick(4_000));
    assert.ok(proofReads() > before);
    assert.equal(f.confirm.mock.callCount(), confirmations);
    assert.equal(f.waits.length, 1);

    f.observe(false, 102);
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(view.result.current.status?.claimed, false);
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.submitted, false);
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), f.settled);
    const dormantReads = f.service.mock.callCount();
    await act(async () => t.mock.timers.tick(12_000));
    assert.equal(f.service.mock.callCount(), dormantReads);
    assert.equal(f.waits.length, 1);

    f.observe(true, 103);
    await f.focus();
    assert.equal(view.result.current.status?.claimed, true);
    const resumedReads = proofReads();
    await act(async () => t.mock.timers.tick(4_000));
    assert.ok(proofReads() > resumedReads);
    assert.ok(window.sessionStorage.getItem(f.key));
    f.finalize();
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(window.sessionStorage.getItem(f.key), null);
    const completedReads = f.service.mock.callCount();
    await act(async () => t.mock.timers.tick(12_000));
    assert.equal(f.service.mock.callCount(), completedReads);
    assert.equal(f.confirm.mock.callCount(), confirmations);
  });

  test(`wallet ${outcome} permits an explicit retry after the observed success is reorganized`, async t => {
    const f = await settledWalletClaimFixture(t, outcome);
    f.observe(false, 102);
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(f.view.result.current.status?.claimed, false);
    assert.equal(f.view.result.current.pending, false);
    assert.equal(f.waits.length, 1);
    await act(async () => f.view.result.current.claim());
    assert.equal(f.waits.length, 2);
    assert.equal(f.view.result.current.pending, true);
    const retry = JSON.parse(window.sessionStorage.getItem(f.key)!);
    assert.notEqual(retry.id, f.settled.id);
    assert.equal(retry.settled, undefined);
    assert.equal(retry.transactionHash, null);
  });
}

test('same-batch wallet rejection and provisional success retain card observation', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  const live = Promise.withResolvers<TarotStatus>();
  let snapshot = { ...status(1, true), observedBlock: 101, blockHash: receiptBlockHash };
  let reads = 0;
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => ++reads === 1 ? live.promise : { ...snapshot,
    ...(input.includeFinalized ? { finalizedState: { blockNumber: 99, blockHash: `0x${'f'.repeat(64)}`,
      timestamp: f.now - 24, claimed: false } } : {}) });
  await act(async () => t.mock.timers.tick(4_000));
  await act(async () => {
    live.resolve(snapshot);
    f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 }));
  });
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  snapshot = { ...snapshot, claimed: false, observedBlock: 102, blockHash: `0x${'e'.repeat(64)}` };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(f.waits.length, 1);
});

test('orphaned wallet claims require finalized unclaimed expiry before releasing recovery', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ claimed: true, observedBlock: 100, blockHash: receiptBlockHash });
  let receipt: TarotConfirmResponse = { ...confirmed(1, 100), finalized: false };
  f.confirm.mock.mockImplementation(async () => receipt);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  f.setSnapshot({ claimed: false });
  receipt = { ...receipt, status: 'pending', confirmations: 0, blockNumber: null, blockHash: null };
  await f.expire();
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
  receipt = { ...receipt, finalizedState: { blockNumber: 160, blockHash: receiptBlockHash,
    timestamp: f.now + 696, claimed: false } };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
});

test('finalized expiry preserves observation when an overlapping live response later reports success', async t => {
  const f = pendingClaimFixture(t);
  const proof = Promise.withResolvers<TarotStatus>();
  const live = Promise.withResolvers<TarotStatus>();
  const deadline = f.now - 600;
  const finalizedState = { blockNumber: 90, blockHash: `0x${'f'.repeat(64)}`, timestamp: deadline + 1, claimed: false };
  let snapshot = { ...status(), observedBlock: 100, observedTimestamp: f.now };
  let holdLive = false;
  let liveStarted = false;
  let proofReads = 0;
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => {
    if (input.includeFinalized) return ++proofReads === 1 ? proof.promise : { ...snapshot, finalizedState };
    if (holdLive) { liveStarted = true; return live.promise; }
    return snapshot;
  });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'expired', wallet: owner, transactionHash: null, deadline }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(proofReads, 1);
  assert.equal(view.result.current.pending, true);
  holdLive = true;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(liveStarted, true);
  await act(async () => proof.resolve({ ...snapshot, finalizedState }));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);

  snapshot = { ...snapshot, claimed: true, observedBlock: 101, blockHash: receiptBlockHash };
  holdLive = false;
  await act(async () => live.resolve(snapshot));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  const reads = proofReads;
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(proofReads > reads);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(f.confirm.mock.callCount(), 0);
  assert.equal(f.waits.length, 0);
});

test('a reverted wallet receipt stays watched until its failure is finalized', async t => {
  const f = pendingClaimFixture(t);
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 100), status: 'failed' as const, finalized: false }));
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.pending, true);
  assert.equal(view.result.current.claimError, null);
  assert.ok(window.sessionStorage.getItem(f.key));
  assert.equal(f.confirm.mock.calls[0].arguments[0].includeFinalized, undefined);
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 100), status: 'failed' as const }));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(f.confirm.mock.calls.at(-1)!.arguments[0].includeFinalized, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.claimError, 'The claim transaction failed. Please try again.');
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
});

test('slow wallet finality checks never block live success or reorg status polling', async t => {
  const f = pendingClaimFixture(t);
  const proof = Promise.withResolvers<TarotConfirmResponse>();
  let finalityCalls = 0;
  f.confirm.mock.mockImplementation(async (input: TarotConfirmRequest): Promise<TarotConfirmResponse> => {
    if (input.includeFinalized) { finalityCalls++; return proof.promise; }
    return { ...confirmed(1, 100), status: 'pending', confirmations: 0, blockNumber: null, blockHash: null, finalized: false };
  });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(finalityCalls, 0);
  assert.equal(view.result.current.pending, true);
  f.setSnapshot({ claimed: true, observedBlock: 101, blockHash: receiptBlockHash });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(finalityCalls, 1);
  f.setSnapshot({ claimed: false, observedBlock: 102, blockHash: `0x${'e'.repeat(64)}` });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, true);
  f.setSnapshot({ claimed: true, observedBlock: 103, blockHash: receiptBlockHash });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(finalityCalls, 1);
  assert.ok(window.sessionStorage.getItem(f.key));
  await act(async () => proof.resolve({ ...confirmed(1, 103), finalized: true }));
  assert.equal(window.sessionStorage.getItem(f.key), null);
});

test('completed claim observers leave the fresh claim access budget available', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let accessReads = 0;
  let observerReads = 0;
  mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => {
    if (input.background || input.includeFinalized) observerReads++;
    else if (++accessReads > 30) throw new TarotApiError('Too many attempts.', 429, Date.now() + 60_000);
    return { ...status(input.tokenId, input.tokenId < 4), backendClaim: input.tokenId < 4
      ? backendOperation({ state: 'confirmed', revision: 1, finalized: false }) : null };
  });
  for (const tokenId of [1, 2, 3]) renderHook(() => useTarotClaim({ ...request, tokenId }, noProviderWallet()));
  await act(async () => undefined);
  for (let tick = 0; tick < 15; tick++) await act(async () => t.mock.timers.tick(4_000));
  assert.equal(accessReads, 3);
  assert.equal(observerReads, 45);
  const fresh = renderHook(() => useTarotClaim({ ...request, tokenId: 4 }, noProviderWallet()));
  await act(async () => undefined);
  assert.equal(fresh.result.current.status?.claimed, false);
  assert.equal(fresh.result.current.coolingDown, false);
  assert.equal(fresh.result.current.error, null);
  assert.equal(accessReads, 4);
});

test('a late finality response cannot clear a wallet watcher after live reorg status', async t => {
  const f = pendingClaimFixture(t);
  const proof = Promise.withResolvers<TarotConfirmResponse>();
  f.setSnapshot({ claimed: true, observedBlock: 100, blockHash: receiptBlockHash });
  f.confirm.mock.mockImplementation(() => proof.promise);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'watch', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(f.confirm.mock.calls[0].arguments[0].includeFinalized, true);
  f.setSnapshot({ claimed: false, observedBlock: 101, blockHash: `0x${'e'.repeat(64)}` });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  await act(async () => proof.resolve(confirmed(1, 100)));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
});

test('DMX API accepts rollout compatibility and validates optional finality evidence', async () => {
  let response: unknown = { ...status(), config: { ...config, confirmationBlocks: 3 } };
  mock.method(globalThis, 'fetch', async () => Response.json(response));
  assert.equal((await tarotApi.status(request)).config.confirmationBlocks, 3);
  response = { ...status(), config: { ...config, confirmationBlocks: 1 } };
  assert.equal((await tarotApi.status(request)).config.confirmationBlocks, 1);
  const input = { ...request, wallet: owner, transactionHash };
  const finalState = { blockNumber: 6, blockHash: receiptBlockHash, timestamp: 2_000_000_000, claimed: true };
  for (const finalized of [undefined, false, true]) {
    response = { ...confirmed(), finalized, finalizedState: finalState };
    assert.equal((await tarotApi.confirm(input)).finalized, finalized);
  }
  response = { ...status(), finalizedState: finalState };
  assert.deepEqual((await tarotApi.status({ ...request, includeFinalized: true })).finalizedState, finalState);
  for (const finalizedState of [null, {}, { ...finalState, timestamp: -1 }, { ...finalState, claimed: 'true' },
    { ...finalState, blockNumber: 1.5 }, { ...finalState, blockHash: 'bad' }]) {
    response = { ...status(), finalizedState };
    await assert.rejects(tarotApi.status(request), /verify/);
    response = { ...confirmed(), finalizedState };
    await assert.rejects(tarotApi.confirm(input), /verify/);
  }
  for (const value of [{ ...confirmed(), finalized: 'true' }, { ...confirmed(), status: 'pending' },
    { ...confirmed(), finalizedState: { ...finalState, blockNumber: 5 } },
    { ...confirmed(), finalizedState: { ...finalState, blockHash: transactionHash } }]) {
    response = value;
    await assert.rejects(tarotApi.confirm(input), /verify/);
  }
});

test('an expired rejected wallet receipt recovers only with independent finalized evidence', async t => {
  const f = pendingClaimFixture(t);
  const deadline = f.now - 600;
  let finalizedTimestamp = deadline;
  f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('Unrecognized failed receipt.', 400); });
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => ({ ...status(), observedBlock: 100,
    observedTimestamp: f.now, ...(input.includeFinalized ? { finalizedState: {
      blockNumber: 90, blockHash: receiptBlockHash, timestamp: finalizedTimestamp, claimed: false,
    } } : {}) }));
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'expired', wallet: owner, transactionHash, deadline }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
  assert.equal(f.service.mock.calls.filter(call => call.arguments[0].includeFinalized).length, 1);
  finalizedTimestamp = deadline + 1;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(f.confirm.mock.callCount(), 2);
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(view.result.current.claimError, null);
});

test('a slow receipt-rejection fallback keeps live polling without overlapping proofs', async t => {
  const f = pendingClaimFixture(t);
  const proof = Promise.withResolvers<TarotStatus>();
  f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('Unrecognized failed receipt.', 400); });
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => input.includeFinalized ? proof.promise : status());
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'expired', wallet: owner, transactionHash, deadline: f.now - 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  const reads = f.service.mock.callCount();
  for (let tick = 0; tick < 3; tick++) await act(async () => t.mock.timers.tick(4_000));
  assert.ok(f.service.mock.callCount() > reads);
  assert.equal(f.service.mock.calls.filter(call => call.arguments[0].includeFinalized).length, 1);
  assert.equal(f.confirm.mock.callCount(), 1);
  assert.equal(view.result.current.pending, true);
  await act(async () => proof.resolve({ ...status(), finalizedState: {
    blockNumber: 5, blockHash: status().blockHash, timestamp: f.now, claimed: false,
  } }));
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
});

for (const responseStatus of [401, 429]) test(`receipt-rejection fallback preserves recovery on HTTP ${responseStatus}`, async t => {
  const f = pendingClaimFixture(t);
  f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('Unrecognized failed receipt.', 400); });
  f.service.mock.mockImplementation(async (input: TarotStatusRequest) => {
    if (input.includeFinalized) throw new TarotApiError('Finality unavailable.', responseStatus,
      responseStatus === 429 ? Date.now() + 60_000 : null);
    return status();
  });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'expired', wallet: owner, transactionHash, deadline: f.now - 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.ok(window.sessionStorage.getItem(f.key));
  if (responseStatus === 429) assert.equal(view.result.current.coolingDown, true);
  else assert.equal(view.result.current.status, null);
});

for (const receiptStatus of ['confirmed', 'failed'] as const) test(`legacy three-confirmation ${receiptStatus} receipts settle without finality fields`, async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 }, observedBlock: 99 });
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 100), status: receiptStatus, confirmations: 3, finalized: undefined }));
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'legacy', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.status?.claimed, receiptStatus === 'confirmed');
  assert.equal(window.sessionStorage.getItem(f.key), null);
  assert.ok(f.confirm.mock.calls.every(call => call.arguments[0].includeFinalized === undefined));
  assert.ok(f.service.mock.calls.every(call => call.arguments[0].background === undefined && call.arguments[0].includeFinalized === undefined));
});

test('legacy three-confirmation wallet rejection clears recovery without a settled observer', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 } });
  const view = await f.begin();
  await act(async () => f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 })));
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), null);
  const reads = f.service.mock.callCount();
  await act(async () => t.mock.timers.tick(12_000));
  assert.equal(f.service.mock.callCount(), reads);
});

for (const hash of [null, transactionHash]) test(`legacy expiry releases ${hash ? 'submitted' : 'hashless'} wallet recovery`, async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 } });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'legacy', wallet: owner, transactionHash: hash, deadline: f.now - 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), null);
  assert.equal(f.confirm.mock.callCount(), 0);
  assert.ok(f.service.mock.calls.every(call => call.arguments[0].includeFinalized === undefined));
});

test('legacy claimed status releases an unresolved wallet wait without reviving its late hash', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 } });
  const view = await f.begin();
  f.setSnapshot({ claimed: true, observedBlock: 101, blockHash: receiptBlockHash });
  await f.focus();
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), null);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(window.sessionStorage.getItem(f.key), null);
  assert.equal(f.confirm.mock.callCount(), 0);
});

test('a rejected status observation does not retry without its background and finality flags', async () => {
  const bodies: TarotStatusRequest[] = [];
  mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { code: 'invalid-argument' } }, { status: 400 });
  });
  const input = { ...request, requestId: '00000000-0000-4000-8000-000000000002', background: true, includeFinalized: true };
  await assert.rejects(tarotApi.status(input), { status: 400 });
  assert.deepEqual(bodies, [input]);
});

test('Tarot routing separates public artwork IDs from network-specific claim credentials', () => {
  assert.equal(resolveNfcLink('?code=basel').kind, 'placeholder');
  for (const tokenId of [1, 777]) {
    const link = resolveNfcLink(search(tokenId));
    assert.equal(link.kind, 'tarot');
    if (link.kind === 'tarot') assert.deepEqual(link.request, { ...request, tokenId });
    for (const suffix of ['', '&testnet=false']) {
      const mainnet = resolveNfcLink(`?code=${code}&tokenId=${tokenId}${suffix}`);
      assert.equal(mainnet.kind, 'tarot');
      if (mainnet.kind === 'tarot') assert.deepEqual(mainnet.request, { ...mainnetRequest, tokenId });
    }
  }
  for (const query of ['', '?code=basel&testnet=true',
    ...['0', '778', '1.5', '01', '-1', '1e2', 'NaN'].map(id => `?code=${code}&tokenId=${id}&testnet=true`),
    `${search()}&tokenId=1`]) {
    assert.equal(resolveNfcLink(query).kind, 'invalid', query);
  }
  for (const query of ['?tokenId=1', '?tokenId=777', '?code=basel&tokenId=1',
    `?code=${code}&tokenId=1&testnet=TRUE`,
    `?code=guess&tokenId=1&testnet=true`, `${search()}&code=${code}`, `${search()}&testnet=true`]) {
    assert.equal(resolveNfcLink(query).kind, 'artwork', query);
  }
});

test('NFC identity changes with token ID and testnet, while unrelated parameters preserve it', () => {
  window.history.replaceState(null, '', `/nfc${search()}`);
  const view = renderHook(useAppRoute);
  const first = view.result.current;
  act(() => { window.history.replaceState(null, '', `/nfc${search(777)}`); window.dispatchEvent(new dom.window.PopStateEvent('popstate')); });
  assert.notEqual(view.result.current, first);
  const second = view.result.current;
  act(() => { window.history.replaceState(null, '', `/nfc${search(777)}&from=wallet`); window.dispatchEvent(new dom.window.PopStateEvent('popstate')); });
  assert.equal(view.result.current, second);
  const newCode = crypto.randomUUID();
  act(() => {
    window.history.replaceState(null, '', `/nfc${search(777).replace(code, newCode.toUpperCase())}`);
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  const rescanned = view.result.current.nfcLink;
  assert.ok(rescanned?.kind === 'tarot');
  assert.deepEqual(rescanned.request, { code: newCode, tokenId: 777, testnet: true });
  act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(view.result.current.nfcLink, rescanned);
  act(() => {
    window.history.replaceState(null, '', '/nfc?tokenId=1&testnet=true');
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  const original = view.result.current.nfcLink;
  assert.ok(original?.kind === 'tarot');
  assert.deepEqual(original.request, request);
  act(() => { window.history.replaceState(null, '', `/nfc${search(777).replace('true', 'false')}`); window.dispatchEvent(new dom.window.PopStateEvent('popstate')); });
  const mainnet = view.result.current.nfcLink;
  assert.ok(mainnet?.kind === 'tarot');
  assert.deepEqual(mainnet.request, { ...mainnetRequest, tokenId: 777 });
});

test('a scanned card can be claimed after reloading its shareable URL, while a recipient sees only artwork', async () => {
  const service = mockService();
  const value = wallet(true);
  window.history.replaceState({ retained: true }, '', `/nfc/${search()}&from=tag&from=card#receipt`);
  const historyLength = window.history.length;
  const scanned = render(createElement(RoutedCard, { value }), { reactStrictMode: true });
  const shareUrl = window.location.href;
  assert.equal(shareUrl, 'https://mons.shop/nfc/?tokenId=1&testnet=true&from=tag&from=card#receipt');
  assert.equal(window.history.length, historyLength);
  assert.deepEqual(window.history.state, { retained: true });
  await scanned.findByRole('button', { name: 'Claim' });
  scanned.unmount();

  openTab(shareUrl, snapshotTab());
  const reloaded = render(createElement(RoutedCard, { value }));
  const claim = await reloaded.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(claim));
  assert.equal(service.prepare.mock.callCount(), 1);
  assert.deepEqual(service.prepare.mock.calls[0].arguments[0], { ...request, wallet: owner });
  reloaded.unmount();

  openTab(shareUrl);
  const previousRequests = service.status.mock.callCount();
  const recipient = render(createElement(RoutedCard, { value }));
  const artwork = within(recipient.getByRole('main', { name: 'Tarot card' }));
  assert.equal(artwork.getByRole('img').getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/1.webp');
  assert.equal(artwork.queryByRole('button', { name: 'Claim' }), null);
  assert.equal(service.status.mock.callCount(), previousRequests);
});

test('browser history restores only an unambiguous matching card and ignores malformed scans', () => {
  window.history.replaceState(null, '', `/nfc${search()}`);
  const view = renderHook(useAppRoute);
  const visit = (query: string) => {
    act(() => {
      window.history.replaceState(null, '', `/nfc${query}`);
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
    return view.result.current.nfcLink;
  };
  for (const query of ['?tokenId=2&testnet=true', '?tokenId=1', '?tokenId=1&testnet=false',
    '?tokenId=1&testnet=true&testnet=true', '?tokenId=1&testnet=true&code=',
    '?tokenId=1&testnet=true&code=wrong', `${search()}&%63ode=${code}`]) {
    assert.equal(visit(query)?.kind, 'artwork');
    assert.equal(new URLSearchParams(window.location.search).has('code'), false);
    act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
    assert.equal(view.result.current.nfcLink?.kind, 'artwork');
  }
  assert.equal(visit(`${search()}&tokenId=2`)?.kind, 'invalid');
  assert.equal(new URLSearchParams(window.location.search).has('code'), false);
  const link = visit('?tokenId=1&testnet=true');
  assert.ok(link?.kind === 'tarot');
  assert.deepEqual(link.request, request);
  assert.equal(visit('?code=basel')?.kind, 'placeholder');
  assert.equal(window.location.search, '?code=basel');
});

for (const outcome of ['accepted', 'rejected', 'accepted with session storage blocked'] as const) test(`same-card rescan across reloads: ${outcome}`, async t => {
  const accepted = outcome !== 'rejected';
  const replacement = crypto.randomUUID();
  const validating = Promise.withResolvers<TarotStatus>();
  const service = mock.method(tarotApi, 'status', async ({ code: supplied }: TarotRequest) =>
    supplied === replacement ? validating.promise : status());
  const value = wallet();
  window.history.replaceState(null, '', `/nfc${search()}`);
  const scanned = render(createElement(RoutedCard, { value }));
  await scanned.findByRole('button', { name: 'Claim' });
  const cleanHref = window.location.href;
  const blocked = outcome === 'accepted with session storage blocked'
    ? t.mock.getter(window, 'sessionStorage', () => { throw new DOMException('Storage unavailable', 'SecurityError'); })
    : null;
  act(() => {
    window.history.pushState(null, '', `${cleanHref}&code=${replacement}`);
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  blocked?.mock.restore();
  assert.equal(window.location.href, cleanHref);
  assert.equal(service.mock.calls.at(-1)?.arguments[0].code, replacement);
  assert.equal(JSON.stringify(window.history.state).includes(replacement), false);
  const rescanningTab = snapshotTab();
  scanned.unmount();

  openTab(cleanHref, { local: rescanningTab.local });
  const separate = render(createElement(RoutedCard, { value }));
  assert.equal(service.mock.calls.at(-1)?.arguments[0].code, code);
  await separate.findByRole('button', { name: 'Claim' });
  separate.unmount();

  openTab(cleanHref, rescanningTab);
  const reloaded = render(createElement(RoutedCard, { value }));
  assert.equal(service.mock.calls.at(-1)?.arguments[0].code, replacement);
  await act(async () => {
    if (accepted) validating.resolve(status());
    else validating.reject(new TarotApiError('Invalid Tarot claim link', 401, null, true));
  });
  await act(async () => { window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })); });
  if (accepted) await reloaded.findByRole('button', { name: 'Claim' });
  else {
    assert.equal(service.mock.calls.at(-1)?.arguments[0].code, replacement);
    assert.ok(reloaded.getByRole('main', { name: 'Tarot card' }));
    assert.equal(reloaded.queryByRole('button', { name: 'Claim' }), null);
  }
  reloaded.unmount();

  openTab(cleanHref, snapshotTab());
  const reopened = render(createElement(RoutedCard, { value }));
  assert.equal(service.mock.calls.at(-1)?.arguments[0].code, accepted ? replacement : code);
  await reopened.findByRole('button', { name: 'Claim' });
});

test('interrupted rescans do not accumulate local credentials and each history entry can resume', t => {
  const primary = 'mons.shop.tarot.claim:sepolia:1';
  window.localStorage.setItem(primary, code);
  const blocked = t.mock.getter(window, 'sessionStorage', () => { throw new DOMException('Blocked', 'SecurityError'); });
  const entries = Array.from({ length: 3 }, () => {
    const replacement = crypto.randomUUID();
    window.history.pushState(null, '', `/nfc${search().replace(code, replacement)}`);
    const view = renderHook(useAppRoute);
    view.unmount();
    return { replacement, state: window.history.state };
  });
  blocked.mock.restore();
  const local = Object.entries(window.localStorage);
  assert.equal(local.length, 2);
  const href = window.location.href;
  for (const { replacement, state } of entries) {
    assert.equal(JSON.stringify([state, local]).includes(replacement), false);
    openTab(href, { local, state });
    const view = renderHook(useAppRoute);
    const link = view.result.current.nfcLink;
    assert.ok(link?.kind === 'tarot');
    assert.equal(link.request.code, replacement);
    view.unmount();
  }
});

function blockLocalWrites(t: TestContext) {
  const local = window.localStorage;
  const prototype: Storage = Object.getPrototypeOf(local);
  const setItem = prototype.setItem;
  t.mock.method(prototype, 'setItem', function (this: Storage, key: string, value: string) {
    if (this === local) throw new DOMException('Local storage full', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
}

test('a first scan survives reload in the same tab when local storage is full', t => {
  blockLocalWrites(t);
  window.history.replaceState(null, '', `/nfc${search()}`);
  const scan = renderHook(useAppRoute);
  assert.equal(scan.result.current.nfcLink?.kind, 'tarot');
  assert.equal(window.location.search, '?tokenId=1&testnet=true');
  scan.unmount();

  openTab(window.location.href, snapshotTab());
  const restored = renderHook(useAppRoute).result.current.nfcLink;
  assert.ok(restored?.kind === 'tarot');
  assert.deepEqual(restored.request, request);
  act(() => {
    window.history.replaceState(null, '', `/nfc${search()}`);
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  assert.equal(window.localStorage.getItem('mons.shop.tarot.claim:sepolia:1'), code);
});

test('reopening the clean URL in the same tab uses the verified replacement when local writes failed', async t => {
  window.localStorage.setItem('mons.shop.tarot.claim:sepolia:1', code);
  blockLocalWrites(t);
  const replacement = crypto.randomUUID();
  window.history.replaceState(null, '', `/nfc${search().replace(code, replacement)}`);
  mockService();
  const scan = render(createElement(RoutedCard, { value: wallet() }));
  await scan.findByRole('button', { name: 'Claim' });
  scan.unmount();
  openTab(window.location.href, { ...snapshotTab(), state: null });
  const view = renderHook(useAppRoute);
  const restored = view.result.current.nfcLink;
  assert.ok(restored?.kind === 'tarot');
  assert.equal(restored.request.code, replacement);
  window.localStorage.removeItem('mons.shop.tarot.claim:sepolia:1');
  act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
  const retained = view.result.current.nfcLink;
  assert.ok(retained?.kind === 'tarot');
  assert.equal(retained.request.code, replacement);
  const newer = crypto.randomUUID();
  window.localStorage.setItem('mons.shop.tarot.claim:sepolia:1', newer);
  act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
  const updated = view.result.current.nfcLink;
  assert.ok(updated?.kind === 'tarot');
  assert.equal(updated.request.code, newer);
});

for (const accepted of [true, false]) test(`a conflicting rescan revalidates before ${accepted ? 'promotion' : 'rejection'}`, async () => {
  const primary = 'mons.shop.tarot.claim:sepolia:1';
  window.localStorage.setItem(primary, code);
  const candidate = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const first = Promise.withResolvers<TarotStatus>();
  const second = Promise.withResolvers<TarotStatus>();
  const service = mock.method(tarotApi, 'status', (_request: TarotRequest) => first.promise);
  window.history.replaceState(null, '', `/nfc${search().replace(code, candidate)}`);
  render(createElement(RoutedCard, { value: wallet() }));
  await waitFor(() => assert.equal(service.mock.callCount(), 1));
  assert.equal(service.mock.calls[0].arguments[0].code, candidate);
  window.localStorage.setItem(primary, newer);
  service.mock.mockImplementation(() => second.promise);
  await act(async () => first.resolve(status()));
  assert.equal(window.localStorage.getItem(primary), newer);
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(service.mock.callCount(), 2);
  assert.equal(service.mock.calls[1].arguments[0].code, candidate);
  await act(async () => {
    if (accepted) second.resolve(status());
    else second.reject(new TarotApiError('Revoked', 401, null, true));
  });
  assert.equal(window.localStorage.getItem(primary), accepted ? candidate : newer);
});

test('repeated concurrent credential changes retry after the bounded validation attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const primary = 'mons.shop.tarot.claim:sepolia:1';
  window.localStorage.setItem(primary, crypto.randomUUID());
  window.history.replaceState(null, '', `/nfc${search()}`);
  const route = renderHook(useAppRoute).result.current.nfcLink;
  assert.ok(route?.kind === 'tarot');
  let calls = 0;
  mock.method(tarotApi, 'status', async () => {
    if (++calls <= 2) window.localStorage.setItem(primary, crypto.randomUUID());
    return status();
  });
  const claim = renderHook(() => useTarotClaim(route.request, wallet()));
  await act(async () => undefined);
  assert.equal(calls, 2);
  assert.equal(claim.result.current.status, null);
  assert.notEqual(window.localStorage.getItem(primary), code);
  await act(async () => t.mock.timers.tick(2_000));
  assert.equal(calls, 3);
  assert.ok(claim.result.current.status);
  assert.equal(window.localStorage.getItem(primary), code);
});

for (const changed of [false, true]) test(`a revalidated scan ${changed ? 'preserves a newer code' : 'restores the original code'} for reload`, async () => {
  let allowed = true;
  mock.method(tarotApi, 'status', async () => {
    if (!allowed) throw new TarotApiError('Revoked', 401, null, true);
    return status();
  });
  window.history.replaceState(null, '', `/nfc${search()}`);
  const scan = render(createElement(RoutedCard, { value: wallet() }));
  await scan.findByRole('button', { name: 'Claim' });
  allowed = false;
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(scan.queryByRole('button', { name: 'Claim' }), null);
  const newer = crypto.randomUUID();
  if (changed) window.localStorage.setItem('mons.shop.tarot.claim:sepolia:1', newer);
  allowed = true;
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  await scan.findByRole('button', { name: 'Claim' });
  scan.unmount();
  openTab(window.location.href, snapshotTab());
  const restored = renderHook(useAppRoute).result.current.nfcLink;
  assert.ok(restored?.kind === 'tarot');
  assert.equal(restored.request.code, changed ? newer : code);
});

for (const [response, apiCode, replaced] of [
  [401, 'unauthenticated', false], [401, 'unauthenticated', true], [401, undefined, false],
  [403, 'permission-denied', false], [503, 'unavailable', false],
] as const) {
  const cleared = response === 401 && apiCode === 'unauthenticated' && !replaced;
  test(`status ${response} ${cleared ? 'clears the rejected' : 'preserves the'} ${replaced ? 'newer' : 'saved'} scan on reload`, async () => {
    const validation = Promise.withResolvers<Response>();
    mock.method(globalThis, 'fetch', () => validation.promise);
    window.history.replaceState(null, '', `/nfc${search()}`);
    const scan = render(createElement(RoutedCard, { value: wallet() }));
    const replacement = crypto.randomUUID();
    if (replaced) window.localStorage.setItem('mons.shop.tarot.claim:sepolia:1', replacement);
    await act(async () => validation.resolve(Response.json({ error: { code: apiCode } }, { status: response })));
    scan.unmount();
    openTab(window.location.href, snapshotTab());
    const restored = renderHook(useAppRoute).result.current.nfcLink;
    if (cleared) assert.equal(restored?.kind, 'artwork');
    else {
      assert.ok(restored?.kind === 'tarot');
      assert.equal(restored.request.code, replaced ? replacement : code);
    }
  });
}

test('blocked storage still scrubs the code and retains the scan in the current window', t => {
  const storage = Object.getPrototypeOf(window.localStorage);
  const blocked = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
  t.mock.method(storage, 'getItem', blocked);
  t.mock.method(storage, 'setItem', blocked);
  window.history.replaceState(null, '', `/nfc${search()}`);
  const view = renderHook(useAppRoute, { reactStrictMode: true });
  assert.equal(window.location.search, '?tokenId=1&testnet=true');
  act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true })));
  const link = view.result.current.nfcLink;
  assert.ok(link?.kind === 'tarot');
  assert.deepEqual(link.request, request);
  view.unmount();

  dom.window.close();
  ({ dom, setMediaQueryMatches } = setupFrontendDom());
  window.history.replaceState(null, '', '/nfc?tokenId=1&testnet=true');
  assert.equal(renderHook(useAppRoute).result.current.nfcLink?.kind, 'artwork');
});

test('Basel preserves the placeholder video and a supplied card ID switches to public artwork', () => {
  const service = mock.method(tarotApi, 'status');
  const open = mock.method(window, 'open', () => null);
  const value = wallet();
  const view = render(page('?code=basel', value));
  fireEvent.click(view.getByRole('button', { name: 'Claim' }));
  assert.deepEqual(open.mock.calls[0].arguments, ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', '_blank', 'noopener,noreferrer']);
  assert.equal(service.mock.callCount(), 0);
  view.rerender(page('?code=basel&tokenId=1&testnet=true', value));
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/1.webp');
  assert.equal(service.mock.callCount(), 0);
});

test('the header and large artwork appear before validation and remain mounted when already claimed', async () => {
  let finish!: (value: TarotStatus) => void;
  mock.method(tarotApi, 'status', () => new Promise<TarotStatus>(resolve => { finish = resolve; }));
  const view = render(page(search(777)));
  const header = view.getByRole('banner');
  assert.ok(within(header).getByRole('button', { name: 'Shop header' }));
  const artwork = assertArtworkPage(view).getByRole('img');
  assert.equal(artwork.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/777.webp');
  await waitFor(() => assert.ok(finish));
  await act(async () => finish(status(777, true)));
  assert.equal(view.getByRole('banner'), header);
  assert.equal(assertArtworkPage(view).getByRole('img'), artwork);
});

test('valid unclaimed links display one decorative layer per category with their card and receipt', async () => {
  mockService();
  mock.method(Math, 'random', () => 0.99);
  const view = render(page(search(777)));
  await view.findByRole('button', { name: 'Claim' });
  assert.equal(view.getAllByRole('img').length, 2);
  const hero = view.getByRole('img', { name: 'Mutating Card' });
  assert.equal(hero.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/777.webp');
  const foreground = view.container.querySelector<HTMLImageElement>('.nfc-tarot-hero')!;
  assert.equal(foreground.src, 'https://cdn.lil.org/nft/dmx/heroes/777.webp');
  assert.equal(foreground.alt, '');
  assert.equal(foreground.getAttribute('aria-hidden'), 'true');
  assert.equal(hero.nextElementSibling, foreground);
  assert.equal(view.getByRole('img', { name: 'NFC Card Receipt' }).getAttribute('src'), 'https://cdn.lil.org/nft/dmx/receipts/777.webp');
  const layers = cardLayers(view.container);
  assert.equal(layers.length, 3);
  assert.deepEqual(layers.map(layer => [layer.dataset.layer, layer.src]), [
    ['objects', 'https://cdn.lil.org/nft/dmx/layers/86.webp'],
    ['full-size', 'https://cdn.lil.org/nft/dmx/layers/84.webp'],
    ['particles', 'https://cdn.lil.org/nft/dmx/layers/85.webp'],
  ]);
  for (const layer of layers) assert.equal(layer.alt, '');
  for (const image of view.container.querySelectorAll('main img')) assert.equal(image.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(view.queryByRole('textbox'), null);
  const layerStack = layers[0].parentElement!;
  const decodes = [hero, ...layers, foreground].map(image => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const decode = mock.fn(() => promise);
    Object.defineProperty(image, 'decode', { value: decode });
    return { image, decode, resolve };
  });
  await act(async () => {
    for (const { image } of decodes) fireEvent.load(image);
  });
  for (const { decode, resolve } of decodes) {
    assert.equal(decode.mock.callCount(), 1);
    assert.equal(layerStack.dataset.ready, 'false');
    await act(async () => resolve());
  }
  assert.equal(layerStack.dataset.ready, 'true');
  assert.equal(foreground.dataset.ready, 'true');
});

for (const asset of ['hero', 'layer'] as const) {
  for (const failure of ['load', 'decode'] as const) {
    test(`a ${failure} failure for a ${asset} keeps the clean card ready without starting mutation`, async () => {
      mockService();
      const view = render(page(search()));
      await view.findByRole('button', { name: 'Claim' });
      const clean = view.getByRole('img', { name: 'Mutating Card' });
      const foreground = view.container.querySelector<HTMLImageElement>('.nfc-tarot-hero')!;
      const layers = cardLayers(view.container);
      const failed = asset === 'hero' ? foreground : layers[1];
      for (const image of [clean, foreground, ...layers]) {
        Object.defineProperty(image, 'decode', { value: () => image === failed && failure === 'decode'
          ? Promise.reject(new Error('Decode failed')) : Promise.resolve() });
      }
      await act(async () => {
        for (const image of [clean, foreground, ...layers]) {
          if (image === failed && failure === 'load') fireEvent.error(image);
          else fireEvent.load(image);
        }
      });
      assert.equal(clean.parentElement!.dataset.ready, 'true');
      assert.equal(layers[0].parentElement!.dataset.ready, 'false');
      if (asset === 'hero') assert.equal(foreground.dataset.ready, 'false');
      assert.equal(view.getByRole('img', { name: 'Mutating Card' }), clean);
    });
  }
}

test('the live claim card follows reduced-motion changes while keeping its hero and Claim control', async () => {
  const preference = '(prefers-reduced-motion: reduce)';
  setMediaQueryMatches(preference, true);
  mockService();
  const view = render(page(search()));
  const hero = assertArtworkPage(view).getByRole('img');
  const claim = await view.findByRole('button', { name: 'Claim' });
  assert.equal(cardLayers(view.container).length, 0);
  await act(async () => setMediaQueryMatches(preference, false));
  assert.equal(cardLayers(view.container).length, 3);
  await act(async () => setMediaQueryMatches(preference, true));
  assert.equal(cardLayers(view.container).length, 0);
  assert.equal(view.getByRole('img', { name: 'Mutating Card' }), hero);
  assert.equal(view.getByRole('button', { name: 'Claim' }), claim);
  assert.equal((claim as HTMLButtonElement).disabled, false);
});

test('public artwork links render immediately without validation, receipt loading or wallet actions', () => {
  const service = mock.method(tarotApi, 'status');
  const prepare = mock.method(tarotApi, 'prepare');
  const value = wallet();
  const connect = mock.method(value, 'connect');
  for (const query of ['?tokenId=1', '?tokenId=777&code=wrong', '?tokenId=1&code=&testnet=true',
    '?tokenId=777&code=wrong&testnet=true', '?tokenId=1&code=wrong&testnet=false', '?tokenId=777&code=']) {
    const view = render(page(query, value));
    const tokenId = new URLSearchParams(query).get('tokenId');
    const image = assertArtworkPage(view).getByRole('img');
    assert.equal(image.getAttribute('src'), `https://cdn.lil.org/nft/dmx/clean/${tokenId}.webp`);
    assert.equal(image.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(view.container.querySelector('img[src*="/dmx/receipts/"]'), null);
    assert.equal(view.queryByRole('alert'), null);
    view.unmount();
  }
  assert.equal(service.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('holo follows the card ID across artwork links and the compact claim view', async () => {
  const service = mockService();
  const view = render(page('?tokenId=768'));
  const cardStack = () => view.getByRole('img', { name: 'Mutating Card' }).closest('.nfc-tarot-card-stack')!;
  assert.equal(cardStack().getAttribute('data-holo'), 'true');
  view.rerender(page('?tokenId=4&testnet=true'));
  assert.equal(cardStack().hasAttribute('data-holo'), false);
  assert.equal(service.status.mock.callCount(), 0);

  view.rerender(page(search(22)));
  const stack = cardStack();
  assert.equal(stack.getAttribute('data-holo'), 'true');
  await view.findByRole('button', { name: 'Claim' });
  assert.equal(cardStack(), stack);
  assert.equal(cardStack().getAttribute('data-holo'), 'true');
  assert.equal(view.getByRole('img', { name: 'NFC Card Receipt' }).getAttribute('src'), 'https://cdn.lil.org/nft/dmx/receipts/22.webp');
});

test('claim layers wait until the same hero finishes moving into the claim layout', async () => {
  const validation = Promise.withResolvers<TarotStatus>();
  const motion = Promise.withResolvers<void>();
  const animate = mock.fn(() => ({ finished: motion.promise, cancel() {} }));
  Object.defineProperties(HTMLImageElement.prototype, {
    complete: { configurable: true, get: () => true },
    naturalWidth: { configurable: true, get: () => 881 },
  });
  const service = mock.method(tarotApi, 'status', () => validation.promise);
  const value = wallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  const image = assertArtworkPage(view).getByRole('img');
  const card = image.parentElement!;
  Object.defineProperty(card, 'animate', { value: animate });
  mock.method(card, 'getBoundingClientRect', () => new dom.window.DOMRect(0, 0, 220, 350));
  const header = view.getByRole('banner');
  assert.equal(view.container.querySelector('img[src*="/dmx/receipts/"]'), null);
  await act(async () => validation.resolve(status()));
  await waitFor(() => assert.equal(animate.mock.callCount(), 1));
  const main = view.getByRole('main', { name: 'NFC claim' });
  assert.equal(cardLayers(main).length, 0);
  await act(async () => motion.resolve());
  assert.equal(cardLayers(main).length, 3);
  assert.equal(within(main).getByRole('img', { name: 'Mutating Card' }), image);
  assert.equal(view.getByRole('banner'), header);
  assert.ok(within(main).getByRole('heading', { name: 'You got 2 NFTs:' }));
  assert.ok(within(main).getByRole('img', { name: 'NFC Card Receipt' }));
  assert.equal((within(main).getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.getByRole('img', { name: 'Mutating Card' }), image);
  assert.equal(view.getByRole('banner'), header);
  assert.equal(service.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 0);
});

for (const blocker of ['headerWalletOpen', 'walletModalVisible'] as const) {
  test(`eligible validation waits for ${blocker} to close without replacing artwork or header`, async () => {
    const validation = Promise.withResolvers<TarotStatus>();
    const service = mock.method(tarotApi, 'status', () => validation.promise);
    const value = wallet();
    const connect = mock.method(value, 'connect');
    const view = render(page(search(), value, { [blocker]: true }));
    const image = assertArtworkPage(view).getByRole('img');
    const header = view.getByRole('banner');
    const control = view.getByRole('button', { name: 'Shop header' });
    control.focus();
    await waitFor(() => assert.equal(service.mock.callCount(), 1));
    await act(async () => validation.resolve(status()));
    assert.equal(assertArtworkPage(view).getByRole('img'), image);
    assert.equal(view.getByRole('banner'), header);
    assert.equal(document.activeElement, control);
    await act(async () => view.rerender(page(search(), value, { [blocker]: false })));
    assert.equal(view.getByRole('img', { name: 'Mutating Card' }), image);
    assert.equal(view.getByRole('banner'), header);
    assert.equal(document.activeElement, control);
    assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
    assert.equal(service.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 0);
  });
}

test('disabled unclaimed cards remain in the silent large artwork view', async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: { ...config, enabled: false } }));
  const value = wallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  const image = assertArtworkPage(view).getByRole('img');
  await act(async () => undefined);
  assert.equal(assertArtworkPage(view).getByRole('img'), image);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(connect.mock.callCount(), 0);
});

test('changing credentials for the same card resets validation without accepting a stale result', async () => {
  const first = Promise.withResolvers<TarotStatus>();
  let firstSignal: AbortSignal | undefined;
  const service = mock.method(tarotApi, 'status', async (input: TarotRequest, signal?: AbortSignal) => {
    if (input.code === code) { firstSignal = signal; return first.promise; }
    throw new TarotApiError('This Tarot claim link is invalid.', 401);
  });
  const value = wallet();
  const view = render(page('?tokenId=1', value));
  const artworkSrc = 'https://cdn.lil.org/nft/dmx/clean/1.webp';
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), artworkSrc);
  assert.equal(service.mock.callCount(), 0);
  view.rerender(page(search(), value));
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), artworkSrc);
  await waitFor(() => assert.equal(service.mock.callCount(), 1));
  await act(async () => view.rerender(page(search().replace(code, '00000000-0000-4000-8000-000000000002'), value)));
  assert.equal(firstSignal?.aborted, true);
  await act(async () => first.resolve(status()));
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), artworkSrc);
  assert.equal(view.queryByRole('alert'), null);
  view.rerender(page('?tokenId=1', value));
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), artworkSrc);
  assert.equal(service.mock.callCount(), 2);
});

test('credential revocation restores the same hero and revalidation reuses the layer selection until reload', async () => {
  const random = mock.method(Math, 'random', () => 0);
  let denied = false;
  mock.method(tarotApi, 'status', async () => {
    if (denied) throw new TarotApiError('This Tarot claim link is invalid.', 403);
    return status();
  });
  const view = render(page(search()));
  const image = assertArtworkPage(view).getByRole('img');
  await view.findByRole('button', { name: 'Claim' });
  const selection = cardLayers(view.container).map(layer => layer.src);
  assert.equal(selection.length, 3);
  random.mock.mockImplementation(() => 0.99);
  denied = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(assertArtworkPage(view).getByRole('img'), image);
  assert.equal(view.queryByRole('alert'), null);
  denied = false;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.deepEqual(cardLayers(view.container).map(layer => layer.src), selection);
  view.unmount();
  const reloaded = render(page(search()));
  await reloaded.findByRole('button', { name: 'Claim' });
  const nextSelection = cardLayers(reloaded.container).map(layer => layer.src);
  assert.equal(nextSelection.length, 3);
  assert.notDeepEqual(nextSelection, selection);
});

test('background validation and wallet restoration errors are not user-initiated claim feedback', async () => {
  const value = { ...wallet(), error: 'An old wallet connection failed.' };
  mock.method(tarotApi, 'status', async () => { throw new TarotApiError('This Tarot claim link is invalid.', 401); });
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(view.result.current.error, 'This Tarot claim link is invalid.');
  assert.equal(view.result.current.claimError, null);
});

test('a rejected manual claim remains visible independently of later background reads', async () => {
  mockService();
  const value = wallet(true);
  const original = value.provider!.request;
  mock.method(value.provider!, 'request', async (input: Parameters<typeof original>[0]) => {
    if (input.method === 'eth_sendTransaction') throw Object.assign(new Error('Rejected'), { code: 4001 });
    return original(input);
  });
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.claimError, 'Request cancelled in your wallet.');
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.claimError, 'Request cancelled in your wallet.');
});

for (const denied of [401, 403]) {
  test(`manual preparation ${denied} stays silent after successful background revalidation`, async () => {
    const service = mockService();
    service.prepare.mock.mockImplementation(async () => { throw new TarotApiError('This Tarot claim link is invalid.', denied); });
    const value = wallet(true);
    const provider = mock.method(value.provider!, 'request');
    const view = render(page(search(), value));
    const initialClaim = await view.findByRole('button', { name: 'Claim' });
    await act(async () => fireEvent.click(initialClaim));
    assertArtworkPage(view);
    assert.equal(view.queryByRole('alert'), null);
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    const claim = await view.findByRole('button', { name: 'Claim' });
    assert.equal((claim as HTMLButtonElement).disabled, false);
    assert.equal(view.queryByRole('alert'), null);
    assert.equal(provider.mock.calls.some(call => call.arguments[0].method === 'eth_sendTransaction'), false);
  });

  test(`confirmation ${denied} stays silent after revalidation and retains pending recovery`, async t => {
    const f = pendingClaimFixture(t);
    window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
    f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('This Tarot claim link is invalid.', denied); });
    const view = f.mount(wallet());
    await act(async () => undefined);
    assert.equal(view.result.current.status, null);
    assert.equal(view.result.current.claimError, null);
    assert.ok(window.sessionStorage.getItem(f.key));
    f.confirm.mock.mockImplementation(async () => ({ ...confirmed(), status: 'pending' as const, confirmations: 0, blockNumber: null, blockHash: null }));
    await f.focus();
    assert.ok(view.result.current.status);
    assert.equal(view.result.current.pending, true);
    assert.equal(view.result.current.claimError, null);
    assert.ok(window.sessionStorage.getItem(f.key));
  });
}

test('a deployment change cancels an active manual connection without showing a message', async () => {
  let activeConfig = config;
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: activeConfig }));
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const value = wallet();
  const connect = mock.method(value, 'connect', () => { value.status = 'connecting'; });
  const cancel = mock.method(value, 'cancel', () => { value.status = 'disconnected'; });
  const view = render(page(search(), value));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  await view.findByRole('button', { name: 'Connecting…' });
  activeConfig = { ...config, contractAddress: `0x${'3'.repeat(40)}` };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal((await view.findByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 0);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.queryByRole('alert'), null);
});

test('restored availability removes only the obsolete connection availability error', async () => {
  let enabled = true;
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: { ...config, enabled } }));
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const value = wallet();
  const connect = mock.method(value, 'connect', () => { value.status = 'connecting'; });
  const cancel = mock.method(value, 'cancel', () => { value.status = 'disconnected'; });
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.connecting, true);
  enabled = false;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.claimError, 'Tarot claims are unavailable.');
  assert.equal(view.result.current.pending, false);
  assert.equal(cancel.mock.callCount(), 1);
  enabled = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.status?.config.enabled, true);
  assert.equal(view.result.current.claimError, null);
  assert.equal(view.result.current.error, null);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 0);
});

test('availability recovery preserves an unrelated manual connection error', async () => {
  let enabled = true;
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: { ...config, enabled } }));
  const value = wallet();
  mock.method(value, 'connect', () => { throw new Error('Unable to connect this wallet.'); });
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.claimError, 'Unable to connect this wallet.');
  for (const available of [false, true]) {
    enabled = available;
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.claimError, 'Unable to connect this wallet.');
  }
});

test('a deployment change clears feedback from an inactive earlier manual attempt', async () => {
  let activeConfig = config;
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: activeConfig }));
  const value = wallet();
  mock.method(value, 'connect', () => { throw new Error('Unable to connect this wallet.'); });
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.claimError, 'Unable to connect this wallet.');
  assert.equal(view.result.current.connecting, false);
  activeConfig = { ...config, contractAddress: `0x${'3'.repeat(40)}` };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.claimError, null);
});

test('manual connection failures leave Claim retryable without showing a message', async () => {
  mockService();
  const value = wallet();
  mock.method(value, 'connect', () => { value.status = 'connecting'; });
  const view = render(page(search(), value));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  await act(async () => view.rerender(page(search(), { ...value, status: 'disconnected', error: 'Wallet connection was cancelled.' })));
  assert.equal((await view.findByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(view.getAllByRole('img').length, 2);
});

test('manual preparation failures stay silent through background reads and allow Claim to be retried', async () => {
  const { prepare } = mockService();
  const second = Promise.withResolvers<TarotPrepareResponse>();
  let attempts = 0;
  prepare.mock.mockImplementation(async () => {
    if (++attempts === 1) throw new TarotApiError('Couldn’t prepare this claim.', 503);
    return second.promise;
  });
  const view = render(page(search(), wallet(true)));
  const claim = await view.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(claim));
  assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(view.queryByRole('alert'), null);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.queryByRole('alert'), null);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Claim' })));
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(prepare.mock.callCount(), 2);
  await act(async () => second.resolve(prepared()));
  await waitFor(() => assertArtworkPage(view));
});

test('automatic read failures after eligibility do not create claim-error UI', async () => {
  let fail = false;
  mock.method(tarotApi, 'status', async () => {
    if (fail) throw new TarotApiError('Automatic availability read failed.', 503);
    return status();
  });
  const view = render(page(search()));
  await view.findByRole('button', { name: 'Claim' });
  const image = view.getByRole('img', { name: 'Mutating Card' });
  fail = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(view.getByRole('img', { name: 'Mutating Card' }), image);
});

test('one Claim click connects Ethereum, continues once, and replaces confirmed claim UI with artwork', async () => {
  mockService();
  const disconnected = wallet();
  const connect = mock.method(disconnected, 'connect', () => { disconnected.status = 'connecting'; });
  const view = render(page(search(), disconnected));
  const claim = await view.findByRole('button', { name: 'Claim' });
  const [layer] = cardLayers(view.container);
  assert.ok(layer);
  await act(async () => fireEvent.error(layer));
  assert.equal((claim as HTMLButtonElement).disabled, false);
  fireEvent.click(claim);
  fireEvent.click(claim);
  assert.equal(connect.mock.callCount(), 1);
  const connected = wallet(true);
  const provider = mock.method(connected.provider!, 'request');
  await act(async () => view.rerender(page(search(), connected)));
  await waitFor(() => assertArtworkPage(view));
  assert.equal(provider.mock.calls.filter(call => call.arguments[0].method === 'eth_sendTransaction').length, 1);
  assert.equal(provider.mock.calls.some(call => /sign/i.test(call.arguments[0].method)), false);
  assert.equal(view.getAllByRole('img').length, 1);
  assert.equal(window.sessionStorage.length, 0);
});

test('wallet rejection preserves a retryable claim and cannot mint or hide the receipt', async () => {
  mockService();
  const connected = wallet(true);
  const original = connected.provider!.request;
  let fail = true;
  mock.method(connected.provider!, 'request', async (input: Parameters<typeof original>[0]) => {
    if (input.method === 'eth_sendTransaction' && fail) throw Object.assign(new Error('Rejected'), { code: 4001 });
    return original(input);
  });
  const view = render(page(search(), connected));
  const claim = await view.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(claim));
  assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.getAllByRole('img').length, 2);
  fail = false;
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Claim' })));
  assertArtworkPage(view);
});

const backendRequestId = '00000000-0000-4000-8000-000000000002';
function backendOperation(overrides: Partial<TarotBackendClaim> = {}): TarotBackendClaim {
  return { requestId: backendRequestId, state: 'pending', recipient: owner, transactionHash, ...overrides };
}
function noProviderWallet(): EthereumWallet { return { ...wallet(), providerAvailability: 'unavailable' }; }

test('Claim immediately opens a focused recipient form only when provider discovery found no wallet', async () => {
  const service = mockService();
  const value = noProviderWallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  assert.equal(view.queryByRole('textbox'), null);
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  const input = view.getByRole('textbox', { name: 'Ethereum address or ENS name' });
  assert.equal(document.activeElement, input);
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, true);
  fireEvent.change(input, { target: { value: '0x0000000000000000000000000000000000000000' } });
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, true);
  fireEvent.change(input, { target: { value: 'invalid' } });
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, true);
  fireEvent.change(input, { target: { value: owner } });
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, false);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(service.prepare.mock.callCount(), 0);
});

test('recipient submission is deduplicated and replaces its form with the transaction until confirmed', async () => {
  let snapshot = status();
  mock.method(tarotApi, 'status', async () => snapshot);
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: ` ${owner} ` } });
  const form = view.getByRole('textbox').closest('form')!;
  await act(async () => { fireEvent.submit(form); fireEvent.submit(form); });
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(claim.mock.calls[0].arguments[0].recipient, owner);
  assert.equal((view.getByRole('textbox') as HTMLInputElement).disabled, true);
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, true);
  const operation = backendOperation({ requestId: claim.mock.calls[0].arguments[0].requestId });
  snapshot = { ...snapshot, backendClaim: operation };
  await act(async () => response.resolve({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: operation }));
  const link = view.getByRole('link', { name: 'View transaction' });
  assert.equal(link.getAttribute('href'), `https://sepolia.etherscan.io/tx/${transactionHash}`);
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.getAllByRole('img').length, 2);
  snapshot = { ...status(1, true), observedBlock: 8, backendClaim: { ...operation, state: 'confirmed' } };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assertArtworkPage(view);
  assert.equal(claim.mock.callCount(), 1);
});

for (const reload of [false, true]) test(`a queued backend response keeps the initial form disabled until its hash arrives (reload=${reload})`, async () => {
  let snapshot = status();
  mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => {
    const operation = backendOperation({ requestId: input.requestId, state: 'submitting', transactionHash: null });
    snapshot = { ...snapshot, backendClaim: operation };
    return { tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: operation };
  });
  let view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'holder.eth' } });
  const input = view.getByRole('textbox');
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(view.getByRole('textbox'), input);
  assert.equal((input as HTMLInputElement).disabled, true);
  assert.equal((input as HTMLInputElement).value, 'holder.eth');
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, true);
  assert.equal(view.queryByRole('button', { name: 'Claiming…' }), null);
  if (reload) {
    view.unmount();
    view = render(page(search(), noProviderWallet()));
    assert.equal((await view.findByRole('button', { name: 'Claiming…' }) as HTMLButtonElement).disabled, true);
    assert.equal(view.queryByRole('textbox'), null);
  }
  snapshot = { ...snapshot, backendClaim: { ...snapshot.backendClaim!, state: 'pending', transactionHash } };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.getByRole('link', { name: 'View transaction' }).getAttribute('href'), `https://sepolia.etherscan.io/tx/${transactionHash}`);
  assert.equal(claim.mock.callCount(), 1);
});

for (const testnet of [true, false]) test(`server pending restores the transaction directly without client storage (${testnet ? 'Sepolia' : 'Ethereum'})`, async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(1, false, testnet), backendClaim: backendOperation({ revision: 1, finalized: false }) }));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not resubmit'); });
  const value = noProviderWallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(testnet ? search() : search().replace('&testnet=true', ''), value));
  const link = await view.findByRole('link', { name: 'View transaction' });
  assert.equal(link.getAttribute('href'), `https://${testnet ? 'sepolia.' : ''}etherscan.io/tx/${transactionHash}`);
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

for (const state of ['submitting', 'recovery-required'] as const) test(`backend ${state} without a hash never reopens claiming`, async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), backendClaim: backendOperation({ state, transactionHash: null }) }));
  const view = render(page(search(), noProviderWallet()));
  const button = await view.findByRole('button', { name: 'Claiming…' });
  assert.equal((button as HTMLButtonElement).disabled, true);
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
});

test('ENS resolution errors stay beside the input and preserve the entered name', async () => {
  mockService();
  const claim = mock.method(tarotApi, 'claim', async (_input: TarotClaimRequest) => { throw new TarotApiError('This ENS name has no Ethereum address.', 400, null, false, 'recipient'); });
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'missing.eth' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(claim.mock.calls[0].arguments[0].recipient, 'missing.eth');
  assert.equal((view.getByRole('textbox') as HTMLInputElement).value, 'missing.eth');
  assert.equal(view.getByRole('alert').textContent, 'This ENS name has no Ethereum address.');
  assert.equal(JSON.parse(window.sessionStorage.getItem(`mons.shop.tarot.backend:${config.chainId}:${contract}:1`)!).rejected, 'retry');
});

test('a rejected preadmission request restores the form with its safe error', async () => {
  mockService();
  mock.method(tarotApi, 'claim', async () => { throw new TarotApiError('ENS lookup is temporarily unavailable. Please try again.', 503, null, false, null, false); });
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'holder.eth' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal((view.getByRole('textbox') as HTMLInputElement).value, 'holder.eth');
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, false);
  assert.match(view.getByRole('alert').textContent ?? '', /lookup is temporarily unavailable/);
  assert.equal(JSON.parse(window.sessionStorage.getItem(`mons.shop.tarot.backend:${config.chainId}:${contract}:1`)!).rejected, 'retry');
});

test('a failed backend transaction can be retried despite retaining its old hash', async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), backendClaim: backendOperation({ state: 'failed', error: 'The transaction failed. Please try again.' }) }));
  const view = render(page(search(), noProviderWallet()));
  const input = await view.findByRole('textbox');
  assert.equal((input as HTMLInputElement).value, owner);
  assert.equal((view.getByRole('button', { name: 'OK' }) as HTMLButtonElement).disabled, false);
  assert.equal(view.queryByRole('link', { name: 'View transaction' }), null);
});

for (const installed of [false, true]) test(`a finalized sponsored failure uses only the wallet retry path (installed=${installed})`, async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), backendClaim: backendOperation({ state: 'failed', revision: 3, finalized: true }) }));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  mock.method(tarotApi, 'confirm', async () => confirmed());
  const value = installed ? wallet(true) : noProviderWallet();
  const view = render(page(search(), value));
  const button = await view.findByRole('button', { name: 'Claim' });
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.getByRole('alert').textContent, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  await act(async () => fireEvent.click(button));
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), installed ? 1 : 0);
});

test('a finalized sponsored failure in another tab replaces an unsigned failure with wallet retry', async () => {
  let snapshot = { ...status(), backendClaim: backendOperation({ state: 'failed', transactionHash: null, revision: 1, finalized: true }) };
  mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = render(page(search(), noProviderWallet()));
  fireEvent.change(await view.findByRole('textbox'), { target: { value: 'holder.eth' } });
  snapshot = { ...snapshot, backendClaim: backendOperation({ requestId: '00000000-0000-4000-8000-000000000003',
    state: 'failed', revision: 4, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(view.getByRole('alert').textContent, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Claim' })));
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 0);
});

for (const unavailable of [false, true]) test(`a sponsorship-limit rejection preserves wallet retry through stale status (unavailable=${unavailable})`, async () => {
  let snapshot: TarotStatus = status();
  let statusUnavailable = false;
  let claims = 0;
  mock.method(globalThis, 'fetch', async (path: string | URL | Request) => {
    if (path === '/api/ethereum/tarot/status') return statusUnavailable
      ? Response.json({ error: { code: 'unavailable' } }, { status: 503 }) : Response.json(snapshot);
    assert.equal(path, '/api/ethereum/tarot/claim');
    claims++;
    return Response.json({ error: { code: 'failed-precondition',
      message: 'This sponsored claim failed. Connect an Ethereum wallet to try again.',
      details: { kind: 'sponsorship-limit', claimAccepted: false } } }, { status: 409 });
  });
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  mock.method(tarotApi, 'confirm', async () => confirmed());
  const view = renderHook(({ value }) => useTarotClaim(request, value), { initialProps: { value: noProviderWallet() } });
  await act(async () => undefined);
  act(() => view.result.current.claim());
  act(() => view.result.current.setRecipient(owner));
  snapshot = { ...status(), backendClaim: backendOperation({ state: 'failed', transactionHash: null, revision: 1, finalized: true }) };
  statusUnavailable = unavailable;
  await act(async () => view.result.current.submitRecipient());
  assert.equal(claims, 1);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.recipientError, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  for (const failedRefresh of [false, true]) {
    statusUnavailable = failedRefresh;
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    await act(async () => view.result.current.claim());
    await act(async () => view.result.current.submitRecipient());
    assert.equal(claims, 1);
    assert.equal(view.result.current.recipientForm, false);
    assert.equal(view.result.current.recipientError, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  }
  statusUnavailable = false;
  snapshot = { ...status(), backendClaim: backendOperation({ state: 'failed', revision: 4, finalized: true }) };
  await act(async () => view.rerender({ value: wallet(true) }));
  await act(async () => view.result.current.claim());
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(claims, 1);
  assert.equal(view.result.current.status?.claimed, true);
});

for (const state of ['pending', 'recovery-required', 'confirmed'] as const) test(`another finalized failure cannot replace a signed ${state} claim`, async () => {
  let snapshot = { ...status(), backendClaim: backendOperation({ state, revision: 2, finalized: false }) };
  mock.method(tarotApi, 'status', async () => snapshot);
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  const error = view.result.current.recipientError;
  snapshot = { ...snapshot, backendClaim: backendOperation({ requestId: '00000000-0000-4000-8000-000000000003',
    state: 'failed', transactionHash: `0x${'e'.repeat(64)}`, revision: 4, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  assert.equal(view.result.current.recipientError, error);
  assert.equal(view.result.current.recipientForm, false);
});

test('a provisional confirmation recovers its own finalized failure when scope status selects another attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const original = backendOperation({ state: 'confirmed', revision: 4, finalized: false });
  let snapshot: TarotStatus = { ...status(), backendClaim: original };
  const service = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => ({ ...snapshot,
    ...(input.requestId ? { backendClaim: { ...original, requestId: input.requestId, state: 'failed' as const, revision: 6, finalized: true } } : {}),
    ...(input.includeFinalized && snapshot.claimed ? { finalizedState: { blockNumber: snapshot.observedBlock,
      blockHash: snapshot.blockHash, timestamp: snapshot.observedTimestamp, claimed: true } } : {}) }));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  mock.method(tarotApi, 'confirm', async () => confirmed(1, 9));
  const view = renderHook(({ value }) => useTarotClaim(request, value), { initialProps: { value: noProviderWallet() } });
  await act(async () => undefined);
  assert.equal(view.result.current.backendPending, true);
  snapshot = { ...status(), observedBlock: 8, backendClaim: backendOperation({ requestId: '00000000-0000-4000-8000-000000000003',
    state: 'failed', transactionHash: `0x${'e'.repeat(64)}`, revision: 6, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(service.mock.calls.filter(call => call.arguments[0].requestId === original.requestId).length, 1);
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.transactionUrl, null);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.recipientError, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(claim.mock.callCount(), 0);
  await act(async () => view.rerender({ value: wallet(true) }));
  await act(async () => view.result.current.claim());
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(view.result.current.status?.claimed, true);
  snapshot = { ...snapshot, claimed: true, observedBlock: 9, blockHash: receiptBlockHash };
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(service.mock.calls.some(call => call.arguments[0].includeFinalized));
  const reads = service.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(service.mock.callCount(), reads);
});

test('provider discovery preserves a finalized sponsored failure received while discovery is pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot: TarotStatus = status();
  mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = renderHook(() => useTarotClaim(request, { ...wallet(), providerAvailability: 'unknown' }));
  await act(async () => undefined);
  act(() => view.result.current.claim());
  assert.equal(view.result.current.connecting, true);
  snapshot = { ...status(), backendClaim: backendOperation({ state: 'failed', revision: 4, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.recipientError, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  await act(async () => t.mock.timers.tick(300));
  assert.equal(view.result.current.connecting, false);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.recipientError, 'This sponsored claim failed. Connect an Ethereum wallet to try again.');
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(claim.mock.callCount(), 0);
});

test('a finalized failure before signing still allows recipient retry', async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), backendClaim: backendOperation({ state: 'failed', transactionHash: null,
    revision: 2, finalized: true }) }));
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => ({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1),
    backendClaim: backendOperation({ requestId: input.requestId, revision: 1, finalized: false }) }));
  const view = render(page(search(), noProviderWallet()));
  assert.equal((await view.findByRole('textbox') as HTMLInputElement).value, owner);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(claim.mock.callCount(), 1);
  assert.ok(view.getByRole('link', { name: 'View transaction' }));
});

for (const state of ['pending', 'recovery-required'] as const) test(`a newer ${state} revision restores reorg recovery after the one-confirmation artwork view`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = { ...status(1, true), backendClaim: backendOperation({ state: 'confirmed', revision: 4, finalized: false }) };
  const service = mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = render(page(search(), noProviderWallet()));
  await act(async () => undefined);
  assertArtworkPage(view);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(service.mock.callCount(), 2);
  snapshot = { ...snapshot, claimed: false, observedBlock: 6, blockHash: receiptBlockHash,
    backendClaim: backendOperation({ state, revision: 5, finalized: false, error: state === 'recovery-required' ? 'Receipt recovery is pending.' : undefined }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.ok(view.getByRole('link', { name: 'View transaction' }));
  assert.equal(view.queryByRole('textbox'), null);
  snapshot = { ...snapshot, backendClaim: backendOperation({ state: 'failed', revision: 4, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.ok(view.getByRole('link', { name: 'View transaction' }));
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 0);
});

for (const revision of [undefined, 9, 10]) test(`a terminal claim ignores a nonterminal rollback without a newer revision (${revision ?? 'legacy'})`, async () => {
  let snapshot = { ...status(), backendClaim: backendOperation({ state: 'confirmed', revision: 10, finalized: false }) };
  mock.method(tarotApi, 'status', async () => snapshot);
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  snapshot = { ...snapshot, backendClaim: backendOperation({ state: 'recovery-required', revision, finalized: false, error: 'Stale recovery.' }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.recipientError, null);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  assert.equal(view.result.current.recipientForm, false);
});

test('a newer rollback cannot replace the signed transaction hash or undo finality', async () => {
  let snapshot = { ...status(), backendClaim: backendOperation({ state: 'confirmed', revision: 10, finalized: false }) };
  mock.method(tarotApi, 'status', async () => snapshot);
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  snapshot = { ...snapshot, backendClaim: backendOperation({ state: 'recovery-required', revision: 11, finalized: false,
    transactionHash: `0x${'e'.repeat(64)}`, error: 'Changed transaction.' }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.recipientError, null);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  snapshot = { ...snapshot, backendClaim: backendOperation({ state: 'confirmed', revision: 12, finalized: true }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  snapshot = { ...snapshot, backendClaim: backendOperation({ state: 'recovery-required', revision: 13, finalized: false, error: 'Finalized rollback.' }) };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.recipientError, null);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
});

for (const reload of [false, true]) test(`failed claim recovery preserves recipient edits across refreshes after remount (reload=${reload})`, async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), backendClaim: backendOperation({ state: 'failed' }) }));
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => ({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1),
    backendClaim: backendOperation({ requestId: input.requestId, recipient: input.recipient }) }));
  const value = noProviderWallet();
  let view = render(page(search(), value));
  assert.equal((await view.findByRole('textbox') as HTMLInputElement).value, owner);
  const saved = snapshotTab();
  view.unmount();
  if (reload) openTab(`https://mons.shop/${search()}`, saved);
  view = render(page(search(), value));
  const input = await view.findByRole('textbox') as HTMLInputElement;
  assert.equal(input.value, owner);
  const recipient = '0x3333333333333333333333333333333333333333';
  fireEvent.change(input, { target: { value: recipient } });
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(input.value, recipient);
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(input.value, '');
  fireEvent.change(input, { target: { value: recipient } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(claim.mock.calls[0].arguments[0].recipient, recipient);
});

test('pausing new claims retains the transaction for an existing backend submission', async () => {
  mock.method(tarotApi, 'status', async () => ({ ...status(), config: { ...config, enabled: false }, backendClaim: backendOperation() }));
  const view = render(page(search(), noProviderWallet()));
  assert.ok(await view.findByRole('link', { name: 'View transaction' }));
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
});

test('a definitive backend failure permits an explicit retry with a fresh request ID', async () => {
  mockService();
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => ({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1),
    backendClaim: backendOperation({ requestId: input.requestId, state: 'failed', transactionHash: null, error: 'Network fees are too high. Please try again later.' }) }));
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'holder.eth' } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal((view.getByRole('textbox') as HTMLInputElement).value, 'holder.eth');
  assert.match(view.getByRole('alert').textContent ?? '', /fees are too high/);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(claim.mock.callCount(), 2);
  assert.notEqual(claim.mock.calls[0].arguments[0].requestId, claim.mock.calls[1].arguments[0].requestId);
});

test('a lost submission response restores its server transaction and does not reopen the form', async () => {
  let snapshot = status();
  mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => {
    snapshot = { ...snapshot, backendClaim: backendOperation({ requestId: input.requestId }) };
    throw new TypeError('Network interrupted');
  });
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: owner } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  await view.findByRole('link', { name: 'View transaction' });
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 1);
  snapshot = status();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.ok(view.getByRole('link', { name: 'View transaction' }));
  assert.equal(view.queryByRole('button', { name: 'Claim' }), null);
});

test('an uncertain recipient request replays the same ID after refresh without another confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  mock.method(tarotApi, 'status', async () => status());
  const claim = mock.method(tarotApi, 'claim', async () => { throw new TypeError('Offline'); });
  const value = noProviderWallet();
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  act(() => view.result.current.claim());
  act(() => view.result.current.setRecipient('holder.eth'));
  await act(async () => view.result.current.submitRecipient());
  assert.equal(claim.mock.callCount(), 1);
  const original = claim.mock.calls[0].arguments[0];
  view.unmount();
  const reloaded = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(reloaded.result.current.pending, true);
  assert.equal(reloaded.result.current.recipientForm, false);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(claim.mock.callCount(), 2);
  assert.deepEqual(claim.mock.calls[1].arguments[0], original);
  assert.equal(reloaded.result.current.recipientForm, false);
});

for (const [kind, recipient] of [['address', owner], ['ENS name', 'holder.eth']]) test(`a rejected replay after reload restores the ${kind} for retry`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  mock.method(tarotApi, 'status', async () => status());
  const replay = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  let attempts = 0;
  const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => {
    if (++attempts === 1) throw new TypeError('Offline');
    if (attempts === 2) return replay.promise;
    return { tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: backendOperation({ requestId: input.requestId }) };
  });
  const value = noProviderWallet();
  const first = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  act(() => first.result.current.claim());
  act(() => first.result.current.setRecipient(recipient));
  await act(async () => first.result.current.submitRecipient());
  const original = claim.mock.calls[0].arguments[0];
  const saved = snapshotTab();
  first.unmount();
  openTab(`https://mons.shop/${search()}`, saved);
  const reloaded = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(reloaded.result.current.pending, true);
  assert.equal(reloaded.result.current.recipientForm, false);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(claim.mock.callCount(), 2);
  assert.deepEqual(claim.mock.calls[1].arguments[0], original);
  assert.equal(reloaded.result.current.recipientForm, false);
  await act(async () => replay.reject(new TarotApiError('Backend claiming is temporarily unavailable.', 503, null, false, null, false)));
  assert.equal(reloaded.result.current.pending, false);
  assert.equal(reloaded.result.current.recipientForm, true);
  assert.equal(reloaded.result.current.recipient, recipient);
  assert.equal(reloaded.result.current.recipientValid, true);
  await act(async () => reloaded.result.current.submitRecipient());
  assert.equal(claim.mock.callCount(), 3);
  assert.equal(claim.mock.calls[2].arguments[0].recipient, recipient);
  assert.notEqual(claim.mock.calls[2].arguments[0].requestId, original.requestId);
  assert.equal(reloaded.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
});

for (const state of ['pending', 'recovery-required'] as const) test(`a returning tab recovers its ${state} claim after another tab retries and fails`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let latest = backendOperation({ state });
  const original = latest;
  const service = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => ({ ...status(),
    backendClaim: input.requestId === original.requestId ? { ...original, state: 'failed' as const } : latest }));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not replay an accepted claim'); });
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  latest = backendOperation({ requestId: '00000000-0000-4000-8000-000000000003', state: 'failed', transactionHash: null });
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(service.mock.calls.filter(call => call.arguments[0].requestId === original.requestId).length, 1);
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.transactionUrl, null);
  assert.equal(view.result.current.recipientForm, true);
  assert.equal(view.result.current.recipient, owner);
  assert.equal(claim.mock.callCount(), 0);
});

test('a delayed old failure cannot replace a newer accepted claim while its own status remains pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const old = { ...status(), backendClaim: backendOperation({ state: 'failed' }) };
  const delayed = Promise.withResolvers<TarotStatus>();
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  let accepted: TarotBackendClaim | null = null;
  let reads = 0;
  const service = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId
    ? { ...status(), backendClaim: accepted } : ++reads === 2 ? delayed.promise : old);
  const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  act(() => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  accepted = backendOperation({ requestId: claim.mock.calls[0].arguments[0].requestId, transactionHash: `0x${'e'.repeat(64)}` });
  await act(async () => response.resolve({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: accepted! }));
  await act(async () => delayed.resolve(old));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(service.mock.calls.filter(call => call.arguments[0].requestId === accepted!.requestId).length, 1);
  assert.equal(view.result.current.backendPending, true);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${accepted.transactionHash}`);
  assert.equal(claim.mock.callCount(), 1);
});

for (const failure of ['missing', 'network', 'rate-limit'] as const) test(`a ${failure} request-specific status keeps accepted recovery pending and retries safely`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const original = backendOperation();
  let latest = original;
  let recovered = false;
  let historyReads = 0;
  mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => {
    if (!input.requestId) return { ...status(), backendClaim: latest };
    historyReads++;
    if (recovered) return { ...status(), backendClaim: { ...original, state: 'failed' as const } };
    if (failure === 'network') throw new TypeError('Network interrupted');
    if (failure === 'rate-limit') throw new TarotApiError('Too many attempts.', 429, Date.now() + 60_000);
    return { ...status(), backendClaim: null };
  });
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not replay an accepted claim'); });
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  latest = backendOperation({ requestId: '00000000-0000-4000-8000-000000000003', state: 'failed', transactionHash: null });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(historyReads, 1);
  assert.equal(view.result.current.backendPending, true);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  const delay = failure === 'rate-limit' ? 60_000 : 4_000;
  await act(async () => t.mock.timers.tick(delay - 1));
  assert.equal(historyReads, 1);
  recovered = true;
  await act(async () => t.mock.timers.tick(1));
  assert.equal(historyReads, 2);
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.recipientForm, true);
  assert.equal(claim.mock.callCount(), 0);
});

test('a delayed request-specific failure cannot overwrite a different claim adopted during recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const original = backendOperation();
  let latest = original;
  const history = Promise.withResolvers<TarotStatus>();
  const service = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId
    ? history.promise : { ...status(), backendClaim: latest });
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  latest = backendOperation({ requestId: '00000000-0000-4000-8000-000000000003', state: 'failed', transactionHash: null });
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(service.mock.calls.filter(call => call.arguments[0].requestId === original.requestId).length, 1);
  latest = backendOperation({ requestId: '00000000-0000-4000-8000-000000000004', transactionHash: `0x${'e'.repeat(64)}` });
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => history.resolve({ ...status(), backendClaim: { ...original, state: 'failed' } }));
  assert.equal(view.result.current.backendPending, true);
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${latest.transactionHash}`);
  latest = { ...latest, state: 'failed' };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.recipientForm, true);
});

test('a request-specific read that observes a claimed card keeps recovery blocked until global confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const original = backendOperation();
  let latest = { ...status(), backendClaim: original };
  mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId
    ? { ...status(1, true), backendClaim: { ...original, state: 'failed' as const } } : latest);
  const view = renderHook(() => useTarotClaim(request, noProviderWallet()));
  await act(async () => undefined);
  latest = { ...latest, backendClaim: backendOperation({ requestId: '00000000-0000-4000-8000-000000000003', state: 'failed', transactionHash: null }) };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.backendPending, true);
  assert.equal(view.result.current.recipientForm, false);
  latest = { ...latest, claimed: true, observedBlock: 8 };
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.recipientForm, false);
});

test('a provider appearing before OK returns to wallet claiming without sending the recipient request', async () => {
  mockService();
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor'); });
  const value = noProviderWallet();
  const view = render(page(search(), value));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: owner } });
  view.rerender(page(search(), { ...value, providerAvailability: 'available' }));
  assert.equal(view.queryByRole('textbox'), null);
  assert.ok(view.getByRole('button', { name: 'Claim' }));
  assert.equal(claim.mock.callCount(), 0);
});

test('late legacy initialization closes the recipient form without connecting', async () => {
  mockService();
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor'); });
  const provider = { request: mock.fn(async () => []) };
  function WalletPage() { return page(search(), useEthereumWallet(true)); }
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  await view.findByRole('textbox');
  act(() => {
    Object.defineProperty(window, 'ethereum', { configurable: true, value: provider });
    window.dispatchEvent(new dom.window.Event('ethereum#initialized'));
  });
  assert.equal(view.queryByRole('textbox'), null);
  assert.ok(view.getByRole('button', { name: 'Claim' }));
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(provider.request.mock.callCount(), 0);
});

test('OK discovers a silent legacy provider and returns to the Claim button', async () => {
  mockService();
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor'); });
  const value = noProviderWallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: owner } });
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: async () => [] } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'OK' })));
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Claim' })));
  assert.equal(connect.mock.callCount(), 1);
});

test('a wallet attempt observes a concurrent backend claim before preparing its transaction', async () => {
  let reads = 0;
  mock.method(tarotApi, 'status', async () => ({ ...status(), ...(reads++ ? { backendClaim: backendOperation() } : {}) }));
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const value = wallet(true);
  const provider = mock.method(value.provider!, 'request');
  const view = render(page(search(), value));
  const button = await view.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(button));
  assert.ok(view.getByRole('link', { name: 'View transaction' }));
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(provider.mock.calls.some(call => call.arguments[0].method === 'eth_sendTransaction'), false);
});

test('a refreshed claimed status hides the entire claim UI without connecting a wallet', async () => {
  let claimed = false;
  mock.method(tarotApi, 'status', async () => status(1, claimed));
  const value = wallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  await view.findByRole('button', { name: 'Claim' });
  claimed = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assertArtworkPage(view);
  assert.equal(connect.mock.callCount(), 0);
});

test('reload recovers a submitted receipt without storing a secret or requiring a connected wallet', async () => {
  const { confirm } = mockService();
  window.sessionStorage.setItem(`mons.shop.tarot.pending:${config.chainId}:${contract}:1`,
    JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: Math.floor(Date.now() / 1000) + 600 }));
  assert.equal(JSON.stringify(window.sessionStorage).includes(code), false);
  const view = render(page(search()));
  await waitFor(() => {
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(window.sessionStorage.length, 0);
    assertArtworkPage(view);
  });
  assert.equal(confirm.mock.calls[0].arguments[0].transactionHash, transactionHash);
  assert.equal(window.sessionStorage.length, 0);
  assertArtworkPage(view);
});

test('a dropped or cancelled transaction becomes claimable only after finalized onchain expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const deadline = Math.floor(Date.now() / 1000) + 600;
  let observedTimestamp = deadline;
  mock.method(tarotApi, 'status', async () => ({ ...status(), observedTimestamp }));
  mock.method(tarotApi, 'confirm', async () => ({ status: 'pending' as const, transactionHash, confirmations: 0, tokenId: 1,
    receiptTokenId: tarotReceiptTokenId(1), blockNumber: null, blockHash: null, finalized: false,
    finalizedState: { blockNumber: 5, blockHash: receiptBlockHash, timestamp: observedTimestamp, claimed: false } }));
  const key = `mons.shop.tarot.pending:${config.chainId}:${contract}:1`;
  window.sessionStorage.setItem(key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline }));
  const view = render(page(search()));
  await act(async () => undefined);
  const claiming = view.getByRole('button', { name: 'Claiming…' });
  assert.equal((claiming as HTMLButtonElement).disabled, true);
  assert.ok(window.sessionStorage.getItem(key));
  observedTimestamp = deadline + 1;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(key)!).settled, true);
  assert.equal(view.getAllByRole('img').length, 2);
});

test('a delayed status read cannot reopen the claim after transaction confirmation', async () => {
  let delayStatus = false;
  let finishStatus!: (value: TarotStatus) => void;
  let finishConfirmation!: (value: TarotConfirmResponse) => void;
  mock.method(tarotApi, 'status', () => delayStatus
    ? new Promise<TarotStatus>(resolve => { finishStatus = resolve; }) : Promise.resolve(status()));
  mock.method(tarotApi, 'prepare', async () => prepared());
  const confirm = mock.method(tarotApi, 'confirm', () => new Promise<TarotConfirmResponse>(resolve => { finishConfirmation = resolve; }));
  const view = render(page(search(), wallet(true)));
  const claim = await view.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(claim));
  assert.equal(confirm.mock.callCount(), 1);
  delayStatus = true;
  act(() => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => finishConfirmation(confirmed()));
  assertArtworkPage(view);
  await act(async () => finishStatus(status()));
  assertArtworkPage(view);
});

test('new post-confirmation requests cannot move behind the receipt block or contradict its hash', async () => {
  let snapshot = { ...status(), observedBlock: 100 };
  mock.method(tarotApi, 'status', async () => snapshot);
  mock.method(tarotApi, 'confirm', async () => confirmed(1, 105));
  window.sessionStorage.setItem(`mons.shop.tarot.pending:${config.chainId}:${contract}:1`,
    JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: Math.floor(Date.now() / 1000) + 600 }));
  const value = wallet();
  const view = renderHook(() => useTarotClaim(request, value));
  await waitFor(() => assert.equal(view.result.current.status?.claimed, true));
  for (const observedBlock of [99, 103, 105]) {
    snapshot = { ...status(), observedBlock, blockHash: receiptBlockHash };
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.loading, false);
    assert.equal(view.result.current.error, null);
  }
  snapshot = { ...status(1, true), observedBlock: 105, blockHash: receiptBlockHash };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.status?.observedBlock, 105);
});

for (const observedBlock of [105, 107]) {
  test(`a fresh canonical reorg snapshot at block ${observedBlock} can undo a confirmed claim`, async () => {
    let snapshot = { ...status(), observedBlock: 100 };
    mock.method(tarotApi, 'status', async () => snapshot);
    mock.method(tarotApi, 'confirm', async () => confirmed(1, 105));
    window.sessionStorage.setItem(`mons.shop.tarot.pending:${config.chainId}:${contract}:1`,
      JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: Math.floor(Date.now() / 1000) + 600 }));
    const value = wallet();
    const view = renderHook(() => useTarotClaim(request, value));
    await waitFor(() => assert.equal(view.result.current.status?.claimed, true));
    snapshot = { ...status(), observedBlock, blockHash: `0x${'e'.repeat(64)}` };
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.status?.claimed, false);
    assert.equal(view.result.current.status?.observedBlock, observedBlock);
    snapshot = { ...status(1, true), observedBlock: observedBlock - 1 };
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.status?.claimed, false);
    assert.equal(view.result.current.status?.observedBlock, observedBlock);
  });
}

test('direct claim validation rejects older availability without preparing or clearing its existing error', async () => {
  let response: TarotStatus | Error = { ...status(), observedBlock: 100 };
  const service = mock.method(tarotApi, 'status', async () => { if (response instanceof Error) throw response; return response; });
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const value = wallet(true);
  const provider = mock.method(value.provider!, 'request');
  const view = renderHook(() => useTarotClaim(request, value));
  await waitFor(() => assert.equal(view.result.current.status?.observedBlock, 100));
  response = new TarotApiError('Temporary read failure', 503);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.error, 'Temporary read failure');
  response = { ...status(), observedBlock: 99 };
  await act(async () => view.result.current.claim());
  await waitFor(() => assert.equal(view.result.current.pending, false));
  assert.equal(view.result.current.status?.observedBlock, 100);
  assert.equal(view.result.current.loading, false);
  assert.equal(view.result.current.error, 'Temporary read failure');
  assert.equal(service.mock.callCount(), 3);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(provider.mock.calls.some(call => call.arguments[0].method === 'eth_sendTransaction'), false);
});

test('a stale status preserves pending recovery and polling continues until a fresh snapshot arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let calls = 0;
  let caughtUp = false;
  const service = mock.method(tarotApi, 'status', async () => ({ ...status(), observedBlock: ++calls === 1 || caughtUp ? 100 : 99 }));
  const confirm = mock.method(tarotApi, 'confirm', async () => ({ ...confirmed(), status: 'pending' as const,
    confirmations: 0, blockNumber: null, blockHash: null }));
  const key = `mons.shop.tarot.pending:${config.chainId}:${contract}:1`;
  window.sessionStorage.setItem(key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: 2_000_000_600 }));
  const value = wallet();
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(service.mock.callCount(), 2);
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(view.result.current.status?.observedBlock, 100);
  assert.equal(view.result.current.pending, true);
  assert.equal(view.result.current.loading, false);
  assert.ok(window.sessionStorage.getItem(key));
  caughtUp = true;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(view.result.current.pending, true);
});

for (const observedBlock of [105, 110]) {
  test(`an in-flight confirmation cannot replace a newer reorg observation at block ${observedBlock}`, async () => {
    let snapshot = { ...status(), observedBlock: 100 };
    let finish!: (value: TarotConfirmResponse) => void;
    mock.method(tarotApi, 'status', async () => snapshot);
    const confirm = mock.method(tarotApi, 'confirm', () => new Promise<TarotConfirmResponse>(resolve => { finish = resolve; }));
    window.sessionStorage.setItem(`mons.shop.tarot.pending:${config.chainId}:${contract}:1`,
      JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: Math.floor(Date.now() / 1000) + 600 }));
    const value = wallet();
    const view = renderHook(() => useTarotClaim(request, value));
    await waitFor(() => assert.equal(confirm.mock.callCount(), 1));
    snapshot = { ...status(), observedBlock, blockHash: `0x${'e'.repeat(64)}` };
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    await act(async () => finish(confirmed(1, 105)));
    assert.equal(view.result.current.status?.claimed, false);
    assert.equal(view.result.current.status?.blockHash, snapshot.blockHash);
    assert.equal(view.result.current.status?.observedBlock, observedBlock);
    assert.equal(view.result.current.pending, true);
  });
}

test('link identity and deployment changes reset chain observations', async () => {
  let snapshot = { ...status(1, true), observedBlock: 100 };
  mock.method(tarotApi, 'status', async (input: TarotRequest) => ({ ...snapshot, tokenId: input.tokenId, receiptTokenId: tarotReceiptTokenId(input.tokenId) }));
  const value = wallet();
  const view = renderHook(({ input }) => useTarotClaim(input, value), { initialProps: { input: request } });
  await waitFor(() => assert.equal(view.result.current.status?.claimed, true));
  snapshot = { ...status(), observedBlock: 5 };
  await act(async () => view.rerender({ input: { ...request, code: '00000000-0000-4000-8000-000000000002' } }));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.status?.observedBlock, 5);
  snapshot = { ...status(1, true), observedBlock: 100 };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  snapshot = { ...status(), observedBlock: 2, config: { ...config, contractAddress: `0x${'3'.repeat(40)}` } };
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.status?.observedBlock, 2);
  assert.equal(view.result.current.status?.config.contractAddress, snapshot.config.contractAddress);
});

test('rejecting a network switch does not prepare or submit a claim', async () => {
  const { prepare } = mockService();
  const connected = wallet(true);
  mock.method(connected.provider!, 'request', async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [owner];
    if (method === 'eth_chainId') return '0x1';
    if (method === 'wallet_switchEthereumChain') throw Object.assign(new Error('Cancelled'), { code: 4001 });
    assert.fail(`Unexpected wallet method ${method}`);
  });
  const view = render(page(search(), connected));
  const claim = await view.findByRole('button', { name: 'Claim' });
  await act(async () => fireEvent.click(claim));
  assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal((view.getByRole('button', { name: 'Claim' }) as HTMLButtonElement).disabled, false);
});

test('mainnet claims switch to Ethereum and recover their own transaction after reload', async () => {
  const value = wallet(true);
  const authorization = prepared(1, false);
  const provider = value.provider!;
  let chainId = '0xaa36a7';
  const walletRequest = mock.method(provider, 'request', async ({ method, params }: Parameters<typeof provider.request>[0]) => {
    if (method === 'eth_accounts') return [owner];
    if (method === 'eth_chainId') return chainId;
    if (method === 'wallet_switchEthereumChain') {
      assert.deepEqual(params, [{ chainId: '0x1' }]);
      chainId = '0x1';
      return null;
    }
    if (method === 'eth_sendTransaction') {
      assert.deepEqual(params, [{ ...authorization.transaction, from: owner, chainId: '0x1' }]);
      return transactionHash;
    }
    assert.fail(`Unexpected wallet method ${method}`);
  });
  let mined = false;
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  mock.method(globalThis, 'fetch', async (path: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ path: String(path), body });
    assert.equal(body.testnet, false);
    if (String(path).endsWith('/status')) return Response.json(status(1, false, false));
    if (String(path).endsWith('/prepare')) return Response.json(authorization);
    assert.ok(String(path).endsWith('/confirm'));
    return Response.json(mined ? confirmed() : { ...confirmed(), status: 'pending', confirmations: 0,
      blockNumber: null, blockHash: null });
  });
  const key = `mons.shop.tarot.pending:1:${contract}:1`;
  const sepoliaKey = `mons.shop.tarot.pending:${config.chainId}:${contract}:1`;
  const sepoliaPending = JSON.stringify({ id: 'sepolia-intent', wallet: owner, transactionHash: `0x${'f'.repeat(64)}`,
    deadline: Math.floor(Date.now() / 1000) + 600 });
  window.sessionStorage.setItem(sepoliaKey, sepoliaPending);
  const first = renderHook(() => useTarotClaim(mainnetRequest, value));
  await waitFor(() => assert.equal(first.result.current.status?.config.chainId, 1));
  assert.equal(first.result.current.pending, false);
  await act(async () => first.result.current.claim());
  await waitFor(() => assert.equal(first.result.current.submitted, true));
  assert.equal(walletRequest.mock.calls.filter(call => call.arguments[0].method === 'wallet_switchEthereumChain').length, 1);
  assert.deepEqual(requests.find(item => item.path.endsWith('/prepare'))?.body, { ...mainnetRequest, wallet: owner });
  assert.equal(JSON.parse(window.sessionStorage.getItem(key)!).transactionHash, transactionHash);
  assert.equal(window.sessionStorage.getItem(sepoliaKey), sepoliaPending);
  first.unmount();

  openTab('https://mons.shop/nfc?tokenId=1&testnet=false', snapshotTab());
  mined = true;
  const disconnected = wallet();
  const connect = mock.method(disconnected, 'connect');
  const resumed = renderHook(() => useTarotClaim(mainnetRequest, disconnected));
  await waitFor(() => assert.equal(resumed.result.current.status?.claimed, true));
  assert.equal(resumed.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(key), null);
  assert.equal(window.sessionStorage.getItem(sepoliaKey), sepoliaPending);
  assert.equal(requests.filter(item => item.path.endsWith('/prepare')).length, 1);
  assert.deepEqual(requests.find(item => item.path.endsWith('/confirm'))?.body,
    { ...mainnetRequest, wallet: owner, transactionHash });
  assert.equal(connect.mock.callCount(), 0);
});

test('unavailable mainnet preparation preserves the scanned credential and artwork without claim controls', async () => {
  const fetch = mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ error: { code: 'unavailable' } }, { status: 503 }));
  const value = wallet(true);
  const walletRequest = mock.method(value.provider!, 'request');
  window.history.replaceState(null, '', `/nfc${search().replace('testnet=true', 'testnet=false')}`);
  const view = render(createElement(RoutedCard, { value }));
  await act(async () => undefined);
  const artwork = within(view.getByRole('main', { name: 'Tarot card' }));
  assert.equal(artwork.getByRole('img', { name: 'Mutating Card' }).getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/1.webp');
  assert.equal(artwork.queryByRole('button'), null);
  assert.equal(artwork.queryByRole('alert'), null);
  assert.equal(window.localStorage.getItem('mons.shop.tarot.claim:mainnet:1'), code);
  assert.equal(window.localStorage.getItem('mons.shop.tarot.claim:sepolia:1'), null);
  assert.equal(window.location.search, '?tokenId=1&testnet=false');
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String((fetch.mock.calls[0].arguments[1] as RequestInit).body)), mainnetRequest);
  assert.equal(walletRequest.mock.callCount(), 0);
});

for (const failure of [new TarotApiError('Invalid link.', 401), new TarotApiError('Forbidden.', 403),
  new TarotApiError('Too many attempts.', 429), new TarotApiError('Temporarily unavailable.', 503), new TypeError('Network unavailable')]) {
  test(`initial ${failure instanceof TarotApiError ? failure.status : 'network'} validation failures silently preserve the large artwork`, async () => {
    const service = mock.method(tarotApi, 'status', async () => { throw failure; });
    const value = wallet();
    const connect = mock.method(value, 'connect');
    const view = render(page(search(), value));
    const image = assertArtworkPage(view).getByRole('img');
    await act(async () => undefined);
    assert.equal(assertArtworkPage(view).getByRole('img'), image);
    assert.equal(service.mock.callCount(), 1);
    assert.equal(view.queryByRole('alert'), null);
    assert.equal(connect.mock.callCount(), 0);
  });
}

test('route changes discard stale validation results', async () => {
  let finish!: (value: TarotStatus) => void;
  mock.method(tarotApi, 'status', async (input: TarotRequest) => input.tokenId === 1
    ? new Promise<TarotStatus>(resolve => { finish = resolve; }) : status(777, true));
  const view = render(page(search()));
  await waitFor(() => assert.ok(finish));
  view.rerender(page(search(777)));
  await waitFor(() => assert.ok(view.queryByRole('main', { name: 'Tarot card' })));
  await act(async () => finish(status(1, false)));
  assert.equal(assertArtworkPage(view).getByRole('img').getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/777.webp');
});

for (const testnet of [false, true]) {
  test(`API keeps ${testnet ? 'Sepolia' : 'mainnet'} credentials private and rejects another card or network`, async () => {
    const input = { ...request, testnet };
    const expected = testnet ? config : mainnetConfig;
    const other = testnet ? mainnetConfig : config;
    let response: unknown = status(1, false, testnet);
    const fetch = mock.method(globalThis, 'fetch', async () => Response.json(response));
    await tarotApi.status(input);
    const [url, init] = fetch.mock.calls[0].arguments as unknown as [string, RequestInit];
    assert.equal(url, '/api/ethereum/tarot/status');
    assert.equal(init.method, 'POST');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.credentials, 'omit');
    assert.deepEqual(JSON.parse(String(init.body)), input);
    for (const result of [status(2, false, testnet), { ...status(), config: other },
      { ...status(), config: { ...expected, chainId: other.chainId } },
      { ...status(), config: { ...expected, testnet: !testnet } }]) {
      response = result;
      await assert.rejects(tarotApi.status(input), /verify/);
    }
  });

  test(`prepared transactions must mint this exact pair on ${testnet ? 'Sepolia' : 'mainnet'} for zero ETH`, async () => {
    const input = { ...request, testnet, wallet: owner };
    const expected = testnet ? config : mainnetConfig;
    const other = testnet ? mainnetConfig : config;
    let response = prepared(1, testnet);
    const fetch = mock.method(globalThis, 'fetch', async () => Response.json(response));
    await tarotApi.prepare(input, expected);
    await assert.rejects(tarotApi.prepare(input, other), /verify/);
    assert.equal(fetch.mock.callCount(), 1);
    for (const transaction of [
      { ...response.transaction, chainId: other.chainId }, { ...response.transaction, value: '0x1' },
      { ...response.transaction, to: owner }, { ...response.transaction, data: '0x' },
    ]) {
      response = { ...prepared(1, testnet), transaction };
      await assert.rejects(tarotApi.prepare(input, expected), /verify/);
    }
  });
}

test('confirmation responses require paired canonical receipt proof for terminal results', async () => {
  let response: unknown = confirmed();
  mock.method(globalThis, 'fetch', async () => Response.json(response));
  const input = { ...request, wallet: owner, transactionHash };
  for (const result of [confirmed(), { ...confirmed(), status: 'failed' },
    { ...confirmed(), status: 'pending', confirmations: 1, finalized: false },
    { ...confirmed(), status: 'pending', confirmations: 0, blockNumber: null, blockHash: null, finalized: false }]) {
    response = result;
    assert.deepEqual(await tarotApi.confirm(input), result);
  }
  for (const result of [
    { ...confirmed(), blockNumber: null, blockHash: null }, { ...confirmed(), blockNumber: undefined },
    { ...confirmed(), blockHash: undefined }, { ...confirmed(), blockNumber: -1 }, { ...confirmed(), blockNumber: 1.5 },
    { ...confirmed(), blockNumber: 0 }, { ...confirmed(), blockHash: 'wrong' }, { ...confirmed(), confirmations: 0 },
    { ...confirmed(), status: 'failed', blockHash: null }, { ...confirmed(), status: 'pending', blockNumber: null },
  ]) {
    response = result;
    await assert.rejects(tarotApi.confirm(input), /verify/);
  }
});

test('backend claim API validates operation states and keeps recipient requests private', async () => {
  const operation = backendOperation({ revision: 7, finalized: false });
  let response: unknown = { tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: operation };
  const fetch = mock.method(globalThis, 'fetch', async (_path: string | URL | Request, _init?: RequestInit) => Response.json(response));
  const input = { ...request, requestId: backendRequestId, recipient: 'holder.eth' };
  assert.deepEqual((await tarotApi.claim(input)).backendClaim, operation);
  const [path, init] = fetch.mock.calls[0].arguments;
  assert.equal(path, '/api/ethereum/tarot/claim');
  assert.equal(init?.method, 'POST');
  assert.equal(init?.referrerPolicy, 'no-referrer');
  assert.equal(init?.cache, 'no-store');
  assert.deepEqual(JSON.parse(String(init?.body)), input);
  for (const operation of [backendOperation({ requestId: 'wrong' }), backendOperation({ transactionHash: null }),
    backendOperation({ state: 'confirmed', transactionHash: null }), backendOperation({ recipient: 'holder.eth' }),
    backendOperation({ recipient: '0x0000000000000000000000000000000000000000' }), { ...backendOperation(), state: 'unknown' },
    backendOperation({ revision: -1 }), backendOperation({ revision: 1.5 }), { ...backendOperation(), revision: '1' },
    { ...backendOperation(), finalized: 'false' }]) {
    response = { tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: operation };
    await assert.rejects(tarotApi.claim(input), /verify/);
    response = { ...status(), backendClaim: operation };
    await assert.rejects(tarotApi.status(request), /verify/);
  }
});

test('request-specific status validates the returned claim identity and permits missing history', async () => {
  let response = { ...status(), backendClaim: backendOperation() as TarotBackendClaim | null };
  const fetch = mock.method(globalThis, 'fetch', async (_path: string | URL | Request, _init?: RequestInit) => Response.json(response));
  const input = { ...request, requestId: backendRequestId };
  assert.equal((await tarotApi.status(input)).backendClaim?.requestId, backendRequestId);
  assert.deepEqual(JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body)), input);
  response = { ...response, backendClaim: backendOperation({ requestId: '00000000-0000-4000-8000-000000000003' }) };
  await assert.rejects(tarotApi.status(input), /verify/);
  response = { ...response, backendClaim: null };
  assert.equal((await tarotApi.status(input)).backendClaim, null);
});

test('only explicit claim rejection details permit safe recipient retry', async () => {
  let details: unknown = { field: 'recipient', claimAccepted: false };
  mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 'invalid-argument', message: 'Name does not resolve.', details } }, { status: 400 }));
  const input = { ...request, requestId: backendRequestId, recipient: 'holder.eth' };
  await assert.rejects(tarotApi.claim(input), (error: unknown) => error instanceof TarotApiError &&
    error.field === 'recipient' && error.claimAccepted === false && error.message === 'Name does not resolve.');
  details = {};
  await assert.rejects(tarotApi.claim(input), (error: unknown) => error instanceof TarotApiError &&
    error.field === null && error.claimAccepted === undefined && error.message === 'This Tarot claim link is invalid.');
  details = { field: 'recipient', claimAccepted: false };
  await assert.rejects(tarotApi.status(request), (error: unknown) => error instanceof TarotApiError &&
    error.field === null && error.claimAccepted === undefined);
});

test('only explicit sponsorship-limit claim rejections disable sponsorship', async () => {
  const failure = { code: 'failed-precondition', message: 'Connect an Ethereum wallet to try again.',
    details: { kind: 'sponsorship-limit', claimAccepted: false } };
  let response = { status: 409, error: failure };
  mock.method(globalThis, 'fetch', async () => Response.json({ error: response.error }, { status: response.status }));
  const input = { ...request, requestId: backendRequestId, recipient: owner };
  await assert.rejects(tarotApi.claim(input), (error: unknown) => error instanceof TarotApiError &&
    error.sponsorshipExhausted && error.claimAccepted === false);
  await assert.rejects(tarotApi.status(request), (error: unknown) => error instanceof TarotApiError && !error.sponsorshipExhausted);
  for (const invalid of [
    { status: 503, error: failure }, { status: 409, error: { ...failure, code: 'unavailable' } },
    { status: 409, error: { ...failure, details: { ...failure.details, kind: 'another-limit' } } },
    { status: 409, error: { ...failure, details: { ...failure.details, claimAccepted: true } } },
  ]) {
    response = invalid;
    await assert.rejects(tarotApi.claim(input), (error: unknown) => error instanceof TarotApiError && !error.sponsorshipExhausted);
  }
});

test('initial rate limits retry automatically at Retry-After without wallet interaction and stop after success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let attempts = 0;
  const fetch = mock.method(globalThis, 'fetch', async () => ++attempts === 1
    ? Response.json({ error: { message: 'Rate limited' } }, { status: 429, headers: { 'Retry-After': '60' } })
    : Response.json(status()));
  const value = wallet();
  const connect = mock.method(value, 'connect');
  const prepare = mock.method(tarotApi, 'prepare');
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(Boolean(view.result.current.status), false);
  assert.match(view.result.current.error ?? '', /Too many attempts/);
  await act(async () => { t.mock.timers.tick(59_999); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(fetch.mock.callCount(), 1);
  await act(async () => { t.mock.timers.tick(1); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.error, null);
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), 0);
});

for (const [label, error] of [
  ['unavailable', new TarotApiError('Temporarily unavailable', 503)],
  ['network failure', new TypeError('Failed to fetch')],
  ['request timeout', new DOMException('Request timed out', 'TimeoutError')],
] as const) {
  test(`initial ${label} retries with increasing backoff and recovers without focus`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let attempts = 0;
    const service = mock.method(tarotApi, 'status', async () => {
      if (++attempts <= 2) throw error;
      return status(1, true);
    });
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    assert.equal(service.mock.callCount(), 1);
    for (const [index, delay] of [2_000, 4_000].entries()) {
      await act(async () => t.mock.timers.tick(delay - 1));
      assert.equal(service.mock.callCount(), index + 1);
      await act(async () => t.mock.timers.tick(1));
      assert.equal(service.mock.callCount(), index + 2);
    }
    assert.equal(view.result.current.status?.claimed, true);
    await act(async () => t.mock.timers.tick(120_000));
    assert.equal(service.mock.callCount(), 3);
  });
}

for (const code of [400, 401, 403, 404]) {
  test(`initial permanent ${code} responses do not retry on timers or focus`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    const service = mock.method(tarotApi, 'status', async () => { throw new TarotApiError('Invalid link', code); });
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    await act(async () => {
      t.mock.timers.tick(180_000);
      window.dispatchEvent(new dom.window.Event('focus'));
      window.dispatchEvent(new dom.window.Event('pageshow'));
      document.dispatchEvent(new dom.window.Event('visibilitychange'));
    });
    assert.equal(service.mock.callCount(), 1);
    assert.equal(view.result.current.status, null);
    assert.equal(view.result.current.error, 'Invalid link');
  });
}

test('initial retry budget stops automatic retries but allows later focus recovery after the cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let recovered = false;
  const service = mock.method(tarotApi, 'status', async () => {
    if (!recovered) throw new TarotApiError('Unavailable', 503);
    return status();
  });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 30_000].entries()) {
    await act(async () => { t.mock.timers.tick(delay - 1); window.dispatchEvent(new dom.window.Event('focus')); });
    assert.equal(service.mock.callCount(), index + 1);
    await act(async () => t.mock.timers.tick(1));
    assert.equal(service.mock.callCount(), index + 2);
  }
  await act(async () => { t.mock.timers.tick(29_999); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(service.mock.callCount(), 6);
  await act(async () => { t.mock.timers.tick(1); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(service.mock.callCount(), 7);
  await act(async () => t.mock.timers.tick(180_000));
  assert.equal(service.mock.callCount(), 7);
  recovered = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(service.mock.callCount(), 8);
  assert.ok(view.result.current.status);
});

test('initial retry deadlines survive hidden and suspended periods without duplicate focus requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  t.after(() => Reflect.deleteProperty(document, 'visibilityState'));
  let attempts = 0;
  const service = mock.method(tarotApi, 'status', async () => {
    if (++attempts <= 2) throw new TarotApiError('Unavailable', 503);
    return status();
  });
  const value = wallet();
  const view = renderHook(({ suspended }) => useTarotClaim(request, value, suspended), { initialProps: { suspended: false } });
  await act(async () => undefined);
  visibility = 'hidden';
  act(() => document.dispatchEvent(new dom.window.Event('visibilitychange')));
  await act(async () => t.mock.timers.tick(10_000));
  assert.equal(service.mock.callCount(), 1);
  visibility = 'visible';
  await act(async () => {
    document.dispatchEvent(new dom.window.Event('visibilitychange'));
    window.dispatchEvent(new dom.window.Event('focus'));
    t.mock.timers.tick(0);
  });
  assert.equal(service.mock.callCount(), 2);
  view.rerender({ suspended: true });
  await act(async () => { t.mock.timers.tick(10_000); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(service.mock.callCount(), 2);
  view.rerender({ suspended: false });
  await act(async () => t.mock.timers.tick(0));
  assert.equal(service.mock.callCount(), 3);
  assert.equal(view.result.current.status?.claimed, false);
});

test('a page mounted while suspended waits to start validation until it becomes active', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const service = mock.method(tarotApi, 'status', async () => status());
  const value = wallet();
  const view = renderHook(({ suspended }) => useTarotClaim(request, value, suspended), { initialProps: { suspended: true } });
  await act(async () => { t.mock.timers.tick(120_000); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(service.mock.callCount(), 0);
  await act(async () => view.rerender({ suspended: false }));
  assert.equal(service.mock.callCount(), 1);
  assert.ok(view.result.current.status);
});

test('unmount and credential changes cancel scheduled initial retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const service = mock.method(tarotApi, 'status', async (input: TarotRequest) => {
    if (input.tokenId === 1) throw new TarotApiError('Unavailable', 503);
    return status(input.tokenId, true);
  });
  const value = wallet();
  const first = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  first.unmount();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(service.mock.callCount(), 1);
  const second = renderHook(({ input }) => useTarotClaim(input, value), { initialProps: { input: request } });
  await act(async () => undefined);
  await act(async () => second.rerender({ input: { ...request, tokenId: 777 } }));
  assert.equal(second.result.current.status?.tokenId, 777);
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(service.mock.callCount(), 3);
});

test('aborting an in-flight initial retry on unmount never schedules another request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let attempts = 0;
  let retrySignal: AbortSignal | undefined;
  const service = mock.method(tarotApi, 'status', async (_input: TarotRequest, signal?: AbortSignal) => {
    if (++attempts === 1) throw new TypeError('Network unavailable');
    retrySignal = signal;
    return await new Promise<TarotStatus>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => t.mock.timers.tick(2_000));
  assert.equal(service.mock.callCount(), 2);
  await act(async () => view.unmount());
  assert.equal(retrySignal?.aborted, true);
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(service.mock.callCount(), 2);
});

test('a response body timeout remains retryable instead of becoming an invalid-response error', async () => {
  const timeout = new DOMException('Response timed out', 'TimeoutError');
  const response = Response.json(status());
  mock.method(response, 'json', async () => { throw timeout; });
  mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(tarotApi.status(request), error => error === timeout);
});

test('an interrupted rate-limit body preserves the HTTP Retry-After deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000_000_000 });
  const response = new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException('Response timed out', 'TimeoutError')); },
  }), { status: 429, headers: { 'Retry-After': '90' } });
  mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(tarotApi.status(request), error => error instanceof TarotApiError &&
    error.status === 429 && error.retryAt === Date.now() + 90_000);
});

for (const [label, error] of [
  ['network error', new TypeError('Response interrupted')],
  ['timeout', new DOMException('Response timed out', 'TimeoutError')],
] as const) {
  test(`an interrupted Response stream ${label} recovers through the actual API client`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let attempts = 0;
    const fetch = mock.method(globalThis, 'fetch', async () => ++attempts === 1
      ? new Response(new ReadableStream({ start(controller) { controller.error(error); } }), { headers: { 'Content-Type': 'application/json' } })
      : Response.json(status()));
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    assert.equal(fetch.mock.callCount(), 1);
    assert.ok(view.result.current.error);
    await act(async () => t.mock.timers.tick(2_000));
    assert.equal(fetch.mock.callCount(), 2);
    assert.ok(view.result.current.status);
    assert.equal(view.result.current.error, null);
  });
}

test('malformed successful JSON stops validation retries instead of accepting an invalid status', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const fetch = mock.method(globalThis, 'fetch', async () => new Response('{', { headers: { 'Content-Type': 'application/json' } }));
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => { t.mock.timers.tick(180_000); window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(view.result.current.status, null);
  assert.ok(view.result.current.error);
});

for (const disconnect of [false, true]) {
  test(`an unresolved wallet submission remains guarded until canonical expiry (disconnect=${disconnect})`, async t => {
    const f = pendingClaimFixture(t);
    const view = await f.begin();
    const intent = JSON.parse(window.sessionStorage.getItem(f.key)!);
    assert.equal(intent.transactionHash, null);
    assert.equal(intent.wallet, owner);
    assert.equal(intent.deadline, f.now + 600);
    assert.ok(intent.id);
    assert.equal(JSON.stringify(intent).includes(code), false);
    assert.equal(view.result.current.submitted, false);
    if (disconnect) {
      await act(async () => { f.emit('disconnect', { code: 4900 }); view.rerender({ wallet: wallet() }); });
      assert.equal(view.result.current.submitted, true);
    }
    assert.equal(view.result.current.pending, true);
    await act(async () => view.result.current.claim());
    assert.equal(f.waits.length, 1);
    assert.equal(f.confirm.mock.callCount(), 0);
    await f.expire();
    assert.equal(view.result.current.pending, false);
    const settled = { ...intent, settled: true };
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), settled);
    await act(async () => f.waits[0].resolve(transactionHash));
    assert.equal(view.result.current.pending, false);
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), settled);
  });
}

test('disconnect aborts a hung network check before any claim intent is created', async t => {
  const f = pendingClaimFixture(t, 'eth_chainId');
  const view = await f.begin();
  assert.equal(window.sessionStorage.getItem(f.key), null);
  assert.equal(f.prepare.mock.callCount(), 0);
  await act(async () => { f.emit('disconnect', { code: 4900 }); view.rerender({ wallet: wallet() }); });
  assert.equal(view.result.current.pending, false);
  await act(async () => f.waits[0].resolve('0xaa36a7'));
  assert.equal(f.prepare.mock.callCount(), 0);
  assert.equal(window.sessionStorage.getItem(f.key), null);
});

test('account changes release the wallet wait without discarding an uncertain submission', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  await act(async () => {
    const address = `0x${'3'.repeat(40)}`;
    f.emit('accountsChanged', [address]);
    view.rerender({ wallet: { ...f.value, address } });
  });
  assert.equal(view.result.current.submitted, true);
  assert.equal(view.result.current.pending, true);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).wallet, owner);
  await act(async () => view.result.current.claim());
  assert.equal(f.waits.length, 1);
  await f.expire();
  assert.equal(view.result.current.pending, false);
  await act(async () => f.waits[0].reject(Object.assign(new Error('Cancelled'), { code: 4001 })));
});

for (const outcome of ['reverted transaction', 'wallet rejection']) {
  test(`a remount reconciles a late ${outcome} from the original intent`, async t => {
    const f = pendingClaimFixture(t);
    const first = await f.begin();
    const original = JSON.parse(window.sessionStorage.getItem(f.key)!);
    await act(async () => first.unmount());
    const second = f.mount(wallet());
    await act(async () => undefined);
    assert.equal(second.result.current.pending, true);
    assert.equal(f.confirm.mock.callCount(), 0);
    if (outcome === 'reverted transaction') {
      await act(async () => f.waits[0].resolve(transactionHash));
      const updated = JSON.parse(window.sessionStorage.getItem(f.key)!);
      assert.equal(updated.id, original.id);
      assert.equal(updated.deadline, original.deadline);
      assert.equal(updated.transactionHash, transactionHash);
      f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 99), status: 'failed' as const }));
    } else await act(async () => f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 })));
    await f.focus();
    assert.equal(second.result.current.pending, false);
    const settled = JSON.parse(window.sessionStorage.getItem(f.key)!);
    assert.equal(settled.id, original.id);
    assert.equal(settled.settled, true);
  });
}

test('an expired intent’s late hash cannot overwrite a newer wallet attempt', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  const first = JSON.parse(window.sessionStorage.getItem(f.key)!);
  await f.expire();
  assert.equal(view.result.current.pending, false);
  await act(async () => view.result.current.claim());
  assert.equal(f.waits.length, 2);
  const second = JSON.parse(window.sessionStorage.getItem(f.key)!);
  assert.notEqual(second.id, first.id);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(f.key)!), second);
  const secondHash = `0x${'f'.repeat(64)}`;
  await act(async () => f.waits[1].resolve(secondHash));
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).id, second.id);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, secondHash);
});

test('a late hash after unmount cannot revive an intent expired by the replacement page', async t => {
  const f = pendingClaimFixture(t);
  const first = await f.begin();
  await act(async () => first.unmount());
  const second = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(second.result.current.pending, true);
  await f.expire();
  assert.equal(second.result.current.pending, false);
  const settled = window.sessionStorage.getItem(f.key);
  assert.equal(JSON.parse(settled!).settled, true);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(window.sessionStorage.getItem(f.key), settled);
  await f.focus();
  assert.equal(second.result.current.pending, false);
});

test('a wallet disconnect while saving a Tarot intent permits a fresh claim when nothing was sent', async t => {
  const f = pendingClaimFixture(t);
  const view = f.mount();
  await act(async () => undefined);
  const set = dom.window.Storage.prototype.setItem;
  const write = mock.method(dom.window.Storage.prototype, 'setItem', function (this: Storage, key: string, value: string) {
    set.call(this, key, value);
    if (key === f.key) f.emit('disconnect');
  });
  await act(async () => view.result.current.claim());
  write.mock.restore();
  assert.equal(f.waits.length, 0);
  assert.equal(view.result.current.pending, false);
  await act(async () => view.result.current.claim());
  assert.equal(f.waits.length, 1);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, transactionHash);
});

test('uncertain wallet errors retain the intent while definite rejection retires the attempt', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  await act(async () => f.waits[0].reject(new TypeError('Wallet connection interrupted')));
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
  await f.expire();
  await act(async () => view.result.current.claim());
  assert.equal(f.waits.length, 2);
  await act(async () => f.waits[1].reject(Object.assign(new Error('Rejected'), { code: 4001 })));
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(view.result.current.error, 'Request cancelled in your wallet.');
});

test('storage quota failure keeps an unknown intent in memory and tracks its eventual hash', async t => {
  const f = pendingClaimFixture(t);
  mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
  const view = await f.begin();
  assert.equal(window.sessionStorage.getItem(f.key), null);
  await f.focus();
  assert.equal(view.result.current.pending, true);
  await act(async () => view.result.current.claim());
  assert.equal(f.waits.length, 1);
  f.confirm.mock.mockImplementation(async () => confirmed(1, 105));
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
});

for (const failure of ['writes', 'reads after persistence', 'reads and writes']) {
  test(`same-Window remount preserves an unresolved intent when ${failure} fail`, async t => {
    const f = pendingClaimFixture(t);
    if (failure !== 'reads after persistence') {
      mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
    }
    const first = await f.begin();
    if (failure !== 'writes') {
      mock.method(dom.window.Storage.prototype, 'getItem', () => { throw new DOMException('Storage unavailable', 'SecurityError'); });
    }
    await act(async () => first.unmount());
    const second = f.mount();
    await act(async () => undefined);
    assert.equal(second.result.current.pending, true);
    await act(async () => second.result.current.claim());
    assert.equal(f.waits.length, 1);
    await f.expire();
    assert.equal(second.result.current.pending, false);
    await act(async () => f.waits[0].resolve(transactionHash));
    await f.focus();
    assert.equal(second.result.current.pending, false);
  });
}

for (const failure of ['writes', 'reads']) {
  for (const outcome of ['hash', 'rejection']) {
    test(`a remount receives a late ${outcome} while storage ${failure} fail`, async t => {
      const f = pendingClaimFixture(t);
      if (failure === 'writes') {
        mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
      }
      const first = await f.begin();
      if (failure === 'reads') {
        mock.method(dom.window.Storage.prototype, 'getItem', () => { throw new DOMException('Storage unavailable', 'SecurityError'); });
      }
      await act(async () => first.unmount());
      const second = f.mount(wallet());
      await act(async () => undefined);
      assert.equal(second.result.current.pending, true);
      if (outcome === 'hash') {
        f.confirm.mock.mockImplementation(async () => confirmed(1, 105));
        await act(async () => f.waits[0].resolve(transactionHash));
      } else await act(async () => f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 })));
      await f.focus();
      assert.equal(second.result.current.pending, false);
      assert.equal(second.result.current.status?.claimed, outcome === 'hash');
      assert.equal(f.waits.length, 1);
    });
  }
}

test('legacy failed removal tombstones survive remount and honor later real storage changes', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ config: { ...config, confirmationBlocks: 3 } });
  const first = await f.begin();
  const original = window.sessionStorage.getItem(f.key);
  const remove = dom.window.Storage.prototype.removeItem;
  mock.method(dom.window.Storage.prototype, 'removeItem', () => { throw new DOMException('Storage unavailable', 'SecurityError'); });
  await act(async () => f.waits[0].reject(Object.assign(new Error('Rejected'), { code: 4001 })));
  await act(async () => first.unmount());
  const second = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(second.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), original);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'newer-intent', wallet: owner, transactionHash: null, deadline: f.now + 600 }));
  await f.focus();
  assert.equal(second.result.current.pending, true);
  remove.call(window.sessionStorage, f.key);
  await f.focus();
  assert.equal(second.result.current.pending, false);
});

test('a remounted finalized-claim tombstone blocks the original late hash when stored removal fails', async t => {
  const f = pendingClaimFixture(t);
  const first = await f.begin();
  const original = window.sessionStorage.getItem(f.key);
  mock.method(dom.window.Storage.prototype, 'removeItem', () => { throw new DOMException('Storage unavailable', 'SecurityError'); });
  await act(async () => first.unmount());
  const second = f.mount(wallet());
  await act(async () => undefined);
  f.setSnapshot({ claimed: true, observedBlock: 101, blockHash: receiptBlockHash });
  await f.focus();
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(second.result.current.status?.claimed, true);
  assert.equal(second.result.current.pending, false);
  await act(async () => f.waits[0].resolve(transactionHash));
  await f.focus();
  assert.equal(second.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), original);
});

test('fallback intents stay within their card, deployment and captured Window', async t => {
  const f = pendingClaimFixture(t);
  mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
  const first = await f.begin();
  await act(async () => first.unmount());
  let activeConfig = config;
  mock.method(tarotApi, 'status', async (input: TarotRequest) => ({ ...status(input.tokenId), config: activeConfig,
    observedBlock: 100, observedTimestamp: f.now - 24 }));
  const otherCard = renderHook(() => useTarotClaim({ ...request, tokenId: 2 }, f.value));
  await act(async () => undefined);
  assert.equal(otherCard.result.current.pending, false);
  otherCard.unmount();
  activeConfig = { ...config, contractAddress: `0x${'3'.repeat(40)}` };
  const otherDeployment = f.mount();
  await act(async () => undefined);
  assert.equal(otherDeployment.result.current.pending, false);
  otherDeployment.unmount();
  activeConfig = config;
  const restored = f.mount();
  await act(async () => undefined);
  assert.equal(restored.result.current.pending, true);
  restored.unmount();
  const previousDom = dom;
  t.after(() => previousDom.window.close());
  ({ dom } = setupFrontendDom());
  const otherWindow = f.mount();
  await act(async () => undefined);
  assert.equal(otherWindow.result.current.pending, false);
  await act(async () => f.waits[0].resolve(transactionHash));
  await f.focus();
  assert.equal(otherWindow.result.current.pending, false);
  assert.equal(window.sessionStorage.length, 0);
});

test('a late hash cannot revive a cleared local intent when removing its stored record fails', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  const original = window.sessionStorage.getItem(f.key);
  mock.method(dom.window.Storage.prototype, 'removeItem', () => { throw new DOMException('Storage unavailable', 'SecurityError'); });
  f.setSnapshot({ claimed: true, observedBlock: 101, blockHash: receiptBlockHash });
  await f.focus();
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), original);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(f.key), original);
});

for (const testnet of [false, true]) {
  for (const missing of ['id', 'deadline', 'both'] as const) {
    test(`${testnet ? 'Sepolia' : 'mainnet'} pending recovery rejects records missing ${missing}`, async () => {
      const service = mockService();
      const input = { ...request, testnet };
      const key = `mons.shop.tarot.pending:${testnet ? config.chainId : mainnetConfig.chainId}:${contract}:1`;
      const stored = JSON.stringify({ wallet: owner, transactionHash,
        ...(missing === 'deadline' ? { id: 'existing-intent' } : {}),
        ...(missing === 'id' ? { deadline: Math.floor(Date.now() / 1000) + 600 } : {}) });
      window.sessionStorage.setItem(key, stored);
      const value = wallet();
      const view = renderHook(() => useTarotClaim(input, value));
      await act(async () => undefined);
      assert.ok(view.result.current.status);
      assert.equal(view.result.current.pending, false);
      assert.equal(service.confirm.mock.callCount(), 0);
      assert.equal(window.sessionStorage.getItem(key), stored);
    });
  }
}

test('current pending recovery preserves its identity and deadline across reloads', async t => {
  const f = pendingClaimFixture(t);
  const stored = JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 });
  window.sessionStorage.setItem(f.key, stored);
  const first = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(first.result.current.pending, true);
  assert.equal(window.sessionStorage.getItem(f.key), stored);
  await act(async () => first.unmount());
  t.mock.timers.setTime((f.now + 120) * 1000);
  f.setSnapshot({ observedBlock: 110, observedTimestamp: f.now + 96, blockHash: `0x${'e'.repeat(64)}` });
  const second = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(second.result.current.pending, true);
  assert.equal(window.sessionStorage.getItem(f.key), stored);
});

test('failed receipt reconciliation preserves a newer reorg observation and accepts a later fresh failure', async t => {
  const f = pendingClaimFixture(t);
  f.setSnapshot({ observedTimestamp: f.now - 60 });
  const delayed = Promise.withResolvers<TarotConfirmResponse>();
  f.confirm.mock.mockImplementation(() => delayed.promise);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(f.confirm.mock.callCount(), 1);
  t.mock.timers.setTime((f.now + 24) * 1000);
  const reorgHash = `0x${'e'.repeat(64)}`;
  f.setSnapshot({ observedBlock: 105, observedTimestamp: f.now, blockHash: reorgHash });
  await f.focus();
  await act(async () => delayed.resolve({ ...confirmed(1, 105), status: 'failed' }));
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(1, 103), status: 'failed' as const, confirmations: 5 }));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.status?.observedBlock, 105);
  assert.equal(view.result.current.status?.blockHash, reorgHash);
  assert.equal(view.result.current.claimError, 'The claim transaction failed. Please try again.');
  await f.focus();
  assert.equal(view.result.current.claimError, 'The claim transaction failed. Please try again.');
});

for (const failure of ['unavailable', 'rate-limit', 'network', 'invalid-response'] as const) {
  test(`pending confirmation recovers from ${failure} silently without clearing the claim`, async t => {
    const f = pendingClaimFixture(t);
    const message = failure === 'network' || failure === 'invalid-response'
      ? 'Couldn’t verify this Tarot claim. Please try again.' : 'Confirmation is temporarily unavailable.';
    const error = failure === 'invalid-response' ? new Error('Invalid confirmation response') : failure === 'network' ? new TypeError('Network unavailable') :
      new TarotApiError(message, failure === 'rate-limit' ? 429 : 503, failure === 'rate-limit' ? (f.now + 60) * 1000 : null);
    let reads = 0;
    f.confirm.mock.mockImplementation(async () => {
      if (++reads === 1) throw error;
      return { ...confirmed(), status: 'pending' as const, confirmations: 0, blockNumber: null, blockHash: null };
    });
    window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
    const view = render(page(search(), wallet()));
    await act(async () => undefined);
    assert.equal(reads, 1);
    assert.equal(view.queryByRole('alert'), null);
    assert.equal((view.getByRole('button', { name: 'Claiming…' }) as HTMLButtonElement).disabled, true);
    await act(async () => t.mock.timers.tick(failure === 'rate-limit' ? 60_000 : 4_000));
    assert.equal(reads, 2);
    assert.equal(view.queryByRole('alert'), null);
    assert.equal((view.getByRole('button', { name: 'Claiming…' }) as HTMLButtonElement).disabled, true);
    assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, transactionHash);
  });
}

test('confirmation failures retain recovery past expiry until finalized evidence is available', async t => {
  const f = pendingClaimFixture(t);
  f.confirm.mock.mockImplementation(async () => { throw new TarotApiError('Confirmation unavailable.', 503); });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.pending, true);
  assert.equal(view.result.current.claimError, 'Confirmation unavailable.');
  assert.equal(f.confirm.mock.callCount(), 1);
  await f.expire();
  assert.equal(view.result.current.pending, true);
  assert.ok(window.sessionStorage.getItem(f.key));
  f.confirm.mock.mockImplementation(async () => ({ ...confirmed(), status: 'pending' as const, confirmations: 0,
    blockNumber: null, blockHash: null, finalized: false,
    finalizedState: { blockNumber: 160, blockHash: receiptBlockHash, timestamp: f.now + 696, claimed: false } }));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(view.result.current.claimError, null);
  const calls = f.confirm.mock.callCount();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(f.confirm.mock.callCount(), calls);
});

test('canonical expiry preserves durable wallet feedback from an uncertain submission', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  await act(async () => { f.emit('disconnect'); view.rerender({ wallet: wallet() }); });
  const message = view.result.current.claimError;
  assert.match(message ?? '', /wallet changed/);
  await f.expire();
  assert.equal(view.result.current.pending, false);
  assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).settled, true);
  assert.equal(view.result.current.claimError, message);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.equal(view.result.current.claimError, message);
  assert.equal(f.confirm.mock.callCount(), 0);
});

test('a pending confirmation begun before a newer chain observation cannot clear transient feedback', async t => {
  const f = pendingClaimFixture(t);
  const delayed = Promise.withResolvers<TarotConfirmResponse>();
  let reads = 0;
  const pending: TarotConfirmResponse = { ...confirmed(), status: 'pending', confirmations: 0, blockNumber: null, blockHash: null };
  f.confirm.mock.mockImplementation(async () => {
    if (++reads === 1) throw new TarotApiError('Confirmation unavailable.', 503);
    return reads === 2 ? delayed.promise : pending;
  });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  assert.equal(view.result.current.claimError, 'Confirmation unavailable.');
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads, 2);
  f.setSnapshot({ observedBlock: 105, blockHash: `0x${'e'.repeat(64)}`, observedTimestamp: f.now });
  await f.focus();
  await act(async () => delayed.resolve(pending));
  assert.equal(view.result.current.claimError, 'Confirmation unavailable.');
  assert.equal(view.result.current.pending, true);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads, 3);
  assert.equal(view.result.current.claimError, null);
  assert.equal(view.result.current.pending, true);
});

test('a pending confirmation from before a new cooldown cannot clear transient feedback', async t => {
  const f = pendingClaimFixture(t);
  const delayed = Promise.withResolvers<TarotConfirmResponse>();
  let reads = 0;
  f.confirm.mock.mockImplementation(async () => {
    if (++reads === 1) throw new TarotApiError('Confirmation unavailable.', 503);
    return delayed.promise;
  });
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads, 2);
  mock.method(tarotApi, 'status', async () => { throw new TarotApiError('Rate limited.', 429, Date.now() + 60_000); });
  await f.focus();
  await act(async () => delayed.resolve({ ...confirmed(), status: 'pending', confirmations: 0, blockNumber: null, blockHash: null }));
  assert.equal(view.result.current.claimError, 'Confirmation unavailable.');
  assert.equal(view.result.current.coolingDown, true);
  assert.equal(view.result.current.pending, true);
});

test('a successful pending confirmation preserves a wallet error from an uncertain submission', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  await act(async () => {
    f.emit('disconnect');
    view.rerender({ wallet: wallet() });
  });
  const message = view.result.current.claimError;
  assert.match(message ?? '', /wallet changed/);
  await act(async () => f.waits[0].resolve(transactionHash));
  assert.ok(f.confirm.mock.callCount() > 0);
  assert.equal(view.result.current.pending, true);
  assert.equal(view.result.current.claimError, message);
});

for (const failure of ['unavailable', 'rate-limit', 'network'] as const) {
  test(`a recovered ${failure} confirmation read preserves preceding durable wallet feedback`, async t => {
    const f = pendingClaimFixture(t);
    const view = await f.begin();
    await act(async () => {
      f.emit('disconnect');
      view.rerender({ wallet: wallet() });
    });
    const message = view.result.current.claimError;
    assert.match(message ?? '', /wallet changed/);
    let reads = 0;
    f.confirm.mock.mockImplementation(async () => {
      if (++reads === 1) throw failure === 'network' ? new TypeError('Network unavailable') :
        new TarotApiError('Confirmation unavailable.', failure === 'rate-limit' ? 429 : 503,
          failure === 'rate-limit' ? (f.now + 60) * 1000 : null);
      return { ...confirmed(), status: 'pending' as const, confirmations: 0, blockNumber: null, blockHash: null };
    });
    await act(async () => f.waits[0].resolve(transactionHash));
    assert.equal(reads, 1);
    assert.equal(view.result.current.claimError, message);
    await act(async () => t.mock.timers.tick(failure === 'rate-limit' ? 60_000 : 4_000));
    assert.equal(reads, 2);
    assert.equal(view.result.current.pending, true);
    assert.equal(view.result.current.claimError, message);
    assert.equal(JSON.parse(window.sessionStorage.getItem(f.key)!).transactionHash, transactionHash);
    f.confirm.mock.mockImplementation(async () => confirmed(1, 105));
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.claimError, null);
  });
}

for (const denied of [401, 403]) {
  test(`a later ${denied} blocks Claim until successful revalidation`, async () => {
    let allowed = true;
    mock.method(tarotApi, 'status', async () => {
      if (!allowed) throw new TarotApiError('This Tarot claim link is invalid.', denied);
      return status();
    });
    const value = wallet();
    const connect = mock.method(value, 'connect');
    const view = renderHook(() => useTarotClaim(request, value));
    await act(async () => undefined);
    allowed = false;
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.status, null);
    await act(async () => view.result.current.claim());
    assert.equal(connect.mock.callCount(), 0);
    allowed = true;
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.ok(view.result.current.status);
    assert.equal(view.result.current.error, null);
    await act(async () => view.result.current.claim());
    assert.equal(connect.mock.callCount(), 1);
  });
}

test('revocation cancels a queued connection without resuming it after revalidation', async () => {
  let allowed = true;
  mock.method(tarotApi, 'status', async () => {
    if (!allowed) throw new TarotApiError('This Tarot claim link is invalid.', 401);
    return status();
  });
  const prepare = mock.method(tarotApi, 'prepare', async () => prepared());
  const value = wallet();
  mock.method(value, 'connect', () => { value.status = 'connecting'; });
  const cancel = mock.method(value, 'cancel');
  const view = renderHook(({ current }) => useTarotClaim(request, current), { initialProps: { current: value } });
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  assert.equal(view.result.current.connecting, true);
  assert.equal(cancel.mock.callCount(), 0);
  allowed = false;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(cancel.mock.callCount(), 1);
  await act(async () => view.rerender({ current: wallet(true) }));
  allowed = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.pending, false);
  assert.equal(prepare.mock.callCount(), 0);
});

for (const stage of ['status', 'prepare']) {
  test(`revocation fences a delayed pre-submit ${stage} response`, async () => {
    let denied = false;
    let reads = 0;
    const statusWait = Promise.withResolvers<TarotStatus>();
    const prepareWait = Promise.withResolvers<TarotPrepareResponse>();
    mock.method(tarotApi, 'status', async () => {
      if (denied) throw new TarotApiError('This Tarot claim link is invalid.', 401);
      return ++reads === 2 && stage === 'status' ? statusWait.promise : status();
    });
    const prepare = mock.method(tarotApi, 'prepare', () => prepareWait.promise);
    const value = wallet(true);
    const provider = mock.method(value.provider!, 'request');
    const view = renderHook(() => useTarotClaim(request, value));
    await act(async () => undefined);
    await act(async () => view.result.current.claim());
    assert.equal(reads, 2);
    denied = true;
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    await act(async () => { statusWait.resolve(status()); prepareWait.resolve(prepared()); });
    assert.equal(view.result.current.status, null);
    assert.equal(view.result.current.error, 'This Tarot claim link is invalid.');
    assert.equal(prepare.mock.callCount(), stage === 'prepare' ? 1 : 0);
    assert.equal(provider.mock.calls.some(call => call.arguments[0].method === 'eth_sendTransaction'), false);
  });
}

for (const result of ['confirmed', 'failed'] as const) {
  test(`revocation fences an in-flight ${result} confirmation without deleting recovery`, async t => {
    const f = pendingClaimFixture(t);
    const confirmation = Promise.withResolvers<TarotConfirmResponse>();
    f.confirm.mock.mockImplementation(() => confirmation.promise);
    const recovery = JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 });
    window.sessionStorage.setItem(f.key, recovery);
    const view = f.mount(wallet());
    await act(async () => undefined);
    assert.equal(f.confirm.mock.callCount(), 1);
    mock.method(tarotApi, 'status', async () => { throw new TarotApiError('This Tarot claim link is invalid.', 403); });
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'));
      await Promise.resolve();
      confirmation.resolve({ ...confirmed(1, 105), status: result });
    });
    assert.equal(view.result.current.status, null);
    assert.equal(view.result.current.error, 'This Tarot claim link is invalid.');
    assert.equal(view.result.current.pending, true);
    assert.equal(window.sessionStorage.getItem(f.key), recovery);
  });
}

test('revocation retains an uncertain wallet submission and accepts its late hash only as recovery data', async t => {
  const f = pendingClaimFixture(t);
  const view = await f.begin();
  const original = JSON.parse(window.sessionStorage.getItem(f.key)!);
  mock.method(tarotApi, 'status', async () => { throw new TarotApiError('This Tarot claim link is invalid.', 401); });
  await f.focus();
  assert.equal(view.result.current.status, null);
  assert.equal(view.result.current.pending, true);
  await act(async () => f.waits[0].resolve(transactionHash));
  const recovered = JSON.parse(window.sessionStorage.getItem(f.key)!);
  assert.equal(recovered.id, original.id);
  assert.equal(recovered.transactionHash, transactionHash);
  assert.equal(view.result.current.status, null);
  assert.equal(view.result.current.error, 'This Tarot claim link is invalid.');
  assert.equal(f.confirm.mock.callCount(), 0);
});

test('a later credential denial preserves an already-claimed card and its header', async () => {
  let allowed = true;
  mock.method(tarotApi, 'status', async () => {
    if (!allowed) throw new TarotApiError('This Tarot claim link is invalid.', 401);
    return status(1, true);
  });
  const view = render(page(search()));
  await act(async () => undefined);
  allowed = false;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assertArtworkPage(view);
});

test('a later 429 disables Claim and reenables it at Retry-After without wallet interaction', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let reads = 0;
  const service = mock.method(tarotApi, 'status', async () => {
    if (++reads > 1) throw new TarotApiError('Too many attempts.', 429, Date.now() + 60_000);
    return status();
  });
  const value = wallet();
  const connect = mock.method(value, 'connect');
  const view = render(page(search(), value));
  await act(async () => undefined);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  const button = view.getByRole('button', { name: 'Please wait…' }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  assert.equal(view.queryByRole('alert'), null);
  fireEvent.click(button);
  assert.equal(connect.mock.callCount(), 0);
  await act(async () => t.mock.timers.tick(59_999));
  assert.equal(button.disabled, true);
  await act(async () => t.mock.timers.tick(1));
  assert.equal(button.disabled, false);
  assert.equal(view.getByRole('button', { name: 'Claim' }), button);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(service.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 0);
  fireEvent.click(button);
  assert.equal(connect.mock.callCount(), 1);
});

test('a status response begun before a prepare 429 cannot clear the signing cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let reads = 0;
  const oldStatus = Promise.withResolvers<TarotStatus>();
  const quote = Promise.withResolvers<TarotPrepareResponse>();
  const service = mock.method(tarotApi, 'status', async () => ++reads === 3 ? oldStatus.promise : status());
  const prepare = mock.method(tarotApi, 'prepare', () => quote.promise);
  const value = wallet(true);
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  act(() => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => quote.reject(new TarotApiError('Too many attempts.', 429, Date.now() + 60_000)));
  await act(async () => oldStatus.resolve(status()));
  assert.equal(view.result.current.coolingDown, true);
  assert.equal(view.result.current.error, 'Too many attempts.');
  await act(async () => view.result.current.claim());
  assert.equal(prepare.mock.callCount(), 1);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(view.result.current.coolingDown, false);
  assert.equal(service.mock.callCount(), 3);
});

for (const deniedStatus of [401, 403]) {
  test(`a late ${deniedStatus} still revokes claim access after a prepare cooldown`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let reads = 0;
    const validation = Promise.withResolvers<TarotStatus>();
    const quote = Promise.withResolvers<TarotPrepareResponse>();
    const service = mock.method(tarotApi, 'status', async () => ++reads === 3 ? validation.promise : status());
    const prepare = mock.method(tarotApi, 'prepare', () => quote.promise);
    const connected = wallet(true);
    const provider = mock.method(connected.provider!, 'request');
    const disconnected = wallet();
    const connect = mock.method(disconnected, 'connect');
    const view = renderHook(({ current }) => useTarotClaim(request, current), { initialProps: { current: connected } });
    await act(async () => undefined);
    await act(async () => view.result.current.claim());
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(service.mock.callCount(), 3);
    assert.equal(prepare.mock.callCount(), 1);
    await act(async () => quote.reject(new TarotApiError('Too many attempts.', 429, Date.now() + 60_000)));
    await act(async () => validation.reject(new TarotApiError('This Tarot claim link is invalid.', deniedStatus)));
    assert.equal(view.result.current.status, null);
    assert.equal(view.result.current.error, 'This Tarot claim link is invalid.');
    assert.equal(view.result.current.coolingDown, true);
    await act(async () => view.rerender({ current: disconnected }));
    await act(async () => t.mock.timers.tick(60_000));
    assert.equal(view.result.current.coolingDown, false);
    await act(async () => view.result.current.claim());
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(service.mock.callCount(), 3);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(provider.mock.calls.some(call => call.arguments[0].method === 'eth_sendTransaction'), false);
  });
}

test('pending confirmation polling resumes after concurrent 429 invalidates its previous response', async t => {
  const f = pendingClaimFixture(t);
  const oldConfirmation = Promise.withResolvers<TarotConfirmResponse>();
  f.confirm.mock.mockImplementation(() => oldConfirmation.promise);
  window.sessionStorage.setItem(f.key, JSON.stringify({ id: 'existing-intent', wallet: owner, transactionHash, deadline: f.now + 600 }));
  const view = f.mount(wallet());
  await act(async () => undefined);
  let limited = true;
  const service = mock.method(tarotApi, 'status', async () => {
    if (limited) throw new TarotApiError('Too many attempts.', 429, Date.now() + 60_000);
    return { ...status(), observedBlock: 100, observedTimestamp: f.now - 24 };
  });
  await f.focus();
  const pendingResult = { ...confirmed(), status: 'pending' as const, confirmations: 0, blockNumber: null, blockHash: null };
  await act(async () => oldConfirmation.resolve(pendingResult));
  assert.equal(view.result.current.pending, true);
  assert.equal(view.result.current.coolingDown, true);
  limited = false;
  f.confirm.mock.mockImplementation(async () => pendingResult);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(service.mock.callCount(), 2);
  assert.equal(f.confirm.mock.callCount(), 2);
  assert.equal(view.result.current.pending, true);
});

test('later cooldowns respect hidden and suspended state and reset on a new link', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let visible = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' });
  let limited = false;
  const service = mock.method(tarotApi, 'status', async (input: TarotRequest) => {
    if (limited && input.tokenId === 1) throw new TarotApiError('Too many attempts.', 429, Date.now() + 60_000);
    return status(input.tokenId);
  });
  const value = wallet();
  const view = renderHook(({ input, suspended }) => useTarotClaim(input, value, suspended),
    { initialProps: { input: request, suspended: false } });
  await act(async () => undefined);
  limited = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  visible = false;
  act(() => document.dispatchEvent(new dom.window.Event('visibilitychange')));
  view.rerender({ input: request, suspended: true });
  await act(async () => t.mock.timers.tick(70_000));
  assert.equal(service.mock.callCount(), 2);
  visible = true;
  view.rerender({ input: request, suspended: false });
  await act(async () => t.mock.timers.tick(0));
  assert.equal(view.result.current.coolingDown, false);
  assert.equal(service.mock.callCount(), 2);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(view.result.current.coolingDown, true);
  await act(async () => view.rerender({ input: { ...request, tokenId: 777 }, suspended: false }));
  assert.equal(view.result.current.status?.tokenId, 777);
  assert.equal(view.result.current.coolingDown, false);
  const reads = service.mock.callCount();
  view.unmount();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(service.mock.callCount(), reads);
});

function supportTarotPasskeys() {
  mock.method(walletApi, 'session', async () => null);
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create() {}, get() {} } });
}

test('Sepolia passkey claim works with an injected provider already connected and opens the correct wallet', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
  const { passkeyApi } = await import('../../../src/passkeys/client.ts');
  const session = { wallet: { chainId: 11155111 as const, address: owner }, credentialId: 'passkey' };
  const value = wallet(true);
  let accepted: TarotBackendClaim | undefined;
  const service = mockService();
  service.status.mock.mockImplementation(async () => ({ ...status(1, !!accepted), passkeyEnabled: true, backendClaim: accepted }));
  const register = t.mock.method(passkeyApi, 'prepareRegistration', async (input: Parameters<typeof passkeyApi.prepareRegistration>[0]) => {
    assert.equal(input.expectedCollection, contract);
    return { challengeId: code, expiresAt: Date.now() + 300_000,
      response: { id: session.credentialId } as Awaited<ReturnType<typeof passkeyApi.prepareRegistration>>['response'] };
  });
  t.mock.method(passkeyApi, 'verifyRegistration', async () => session);
  const login = t.mock.method(passkeyApi, 'login', async () => session);
  const claim = t.mock.method(tarotApi, 'passkeyClaim', async (input: Parameters<typeof tarotApi.passkeyClaim>[0]) => {
    assert.equal(input.expectedWallet, owner);
    assert.equal(input.expectedCollection, contract);
    assert.equal(input.code, code);
    assert.equal('recipient' in input, false);
    accepted = { requestId: input.requestId, recipient: owner, state: 'confirmed', transactionHash, finalized: true, revision: 1 };
    return {operationId:input.requestId,tokenId:1,receiptTokenId:tarotReceiptTokenId(1),wallet:owner,collection:contract,
      state:'admitted' as const,backendClaim:accepted};
  });
  const view = render(page(search(), value));
  fireEvent.click(await view.findByRole('button', { name: 'Claim with a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Create a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Confirm passkey and claim' }));
  assert.equal((await view.findByRole('link', { name: 'Open wallet' })).getAttribute('href'), '/wallet#wallet=' + owner);
  assert.equal(register.mock.callCount(), 1);
  assert.deepEqual(login.mock.calls[0].arguments.slice(1), [session.credentialId, undefined, 11155111]);
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(service.prepare.mock.callCount(), 0);
});

test('canceling a passkey prompt leaves the ordinary claim available, and disabled mainnet omits the passkey action', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
  const { passkeyApi } = await import('../../../src/passkeys/client.ts');
  const service = mockService();
  service.status.mock.mockImplementation(async (input: TarotRequest) => ({ ...status(input.tokenId, false, input.testnet), passkeyEnabled: input.testnet }));
  const claim = t.mock.method(tarotApi, 'passkeyClaim');
  t.mock.method(passkeyApi, 'login', async () => { throw new DOMException('Cancelled', 'NotAllowedError'); });
  const view = render(page(search()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim with a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Use an existing passkey' }));
  assert.match((await view.findByRole('alert')).textContent ?? '', /canceled/);
  fireEvent.click(view.getByRole('button', { name: 'Back' }));
  assert.ok(view.getByRole('button', { name: 'Claim' }));
  assert.equal(claim.mock.callCount(), 0);
  view.rerender(page(search().replace('true', 'false')));
  await view.findByRole('button', { name: 'Claim' });
  assert.equal(view.queryByRole('button', { name: 'Claim with a passkey' }), null);
});

test('an authenticated passkey choice survives a focus refresh until the card is rechecked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const snapshot = { ...status(), passkeyEnabled: true };
  const hold = Promise.withResolvers<TarotStatus>();
  const statusRead = t.mock.method(tarotApi, 'status', async () => snapshot);
  const claim = t.mock.method(tarotApi, 'passkeyClaim', (_input: Parameters<typeof tarotApi.passkeyClaim>[0]) => new Promise<never>(() => {}));
  const value = wallet(true);
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  statusRead.mock.mockImplementationOnce(() => hold.promise);
  await act(async () => { window.dispatchEvent(new dom.window.Event('focus')); });
  assert.equal(view.result.current.loading, true);
  await act(async () => { assert.equal(view.result.current.submitPasskey(owner), true); });
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(view.result.current.backendPending, true);
  await act(async () => hold.resolve(snapshot));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(claim.mock.calls[0].arguments[0].expectedWallet, owner);
});

test('manual address entry can return to the claim or switch directly to passkey selection', async () => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
  const service = mockService();
  service.status.mock.mockImplementation(async () => ({ ...status(), passkeyEnabled: true }));
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim' }));
  assert.ok(await view.findByRole('textbox', { name: 'Ethereum address or ENS name' }));
  fireEvent.click(view.getByRole('button', { name: 'Back' }));
  fireEvent.click(view.getByRole('button', { name: 'Claim' }));
  fireEvent.click(view.getByRole('button', { name: 'Claim with a passkey' }));
  assert.ok(await view.findByRole('button', { name: 'Use an existing passkey' }));
});

test('a lost registration verification response reuses the original authenticator proof on retry', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)',true);
  const {passkeyApi}=await import('../../../src/passkeys/client.ts');
  t.mock.method(tarotApi,'status',async()=>({...status(),passkeyEnabled:true}));
  const response={id:'credential',rawId:'credential',type:'public-key',response:{clientDataJSON:'data',attestationObject:'attestation'},
    clientExtensionResults:{}} as const;
  const proof={challengeId:code,response,expiresAt:Date.now()+300_000};
  const create=t.mock.method(passkeyApi,'prepareRegistration',async()=>proof);
  const bodies:unknown[]=[];
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(url,'/api/passkeys/register/verify');
    bodies.push(JSON.parse(String(init?.body)));
    if(bodies.length===1) throw new TypeError('Verification response interrupted');
    return Response.json({wallet:{address:owner,chainId:11155111},credentialId:response.id,needsAuthentication:true});
  });
  const view=render(page(search(),noProviderWallet()));
  fireEvent.click(await view.findByRole('button',{name:'Claim with a passkey'}));
  fireEvent.click(await view.findByRole('button',{name:'Create a passkey'}));
  await view.findByRole('alert');
  fireEvent.click(view.getByRole('button',{name:'Retry saving passkey'}));
  await view.findByRole('button',{name:'Confirm passkey and claim'});
  assert.equal(create.mock.callCount(),1);
  assert.deepEqual(bodies,[{challengeId:code,response},{challengeId:code,response}]);
  for(const storage of [window.localStorage,window.sessionStorage]) assert.ok(!JSON.stringify(storage).includes('attestation'));
});

for (const [httpStatus, kind] of [[401, 'passkey-session-required'], [409, 'passkey-wallet-changed'], [409, 'passkey-wallet-not-provisioned']] as const) {
  test(`a fresh ${kind} passkey refusal releases the ordinary NFC claim option`, async t => {
    t.mock.method(tarotApi, 'status', async () => ({ ...status(), passkeyEnabled: true }));
    t.mock.method(globalThis, 'fetch', async () => Response.json({ error: {
      code: httpStatus === 401 ? 'unauthenticated' : 'failed-precondition', message: 'Sign in again.',
      details: { kind, claimAccepted: false, requestNotDispatched: true },
    } }, { status: httpStatus }));
    const value = noProviderWallet();
    const view = renderHook(() => useTarotClaim(request, value));
    await act(async () => undefined);
    await act(async () => { assert.equal(view.result.current.submitPasskey(owner), true); });
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.reauthenticationWallet, null);
    act(() => view.result.current.claim());
    assert.ok(view.result.current.recipientForm);
  });
}

test('a rate-limited first passkey submission releases the request and honors Retry-After', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 2_000_000_000_000});
  t.mock.method(tarotApi, 'status', async () => ({...status(), passkeyEnabled: true}));
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({error: {
    message: 'Too many requests.', details: {claimAccepted: false, requestNotDispatched: true},
  }}, {status: 429, headers: {'Retry-After': '90'}}));
  const wallet = noProviderWallet();
  const view = renderHook(() => useTarotClaim(request, wallet));
  await act(async () => undefined);
  await act(async () => { assert.ok(view.result.current.submitPasskey(owner)); });
  assert.equal(view.result.current.backendPending, false);
  assert.equal(view.result.current.coolingDown, true);
  await act(async () => t.mock.timers.tick(89_999));
  act(() => { view.result.current.claim(); assert.equal(view.result.current.submitPasskey(owner), false); });
  assert.equal(view.result.current.recipientForm, false);
  assert.equal(post.mock.callCount(), 1);
  await act(async () => t.mock.timers.tick(1));
  assert.equal(view.result.current.coolingDown, false);
  await act(async () => { assert.ok(view.result.current.submitPasskey(owner)); });
  assert.equal(post.mock.callCount(), 2);
});

test('a fresh validated Sepolia scan links to wallet sign-in without assigning the public claim to this browser', async t => {
  const passkeys = await import('../../../src/passkeys/client.ts');
  const sessions = t.mock.method(passkeys.passkeyApi, 'session');
  t.mock.method(tarotApi, 'status', async (input: TarotRequest) => ({ ...status(1, true, input.testnet),
    backendClaim: backendOperation({ recipient: owner, state: 'confirmed', finalized: true }) }));
  const view = render(page(search()));
  const link = await view.findByRole('link', { name: 'Sign in to wallet' });
  assert.equal(link.getAttribute('href'), '/wallet');
  assert.equal(view.queryByRole('link', { name: 'Open wallet' }), null);
  assert.equal(sessions.mock.callCount(), 0);
  view.rerender(page('?tokenId=1&testnet=true'));
  assert.equal(view.queryByRole('link', { name: 'Sign in to wallet' }), null);
  view.rerender(page(search().replace('true', 'false')));
  await act(async () => undefined);
  assert.equal(view.queryByRole('link', { name: 'Sign in to wallet' }), null);
});

test('a collection change cancels an open passkey ceremony before it can claim against the replacement', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
  const { passkeyApi } = await import('../../../src/passkeys/client.ts');
  const session = { wallet: { chainId: 11155111 as const, address: owner }, credentialId: 'passkey' };
  const held = Promise.withResolvers<typeof session>();
  let signedIn = false;
  t.mock.method(passkeyApi, 'session', async () => signedIn ? session : null);
  let collection = contract;
  t.mock.method(tarotApi, 'status', async () => ({ ...status(), config: { ...config, contractAddress: collection }, passkeyEnabled: true }));
  const login = t.mock.method(passkeyApi, 'login', async () => { signedIn = true; return session; });
  login.mock.mockImplementationOnce(() => held.promise);
  const claim = t.mock.method(tarotApi, 'passkeyClaim', async (_input: Parameters<typeof tarotApi.passkeyClaim>[0]) => new Promise<never>(() => {}));
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim with a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Use an existing passkey' }));
  const replacement = '0x' + '45'.repeat(20);
  collection = replacement;
  await act(async () => window.dispatchEvent(new window.Event('focus')));
  await act(async () => held.resolve(session));
  assert.equal(claim.mock.callCount(), 0);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Use an existing passkey' })); });
  assert.equal(claim.mock.callCount(),0);
  fireEvent.click(await view.findByRole('button', {name:'Claim to this wallet'}));
  await waitFor(() => assert.equal(claim.mock.calls[0].arguments[0].expectedCollection, replacement));
});

test('a new passkey confirmation cannot claim the replacement collection before React closes the prompt', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
  const session = { wallet: { chainId: 11155111 as const, address: owner }, credentialId: 'new-passkey' };
  const login = Promise.withResolvers<typeof session>();
  const refresh = Promise.withResolvers<TarotStatus>();
  const replacement = '0x' + '45'.repeat(20);
  const read = t.mock.method(tarotApi, 'status', async (): Promise<TarotStatus> => ({ ...status(), passkeyEnabled: true }));
  t.mock.method(walletApi, 'prepareRegistration', async () => ({ challengeId: code, expiresAt: Date.now() + 300_000,
    response: { id: session.credentialId } as Awaited<ReturnType<typeof walletApi.prepareRegistration>>['response'] }));
  t.mock.method(walletApi, 'verifyRegistration', async () => session);
  const signIn = t.mock.method(walletApi, 'login', () => login.promise);
  const claim = t.mock.method(tarotApi, 'passkeyClaim', () => new Promise<never>(() => {}));
  const view = render(page(search(), noProviderWallet()));
  fireEvent.click(await view.findByRole('button', { name: 'Claim with a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Create a passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Confirm passkey and claim' }));
  assert.equal(signIn.mock.callCount(), 1);
  read.mock.mockImplementationOnce(() => refresh.promise);
  await act(async () => {
    window.dispatchEvent(new window.Event('focus'));
    refresh.resolve({ ...status(), config: { ...config, contractAddress: replacement }, passkeyEnabled: true });
    login.resolve(session);
  });
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(window.sessionStorage.getItem(`mons.shop.tarot.backend:${config.chainId}:${replacement}:1:passkey`), null);
  assert.ok(await view.findByRole('button', { name: 'Create a passkey' }));
});

test('a stale sign-in cannot resume another claim for the same wallet before the replacement publishes', async t => {
  const replacement = '0x' + '45'.repeat(20);
  const key = (address: string) => `mons.shop.tarot.backend:${config.chainId}:${address}:1:passkey`;
  const saved = { requestId: code, recipient: owner, attempted: true, acknowledged: true, needsSignIn: true };
  const next = { ...saved, requestId: '77777777-7777-4777-8777-777777777777' };
  window.sessionStorage.setItem(key(contract), JSON.stringify(saved));
  window.sessionStorage.setItem(key(replacement), JSON.stringify(next));
  const refresh = Promise.withResolvers<TarotStatus>();
  const read = t.mock.method(tarotApi, 'status', async (): Promise<TarotStatus> => ({ ...status(), passkeyEnabled: true }));
  const check = t.mock.method(tarotApi, 'passkeyClaimStatus', (_input: Parameters<typeof tarotApi.passkeyClaimStatus>[0]) =>
    new Promise<never>(() => {}));
  const value = noProviderWallet();
  const view = renderHook(() => useTarotClaim(request, value));
  await act(async () => undefined);
  assert.equal(view.result.current.reauthenticationWallet, owner);
  const resume = view.result.current.resumePasskey;
  read.mock.mockImplementationOnce(() => refresh.promise);
  await act(async () => {
    window.dispatchEvent(new window.Event('focus'));
    refresh.resolve({ ...status(), config: { ...config, contractAddress: replacement }, passkeyEnabled: true });
    await Promise.resolve();
    assert.equal(view.result.current.status?.config.contractAddress, contract);
    assert.equal(resume(owner), false);
  });
  assert.equal(view.result.current.status?.config.contractAddress, replacement);
  assert.equal(check.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(key(replacement))!), next);
  act(() => { assert.ok(view.result.current.resumePasskey(owner)); });
  assert.equal(check.mock.callCount(), 1);
  assert.equal(check.mock.calls[0].arguments[0].operationId, next.requestId);
  assert.equal(check.mock.calls[0].arguments[0].expectedCollection, replacement);
});

const claimScope = (operationId: string, wallet = owner) => ({ operationId, wallet, collection: contract, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1) });
const missingClaim = () => Response.json({error:{code:'not-found',details:{kind:'passkey-claim-not-found'}}},{status:404});

for (const useAnother of [false,true]) test(`a signed-in holder explicitly chooses the mint wallet (switch=${useAnother})`, async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)',true);
  const other = '0x' + '37'.repeat(20);
  const session = (address:string) => ({credentialId:'passkey',wallet:{address,chainId:11155111 as const}});
  let signedIn: string = owner;
  t.mock.method(walletApi,'session',async()=>session(signedIn));
  const login = t.mock.method(walletApi,'login',async()=>{ signedIn=other; return session(other); });
  t.mock.method(tarotApi,'status',async()=>({...status(),passkeyEnabled:true}));
  const submit = t.mock.method(tarotApi,'passkeyClaim',async (input: Parameters<typeof tarotApi.passkeyClaim>[0]) => ({
    ...claimScope(input.requestId,input.expectedWallet),state:'queued' as const,
  }));
  const view = render(page(search()));
  fireEvent.click(await view.findByRole('button',{name:'Claim with a passkey'}));
  const current = await view.findByRole('button',{name:'Claim to this wallet'});
  assert.ok(view.getByText(owner));
  assert.equal(submit.mock.callCount(),0);
  if (useAnother) {
    fireEvent.click(view.getByRole('button',{name:'Use another passkey'}));
    await view.findByText(other);
    assert.equal(submit.mock.callCount(),0);
  }
  fireEvent.click(current);
  await waitFor(()=>assert.equal(submit.mock.callCount(),1));
  assert.equal(submit.mock.calls[0].arguments[0].expectedWallet,useAnother ? other : owner);
  assert.equal(submit.mock.calls[0].arguments[0].expectedCollection,contract);
  assert.equal(login.mock.callCount(),useAnother ? 1 : 0);
});

test('a queued claim survives reload and only reads operation status through recovery and finality', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  let claimed=false, id='', reads=0;
  t.mock.method(tarotApi,'status',async()=>({...status(1,claimed),passkeyEnabled:true}));
  const posts: string[] = [];
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit) => {
    const path=String(url), body=JSON.parse(String(init?.body));
    posts.push(path);
    assert.equal(init?.credentials,'same-origin');
    if(path.endsWith('/submit')) {
      id=body.requestId;
      assert.deepEqual(body,{...request,expectedWallet:owner,expectedCollection:contract,requestId:id});
      return Response.json({...claimScope(id),state:'queued',message:'Waiting for Sepolia.'},{status:202});
    }
    assert.equal(path,'/api/passkeys/claim/status');
    assert.deepEqual(body,{tokenId:1,expectedWallet:owner,expectedCollection:contract,operationId:id});
    if (++reads===1) return Response.json({...claimScope(id),state:'queued',recoveryRequired:true,message:'Wallet deployment needs attention.'});
    claimed=reads===3;
    return Response.json({...claimScope(id),state:'admitted',backendClaim:backendOperation({requestId:id,recipient:owner,
      state:claimed?'confirmed':'pending',revision:reads,finalized:claimed})});
  });
  const value=noProviderWallet();
  const first=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>{assert.ok(first.result.current.submitPasskey(owner));});
  assert.equal(first.result.current.walletProgress,'Waiting for Sepolia.');
  const storage=snapshotTab();
  first.unmount();
  openTab(window.location.href,storage);
  const view=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(view.result.current.recipientError,'Wallet deployment needs attention.');
  await act(async()=>t.mock.timers.tick(15_000));
  assert.equal(view.result.current.transactionUrl,config.explorerUrl+'/tx/'+transactionHash);
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(view.result.current.claimedPasskeyWallet,owner);
  await act(async()=>t.mock.timers.tick(60_000));
  assert.deepEqual(posts,['/api/passkeys/claim/submit',...Array(3).fill('/api/passkeys/claim/status')]);
});

test('only a scoped missing operation retries a lost submission and the retry uses its original ID',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  t.mock.method(tarotApi,'status',async()=>({...status(),passkeyEnabled:true}));
  let reads=0;
  const submits:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    if(String(url).endsWith('/submit')){
      submits.push(body.requestId);
      if(submits.length===1) throw new TypeError('Mint response lost');
      return Response.json({...claimScope(body.requestId),state:'queued'},{status:202});
    }
    assert.equal(String(url),'/api/passkeys/claim/status');
    assert.equal(body.operationId,submits[0]);
    if(++reads===1) return new Response('Not found',{status:404});
    if(reads===2) return Response.json({error:{message:'Unavailable'}},{status:503,headers:{'Retry-After':'12'}});
    return missingClaim();
  });
  const value=noProviderWallet(), view=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>{assert.ok(view.result.current.submitPasskey(owner));});
  await act(async()=>t.mock.timers.tick(5_000));
  await act(async()=>t.mock.timers.tick(5_000));
  await act(async()=>t.mock.timers.tick(11_999));
  assert.equal(reads,2);
  assert.equal(submits.length,1);
  await act(async()=>t.mock.timers.tick(1));
  assert.equal(reads,3);
  assert.deepEqual(submits,[submits[0],submits[0]]);
  await act(async()=>t.mock.timers.tick(15_000));
  assert.equal(reads,4);
  assert.equal(submits.length,2);
  assert.ok(view.result.current.backendPending);
});

test('an unavailable legacy claim ID stops automatic replays and allows a fresh claim', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  const id = crypto.randomUUID();
  const key = `mons.shop.tarot.backend:${config.chainId}:${contract}:1:passkey`;
  window.sessionStorage.setItem(key, JSON.stringify({requestId:id, recipient:owner}));
  t.mock.method(tarotApi,'status',async()=>({...status(),passkeyEnabled:true}));
  const submissions: string[] = [];
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit) => {
    if (String(url).endsWith('/status')) return missingClaim();
    const {requestId} = JSON.parse(String(init?.body));
    submissions.push(requestId);
    if (requestId !== id) return Response.json({...claimScope(requestId),state:'queued'}, {status:202});
    return Response.json({error:{message:'Start a fresh claim',details:{
      kind:'passkey-claim-id-unavailable',claimAccepted:false,requestNotDispatched:true,
    }}}, {status:400});
  });
  const value = noProviderWallet(), view = renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(view.result.current.backendPending, false);
  await act(async()=>t.mock.timers.tick(30_000));
  assert.deepEqual(submissions, [id]);
  await act(async()=>{assert.ok(view.result.current.submitPasskey(owner));});
  assert.equal(submissions.length, 2);
  assert.notEqual(submissions[1], id);
});

for (const denied of [401,409]) test(`a legacy pending intent requires scoped authentication after status ${denied} and never mints on a read`,async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  const id='77777777-7777-4777-8777-777777777777';
  const index=`mons.shop.tarot.backend:${config.chainId}:${contract}:1:passkey`;
  window.sessionStorage.setItem(index,JSON.stringify({requestId:id,recipient:owner}));
  let authenticated=false;
  const op=backendOperation({requestId:id,recipient:owner,state:'confirmed',finalized:true,revision:3});
  t.mock.method(tarotApi,'status',async()=>({...status(1,true),passkeyEnabled:true,backendClaim:op}));
  const check=t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(String(url),'/api/passkeys/claim/status');
    assert.equal(JSON.parse(String(init?.body)).operationId,id);
    if(!authenticated) return denied===401 ? new Response('interrupted',{status:401}) : Response.json({
      error:{details:{kind:'passkey-wallet-changed'}},
    },{status:409});
    return Response.json({...claimScope(id),state:'admitted',backendClaim:op});
  });
  const value=noProviderWallet(), view=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  assert.equal(view.result.current.claimedPasskeyWallet,null);
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(view.result.current.reauthenticationWallet,owner);
  assert.equal(view.result.current.claimedPasskeyWallet,null);
  await act(async()=>{assert.equal(view.result.current.resumePasskey('0x'+'88'.repeat(20)),false);});
  assert.equal(check.mock.callCount(),1);
  authenticated=true;
  await act(async()=>{assert.ok(view.result.current.resumePasskey(owner));});
  assert.equal(view.result.current.claimedPasskeyWallet,owner);
  assert.equal(check.mock.callCount(),2);
});

test('a pending mainnet claim resumes its original wallet after another tab signs in with a Sepolia-only passkey', async t => {
  await import('../../../src/passkeys/ResumeClaim.tsx');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  setMediaQueryMatches('(prefers-reduced-motion: reduce)',true);
  const id='77777777-7777-4777-8777-777777777777';
  const key=`mons.shop.tarot.backend:1:${contract}:1:passkey`;
  const saved={requestId:id,recipient:owner,attempted:true,acknowledged:true};
  window.sessionStorage.setItem(key,JSON.stringify(saved));
  let originalSession=true, confirmed=false;
  t.mock.method(tarotApi,'status',async()=>({...status(1,confirmed,false),passkeyEnabled:true}));
  const provision=t.mock.method(walletApi,'provision');
  const submit=t.mock.method(tarotApi,'passkeyClaim');
  const reads:unknown[]=[];
  t.mock.method(globalThis,'fetch',async(url:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(String(url),'/api/passkeys/claim/status');
    reads.push(JSON.parse(String(init?.body)));
    if (!originalSession) return Response.json({error:{code:'failed-precondition',
      message:'Create a wallet on this network to continue.',details:{kind:'passkey-wallet-not-provisioned',chainId:1},
    }},{status:409});
    return Response.json({...claimScope(id),chainId:1,...(confirmed ? {state:'admitted',
      backendClaim:backendOperation({requestId:id,state:'confirmed',finalized:true,revision:1})} : {state:'queued'})});
  });
  const login=t.mock.method(walletApi,'login',async()=>{
    originalSession=true;
    confirmed=true;
    return {credentialId:'original-mainnet-passkey',wallet:{address:owner,chainId:1 as const}};
  });
  const view=render(page(`?code=${code}&tokenId=1`,noProviderWallet()));
  await act(async()=>undefined);
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(reads.length,1);
  originalSession=false;
  await act(async()=>{
    window.dispatchEvent(new window.StorageEvent('storage',{key:'mons.shop.passkey.session-change',newValue:'changed'}));
    window.dispatchEvent(new window.Event('focus'));
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  await act(async()=>t.mock.timers.tick(15_000));
  const resume=view.getByRole('button',{name:'Sign in to resume claim'});
  assert.ok(view.getByText(owner));
  assert.ok(view.getByText(/on Ethereum Mainnet to check your original claim/));
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(key)!),{...saved,needsSignIn:true});
  await act(async()=>t.mock.timers.tick(60_000));
  assert.equal(reads.length,2);
  await act(async()=>fireEvent.click(resume));
  assert.deepEqual(login.mock.calls[0].arguments.slice(1),[undefined,owner,1]);
  assert.equal(view.getByRole('link',{name:'Open wallet'}).getAttribute('href'),'/wallet?network=mainnet#wallet='+owner);
  assert.deepEqual(reads,Array.from({length:3},()=>({tokenId:1,expectedWallet:owner,expectedCollection:contract,chainId:1,operationId:id})));
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(key)!),saved);
  assert.equal(window.sessionStorage.getItem(`mons.shop.tarot.backend:11155111:${contract}:1:passkey`),null);
  assert.equal(submit.mock.callCount(),0);
  assert.equal(provision.mock.callCount(),0);
});

test('a current operation conflict is observed under the authenticated wallet and its ID is never resubmitted',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  const existing='77777777-7777-4777-8777-777777777777';
  const op=backendOperation({requestId:existing,recipient:owner,state:'confirmed',finalized:true,revision:2});
  let claimed=false,reads=0;
  const submitted:string[]=[];
  t.mock.method(tarotApi,'status',async()=>({...status(1,claimed),backendClaim:claimed ? op : null,passkeyEnabled:true}));
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    if(String(url).endsWith('/submit')){
      submitted.push(body.requestId);
      return Response.json({error:{details:{kind:'passkey-claim-operation-exists',operationId:existing,claimAccepted:false,requestNotDispatched:true}}},{status:409});
    }
    assert.equal(body.operationId,existing);
    if(++reads===1) return missingClaim();
    claimed=true;
    return Response.json({...claimScope(existing),state:'admitted',backendClaim:op});
  });
  const value=noProviderWallet(),view=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>{assert.ok(view.result.current.submitPasskey(owner));});
  await act(async()=>t.mock.timers.tick(4_000));
  assert.equal(view.result.current.claimedPasskeyWallet,null);
  await act(async()=>t.mock.timers.tick(5_000));
  assert.equal(view.result.current.claimedPasskeyWallet,owner);
  assert.equal(submitted.length,1);
  assert.notEqual(submitted[0],existing);
});

for(const exhausted of [false,true]) test(`a durable passkey rejection releases recovery (sponsorship exhausted=${exhausted})`,async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  t.mock.method(tarotApi,'status',async()=>({...status(),passkeyEnabled:true}));
  const post=t.mock.method(globalThis,'fetch',async (_url:RequestInfo|URL,init?:RequestInit)=>Response.json({
    ...claimScope(JSON.parse(String(init?.body)).requestId),state:'rejected',error:{code:'failed-precondition',
      message:'The sponsor rejected this request.',...(exhausted ? {sponsorshipExhausted:true} : {})},
  }));
  const value=noProviderWallet(),view=renderHook(()=>useTarotClaim(request,value));
  await act(async()=>undefined);
  await act(async()=>{assert.ok(view.result.current.submitPasskey(owner));});
  assert.equal(view.result.current.backendPending,false);
  assert.equal(view.result.current.passkeyAvailable,!exhausted);
  await act(async()=>t.mock.timers.tick(60_000));
  assert.equal(post.mock.callCount(),1);
});

test('authenticated operation responses must match the exact request ID, wallet, collection and card',async t=>{
  const id='77777777-7777-4777-8777-777777777777';
  const scope={tokenId:1,expectedWallet:owner,expectedCollection:contract,operationId:id};
  const correct={...claimScope(id),state:'admitted',backendClaim:backendOperation({requestId:id,recipient:owner})};
  for(const patch of [{operationId:code},{collection:owner},{wallet:contract},{tokenId:2},{receiptTokenId:1},
    {backendClaim:{...correct.backendClaim,requestId:code}},{backendClaim:{...correct.backendClaim,recipient:contract}}]){
    const read=t.mock.method(globalThis,'fetch',async()=>Response.json({...correct,...patch}));
    await assert.rejects(tarotApi.passkeyClaimStatus(scope),/verify/);
    read.mock.restore();
  }
});

test('the chooser waits for a verified session and rechecks the displayed destination before minting', async t => {
  const {default: Choices} = await import('../../../src/passkeys/ClaimChoices.tsx');
  const initial = Promise.withResolvers<{wallet:{address:string;chainId:11155111};credentialId:string}>();
  const other = '0x'+'45'.repeat(20);
  let current = owner as string;
  const session = (address:string) => ({wallet:{address,chainId:11155111 as const},credentialId:'passkey'});
  const read = t.mock.method(walletApi,'session',async()=>session(current));
  read.mock.mockImplementationOnce(()=>initial.promise);
  const submit=t.mock.fn((_address:string)=>true);
  const view=render(createElement(Choices,{request:{...request,expectedCollection:contract},disabled:false,submit,close:()=>{}}));
  assert.equal(view.queryByRole('button',{name:'Use an existing passkey'}),null);
  assert.equal(view.queryByRole('button',{name:'Create a passkey'}),null);
  await act(async()=>initial.resolve(session(owner)));
  await view.findByText(owner);
  current=other;
  fireEvent.click(view.getByRole('button',{name:'Claim to this wallet'}));
  await view.findByText(other);
  assert.equal(submit.mock.callCount(),0);
  fireEvent.click(view.getByRole('button',{name:'Claim to this wallet'}));
  await waitFor(()=>assert.deepEqual(submit.mock.calls.map(call=>call.arguments[0]),[other]));
});

test('a new passkey verified in the background returns to destination review without another ceremony', async t => {
  const {default: Choices} = await import('../../../src/passkeys/ClaimChoices.tsx');
  const session = {wallet: {address: owner, chainId: 11155111 as const}, credentialId: 'new-passkey'};
  const verification = Promise.withResolvers<typeof session>();
  let signedIn = false;
  let visible = true;
  Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visible ? 'visible' : 'hidden'});
  t.after(() => Reflect.deleteProperty(document, 'visibilityState'));
  t.mock.method(walletApi, 'session', async () => signedIn ? session : null);
  t.mock.method(walletApi, 'prepareRegistration', async () => ({challengeId: code, expiresAt: Date.now() + 300_000,
    response: {id: session.credentialId} as Awaited<ReturnType<typeof walletApi.prepareRegistration>>['response']}));
  t.mock.method(walletApi, 'verifyRegistration', async () => session);
  const login = t.mock.method(walletApi, 'login', () => verification.promise);
  const submit = t.mock.fn((_address: string) => true);
  const view = render(createElement(Choices, {request: {...request, expectedCollection: contract}, disabled: false, submit, close: () => {}}));
  fireEvent.click(await view.findByRole('button', {name: 'Create a passkey'}));
  fireEvent.click(await view.findByRole('button', {name: 'Confirm passkey and claim'}));
  visible = false;
  act(() => document.dispatchEvent(new window.Event('visibilitychange')));
  signedIn = true;
  await act(async () => verification.resolve(session));
  assert.equal(submit.mock.callCount(), 0);
  visible = true;
  act(() => document.dispatchEvent(new window.Event('visibilitychange')));
  await view.findByText(owner);
  fireEvent.click(view.getByRole('button', {name: 'Claim to this wallet'}));
  await waitFor(() => assert.deepEqual(submit.mock.calls.map(call => call.arguments[0]), [owner]));
  assert.equal(login.mock.callCount(), 1);
});

test('NFC wallet choices hide stale identities through logout, a failed read, and a fresh sign-in', async t => {
  const {default: Choices} = await import('../../../src/passkeys/ClaimChoices.tsx');
  const current = {wallet:{address:owner,chainId:11155111 as const},credentialId:'test'};
  const delayed = Promise.withResolvers<typeof current|null>();
  const read=t.mock.method(walletApi,'session', async () => current as typeof current|null);
  t.mock.method(walletApi,'login',async()=>current);
  const submit=t.mock.fn(()=>true);
  const view=render(createElement(Choices,{request:{...request,expectedCollection:contract},disabled:false,submit,close:()=>{}}));
  await view.findByText(owner);
  read.mock.mockImplementationOnce(()=>delayed.promise);
  act(()=>window.dispatchEvent(new window.StorageEvent('storage',{key:'mons.shop.passkey.session-change',newValue:'changed'})));
  assert.equal(view.queryByText(owner),null);
  assert.equal(view.queryByRole('button',{name:'Claim to this wallet'}),null);
  await act(async()=>delayed.reject(new TypeError('Session read interrupted')));
  assert.equal(view.queryByRole('button',{name:'Use an existing passkey'}),null);
  read.mock.mockImplementationOnce(async()=>null);
  fireEvent.click(view.getByRole('button',{name:'Check session again'}));
  fireEvent.click(await view.findByRole('button',{name:'Use an existing passkey'}));
  await view.findByText(owner);
  assert.equal(submit.mock.callCount(),0);
  fireEvent.click(view.getByRole('button',{name:'Claim to this wallet'}));
  await waitFor(()=>assert.equal(submit.mock.callCount(),1));
});

test('mainnet passkey claiming remains unavailable until the API advertises it', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)',true);
  t.mock.method(tarotApi,'status',async()=>status(1,false,false));
  const submit=t.mock.method(tarotApi,'passkeyClaim');
  const view=render(page(`?code=${code}&tokenId=1`));
  await view.findByRole('button',{name:/^Claim$/});
  assert.equal(view.queryByRole('button',{name:'Claim with a passkey'}),null);
  view.unmount();
  const value=noProviderWallet();
  const hook=renderHook(()=>useTarotClaim(mainnetRequest,value));
  await act(async()=>undefined);
  assert.equal(hook.result.current.submitPasskey(owner),false);
  assert.equal(submit.mock.callCount(),0);
});

test('an enabled mainnet NFC claim pins the account and operation to mainnet and opens that wallet', async t => {
  supportTarotPasskeys();
  setMediaQueryMatches('(prefers-reduced-motion: reduce)',true);
  const session={credentialId:'mainnet-passkey',wallet:{address:owner,chainId:1 as const}};
  let accepted: TarotBackendClaim|undefined;
  const sessionRead=t.mock.method(walletApi,'session',async()=>session);
  t.mock.method(tarotApi,'status',async()=>({...status(1,!!accepted,false),passkeyEnabled:true,backendClaim:accepted}));
  const submit=t.mock.method(tarotApi,'passkeyClaim',async(input:Parameters<typeof tarotApi.passkeyClaim>[0])=>{
    assert.equal(input.testnet,false);assert.equal(input.chainId,1);assert.equal(input.expectedWallet,owner);
    accepted={requestId:input.requestId,recipient:owner,state:'confirmed',transactionHash,finalized:true,revision:1};
    return {...claimScope(input.requestId),chainId:1 as const,state:'admitted' as const,backendClaim:accepted};
  });
  const view=render(page(`?code=${code}&tokenId=1`,wallet(true)));
  fireEvent.click(await view.findByRole('button',{name:'Claim with a passkey'}));
  const claim=await view.findByRole('button',{name:'Claim to this wallet'});
  assert.ok(view.getByText(/Your signed-in wallet on Ethereum Mainnet/));
  assert.equal(sessionRead.mock.calls[0].arguments[1],1);
  fireEvent.click(claim);
  assert.equal((await view.findByRole('link',{name:'Open wallet'})).getAttribute('href'),'/wallet?network=mainnet#wallet='+owner);
  assert.equal(submit.mock.callCount(),1);
  assert.ok(window.sessionStorage.getItem(`mons.shop.tarot.backend:1:${contract}:1:passkey`));
  assert.equal(window.sessionStorage.getItem(`mons.shop.tarot.backend:11155111:${contract}:1:passkey`),null);
});

test('mainnet claim status refuses legacy or foreign-chain replies and sends an explicit chain on retry', async t => {
  const scope={operationId:code,tokenId:1,expectedWallet:owner,expectedCollection:contract,chainId:1 as const};
  let chainId: number|undefined=undefined;
  const calls:Array<{path:string;body:Record<string,unknown>}>=[];
  t.mock.method(globalThis,'fetch',async(url:RequestInfo|URL,init?:RequestInit)=>{
    calls.push({path:String(url),body:JSON.parse(String(init?.body))});
    return Response.json({...claimScope(code),state:'queued',...(chainId===undefined?{}:{chainId})});
  });
  await assert.rejects(tarotApi.passkeyClaimStatus(scope),/verify/);
  chainId=11155111;
  await assert.rejects(tarotApi.passkeyClaimStatus(scope),/verify/);
  chainId=1;
  assert.equal((await tarotApi.passkeyClaimStatus(scope))?.state,'queued');
  assert.deepEqual(calls.at(-1),{path:'/api/passkeys/claim/status',body:scope});
  assert.equal((await tarotApi.passkeyClaim({...mainnetRequest,requestId:code,expectedWallet:owner,expectedCollection:contract})).state,'queued');
  assert.equal(calls.at(-1)?.body.chainId,1);
  assert.equal(calls.at(-1)?.body.testnet,false);
  const count=calls.length;
  await assert.rejects(tarotApi.passkeyClaim({...mainnetRequest,requestId:code,expectedWallet:owner,expectedCollection:contract,chainId:11155111}),/verify/);
  assert.equal(calls.length,count);
});

test('an existing passkey adds its mainnet wallet before the NFC destination can be confirmed', async t => {
  const {default:Choices}=await import('../../../src/passkeys/ClaimChoices.tsx');
  const missing={wallet:null,credentialId:'existing-passkey',chainId:1 as const,needsProvisioning:true as const};
  const target={wallet:{address:owner,chainId:1 as const},credentialId:missing.credentialId};
  let provisioned=false;
  t.mock.method(walletApi,'session',async()=>provisioned?target:missing);
  const provision=t.mock.method(walletApi,'provision',async()=>{provisioned=true;return target;});
  const registration=t.mock.method(walletApi,'prepareRegistration');
  const submit=t.mock.fn(()=>true);
  const view=render(createElement(Choices,{request:{...mainnetRequest,expectedCollection:contract},disabled:false,submit,close:()=>{}}));
  const create=await view.findByRole('button',{name:'Create wallet on Ethereum Mainnet'});
  assert.equal(submit.mock.callCount(),0);
  assert.equal(provision.mock.callCount(),0);
  assert.equal(view.queryByRole('button',{name:'Claim to this wallet'}),null);
  fireEvent.click(create);
  const claim=await view.findByRole('button',{name:'Claim to this wallet'});
  assert.deepEqual(provision.mock.calls[0].arguments[0],missing);
  assert.equal(submit.mock.callCount(),0);
  assert.equal(registration.mock.callCount(),0);
  assert.ok(view.getByText(owner));
  fireEvent.click(claim);
  await waitFor(()=>assert.equal(submit.mock.callCount(),1));
  assert.deepEqual(submit.mock.calls[0].arguments,[owner]);
});
