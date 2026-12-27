import assert from 'node:assert/strict';
import test, { after, afterEach, mock, type TestContext } from 'node:test';
import { createElement, useEffect } from 'react';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { dmxSalePaths, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxStripeNetwork } from '../../../shared/ethereum/dmxStripe.ts';
import { ETHEREUM_EVENT_TOPICS, encodeAbi, encodeCall, type EthereumLog } from '../../../shared/ethereum/abi.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import type { EthereumProviderListener } from '../../../src/wallet/injectedEthereumProviders.ts';
import { dmxBuy, dmxPurchaseGas, dmxPurchaseReceipt, dmxPurchases, dmxReceiptGroups, fetchDmxInventory, persistDmxReceipt,
  readDmxOwned, reconcileDmxOwnership, saveDmxPurchase, verifyDmxPurchaseReceipt, type DmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import { resolveAppRoute } from '../../../src/routes.ts';
import { publicMintPreview } from '../../../src/shop/purchase/media.ts';
import { TOAST_VISIBLE_MS } from '../../../src/shop/ui/feedback.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { createBrowserLockManager, installBrowserLocks } from '../../helpers/browserLocks.ts';

const { dom } = setupFrontendDom();
Object.defineProperty(navigator, 'locks', { configurable: true, value: createBrowserLockManager() });
Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { default: DmxSalePage, watchToastTimer } = await import('../../helpers/dmxSalePage.tsx');
const { useShopFeedback } = await import('../../../src/shop/ui/useShopFeedback.ts');
const sepoliaPaths = dmxSalePaths(11155111);
const collection = '0x' + '1'.repeat(40);
const controller = '0x' + '2'.repeat(40);
const buyer = '0x' + '3'.repeat(40);
const hash = '0x' + '4'.repeat(64);
const blockHash = '0x' + '5'.repeat(64);
const config: DmxSaleConfig = { chainId: 11155111, controllerAddress: controller, collectionAddress: collection,
  remaining: 499, saleOpen: true, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15 };
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const cardIds = [63, 27];
const readDmxIntent = (scope: string) => JSON.parse(window.localStorage.getItem('ethereum111k:' + scope + ':purchase:wallet-intent') ?? 'null');
const purchase = { hash, quantity: 2, submittedAt: 1000, cardIds: [], settled: false };
const topic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const wordAddress = (address: string) => encodeAbi(['address'], [address]);
const transfer = (id: number, to: string) => ({ address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer,
  wordAddress(controller), wordAddress(to), encodeAbi(['uint256'], [id])], data: '0x' });
const sale = { address: controller, topics: [topic, wordAddress(buyer)], data: encodeAbi(['uint256[]'], [cardIds]) };
const receipt = { transactionHash: hash, blockHash, blockNumber: '0x20', status: '0x1',
  logs: [...cardIds.map(id => transfer(id, buyer)), sale] };
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
afterEach(() => { cleanup(); window.localStorage.clear(); mock.restoreAll(); });
after(() => dom.window.close());

test('DMX routes select their Stripe network independently of the background Solana wallet', () => {
  for (const [dropId, chainId] of [['divination_machina_x', 1], ['divination_machina_x_testnet', 11155111]] as const) {
    const path = '/' + dropId;
    assert.equal(dmxStripeNetwork(chainId).dropId, dropId);
    const route = resolveAppRoute({ pathname: path + '/', search: '?stripe_checkout=cancel&checkout_id=other' });
    assert.equal(route.kind, 'ethereum-drop');
    assert.equal(route.ethereum.page, 'dmx');
    assert.equal(route.ethereum.dropId, dropId);
    assert.equal(route.ethereum.chainId, chainId);
    assert.equal(route.walletCluster, 'mainnet-beta');
    assert.equal(route.testnet, chainId !== 1);
    assert.equal(route.ethereumCheckoutReturnId, undefined);
    assert.equal(route.drop, null);
    assert.equal(route.upcoming, null);
    assert.equal(route.cover?.previewImageUrl, 'https://cdn.lil.org/nft/dmx/vending.webp');
    assert.deepEqual(publicMintPreview(route), chainId === 1 ? { kind: 'dmx', image: '/dmx/vending.webp' } : null);
    assert.equal(resolveAppRoute({ pathname: path + '/unknown' }).kind, 'home');
    assert.equal(resolveAppRoute({ pathname: path.toUpperCase() }).kind, 'home');
  }
  assert.equal(resolveAppRoute({ pathname: '/nfc' }).kind, 'nfc');
});

test('quantity-only calldata uses the exact price', () => {
  const tx = dmxBuy(config, 15);
  assert.equal(tx.data, encodeCall('buy(uint256)', ['uint256'], [15]));
  assert.equal(BigInt(tx.value), BigInt(config.priceWei) * 15n);
  assert.equal(tx.to, controller);
  assert.equal(dmxPurchaseGas(16_000_000n), 16_777_216n);
  assert.throws(() => dmxPurchaseGas(16_777_217n), /gas limit/);
  assert.throws(() => dmxBuy({ ...config, remaining: 1 }, 2));
  assert.throws(() => dmxBuy(config, 16));
  assert.throws(() => dmxBuy({ ...config, saleOpen: false }, 1));
});

test('only the sale contract event and all corresponding card transfers verify an exact fill', async () => {
  let current: Record<string, unknown> | null = receipt;
  let canonicalHash = blockHash;
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return current;
    if (method === 'eth_getTransactionByHash') return null;
    return Array.isArray(params) && params[0] === 'finalized' ? { number: '0x22' } : { hash: canonicalHash };
  } };
  const read = () => dmxPurchaseReceipt(provider, config, buyer, purchase);
  assert.deepEqual((await read())?.cardIds, cardIds);
  for (const logs of [receipt.logs.slice(0, -1), [transfer(63, buyer), sale], [transfer(63, controller), sale],
    [...receipt.logs.slice(0, -1), { ...sale, address: collection }],
    [...receipt.logs.slice(0, -1), { ...sale, topics: [topic, wordAddress(collection)] }],
    [transfer(63, buyer), { ...sale, data: encodeAbi(['uint256[]'], [[63]]) }]]) {
    current = { ...receipt, logs };
    await assert.rejects(read, /verify the purchased cards/);
  }
  current = receipt;
  canonicalHash = hash;
  assert.equal((await read())?.settled, false);
  current = null;
  assert.equal((await read())?.settled, false);
});

function inventoryPage(ids: number[], observedBlock: number, nextCursor: string | null = null, observedBlockHash?: string) {
  return Response.json({items: ids.map(tokenId => ({tokenId})), observedBlock, nextCursor, observedBlockHash});
}

function inventoryRequests(respond: (params: URLSearchParams, index: number) => Response) {
  const requests: URLSearchParams[] = [];
  mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    assert.equal(url.pathname, sepoliaPaths.inventory);
    assert.equal(url.searchParams.get('wallet'), buyer);
    requests.push(url.searchParams);
    return respond(url.searchParams, requests.length - 1);
  });
  return requests;
}

test('inventory pins every continuation and skips discovery on expected-only batches', async () => {
  const expected = Array.from({length: 46}, (_, index) => 101 + index);
  const requests = inventoryRequests((params, i) => {
    const checked = params.get('expectedIds')!.split(',').map(Number);
    return inventoryPage(i < 2 ? [...checked, 8 - i] : checked, 105, i === 0 ? 'next' : null, blockHash);
  });
  const result = await fetchDmxInventory(buyer, expected, new AbortController().signal);
  assert.deepEqual(new Set(result.ids), new Set([7, 8, ...expected]));
  assert.equal(result.observedBlock, 105);
  assert.deepEqual(requests.map(p => p.get('cursor')), [null, 'next', null, null]);
  assert.deepEqual(requests.map(p => p.get('expectedOnly')), [null, null, 'true', 'true']);
  assert.deepEqual(requests.map(p => p.get('blockNumber')), [null, '105', '105', '105']);
  assert.deepEqual(requests.map(p => p.get('blockHash')), [null, blockHash, blockHash, blockHash]);
  assert.deepEqual(requests.map(p => p.get('expectedIds')), [0, 15, 30, 45].map(i => expected.slice(i, i + 15).join(',')));
});

test('legacy inventory restarts at page one when heights differ, restoring expected IDs and discarding abandoned cards', async () => {
  const expected = Array.from({length: 17}, (_, i) => 101 + i);
  const requests = inventoryRequests((params, i) => {
    if (i === 0) return inventoryPage([777], 101, 'next');
    if (i === 1) return inventoryPage([776], 102);
    const checked = params.get('expectedIds')!.split(',').map(Number);
    return inventoryPage(checked, 104, i === 2 ? 'next' : null);
  });
  const result = await fetchDmxInventory(buyer, expected, new AbortController().signal);
  assert.deepEqual(result.ids, expected);
  assert.equal(result.observedBlock, 104);
  assert.deepEqual(requests.map(p => p.get('cursor')), [null, 'next', null, 'next']);
  assert.deepEqual(requests.map(p => p.get('expectedIds')), [0, 15, 0, 15].map(i => expected.slice(i, i + 15).join(',')));
  assert.ok(requests.every(p => !p.has('blockNumber') && !p.has('blockHash') && !p.has('expectedOnly')));
});

test('legacy inventory rejects a second mixed-height scan without restarting again', async () => {
  const requests = inventoryRequests((_params, i) => {
    assert.ok(i < 4, 'Only one snapshot restart is permitted');
    return inventoryPage([70 + i], 100 + i, i % 2 === 0 ? 'next' : null);
  });
  await assert.rejects(fetchDmxInventory(buyer, [], new AbortController().signal));
  assert.equal(requests.length, 4);
});

for (const reason of ['snapshot replaced', 'older API on continuation', 'same-height hash mismatch'] as const) {
  test(`inventory abandons the pinned pages and renegotiates after ${reason}`, async () => {
    const nextHash = '0x' + '7'.repeat(64);
    const requests = inventoryRequests((_params, i) => {
      if (i === 0) return inventoryPage([777], 105, 'old', blockHash);
      if (i === 1) {
        if (reason === 'same-height hash mismatch') return inventoryPage([776], 105, null, nextHash);
        const legacy = reason === 'older API on continuation';
        return Response.json({ok: false, error: {code: legacy ? 'invalid-argument' : 'aborted', message: 'Snapshot unavailable'}},
          {status: legacy ? 400 : 409});
      }
      assert.ok(i < 4);
      return inventoryPage([i === 2 ? 7 : 8], 107, i === 2 ? 'new' : null, reason === 'older API on continuation' ? undefined : nextHash);
    });
    const result = await fetchDmxInventory(buyer, [], new AbortController().signal);
    assert.deepEqual(result.ids, [7, 8]);
    assert.equal(result.observedBlock, 107);
    assert.deepEqual(requests.map(p => p.get('cursor')), [null, 'old', null, 'new']);
    assert.deepEqual(requests.map(p => p.get('blockNumber')), [null, '105', null, reason === 'older API on continuation' ? null : '107']);
    assert.deepEqual(requests.map(p => p.get('blockHash')), [null, blockHash, null, reason === 'older API on continuation' ? null : nextHash]);
  });
}

test('inventory validates returned card IDs', async () => {
  inventoryRequests(() => inventoryPage([1000000], 25));
  await assert.rejects(fetchDmxInventory(buyer, [], new AbortController().signal), /Invalid DMX card inventory/);
});

test('checkout recovers after reload, adds confirmed cards first, and removes a transferred card', async () => {
  let mined = false;
  let ownedIds: number[] = [];
  let available = true;
  let observedBlock = 31;
  let sent: Record<string, string> | undefined;
  const wallet: EthereumWallet = { address: buyer, ready: true, status: 'connected', providerAvailability: 'available',
    wallets: [], error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {},
    selectWallet() {}, cancel() {}, disconnect() {}, provider: { request: async ({ method, params }) => {
      if (method === 'eth_accounts') return [buyer];
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_blockNumber') return '0x1d';
      if (method === 'eth_getTransactionCount') return '0x0';
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_estimateGas') return '0x30d40';
      if (method === 'eth_sendTransaction' && Array.isArray(params)) { sent = params[0] as Record<string, string>; return hash; }
      if (method === 'eth_getTransactionReceipt') return mined ? receipt : null;
      if (method === 'eth_getBlockByNumber') return { hash: blockHash, number: Array.isArray(params) && params[0] === 'finalized' ? '0x21' : Array.isArray(params) && params[0] === '0x20' ? '0x20' : '0x1d' };
      throw new Error(method);
    } } };
  mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === sepoliaPaths.config) return Response.json(config);
    assert.equal(url.pathname, sepoliaPaths.inventory);
    if (!available) return Response.json({}, { status: 503 });
    const ids = url.searchParams.get('wallet') === buyer ? ownedIds : [];
    return Response.json({ items: ids.map(tokenId => ({ tokenId })), nextCursor: null, observedBlock });
  });
  const inventory = { inventoryItems: [{ id: 'other', kind: 'dude' as const, name: 'Existing item', dropId: 'dude', image: '/old.png' }],
    selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null,
    revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  const notices: string[] = [];
  const page = (queryClient: InstanceType<typeof QueryClient>, value: EthereumWallet) => createElement(QueryClientProvider, { client: queryClient },
    createElement(DmxSalePage, { header: null, wallet: value, inventory, blocked: false, suspended: false, showToast: message => notices.push(message) }));
  const mount = (queryClient: InstanceType<typeof QueryClient>) => render(page(queryClient, wallet));
  const first = client();
  let view = mount(first);
  fireEvent.change(await view.findByRole('slider'), { target: { value: '2' } });
  const machineDialog = { name: 'Divination Machina X vending machine' };
  assert.equal(view.queryByRole('dialog', machineDialog), null);
  assert.ok(view.container.querySelector('img[src="/dmx/vending.webp"]'));
  fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => assert.equal(dmxPurchases(scope).length, 1));
  await view.findByRole('dialog', machineDialog);
  assert.equal(notices.includes('Mint submitted.'), false);
  assert.equal(sent?.data, encodeCall('buy(uint256)', ['uint256'], [2]));
  assert.equal(BigInt(sent!.gas), dmxPurchaseGas(200_000n));
  assert.ok(BigInt(sent!.gas) > 200_000n);
  assert.equal(view.queryByLabelText('Card #63'), null);
  view.unmount(); first.clear();
  mined = true;
  const second = client();
  view = mount(second);
  await waitFor(() => assert.deepEqual(dmxPurchases(scope)[0]?.cardIds, cardIds));
  assert.equal(view.queryByRole('dialog', machineDialog), null);
  const inventoryMedia = () => Array.from(view.container.querySelectorAll('.inventory__media [aria-label],.inventory__media img'))
    .map(el => el.getAttribute('aria-label') || el.getAttribute('alt')).filter(Boolean);
  await waitFor(() => assert.deepEqual(inventoryMedia(), ['Card #63', 'Card #27', 'Existing item']));
  const card = view.getByRole('img', {name: 'Card #63'});
  assert.equal(card.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/cards/63.webp');
  assert.ok(card.classList.contains('dmx-card--listed'));
  const { act } = await import('@testing-library/react');
  available = false;
  await act(async () => { await second.invalidateQueries({ queryKey: ['dmx-sale', 'inventory', scope] }); });
  assert.deepEqual(inventoryMedia(), ['Card #63', 'Card #27', 'Existing item']);
  available = true;
  observedBlock = 34;
  ownedIds = [27];
  await act(async () => { await second.invalidateQueries({ queryKey: ['dmx-sale', 'inventory', scope] }); });
  await waitFor(() => assert.deepEqual(inventoryMedia(), ['Card #27', 'Existing item']));
  view.rerender(page(second, { ...wallet, address: controller }));
  await waitFor(() => assert.deepEqual(inventoryMedia(), ['Existing item']));
  view.unmount(); second.clear();
});


test('lagging snapshots respect receipts and newer ownership observations', () => {
  const confirmed = { ...purchase, cardIds, blockNumber: 32, blockHash, settled: true };
  assert.deepEqual(reconcileDmxOwnership({ ids: [7], observedBlock: 31 }, [confirmed]),
    { ids: [63, 27, 7], observedBlock: 31 });
  const newer = reconcileDmxOwnership({ ids: [7, 27], observedBlock: 34 }, [confirmed]);
  assert.deepEqual(newer, { ids: [27, 7], observedBlock: 34 });
  assert.deepEqual(reconcileDmxOwnership({ ids: [], observedBlock: 31 }, [confirmed], newer), newer);
});

test('a finalized sender nonce resolves a sped-up purchase or cancellation and unseen hashes remain unproven', async () => {
  const replacementHash = '0x' + '9'.repeat(64);
  let originalVisible = true;
  let nonceConsumed = false;
  let cancelled = false;
  let wrapped = false;
  let sentRequests = 0;
  const tx = (txHash: string) => ({ hash: txHash, from: buyer, to: wrapped ? buyer : controller, nonce: '0x3', chainId: '0xaa36a7',
    input: wrapped ? '0x12345678' : encodeCall('buy(uint256)', ['uint256'], [purchase.quantity]), value: wrapped ? '0x0' : dmxBuy(config, purchase.quantity).value });
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    const arg = Array.isArray(params) ? params[0] : null;
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return arg === replacementHash
      ? { ...receipt, logs: cancelled ? [] : receipt.logs, transactionHash: replacementHash } : null;
    if (method === 'eth_getTransactionByHash') return arg === replacementHash || originalVisible ? tx(String(arg)) : null;
    if (method === 'eth_getBlockByNumber' && Array.isArray(params) && params[1] === true) {
      return { number: '0x20', hash: blockHash, transactions: [{ ...tx(replacementHash), ...(cancelled ? { input: '0x', value: '0x0' } : {}) }] };
    }
    if (method === 'eth_getBlockByNumber') return arg === 'finalized' ? { number: '0x4000' } : { hash: blockHash };
    if (method === 'eth_getTransactionCount') return nonceConsumed && Array.isArray(params) && BigInt(String(params[1])) >= 32n ? '0x4' : '0x3';
    if (method === 'eth_sendTransaction') sentRequests++;
    throw new Error(method);
  } };
  const pending = await dmxPurchaseReceipt(provider, config, buyer, purchase);
  assert.equal(pending?.nonce, '0x3');
  assert.equal(pending?.settled, false);
  const tracked = { ...purchase, ...pending };
  originalVisible = false;
  nonceConsumed = true;
  const replacement = await dmxPurchaseReceipt(provider, config, buyer, tracked);
  assert.equal(replacement?.replacementHash, replacementHash);
  assert.deepEqual(replacement?.cardIds, cardIds);
  assert.equal(replacement?.settled, true);
  wrapped = true;
  const wrappedSpeedup = await dmxPurchaseReceipt(provider, config, buyer, tracked);
  assert.deepEqual(wrappedSpeedup?.cardIds, cardIds);
  assert.equal(wrappedSpeedup?.replacementHash, replacementHash);
  originalVisible = true;
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, purchase))?.nonce, '0x3');
  originalVisible = false;
  cancelled = true;
  const cancellation = await dmxPurchaseReceipt(provider, config, buyer, tracked);
  assert.deepEqual(cancellation?.cardIds, []);
  assert.equal(cancellation?.settled, true);
  const orphan = await dmxPurchaseReceipt(provider, config, buyer, purchase);
  assert.equal(orphan?.settled, false);
  assert.equal(sentRequests, 0);
});

for (const [reason, stock] of Object.entries({ paused: { saleOpen: false, remaining: 499 }, soldOut: { saleOpen: true, remaining: 0 } })) {
  test(reason + ' sale allows an inventory-only connection and rechecks older purchases missing from the indexer', async () => {
    saveDmxPurchase(scope, hash, { ...purchase, settled: true, cardIds: [63], blockNumber: 32, blockHash });
    const expected: string[] = [];
    let holderStillOwnsCard = true;
    mock.method(globalThis, 'fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === sepoliaPaths.config) return Response.json({ ...config, ...stock });
      assert.equal(url.pathname, sepoliaPaths.inventory);
      const checked = url.searchParams.get('expectedIds') || '';
      expected.push(checked);
      return Response.json({ items: checked === '63' && holderStillOwnsCard ? [{ tokenId: 63 }] : [], nextCursor: null, observedBlock: 100 });
    });
    const connections = mock.fn();
    const rpc = mock.fn(async () => { throw new Error('Unexpected wallet transaction or RPC'); });
    const wallet: EthereumWallet = { address: null, provider: null, ready: true, status: 'disconnected', providerAvailability: 'available',
      wallets: [], error: null, connect: connections, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
    const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
      canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
    const queryClient = client();
    const page = (connected: boolean) => createElement(QueryClientProvider, { client: queryClient },
      createElement(DmxSalePage, { header: null, inventory, blocked: false, suspended: false, showToast() {},
        wallet: connected ? { ...wallet, address: buyer, status: 'connected', provider: { request: rpc } } : wallet }));
    const view = render(page(false));
    fireEvent.click(await view.findByRole('button', { name: /Connect wallet/i }));
    assert.equal(connections.mock.callCount(), 1);
    view.rerender(page(true));
    await view.findByRole('img', { name: 'Card #63' });
    const refresh = () => queryClient.refetchQueries({ queryKey: ['dmx-sale', 'inventory', scope], exact: true });
    await refresh();
    assert.deepEqual(expected, ['63', '63']);
    holderStillOwnsCard = false;
    await refresh();
    await waitFor(() => assert.ok(!view.queryByRole('img', { name: 'Card #63' })));
    await refresh();
    assert.equal(expected.at(-1), '');
    assert.equal(rpc.mock.callCount(), 0);
    view.unmount();
    queryClient.clear();
  });
}

test('lost wallet replies preserve a scoped intent and require explicit recovery without another payment', async () => {
  let dispatched = 0;
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getTransactionCount') return '0x2';
    if (method === 'eth_estimateGas') return '0x10000';
    if (method === 'eth_sendTransaction') {
      assert.equal(readDmxIntent(scope)?.quantity, 2);
      assert.ok(window.localStorage.getItem('ethereum111k:' + scope + ':purchase:wallet-intent'));
      dispatched++;
      throw new Error('Disconnected after submitting');
    }
    if (method === 'eth_getBlockByNumber') return { number: Array.isArray(params) && params[0] === 'finalized' ? '0x2d' : Array.isArray(params) && params[0] === '0x20' ? '0x20' : '0x10', hash: blockHash };
    if (method === 'eth_getLogs') assert.fail('Identical external purchases must never resolve a hashless intent automatically.');
    if (method === 'eth_getTransactionByHash') return { hash, from: buyer, to: controller, nonce: '0x2', chainId: '0xaa36a7',
      input: encodeCall('buy(uint256)', ['uint256'], [2]), value: dmxBuy(config, 2).value };
    if (method === 'eth_getTransactionReceipt') return receipt;
    throw new Error(method);
  } };
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  const buy = () => submitDmxPurchase({...options, quantity: 2});
  await assert.rejects(buy(), /Check your wallet activity/);
  const savedId = readDmxIntent(scope)?.id;
  assert.ok(savedId);
  await assert.rejects(buy(), /Check your wallet activity/);
  assert.equal(readDmxIntent(scope)?.id, savedId);
  assert.equal(await recoverDmxPurchase({...options, intent: dmxRecoveryRequest(scope, buyer).intent,
    action: {kind: 'payment', hash}}), 'tracking');
  assert.equal(dispatched, 1);
  assert.equal(readDmxIntent(scope), null);
  assert.equal(dmxPurchases(scope)[0]?.hash, hash);
  assert.equal(dmxPurchases(scope)[0]?.requestId, savedId);
});

test('manual recovery requires exact canonical delivery for a wallet executor and rejects occupied hashes and sender nonces', async () => {
  const previousHash = '0x' + '6'.repeat(64);
  const oldRequest = { ...purchase, hash: previousHash, requestId: 'previous', settled: true };
  let nonce = '0x3', canonical = blockHash, mined: typeof receipt | null = null;
  let sends = 0;
  let earlierNonce: string | null = null;
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x10';
      case 'eth_getTransactionCount': return '0x2';
      case 'eth_estimateGas': return '0x10000';
      case 'eth_sendTransaction': sends++; throw new Error('Lost wallet reply');
      case 'eth_getTransactionByHash': {
        if (Array.isArray(params) && params[0] === previousHash) return earlierNonce === null ? null : {
          hash: previousHash, from: buyer, to: buyer, nonce: earlierNonce, input: '0x12345678', value: '0x0', chainId: '0xaa36a7' };
        return { hash, from: buyer, to: buyer, nonce, input: '0x12345678', value: '0x0', chainId: '0xaa36a7' };
      }
      case 'eth_getTransactionReceipt': return Array.isArray(params) && params[0] === previousHash ? null : mined;
      case 'eth_getBlockByNumber': {
        const tag = Array.isArray(params) ? params[0] : null;
        return tag === 'finalized' ? { number: '0x22' } : { number: tag === '0x20' ? '0x20' : '0x10', hash: tag === '0x20' ? canonical : blockHash };
      }
      default: throw new Error(method);
    }
  } };
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  const recover = () => recoverDmxPurchase({...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'payment', hash}});
  await assert.rejects(submitDmxPurchase({...options, quantity: 2}), /Check your wallet activity/);
  const savedIntent = readDmxIntent(scope);
  await assert.rejects(recover(), /does not match/);
  mined = { ...receipt, status: '0x0', logs: [] };
  await assert.rejects(recover(), /does not match/);
  mined = { ...receipt, logs: receipt.logs.slice(1) };
  await assert.rejects(recover(), /does not match/);
  mined = receipt;
  canonical = previousHash;
  await assert.rejects(recover(), /does not match/);
  canonical = blockHash;
  saveDmxPurchase(scope, previousHash, { ...oldRequest, replacementHash: hash });
  await assert.rejects(recover(), /already belongs/);
  saveDmxPurchase(scope, previousHash, { ...oldRequest, nonce });
  await assert.rejects(recover(), /already belongs/);
  assert.deepEqual(readDmxIntent(scope), savedIntent);
  saveDmxPurchase(scope, previousHash, { ...oldRequest, settled: false });
  await assert.rejects(recover(), /earlier purchase.*unresolved/i);
  assert.deepEqual(readDmxIntent(scope), savedIntent);
  assert.equal(dmxPurchases(scope).length, 1);
  earlierNonce = nonce;
  await assert.rejects(recover(), /already belongs/);
  assert.deepEqual(readDmxIntent(scope), savedIntent);
  nonce = '0x4';
  assert.equal(await recover(), 'tracking');
  assert.equal(readDmxIntent(scope), null);
  assert.equal(sends, 1);
  const recovered = dmxPurchases(scope).find(row => row.requestId === savedIntent.id);
  assert.ok(recovered);
  assert.equal(recovered.nonce, nonce);
  assert.deepEqual((await dmxPurchaseReceipt(provider, config, buyer, recovered))?.cardIds, cardIds);
});

test('a failed final dispatch check leaves a replacement intent untouched', async () => {
  const peer = { id: 'peer', quantity: 1, submittedAt: 1000, firstBlock: 15, nonceFloor: '0x0' };
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blockHash };
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_estimateGas') return '0x10000';
    assert.fail(method);
  } };
  await assert.rejects(submitDmxPurchase({ scope, config, quantity: 2, wallet: () => ({ address: buyer, provider }),
    check() {
      if (!readDmxIntent(scope)) return;
      assert.equal(readDmxIntent(scope).quantity, 2);
      window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(peer));
      throw new Error('Sale changed before dispatch');
    },
  }), /Sale changed before dispatch/);
  assert.deepEqual(readDmxIntent(scope), peer);
  assert.deepEqual(dmxPurchases(scope), []);
});

test('definite rejection clears the guard, ambiguous retry requires a separate decision and fresh mint', async () => {
  let dispatched = 0;
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blockHash };
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_estimateGas') return '0x10000';
    if (method === 'eth_sendTransaction') {
      dispatched++;
      if (dispatched === 1) throw Object.assign(new Error('Rejected'), { code: 4001 });
      if (dispatched === 2) return {};
      return hash;
    }
    throw new Error(method);
  } };
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  const buy = () => submitDmxPurchase({...options, quantity: 2});
  await assert.rejects(buy(), /Rejected/);
  assert.equal(readDmxIntent(scope), null);
  await assert.rejects(buy(), /Check your wallet activity/);
  const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'unsent'} as const};
  const confirmation = await recoverDmxPurchase(request);
  assert.deepEqual(confirmation, {kind: 'unsent'});
  assert.equal(readDmxIntent(scope).id, request.intent.id);
  assert.equal(await recoverDmxPurchase({...request, confirmation}), 'cleared');
  assert.equal(dispatched, 2);
  assert.equal(readDmxIntent(scope), null);
  assert.equal(await buy(), true);
  assert.equal(dispatched, 3);
  assert.equal(dmxPurchases(scope).length, 1);
});

test('a transient historical read or missing replacement receipt cannot settle the original', async () => {
  const replacement = '0x' + '9'.repeat(64);
  const base = { ...purchase, nonce: '0x3', submissionBlock: 16 };
  let historicalError = true;
  let missing = true;
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    const arg = Array.isArray(params) ? params[0] : null;
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return arg === replacement && !missing ? { ...receipt, transactionHash: replacement } : null;
    if (method === 'eth_getBlockByNumber' && Array.isArray(params) && params[1] === true) {
      if (historicalError) throw new Error('Transient historical block read');
      assert.equal(arg, '0x20');
      return { number: arg, hash: blockHash, transactions: [{ hash: replacement, from: buyer, to: controller, nonce: '0x3',
        input: dmxBuy(config, 2).data, value: dmxBuy(config, 2).value }] };
    }
    if (method === 'eth_getBlockByNumber') return arg === 'finalized' ? { number: '0x5000' } : { hash: blockHash };
    if (method === 'eth_getTransactionCount') return Array.isArray(params) && BigInt(String(params[1])) >= 32n ? '0x4' : '0x3';
    throw new Error(method);
  } };
  await assert.rejects(dmxPurchaseReceipt(provider, config, buyer, base), /Transient historical block/);
  historicalError = false;
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, base))?.settled, false);
  missing = false;
  const recovered = await dmxPurchaseReceipt(provider, config, buyer, base);
  assert.equal(recovered?.replacementHash, replacement);
  assert.equal(recovered?.settled, true);
  assert.deepEqual(recovered?.cardIds, cardIds);
});

test('the first canonical revert is reported before finality and a reorg can restore the cards', async () => {
  saveDmxPurchase(scope, hash, { ...purchase, submittedAt: Date.now() });
  let state: 'reverted' | 'orphaned' | 'mined' = 'reverted';
  const nextBlock = '0x' + '8'.repeat(64);
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return state === 'reverted' ? { ...receipt, logs: [], status: '0x0' } :
      state === 'orphaned' ? null : { ...receipt, blockHash: nextBlock };
    if (method === 'eth_getBlockByNumber') return Array.isArray(params) && params[0] === 'finalized' ?
      { number: state === 'mined' ? '0x20' : '0x12' } : { number: '0x20', hash: state === 'reverted' ? blockHash : nextBlock };
    throw new Error(method);
  } };
  mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname === sepoliaPaths.config ?
    Response.json(config) : Response.json({ items: [], nextCursor: null, observedBlock: 24 }));
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  const notices: string[] = [];
  const queryClient = client();
  const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(DmxSalePage, {
    header: null, wallet, inventory, suspended: false, blocked: false, showToast: message => notices.push(message),
    purchaseNotices: { byScope: new Map(), setVendingOpen() {}, showCheckoutError: assert.fail, showPurchaseError: assert.fail,
      show: (message, onDisplayed) => { notices.push(message); onDisplayed(); } },
  })));
  const { act } = await import('@testing-library/react');
  const refresh = () => act(async () => { await queryClient.refetchQueries({ queryKey: ['dmx-sale', 'receipts', scope] }); });
  try {
    await waitFor(() => assert.deepEqual(notices, ['The purchase did not deliver any cards.']));
    assert.equal(dmxPurchases(scope)[0].settled, false);
    await refresh();
    assert.equal(notices.length, 1);
    state = 'orphaned';
    await refresh();
    assert.equal(dmxPurchases(scope)[0]?.failed, false);
    assert.equal(dmxPurchases(scope)[0]?.blockHash, undefined);
    state = 'mined';
    await refresh();
    await waitFor(() => assert.deepEqual(dmxPurchases(scope)[0].cardIds, cardIds));
    assert.equal(dmxPurchases(scope)[0].settled, true);
    assert.equal(notices.length, 1);
  } finally { view.unmount(); queryClient.clear(); }
});

const manualTarget = '0x' + 'a'.repeat(64);
const newerReceipt = { ...purchase, cardIds: [12, 13], blockHash: '0x' + 'b'.repeat(64), blockNumber: 34 };
const pollingConflicts: Array<{ name: string; before: DmxPurchase; after: DmxPurchase | null }> = [
  { name: 'an ordinary order deleted during polling', before: purchase, after: null },
  { name: 'an ordinary order reassigned as a companion', before: purchase, after: { ...purchase, manualPaymentFor: manualTarget } },
  { name: 'a newer unsettled receipt for the same manual assignment', before: { ...purchase, manualPaymentFor: manualTarget },
    after: { ...newerReceipt, manualPaymentFor: manualTarget } },
  { name: 'an ordinary order finalized by another observer', before: purchase, after: { ...newerReceipt, settled: true } },
];

const receiptKey = ['dmx-sale', 'receipts', scope];

function mountReceiptPoll(readReceipt: (hash: string) => Promise<unknown>,
  fetchInventory?: (url: URL, signal?: AbortSignal | null) => Promise<Response>,
  readCanonicalBlock: () => {hash: string} | null = () => ({hash: blockHash}),
  finalizedHeight = () => '0x30') {
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt' && Array.isArray(params)) return readReceipt(String(params[0]));
    if (method === 'eth_getTransactionByHash') return null;
    if (method === 'eth_getBlockByNumber') {
      if (Array.isArray(params) && params[0] === 'finalized') return { number: finalizedHeight() };
      return readCanonicalBlock();
    }
    throw new Error('Unexpected poll RPC ' + method);
  } };
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => new URL(input).pathname === sepoliaPaths.config ?
    Response.json(config) : fetchInventory ? fetchInventory(new URL(input), init?.signal) : Response.json({ items: [], nextCursor: null, observedBlock: 30 }));
  const notices: string[] = [];
  const queryClient = client();
  let feedback: ReturnType<typeof useShopFeedback>;
  type PageProps = { wallet: EthereumWallet; suspended?: boolean; solana?: string; home?: boolean };
  function Page({ wallet, suspended = false, solana, home }: PageProps) {
    const status = useShopFeedback(suspended, solana, wallet.address);
    useEffect(() => { feedback = status; });
    useEffect(() => {
      if (status.toastVisible && status.toast) notices.push(status.toast);
    }, [status.toastVisible, status.toast]);
    if (home) return null;
    return createElement(DmxSalePage, {
      header: null, wallet, inventory, suspended, blocked: false, showToast: status.showToast,
      purchaseNotices: status.dmxPurchaseNotices,
    });
  }
  const page = (props: Partial<PageProps> = {}) =>
    createElement(QueryClientProvider, { client: queryClient }, createElement(Page, { wallet, ...props }));
  const view = render(page());
  return { notices, queryClient, view, provider,
    currentToast: () => feedback.toast,
    setPickerOpen: (suspended: boolean, solana?: string) => view.rerender(page({ suspended, solana })),
    goHome: () => view.rerender(page({ home: true })),
    disconnect: () => view.rerender(page({ home: true, wallet: { ...wallet, address: null, provider: null, status: 'disconnected' } })),
    returnToSale: () => view.rerender(page()),
    toast: (message: string) => feedback.showToast(message),
    warn: () => feedback.showSubmissionWarning('Check wallet'),
    changeProvider: (provider: EthereumWallet['provider']) => view.rerender(page({ wallet: { ...wallet, provider } })),
    close: () => { view.unmount(); queryClient.clear(); } };
}

test('receipt polling checks recent purchases each tick and rechecks an old unresolved purchase on a peer update', async t => {
  const { act } = await import('@testing-library/react');
  const { notifyManager, defaultScheduler } = await import('@tanstack/react-query');
  notifyManager.setScheduler(queueMicrotask);
  t.after(() => notifyManager.setScheduler(defaultScheduler));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const recent = '0x' + '6'.repeat(64);
  saveDmxPurchase(scope, hash, { ...purchase, failed: false });
  saveDmxPurchase(scope, recent, { ...purchase, hash: recent, submittedAt: Date.now(), failed: false });
  const reads: string[] = [];
  const delayed = Promise.withResolvers<unknown>();
  let delayNext = false;
  const poll = mountReceiptPoll(async id => {
    reads.push(id);
    if (!delayNext) return null;
    delayNext = false;
    return delayed.promise;
  });
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
    assert.deepEqual(reads, [hash, recent]);
    reads.length = 0;
    await act(async () => { t.mock.timers.tick(5_000); });
    assert.deepEqual(reads, [recent]);
    reads.length = 0;
    await act(async () => {
      window.dispatchEvent(new window.StorageEvent('storage', {
        key: `ethereum111k:${scope}:purchase:${hash}`, storageArea: window.localStorage,
      }));
    });
    assert.deepEqual(reads, [hash, recent]);
    reads.length = 0;
    delayNext = true;
    await act(async () => { t.mock.timers.tick(5_000); });
    assert.deepEqual(reads, [recent]);
    await act(async () => { await poll.queryClient.refetchQueries({queryKey: receiptKey, exact: true}); });
    assert.deepEqual(reads, [recent, hash, recent]);
    await act(async () => { delayed.resolve({ ...receipt, transactionHash: recent, logs: [], status: '0x0' }); });
    assert.ok(dmxPurchases(scope).every(row => !row.settled && !row.failed));
  } finally { delayed.resolve(null); poll.close(); }
});

test('receipt polling reports a malformed pending nonce and still settles the next purchase', async () => {
  const older = { ...purchase, hash: '0x' + '6'.repeat(64), submittedAt: Date.now() - 1000 };
  saveDmxPurchase(scope, older.hash, older);
  saveDmxPurchase(scope, hash, { ...purchase, submittedAt: Date.now() });
  const reads: string[] = [];
  const poll = mountReceiptPoll(async id => {
    reads.push(id);
    return id === hash ? receipt : null;
  });
  const request = poll.provider.request;
  poll.provider.request = async args => {
    if (args.method === 'eth_getTransactionByHash' && Array.isArray(args.params) && args.params[0] === older.hash) {
      return { ...dmxBuy(config, older.quantity), chainId: '0xaa36a7', hash: older.hash, from: buyer, nonce: '0x10000000000000000' };
    }
    return request(args);
  };
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'error'), { timeout: 4_000 });
    assert.match(poll.queryClient.getQueryState(receiptKey)?.error?.message ?? '', /invalid DMX purchase/i);
    assert.deepEqual(reads, [older.hash, hash, older.hash]);
    const [latest, pending] = dmxPurchases(scope);
    assert.deepEqual(pending, older);
    assert.equal(latest.settled, true);
    assert.deepEqual(latest.cardIds, cardIds);
  } finally { poll.close(); }
});

for (const { name, before, after } of pollingConflicts) {
  test(`a late receipt cannot overwrite ${name}`, async () => {
    const delayed = Promise.withResolvers<unknown>();
    let pending = false;
    saveDmxPurchase(scope, hash, before);
    const poll = mountReceiptPoll(() => { pending = true; return delayed.promise; });
    try {
      await waitFor(() => assert.ok(pending));
      saveDmxPurchase(scope, hash, after);
      delayed.resolve({ ...receipt, status: '0x0', logs: [] });
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
      assert.deepEqual(dmxPurchases(scope), after ? [after] : []);
      assert.deepEqual(poll.notices, []);
    } finally { poll.close(); }
  });
}

test('an open wallet prompt does not postpone receipt confirmation or delivery of an earlier purchase', async t => {
  installBrowserLocks(t);
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const { runEthereumOperation } = await import('../../../src/ethereum/state.ts');
  saveDmxPurchase(scope, hash, purchase);
  const wallet = runEthereumOperation(scope, 'Open wallet prompt', async () => {
    holding.resolve();
    await release.promise;
  });
  await holding.promise;
  const poll = mountReceiptPoll(async () => receipt);
  try {
    await waitFor(() => assert.deepEqual(dmxPurchases(scope)[0].cardIds, cardIds));
    await waitFor(() => assert.deepEqual(poll.queryClient.getQueryData(['dmx-sale', 'inventory', scope]), cardIds));
    await assert.rejects(runEthereumOperation(scope, 'Another payment', async () => {}), /already in progress/);
  } finally { release.resolve(); await wallet; poll.close(); }
});

test('a passive journal write cannot reject a real mint; two wallet actions still conflict', async t => {
  const locks = installBrowserLocks(t);
  const requested = t.mock.method(locks, 'request');
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const journalName = 'dmx-journal:' + scope;
  const journal = locks.request(journalName, async () => { holding.resolve(); await release.promise; });
  let sends = 0;
  const provider = { request: async ({method}: {method: string}) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getBlockByNumber') return {number: '0x10', hash: blockHash};
    if (method === 'eth_getTransactionCount') return '0x2';
    if (method === 'eth_estimateGas') return '0x10000';
    if (method === 'eth_sendTransaction') { sends++; return hash; }
    throw new Error(method);
  } };
  const buy = () => submitDmxPurchase({scope, config, quantity: 2, wallet: () => ({address: buyer, provider}), check() {}});
  await holding.promise;
  const submission = buy();
  try {
    await waitFor(() => assert.equal(requested.mock.calls.filter(call => call.arguments[0] === journalName).length, 2));
    await assert.rejects(buy(), /already in progress/);
    assert.equal(sends, 0);
  } finally { release.resolve(); await journal; }
  assert.equal(await submission, true);
  assert.equal(sends, 1);
  assert.equal(dmxPurchases(scope)[0]?.hash, hash);
});

test('a busy journal drops a receipt observation and the next poll checks the reorganized chain', async t => {
  const { act } = await import('@testing-library/react');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const locks = installBrowserLocks(t);
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const journal = locks.request('dmx-journal:' + scope, async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  let mined = true;
  saveDmxPurchase(scope, hash, purchase);
  const inventoryResponse = Promise.withResolvers<Response>();
  let inventorySignal: AbortSignal | null | undefined;
  const poll = mountReceiptPoll(async () => mined ? receipt : null, async (_url, signal) => {
    inventorySignal = signal;
    return inventoryResponse.promise;
  });
  const cancellations = t.mock.method(poll.queryClient, 'cancelQueries');
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
    assert.equal(poll.queryClient.getQueryData(receiptKey), true);
    assert.deepEqual(dmxPurchases(scope), [purchase]);
    assert.equal(cancellations.mock.callCount(), 0);
    assert.equal(inventorySignal?.aborted, false);
    inventoryResponse.resolve(Response.json({ items: [], nextCursor: null, observedBlock: 30 }));
    mined = false;
    release.resolve(); await journal;
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.equal(poll.queryClient.getQueryState([...receiptKey, 'scheduled'])?.dataUpdateCount, 1);
    await act(async () => { t.mock.timers.tick(30_000); });
    assert.equal(poll.queryClient.getQueryState([...receiptKey, 'scheduled'])?.dataUpdateCount, 1);
    assert.deepEqual(dmxPurchases(scope)[0].cardIds, []);
    assert.deepEqual(poll.notices, []);
  } finally { release.resolve(); await journal; poll.close(); }
});

test('a journal-blocked old receipt retries through a new provider for the same account', async t => {
  const { act } = await import('@testing-library/react');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const locks = installBrowserLocks(t);
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const journal = locks.request('dmx-journal:' + scope, async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  saveDmxPurchase(scope, hash, purchase);
  const poll = mountReceiptPoll(async () => receipt);
  const replacement = { request: t.mock.fn(poll.provider.request) };
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryData(receiptKey), true));
    await act(async () => { poll.changeProvider(replacement); });
    release.resolve(); await journal;
    await act(async () => { t.mock.timers.tick(1_000); });
    assert.equal(dmxPurchases(scope)[0].settled, true);
    assert.deepEqual(dmxPurchases(scope)[0].cardIds, cardIds);
    assert.ok(replacement.request.mock.calls.some(call => call.arguments[0].method === 'eth_getTransactionReceipt'));
  } finally { release.resolve(); await journal; poll.close(); }
});

test('a journal-blocked receipt retries after an RPC error and a missing canonical block', async t => {
  const { act } = await import('@testing-library/react');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const locks = installBrowserLocks(t);
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const journal = locks.request('dmx-journal:' + scope, async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  saveDmxPurchase(scope, hash, purchase);
  let reads = 0;
  const poll = mountReceiptPoll(async () => {
    reads += 1;
    if (reads === 2) throw new Error('Temporary wallet RPC failure');
    return receipt;
  }, undefined, () => reads === 3 ? null : {hash: blockHash});
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryData(receiptKey), true));
    release.resolve(); await journal;
    await act(async () => { t.mock.timers.tick(1_000); });
    await waitFor(() => assert.equal(reads, 3), { timeout: 4_000 });
    assert.equal(dmxPurchases(scope)[0].settled, false);
    await act(async () => { t.mock.timers.tick(1_000); });
    await waitFor(() => assert.ok(dmxPurchases(scope)[0].settled));
    assert.deepEqual(dmxPurchases(scope)[0].cardIds, cardIds);
    await act(async () => { t.mock.timers.tick(30_000); });
    assert.equal(reads, 4);
  } finally { release.resolve(); await journal; poll.close(); }
});

for (const blocker of ['wallet picker', 'wallet picker and pending warning', 'simultaneous warning'] as const) {
  test(`a DMX purchase failure is displayed once after a ${blocker}`, async t => {
    const { act } = await import('@testing-library/react');
    saveDmxPurchase(scope, hash, purchase);
    const poll = mountReceiptPoll(async () => null);
    const picker = blocker !== 'simultaneous warning';
    const warning = blocker !== 'wallet picker';
    const solana = warning ? 'solana-buyer' : undefined;
    try {
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      poll.setPickerOpen(picker, solana);
      act(() => {
        saveDmxPurchase(scope, hash, { ...purchase, failed: true, settled: true, blockNumber: 32, blockHash });
        if (warning) poll.warn();
      });
      if (picker) {
        assert.deepEqual(poll.notices, []);
        poll.setPickerOpen(false, solana);
      }
      if (warning) {
        assert.deepEqual(poll.notices, ['Check wallet']);
        act(() => t.mock.timers.tick(TOAST_VISIBLE_MS));
      }
      const expected = [...(warning ? ['Check wallet'] : []), 'The purchase did not deliver any cards.'];
      assert.deepEqual(poll.notices, expected);
      act(() => t.mock.timers.tick(TOAST_VISIBLE_MS));
      act(() => { window.dispatchEvent(new window.Event('focus')); });
      assert.deepEqual(poll.notices, expected);
    } finally { t.mock.timers.reset(); poll.close(); }
  });
}

test('a finalized failure interrupted by a hidden tab gets a full visible interval on return', async t => {
  saveDmxPurchase(scope, hash, purchase);
  const poll = mountReceiptPoll(async () => null);
  t.after(poll.close);
  await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
  const fade = watchToastTimer(t);
  let visible = true;
  t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
  const switchTab = (active: boolean) => act(() => {
    visible = active;
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  act(() => saveDmxPurchase(scope, hash, { ...purchase, failed: true, settled: true, blockNumber: 32, blockHash }));
  const message = 'The purchase did not deliver any cards.';
  assert.equal(poll.currentToast(), message);
  switchTab(false);
  assert.equal(poll.currentToast(), null);
  switchTab(true);
  assert.equal(poll.currentToast(), message);
  fade();
  act(() => { window.dispatchEvent(new window.Event('focus')); });
  assert.deepEqual(poll.notices, [message, message]);
});

for (const outcome of ['still failed', 'recovered', 'wallet reconnected'] as const) {
  test(`a deferred DMX failure is rechecked after leaving the sale and returning (${outcome})`, async t => {
    saveDmxPurchase(scope, hash, purchase);
    const poll = mountReceiptPoll(async () => null);
    try {
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
      const fadeToast = watchToastTimer(t);
      act(() => poll.toast('Existing notice'));
      act(() => saveDmxPurchase(scope, hash, { ...purchase, failed: true, settled: true, blockNumber: 32, blockHash }));
      assert.deepEqual(poll.notices, ['Existing notice']);
      poll.goHome();
      if (outcome === 'wallet reconnected') poll.disconnect();
      if (outcome === 'recovered') saveDmxPurchase(scope, hash, { ...purchase, cardIds, settled: true, blockNumber: 32, blockHash });
      fadeToast();
      await act(async () => poll.returnToSale());
      if (outcome === 'still failed') fadeToast();
      act(() => { window.dispatchEvent(new window.Event('focus')); });
      assert.deepEqual(poll.notices, outcome === 'still failed'
        ? ['Existing notice', 'The purchase did not deliver any cards.'] : ['Existing notice']);
    } finally { poll.close(); }
  });
}

async function deferDmxRevert(t: TestContext) {
  saveDmxPurchase(scope, hash, purchase);
  const reverted = { ...receipt, logs: [], status: '0x0' };
  const recovery = Promise.withResolvers<unknown>();
  let current: unknown = null;
  let canonical = blockHash;
  const poll = mountReceiptPoll(async () => current, undefined, () => ({hash: canonical}),
    () => canonical === blockHash ? '0x12' : '0x30');
  t.after(() => { recovery.resolve(null); poll.close(); });
  const refresh = () => act(async () => { await poll.queryClient.refetchQueries({ queryKey: receiptKey, exact: true }); });
  await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
  const fadeToast = watchToastTimer(t);
  act(() => poll.toast('Existing notice'));
  current = reverted;
  await refresh();
  assert.partialDeepStrictEqual(dmxPurchases(scope)[0], { failed: true, settled: false });
  current = recovery.promise;
  const resolveReceipt = (reorg: boolean) => {
    if (reorg) canonical = '0x' + '8'.repeat(64);
    recovery.resolve(reorg ? { ...receipt, blockHash: canonical } : reverted);
  };
  return { ...poll, fadeToast, refresh, resolveReceipt };
}

for (const departure of ['sale', 'tab']) for (const reorg of [false, true]) {
  test(`a deferred DMX revert waits for a fresh receipt on returning to the ${departure} (${reorg ? 'reorg' : 'unchanged'})`, async t => {
    const poll = await deferDmxRevert(t);
    let visible = true;
    t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
    t.mock.method(document, 'hasFocus', () => visible);
    const switchTab = (active: boolean) => {
      visible = active;
      document.dispatchEvent(new window.Event('visibilitychange', { bubbles: true }));
      window.dispatchEvent(new window.Event(active ? 'focus' : 'blur'));
    };
    if (departure === 'tab') act(() => switchTab(false));
    else poll.goHome();
    poll.fadeToast();
    await act(async () => departure === 'tab' ? switchTab(true) : poll.returnToSale());
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.fetchStatus, 'fetching'));
    assert.deepEqual(poll.notices, ['Existing notice']);
    await act(async () => poll.resolveReceipt(reorg));
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.fetchStatus, 'idle'));
    if (reorg) {
      assert.partialDeepStrictEqual(dmxPurchases(scope)[0], { failed: false, settled: true, cardIds });
    } else {
      await waitFor(() => assert.equal(poll.notices.length, 2));
      poll.fadeToast();
      act(() => { window.dispatchEvent(new window.Event('focus')); });
    }
    assert.deepEqual(poll.notices, reorg ? ['Existing notice'] : ['Existing notice', 'The purchase did not deliver any cards.']);
  });
}

test('a busy DMX journal cannot revive a provisional failure after a successful receipt check', async t => {
  const locks = installBrowserLocks(t);
  const poll = await deferDmxRevert(t);
  await locks.request('dmx-journal:' + scope, async () => {
    poll.resolveReceipt(true);
    await poll.refresh();
    assert.equal(poll.queryClient.getQueryData(receiptKey), true);
    assert.partialDeepStrictEqual(dmxPurchases(scope)[0], { failed: true, settled: false });
    poll.fadeToast();
    assert.deepEqual(poll.notices, ['Existing notice']);
  });
  await poll.refresh();
  assert.partialDeepStrictEqual(dmxPurchases(scope)[0], { failed: false, settled: true, cardIds });
  assert.deepEqual(poll.notices, ['Existing notice']);
});

for (const locked of [false, true]) test(`a newer successful receipt invalidates a provisional warning before display (journal locked: ${locked})`, async t => {
  saveDmxPurchase(scope, hash, purchase);
  let current: typeof receipt | null = null;
  const poll = mountReceiptPoll(async () => current, undefined,
    () => ({hash: current?.blockHash ?? blockHash}), () => current?.status === '0x0' ? '0x12' : '0x30');
  t.after(() => poll.close());
  await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
  await act(async () => {
    current = {...receipt, logs: [], status: '0x0'};
    await poll.queryClient.refetchQueries({queryKey: receiptKey, exact: true});
    assert.partialDeepStrictEqual(dmxPurchases(scope)[0], {failed: true, settled: false});
    current = {...receipt, blockHash: '0x' + '8'.repeat(64)};
    const recheck = () => poll.queryClient.refetchQueries({queryKey: receiptKey, exact: true});
    if (locked) {
      await navigator.locks.request('dmx-journal:' + scope, recheck);
      assert.equal(poll.queryClient.getQueryData(receiptKey), true);
      assert.partialDeepStrictEqual(dmxPurchases(scope)[0], {failed: true, settled: false});
    } else {
      await recheck();
      assert.partialDeepStrictEqual(dmxPurchases(scope)[0], {failed: false, settled: true, cardIds});
    }
  });
  assert.equal(poll.currentToast(), null);
});

test('an interested foreground tab reports a peer failure once, and drops an orphaned hidden failure', async t => {
  saveDmxPurchase(scope, hash, purchase);
  let focused = false;
  t.mock.method(document, 'hasFocus', () => focused);
  const poll = mountReceiptPoll(async () => null);
  const {act} = await import('@testing-library/react');
  const key = 'ethereum111k:' + scope + ':purchase:' + hash;
  const peer = (value: DmxPurchase) => {
    window.localStorage.setItem(key, JSON.stringify(value));
    window.dispatchEvent(new window.StorageEvent('storage', { key, storageArea: window.localStorage }));
  };
  const failure = { ...purchase, failed: true, settled: true, blockNumber: 32, blockHash };
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
    await act(async () => { peer(failure); peer(purchase); });
    focused = true;
    await act(async () => { window.dispatchEvent(new window.Event('focus')); });
    assert.deepEqual(poll.notices, []);
    await act(async () => { peer(failure); });
    await waitFor(() => assert.deepEqual(poll.notices, ['The purchase did not deliver any cards.']));
    await act(async () => { peer(failure); window.dispatchEvent(new window.Event('focus')); });
    assert.equal(poll.notices.length, 1);
  } finally { poll.close(); }
});

for (const writer of ['this tab', 'another tab', 'an older tab without an ownership marker'] as const) {
  test(`a finalized earlier payment recorded by ${writer} finds unindexed cards and preserves purchase order`, async t => {
    installBrowserLocks(t);
    const { act } = await import('@testing-library/react');
    const { withDmxJournalLock, writeEthereumStorage } = await import('../../../src/ethereum/state.ts');
    const inventoryKey = ['dmx-sale', 'inventory', scope];
    const newestHash = '0x' + 'c'.repeat(64);
    saveDmxPurchase(scope, newestHash, { ...purchase, hash: newestHash, submittedAt: 2_000,
      quantity: 1, settled: true, cardIds: [7], blockNumber: 80, blockHash });
    saveDmxPurchase(scope, manualTarget, { ...purchase, hash: manualTarget, requestId: 'earlier' });
    writeEthereumStorage(scope + ':owned', { ids: [7, 5], observedBlock: 100 });

    const paid: DmxPurchase = { ...purchase, manualPaymentFor: manualTarget, cardIds, settled: true, blockNumber: 32, blockHash };
    const releaseCheck = Promise.withResolvers<void>();
    const checks: number[][] = [];
    let transferred = false;
    const poll = mountReceiptPoll(async () => null, async url => {
      const expected = (url.searchParams.get('expectedIds') ?? '').split(',').filter(Boolean).map(Number);
      checks.push(expected);
      if (expected.some(id => cardIds.includes(id))) await releaseCheck.promise;
      const unindexed = cardIds.filter(id => expected.includes(id) && (!transferred || id !== 63));
      const returned = [5, 7, ...unindexed.reverse()];
      return Response.json({ items: returned.map(tokenId => ({ tokenId })), nextCursor: null, observedBlock: transferred ? 101 : 100 });
    });
    const displayed = () => Array.from(poll.view.container.querySelectorAll('.inventory__media [aria-label],.inventory__media img'))
      .map(element => element.getAttribute('aria-label') ?? element.getAttribute('alt')).filter(Boolean);
    try {
      await waitFor(() => assert.deepEqual(displayed(), ['Card #7', 'Card #5']));
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(inventoryKey)?.fetchStatus, 'idle'));
      assert.ok(checks.length > 0 && checks.every(ids => !ids.some(id => cardIds.includes(id))));
      const beforePromotion = checks.length;

      await act(async () => {
        if (writer === 'this tab') {
          await withDmxJournalLock(scope, () => persistDmxReceipt(scope, undefined, paid, true));
        } else {
          const key = 'ethereum111k:' + scope + ':purchase:' + hash;
          const value = JSON.stringify(paid);
          if (writer === 'another tab') {
            window.localStorage.setItem('ethereum111k:' + scope + ':owned', JSON.stringify({
              ...readDmxOwned(scope), receiptCheck: { ids: cardIds, block: 32 },
            }));
          }
          window.localStorage.setItem(key, value);
          window.dispatchEvent(new window.StorageEvent('storage', { key, newValue: value, storageArea: window.localStorage }));
        }
      });
      await waitFor(() => assert.ok(checks.some(ids => cardIds.every(id => ids.includes(id)))));
      assert.equal(checks.length, beforePromotion + 1, 'One payment change starts one targeted inventory check');
      assert.deepEqual(readDmxOwned(scope)?.receiptCheck, writer === 'an older tab without an ownership marker' ? undefined : { ids: cardIds, block: 32 });
      assert.deepEqual(displayed(), ['Card #7', 'Card #5']);
      releaseCheck.resolve();
      await waitFor(() => assert.deepEqual(displayed(), ['Card #7', 'Card #63', 'Card #27', 'Card #5']));
      assert.equal(readDmxOwned(scope)?.receiptCheck, undefined);

      transferred = true;
      await act(async () => { await poll.queryClient.invalidateQueries({queryKey: inventoryKey}); });
      await waitFor(() => assert.deepEqual(displayed(), ['Card #7', 'Card #27', 'Card #5']));
      const firstNewCheck = checks.length;
      await act(async () => { await poll.queryClient.invalidateQueries({queryKey: inventoryKey}); });
      assert.ok(checks.length > firstNewCheck);
      assert.ok(checks.slice(firstNewCheck).every(ids => !ids.includes(63)));
    } finally { releaseCheck.resolve(); poll.close(); }
  });
}

test('a receipt committed just before cancellation still causes a newer inventory snapshot to verify the delivered IDs', async () => {
  const {subscribeEthereumStorage, writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
  writeEthereumStorage(scope + ':owned', { ids: [], observedBlock: 100 });
  saveDmxPurchase(scope, hash, purchase);
  const release = Promise.withResolvers<unknown>();
  const checked: string[] = [];
  const poll = mountReceiptPoll(() => release.promise, async url => {
    const ids = url.searchParams.get('expectedIds') ?? '';
    checked.push(ids);
    return Response.json({items: ids === cardIds.join(',') ? cardIds.map(tokenId => ({tokenId})) : [], nextCursor: null, observedBlock: 100});
  });
  let aborted = false;
  const unsub = subscribeEthereumStorage(scope + ':purchase:' + hash, () => {
    if (!aborted) { aborted = true; void poll.queryClient.cancelQueries({ queryKey: receiptKey }); }
  });
  try {
    await waitFor(() => assert.deepEqual(checked, ['']));
    release.resolve(receipt);
    await waitFor(() => assert.ok(aborted && checked.includes(cardIds.join(','))));
    await waitFor(() => assert.deepEqual(poll.queryClient.getQueryData(['dmx-sale', 'inventory', scope]), cardIds));
    assert.equal(dmxPurchases(scope)[0].settled, true);
  } finally { unsub(); release.resolve(null); poll.close(); }
});

test('a newer durable ownership update wins while the poller is canceling an old inventory query', async t => {
  const {writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
  const release = Promise.withResolvers<unknown>();
  saveDmxPurchase(scope, hash, purchase);
  const poll = mountReceiptPoll(() => release.promise, async () =>
    Response.json({items: [{tokenId: 7}], nextCursor: null, observedBlock: 77}));
  const original = poll.queryClient.cancelQueries.bind(poll.queryClient);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const cancels = t.mock.method(poll.queryClient, 'cancelQueries', async (...args: Parameters<typeof original>) => {
    await original(...args);
    entered.resolve(); await resume.promise;
  });
  try {
    await waitFor(() => assert.deepEqual(poll.queryClient.getQueryData(['dmx-sale', 'inventory', scope]), [7]));
    release.resolve(receipt);
    await entered.promise;
    writeEthereumStorage(scope + ':owned', {ids: [7], observedBlock: 80});
    resume.resolve();
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
    assert.equal(cancels.mock.callCount(), 1);
    assert.deepEqual(poll.queryClient.getQueryData(['dmx-sale', 'inventory', scope]), [7]);
    assert.deepEqual(JSON.parse(window.localStorage.getItem('ethereum111k:' + scope + ':owned')!), {ids:[7],observedBlock:80});
  } finally { resume.resolve(); release.resolve(null); poll.close(); }
});

function mountInventoryRace() {
  const requests: Array<{
    expected: number[];
    signal?: AbortSignal | null;
    reply: (ids: number[], block: number) => void;
  }> = [];
  const poll = mountReceiptPoll(async () => null, async (url, signal) => {
    const deferred = Promise.withResolvers<Response>();
    requests.push({
      expected: (url.searchParams.get('expectedIds') ?? '').split(',').filter(Boolean).map(Number),
      signal,
      reply: (ids, observedBlock) => deferred.resolve(Response.json({items: ids.map(tokenId => ({tokenId})), nextCursor: null, observedBlock})),
    });
    return deferred.promise;
  });
  const key = ['dmx-sale', 'inventory', scope];
  return { ...poll, key, requests, async request(index: number) {
    await waitFor(() => assert.ok(requests[index], `Expected inventory request ${index + 1}`));
    return requests[index];
  } };
}

for (const peerBlock of [105, 115]) {
  test(`inventory uses the newer verified snapshot without refetching covered peer IDs at block ${peerBlock}`, async t => {
    installBrowserLocks(t);
    const {writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
    writeEthereumStorage(scope + ':owned', {ids: [7, 8], observedBlock: 100});
    const poll = mountInventoryRace();
    try {
      const first = await poll.request(0);
      assert.deepEqual(first.expected, [7, 8]);
      const peer = {ids: [7, 11], observedBlock: peerBlock};
      writeEthereumStorage(scope + ':owned', peer);
      first.reply([8, 11], 110);
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(poll.key)?.fetchStatus, 'idle'));
      const winner = peerBlock > 110 ? peer : {ids: [8, 11], observedBlock: 110};
      assert.deepEqual(readDmxOwned(scope), winner);
      assert.deepEqual(poll.queryClient.getQueryData(poll.key), winner.ids);
      assert.equal(poll.requests.length, 1);
    } finally { poll.close(); }
  });
}

for (const source of ['owned IDs', 'receipt marker'] as const) {
  test(`inventory refetches once for unseen peer ${source} and retains a future receipt marker`, async t => {
    installBrowserLocks(t);
    const {writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
    writeEthereumStorage(scope + ':owned', {ids: [7, 8], observedBlock: 100});
    const poll = mountInventoryRace();
    try {
      const first = await poll.request(0);
      assert.deepEqual(first.expected, [7, 8]);
      const marker = {ids: source === 'owned IDs' ? [8] : [27], block: 115};
      writeEthereumStorage(scope + ':owned', {ids: source === 'owned IDs' ? [7, 27] : [7], observedBlock: 105, receiptCheck: marker});
      first.reply([8, 11], 110);
      const followup = await poll.request(1);
      assert.ok(followup.expected.includes(27));
      followup.reply([11, 27], 111);
      await waitFor(() => assert.equal(poll.queryClient.getQueryState(poll.key)?.fetchStatus, 'idle'));
      assert.deepEqual(readDmxOwned(scope), {ids: [11, 27], observedBlock: 111, receiptCheck: marker});
      assert.deepEqual(poll.queryClient.getQueryData(poll.key), [11, 27]);
      assert.equal(poll.requests.length, 2);
    } finally { poll.close(); }
  });
}

test('a second inventory conflict preserves the latest peer hints for the next refresh', async t => {
  installBrowserLocks(t);
  const {writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
  writeEthereumStorage(scope + ':owned', {ids: [7], observedBlock: 100});
  const poll = mountInventoryRace();
  try {
    const first = await poll.request(0);
    writeEthereumStorage(scope + ':owned', {ids: [7], observedBlock: 105, receiptCheck: {ids: [27], block: 108}});
    first.reply([], 110);
    const retry = await poll.request(1);
    assert.ok(retry.expected.includes(27));
    const peer = {ids: [7], observedBlock: 106, receiptCheck: {ids: [27, 63], block: 109}};
    writeEthereumStorage(scope + ':owned', peer);
    retry.reply([27], 111);
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(poll.key)?.fetchStatus, 'idle'));
    assert.equal(poll.requests.length, 2);
    assert.deepEqual(readDmxOwned(scope), peer);
    assert.deepEqual(poll.queryClient.getQueryData(poll.key), peer.ids);

    const refresh = poll.queryClient.refetchQueries({queryKey: poll.key});
    const next = await poll.request(2);
    assert.ok(peer.receiptCheck.ids.every(id => next.expected.includes(id)));
    next.reply([63], 112);
    await refresh;
    assert.deepEqual(readDmxOwned(scope), {ids: [63], observedBlock: 112});
    assert.equal(poll.requests.length, 3);
  } finally { poll.close(); }
});

test('canceling the targeted inventory retry leaves the peer snapshot and receipt hint intact', async t => {
  installBrowserLocks(t);
  const {act} = await import('@testing-library/react');
  const {writeEthereumStorage} = await import('../../../src/ethereum/state.ts');
  writeEthereumStorage(scope + ':owned', {ids: [7], observedBlock: 100});
  const poll = mountInventoryRace();
  try {
    const first = await poll.request(0);
    const peer = {ids: [7], observedBlock: 105, receiptCheck: {ids: [27], block: 109}};
    writeEthereumStorage(scope + ':owned', peer);
    first.reply([], 110);
    const followup = await poll.request(1);
    assert.ok(followup.expected.includes(27));
    await poll.queryClient.cancelQueries({queryKey: poll.key});
    assert.ok(followup.signal?.aborted);
    await act(async () => { followup.reply([27], 111); });
    assert.deepEqual(readDmxOwned(scope), peer);
    assert.equal(poll.requests.length, 2);
  } finally { poll.close(); }
});

test('receipt observation can settle an unchanged order without Web Locks', async () => {
  const previousLocks = navigator.locks;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  saveDmxPurchase(scope, hash, purchase);
  const poll = mountReceiptPoll(async () => receipt);
  try {
    await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
    const [settled] = dmxPurchases(scope);
    assert.equal(settled.settled, true);
    assert.deepEqual(settled.cardIds, cardIds);
  } finally {
    poll.close();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: previousLocks });
  }
});

function soldOutRecoveryPage(provider: EthereumWallet['provider'] = {
  request: async ({ method }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    assert.fail('Recovery acknowledgement must not send, estimate, or infer a purchase.');
  },
}) {
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname === sepoliaPaths.config ?
    Response.json({ ...config, remaining: 0 }) : Response.json({ items: [], nextCursor: null, observedBlock: 30 }));
  const queryClient = client();
  const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(DmxSalePage, {
    header: null, wallet, inventory, suspended: false, blocked: false, showToast() {},
  })));
  return { view, queryClient };
}

for (const source of ['another tab', 'this tab']) test(`updates from ${source} dismiss stale recovery choices`, async () => {
  const { act } = await import('@testing-library/react');
  const { writeEthereumStorage } = await import('../../../src/ethereum/state.ts');
  const key = 'ethereum111k:' + scope + ':purchase:wallet-intent';
  const intent = { id: crypto.randomUUID(), firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: Date.now() };
  window.localStorage.setItem(key, JSON.stringify(intent));
  const { view, queryClient } = soldOutRecoveryPage();
  const update = (value: unknown, suffix = '') => act(async () => {
    if (source === 'this tab') return writeEthereumStorage(scope + ':purchase:wallet-intent' + suffix, value, true);
    if (value === null) window.localStorage.removeItem(key + suffix);
    else window.localStorage.setItem(key + suffix, JSON.stringify(value));
    window.dispatchEvent(new window.StorageEvent('storage', { key: key + suffix, storageArea: window.localStorage }));
  });
  try {
    fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    fireEvent.change(await view.findByRole('combobox', {name: 'What happened?'}), {target: {value: 'unsent'}});
    fireEvent.click(view.getByRole('button', {name: 'Review request'}));
    await update(intent, '-unrelated');
    assert.ok(await view.findByRole('button', {name: 'Clear unsent request'}));
    await update({...intent, walletHash: hash});
    assert.equal(view.queryByRole('dialog'), null);
    assert.equal(readDmxIntent(scope)?.walletHash, hash);
    fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    const saved = await view.findByRole('textbox', {name: 'Transaction hash'}) as HTMLInputElement;
    assert.equal(saved.value, hash);
    await update(null);
    assert.equal(view.queryByRole('dialog'), null);
    assert.equal(view.queryByRole('button', {name: /Check previous mint/i}), null);
    assert.equal(dmxPurchases(scope).length, 0);
  } finally { view.unmount(); queryClient.clear(); }
});

for (const slow of ['eth_accounts', 'eth_getTransactionByHash']) test(`closing recovery cancels a pending ${slow} lookup`, async () => {
  const { act } = await import('@testing-library/react');
  const reply = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const intent = {id: 'pending', firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: Date.now(), transaction: dmxBuy(config, 2)};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  const {view, queryClient} = soldOutRecoveryPage({request: async ({method}) => {
    const first = !calls.includes(method);
    calls.push(method);
    if (method === slow && first) return reply.promise;
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    assert.fail(method);
  }});
  try {
    const open = async () => fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    await open();
    fireEvent.change(await view.findByLabelText('Transaction hash'), {target: {value: hash}});
    fireEvent.click(view.getByRole('button', {name: 'Check payment'}));
    await waitFor(() => assert.ok(calls.includes(slow)));
    fireEvent.click(view.getByRole('button', {name: 'Close'}));
    await open();
    fireEvent.change(await view.findByRole('combobox'), {target: {value: 'unsent'}});
    fireEvent.click(view.getByRole('button', {name: 'Review request'}));
    await view.findByRole('button', {name: 'Clear unsent request'});
    const before = [...calls];
    await act(async () => { reply.resolve(slow === 'eth_accounts' ? [buyer] : null); });
    assert.deepEqual(calls, before);
    assert.deepEqual(readDmxIntent(scope), intent);
  } finally { reply.resolve(null); view.unmount(); queryClient.clear(); }
});

for (const timing of ['before', 'during']) test(`switching away and back ${timing} confirmation preserves the wallet request`, async () => {
  const { act } = await import('@testing-library/react');
  const listeners = new Set<EthereumProviderListener>();
  const intent = {id: 'pending', firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: Date.now()};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  const {view, queryClient} = soldOutRecoveryPage({
    on(event, listener) { if (event === 'chainChanged') listeners.add(listener); },
    removeListener(event, listener) { if (event === 'chainChanged') listeners.delete(listener); },
    request: async ({method}) => {
      if (method === 'eth_accounts') return [buyer];
      if (method === 'eth_chainId') return '0xaa36a7';
      assert.fail(method);
    },
  });
  try {
    fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    fireEvent.change(await view.findByRole('combobox'), {target: {value: 'unsent'}});
    fireEvent.click(view.getByRole('button', {name: 'Review request'}));
    const confirm = await view.findByRole('button', {name: 'Clear unsent request'});
    await act(async () => {
      if (timing === 'during') fireEvent.click(confirm);
      for (const chain of ['0x1', '0xaa36a7']) for (const listener of listeners) listener(chain);
    });
    assert.deepEqual(readDmxIntent(scope), intent);
    assert.ok(!view.queryByRole('button', {name: 'Clear unsent request'}));
    assert.equal(view.getByRole('button', {name: 'Review request'}).hasAttribute('disabled'), false);
    assert.match(view.getByRole('alert').textContent ?? '', /network changed/);
    assert.equal(listeners.size, 0);
  } finally { view.unmount(); queryClient.clear(); }
});

test('an interrupted earlier payment correction can be removed without reopening recovery', async t => {
  const provisional = '0x' + 'b'.repeat(64);
  const intent = {id: 'pending', firstBlock: 30, nonceFloor: '0x1', quantity: 1, submittedAt: Date.now()};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  saveDmxPurchase(scope, manualTarget, {...purchase, hash: manualTarget, submissionBlock: 10});
  saveDmxPurchase(scope, provisional, {...purchase, hash: provisional, manualPaymentFor: manualTarget});
  const tx = dmxBuy(config, 2);
  const {view, queryClient} = soldOutRecoveryPage({request: async ({method, params}) => {
    const id = Array.isArray(params) ? params[0] : null;
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionByHash') return id === hash ?
      {hash, from: buyer, to: controller, nonce: '0x1', input: tx.data, value: tx.value} : null;
    if (method === 'eth_getTransactionReceipt') return id === hash ? receipt : null;
    if (method === 'eth_getBlockByNumber') return {number: id === 'finalized' ? '0x32' : '0x20', hash: blockHash};
    assert.fail(method);
  }});
  const storage = dom.window.Storage.prototype;
  const remove = storage.removeItem;
  let interrupted = false;
  t.mock.method(storage, 'removeItem', function (this: Storage, key: string) {
    if (!interrupted && key.endsWith(provisional)) { interrupted = true; throw new Error('Interrupted'); }
    remove.call(this, key);
  });
  try {
    fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    fireEvent.change(await view.findByRole('combobox'), {target: {value: 'earlier'}});
    fireEvent.change(view.getByLabelText('Transaction hash'), {target: {value: hash}});
    fireEvent.click(view.getByRole('button', {name: 'Save earlier payment'}));
    await view.findByText(/could not save the wallet request/i);
    assert.equal(readDmxIntent(scope).earlierPayments[manualTarget], hash);
    fireEvent.click(view.getByRole('button', {name: 'Remove earlier selection'}));
    await waitFor(() => assert.deepEqual(readDmxIntent(scope).earlierPayments, {}));
    assert.equal(readDmxIntent(scope).id, intent.id);
    assert.ok(!dmxPurchases(scope).some(order => order.hash === provisional));
  } finally { view.unmount(); queryClient.clear(); }
});

test('sold-out checkout recovers a hashless request and prefills a legacy request with a padded nonce floor', async () => {
  const storage = await import('../../../src/ethereum/state.ts');
  const { act } = await import('@testing-library/react');
  const { view, queryClient } = soldOutRecoveryPage();
  try {
    await view.findByText('Sold out');
    await act(async () => { storage.writeEthereumStorage(scope + ':purchase:wallet-intent',
      { id: crypto.randomUUID(), firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: Date.now() }, true); });
    const check = await view.findByRole('button', { name: /Check previous mint/i });
    assert.equal(check.hasAttribute('disabled'), false);
    fireEvent.click(check);
    const choice = await view.findByRole('combobox', {name: 'What happened?'});
    fireEvent.change(choice, {target: {value: 'unsent'}});
    assert.equal(view.queryByRole('textbox'), null);
    fireEvent.click(view.getByRole('button', {name: 'Review request'}));
    assert.match((await view.findByRole('alert')).textContent ?? '', /charge you twice/);
    assert.equal(readDmxIntent(scope)?.quantity, 2);
    fireEvent.click(await view.findByRole('button', {name: 'Clear unsent request'}));
    await waitFor(() => assert.equal(readDmxIntent(scope), null));
    assert.equal(dmxPurchases(scope).length, 0);
    await waitFor(() => assert.equal(view.queryByRole('button', { name: /Check previous mint/i }), null));
    const legacy = { id: crypto.randomUUID(), firstBlock: 30, nonceFloor: '0x00000000000000004',
      quantity: 2, submittedAt: Date.now(), walletHash: hash };
    await act(async () => { storage.writeEthereumStorage(scope + ':purchase:wallet-intent', legacy, true); });
    fireEvent.click(await view.findByRole('button', { name: /Check previous mint/i }));
    const saved = await view.findByRole('textbox', {name: 'Transaction hash'}) as HTMLInputElement;
    assert.equal(saved.value, hash);
    assert.equal(view.queryByRole('option', {name: 'My wallet never submitted it'}), null);
    fireEvent.click(view.getByRole('button', {name: 'Close'}));
    assert.deepEqual(readDmxIntent(scope), legacy);
  } finally { view.unmount(); queryClient.clear(); }
});

test('checkout stops before wallet dispatch if browser storage cannot persist an intent', async () => {
  let dispatched = false;
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blockHash };
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_estimateGas') return '0x10000';
    dispatched = true;
    return hash;
  } };
  mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Storage full'); });
  await assert.rejects(submitDmxPurchase({ scope, config, quantity: 1, wallet: () => ({ address: buyer, provider }),
    check() {} }), /Enable browser storage/);
  assert.equal(dispatched, false);
});


test('batched wallet purchases verify one matching group and keep duplicate or incomplete groups unresolved', async () => {
  const other = '0x' + '7'.repeat(40);
  const group = (ids: number[], recipient = buyer) => [
    ...ids.map(id => transfer(id, recipient)),
    { address: controller, topics: [topic, wordAddress(recipient)], data: encodeAbi(['uint256[]'], [ids]) },
  ];
  const provider = { request: async ({ params }: { params?: unknown[] | Record<string, unknown> }) =>
    Array.isArray(params) && params[0] === 'finalized' ? { number: '0x30' } : { hash: blockHash } };
  const verify = (logs: typeof receipt.logs, quantity: number, required = false) =>
    verifyDmxPurchaseReceipt(provider, config, buyer, quantity, hash, { ...receipt, logs }, required);
  const batch = [...group([10, 11], other), ...group([12]), ...group(cardIds), ...group([13, 14, 15])];
  assert.deepEqual(dmxReceiptGroups(config, buyer, {...receipt, logs: batch}), [[12], cardIds, [13, 14, 15]]);
  assert.deepEqual(dmxReceiptGroups(config, buyer, {...receipt, logs: [...batch, ...group([21, 22])]}), [[12], cardIds, [13, 14, 15], [21, 22]]);
  assert.equal(dmxReceiptGroups(config, buyer, {...receipt, logs: [...batch, transfer(18, buyer)]}), null);
  assert.deepEqual((await verify(batch, 2))?.cardIds, cardIds);
  assert.deepEqual((await verify(batch, 1))?.cardIds, [12]);
  assert.equal(await verify([...batch, ...group([21, 22])], 2), undefined);
  await assert.rejects(verify([...batch, ...group([21, 22])], 2, true), /verify the purchased cards/);
  assert.equal(await verify([...group(cardIds), sale], 2), undefined);
  assert.equal(await verify([...group(cardIds), transfer(18, buyer)], 2), undefined);
  assert.deepEqual((await verify(group([12]), 2))?.cardIds, []);
});

test('shared relayer replacements credit a matching envelope and leave an unrelated matching purchase unresolved', async () => {
  const relayer = '0x' + '8'.repeat(40);
  const replacementHash = '0x' + '9'.repeat(64);
  const original = { hash, from: relayer, to: buyer, input: '0xaabbccdd', value: '0x00', nonce: '0x3', chainId: '0xaa36a7', gasPrice: '0x1' };
  let input = original.input;
  let value = '0x0';
  let to = buyer;
  let originalVisible = true;
  let status = '0x0';
  let logs: EthereumLog[] = [];
  let indexed: EthereumLog[] | null = [];
  let originalMined = false;
  let logsBloom: string | undefined;
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    const arg = Array.isArray(params) ? params[0] : null;
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return arg === hash && !originalMined ? null : { ...receipt, transactionHash: arg, status, logs, logsBloom };
    if (method === 'eth_getTransactionByHash') return originalVisible ? original : null;
    if (method === 'eth_getLogs') {
      assert.deepEqual(arg, { blockHash, address: controller, topics: [topic, wordAddress(buyer)] });
      return indexed;
    }
    if (method === 'eth_getTransactionCount' && Array.isArray(params)) {
      assert.equal(params[0], relayer);
      return BigInt(String(params[1])) >= 32n ? '0x4' : '0x3';
    }
    if (method === 'eth_getBlockByNumber' && Array.isArray(params) && params[1] === true) {
      return { number: '0x20', hash: blockHash, transactions: [{ ...original, hash: replacementHash, input, value, to, gasPrice: '0x2' }] };
    }
    if (method === 'eth_getBlockByNumber') return arg === 'finalized' ? { number: '0x30' } : { hash: blockHash };
    throw new Error(method);
  } };
  const originalIdentity = await dmxPurchaseReceipt(provider, config, buyer, purchase);
  assert.equal(originalIdentity?.sender, relayer);
  assert.equal(originalIdentity?.nonce, '0x3');
  assert.match(originalIdentity?.envelopeHash ?? '', /^0x[0-9a-f]{64}$/);
  saveDmxPurchase(scope, hash, { ...purchase, ...originalIdentity });
  const [restored] = dmxPurchases(scope);
  originalVisible = false;
  const speedup = await dmxPurchaseReceipt(provider, config, buyer, restored);
  assert.equal(speedup?.replacementHash, replacementHash);
  assert.equal(speedup?.settled, true);
  assert.equal(speedup?.failed, true);
  input = '0x1122';
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.failed, false);
  input = original.input; value = '0x1';
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.failed, false);
  value = '0x0'; to = relayer;
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.failed, false);
  status = '0x1';
  logs = receipt.logs;
  const unrelated = await dmxPurchaseReceipt(provider, config, buyer, restored);
  assert.deepEqual(unrelated?.cardIds, []);
  assert.equal(unrelated?.settled, true);
  assert.equal(unrelated?.consumedBy, replacementHash);
  assert.equal(unrelated?.replacementHash, undefined);
  to = original.to;
  const delivered = await dmxPurchaseReceipt(provider, config, buyer, restored);
  assert.equal(delivered?.replacementHash, replacementHash);
  assert.equal(delivered?.settled, true);
  assert.deepEqual(delivered?.cardIds, cardIds);

  logs = [{ address: buyer, topics: [], data: '0x' }];
  const missing = await dmxPurchaseReceipt(provider, config, buyer, restored);
  assert.equal(missing?.failed, true);
  assert.equal(missing?.settled, true);
  assert.deepEqual(missing?.cardIds, []);
  indexed = [{ ...sale, blockHash, transactionHash: replacementHash }];
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.settled, false);
  indexed = null;
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.settled, false);
  indexed = [];
  logs = [transfer(cardIds[0], buyer)];
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.settled, false);
  logs = [{ ...sale, removed: true }];
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.settled, false);
  logs = [...receipt.logs, ...receipt.logs];
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, restored))?.settled, false);

  originalMined = true; originalVisible = true; logs = [];
  const originalFailure = await dmxPurchaseReceipt(provider, config, buyer, purchase);
  assert.equal(originalFailure?.failed, true);
  assert.equal(originalFailure?.settled, true);
  assert.deepEqual(originalFailure?.cardIds, []);
  indexed = null;
  logsBloom = '0x' + '00'.repeat(256);
  assert.equal((await dmxPurchaseReceipt(provider, config, buyer, purchase))?.failed, true);
  logsBloom = '0x' + 'ff'.repeat(256);
  assert.equal(await dmxPurchaseReceipt(provider, config, buyer, purchase), undefined);
});

test('the recovery form separates batch numbers, earlier orders and verified cancellations', async () => {
  const { DmxRecoveryForm } = await import('../../../src/ethereum/DmxRecoveryForm.tsx');
  const { act } = await import('@testing-library/react');
  const calls: unknown[] = [];
  const previous = '0x' + '6'.repeat(64);
  const request = {
    intent: {id: 'current', firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: 1000},
    earlier: [{hash: previous, quantity: 1, selection: hash + '#2'}, {hash: manualTarget, selection: hash + '#1'}], tracked: undefined,
  };
  const view = render(createElement(DmxRecoveryForm, {request, buyer, chainId: config.chainId, provider: null, suspended: false, verify: async (action, confirmation) => {
    calls.push({action, confirmation});
    if (action.kind === 'cancelled' && !confirmation) return {kind: 'cancelled', hash: action.hash};
  }}));
  const changeMode = (value: string) => fireEvent.change(view.getByRole('combobox', {name: 'What happened?'}), {target: {value}});
  const click = async (name: string) => act(async () => { fireEvent.click(view.getByRole('button', {name})); });
  changeMode('earlier');
  assert.equal((view.getByLabelText('Transaction hash') as HTMLInputElement).value, hash);
  assert.equal((view.getByLabelText(/Purchase number in batch/) as HTMLInputElement).value, '2');
  await click('Save earlier payment');
  assert.deepEqual(calls.pop(), {action: {kind: 'earlier', hash, original: previous, ordinal: 2}, confirmation: undefined});
  fireEvent.change(view.getByLabelText('Earlier order'), {target: {value: manualTarget}});
  assert.ok(view.getByText(hash + '#1'));
  assert.equal(view.queryByRole('textbox'), null);
  await click('Remove earlier selection');
  assert.deepEqual(calls.pop(), {action: {kind: 'remove', original: manualTarget}, confirmation: undefined});
  changeMode('cancelled');
  assert.equal(view.queryByLabelText(/Purchase number in batch/), null);
  fireEvent.change(view.getByLabelText('Cancellation hash'), {target: {value: hash}});
  await click('Verify cancellation');
  assert.match((await view.findByRole('alert')).textContent ?? '', /charge you twice/);
  const action = {kind: 'cancelled', hash, original: undefined};
  assert.deepEqual(calls.pop(), {action, confirmation: undefined});
  await click('Back');
  assert.equal(calls.length, 0);
  await click('Verify cancellation');
  await click('Confirm and close request');
  assert.deepEqual(calls.pop(), {action, confirmation: {kind: 'cancelled', hash}});
});

test('a settled earlier order requires explicit reselection before editing another order', async () => {
  const { act } = await import('@testing-library/react');
  const intent = {id: 'pending', firstBlock: 30, nonceFloor: '0x1', quantity: 1, submittedAt: Date.now()};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  const first = {...purchase, hash: blockHash, submittedAt: 2000, manualPaymentFor: manualTarget};
  const second = {...purchase, hash: '0x' + 'b'.repeat(64), manualPaymentFor: hash};
  saveDmxPurchase(scope, manualTarget, {...purchase, hash: manualTarget});
  saveDmxPurchase(scope, hash, purchase);
  saveDmxPurchase(scope, first.hash, first);
  saveDmxPurchase(scope, second.hash, second);
  const {view, queryClient} = soldOutRecoveryPage({request: async ({method}) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') return null;
    assert.fail(method);
  }});
  try {
    fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
    fireEvent.change(await view.findByRole('combobox'), {target: {value: 'earlier'}});
    const order = view.getByLabelText('Earlier order') as HTMLSelectElement;
    assert.equal(order.value, manualTarget);
    await act(async () => { saveDmxPurchase(scope, first.hash, {...first, settled: true, blockHash, cardIds}); });
    fireEvent.click(view.getByText('Remove earlier selection'));
    await view.findByText(/No matching editable earlier purchase/);
    assert.equal(order.value, '');
    assert.ok(!view.queryByText('Remove earlier selection'));
    assert.ok(!view.queryByText('Save earlier payment'));
    assert.ok(dmxPurchases(scope).some(row => row.hash === second.hash));
    fireEvent.change(order, {target: {value: hash}});
    assert.equal((view.getByLabelText('Transaction hash') as HTMLInputElement).value, second.hash);
    assert.ok(view.getByText('Remove earlier selection'));
  } finally { view.unmount(); queryClient.clear(); }
});
