import assert from 'node:assert/strict';
import test, { after, afterEach, mock } from 'node:test';
import { createElement } from 'react';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { DMX_SALE_PATHS, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { ETHEREUM_EVENT_TOPICS, encodeAbi, encodeCall, type EthereumLog } from '../shared/ethereum/abi.ts';
import type { EthereumWallet } from '../src/ethereum/useEthereum111k.ts';
import { dmxBuy, dmxPurchaseGas, dmxPurchaseReceipt, dmxPurchases, dmxReceiptPurchaseQuantities, fetchDmxInventory, reconcileDmxOwnership, saveDmxPurchase, verifyDmxPurchaseReceipt, type DmxPurchase } from '../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../src/ethereum/dmxSubmission.ts';
import { resolveAppRoute } from '../src/routes.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';
import { installBrowserLocks } from './helpers/browserLocks.ts';

const { dom } = setupFrontendDom();
const locks = new Set<string>();
Object.defineProperty(navigator, 'locks', { configurable: true, value: {
  async request<T>(name: string, _options: unknown, callback: (lock: object | null) => Promise<T>) {
    if (locks.has(name)) return callback(null);
    locks.add(name);
    try { return await callback({ name }); } finally { locks.delete(name); }
  },
} });
const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { default: DmxSalePage } = await import('../src/ethereum/DmxSalePage.tsx');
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

test('only the exact Sepolia purchase route activates the sale; quantity-only calldata uses the exact price', () => {
  assert.equal(resolveAppRoute({ pathname: '/divination_machina_x_testnet' }).ethereumDropId, 'divination_machina_x_testnet');
  assert.equal(resolveAppRoute({ pathname: '/divination_machina_x' }).kind, 'upcoming');
  assert.equal(resolveAppRoute({ pathname: '/nfc' }).kind, 'nfc');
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

test('owner lookup merges pages and expected IDs in bounded batches and rejects receipt IDs', async () => {
  const expected = Array.from({ length: 17 }, (_, index) => 101 + index);
  const paths: URL[] = [];
  mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    paths.push(url);
    const ids = url.searchParams.get('expectedIds')?.split(',').map(Number) ?? [];
    return Response.json({ items: [...ids, ...(url.searchParams.get('cursor') ? [7] : [8])].map(tokenId => ({ tokenId })),
      nextCursor: paths.length === 1 ? 'next' : null, observedBlock: paths.length === 2 ? 105 : 106 });
  });
  const ids = await fetchDmxInventory(buyer, expected, new AbortController().signal);
  assert.deepEqual(new Set(ids.ids), new Set([7, 8, ...expected]));
  assert.equal(ids.observedBlock, 105);
  assert.deepEqual(paths.map(url => url.searchParams.get('expectedIds')?.split(',').length ?? 0), [15, 2]);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => Response.json({ items: [{ tokenId: 1000000 }], nextCursor: null, observedBlock: 25 }));
  await assert.rejects(fetchDmxInventory(buyer, [], new AbortController().signal), /Invalid Sepolia card inventory/);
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
      if (method === 'eth_getBlockByNumber') return { hash: blockHash, number: '0x21' };
      throw new Error(method);
    } } };
  mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === DMX_SALE_PATHS.config) return Response.json(config);
    assert.equal(url.pathname, DMX_SALE_PATHS.inventory);
    if (!available) return Response.json({}, { status: 503 });
    const ids = url.searchParams.get('wallet') === buyer ? ownedIds : [];
    return Response.json({ items: ids.map(tokenId => ({ tokenId })), nextCursor: null, observedBlock });
  });
  const inventory = { inventoryItems: [{ id: 'other', kind: 'dude' as const, name: 'Existing item', dropId: 'dude', image: '/old.png' }],
    selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null,
    revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  const page = (queryClient: InstanceType<typeof QueryClient>, value: EthereumWallet) => createElement(QueryClientProvider, { client: queryClient },
    createElement(DmxSalePage, { header: null, wallet: value, inventory, blocked: false, suspended: false, showToast() {} }));
  const mount = (queryClient: InstanceType<typeof QueryClient>) => render(page(queryClient, wallet));
  const first = client();
  let view = mount(first);
  fireEvent.change(await view.findByRole('slider'), { target: { value: '2' } });
  assert.ok(view.container.querySelector('img[src="https://cdn.lil.org/nft/dmx/vending.webp"]'));
  fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => assert.equal(dmxPurchases(scope).length, 1));
  assert.equal(sent?.data, encodeCall('buy(uint256)', ['uint256'], [2]));
  assert.equal(BigInt(sent!.gas), dmxPurchaseGas(200_000n));
  assert.ok(BigInt(sent!.gas) > 200_000n);
  assert.equal(view.queryByLabelText('Card #63'), null);
  view.unmount(); first.clear();
  mined = true;
  const second = client();
  view = mount(second);
  await waitFor(() => assert.deepEqual(dmxPurchases(scope)[0]?.cardIds, cardIds));
  const inventoryMedia = () => Array.from(view.container.querySelectorAll('.inventory__media [aria-label],.inventory__media img'))
    .map(el => el.getAttribute('aria-label') || el.getAttribute('alt')).filter(Boolean);
  await waitFor(() => assert.deepEqual(inventoryMedia(), ['Card #63', 'Card #27', 'Existing item']));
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
      if (url.pathname === DMX_SALE_PATHS.config) return Response.json({ ...config, ...stock });
      assert.equal(url.pathname, DMX_SALE_PATHS.inventory);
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
  const provider = { request: async ({ method }: { method: string }) => {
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
    if (method === 'eth_getBlockByNumber') return { number: '0x2d', hash: blockHash };
    if (method === 'eth_getLogs') assert.fail('Identical external purchases must never resolve a hashless intent automatically.');
    if (method === 'eth_getTransactionByHash') return { hash, from: buyer, to: controller, nonce: '0x2', chainId: '0xaa36a7',
      input: encodeCall('buy(uint256)', ['uint256'], [2]), value: dmxBuy(config, 2).value };
    if (method === 'eth_getTransactionReceipt') return receipt;
    throw new Error(method);
  } };
  const buy = (recover: () => string | null) => submitDmxPurchase({ scope, config, quantity: 2, wallet: () => ({ address: buyer, provider }), check() {}, recover });
  await assert.rejects(buy(() => null), /Check your wallet activity/);
  const savedId = readDmxIntent(scope)?.id;
  assert.ok(savedId);
  await assert.rejects(buy(() => null), /Check your wallet activity/);
  assert.equal(readDmxIntent(scope)?.id, savedId);
  assert.equal(await buy(() => hash), false);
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
      case 'eth_getBlockByNumber': return Array.isArray(params) && params[0] === 'finalized' ? { number: '0x22' } : { hash: canonical };
      default: throw new Error(method);
    }
  } };
  const recover = () => submitDmxPurchase({scope, config, quantity: 2, wallet: () => ({address: buyer, provider}),
    check() {}, recover: () => hash});
  await assert.rejects(recover(), /Check your wallet activity/);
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
  assert.equal(await recover(), false);
  assert.equal(readDmxIntent(scope), null);
  assert.equal(sends, 1);
  const recovered = dmxPurchases(scope).find(row => row.requestId === savedIntent.id);
  assert.ok(recovered);
  assert.equal(recovered.nonce, nonce);
  assert.deepEqual((await dmxPurchaseReceipt(provider, config, buyer, recovered))?.cardIds, cardIds);
});

test('definite rejection clears the guard, ambiguous retry requires a separate decision and fresh mint', async () => {
  let dispatched = 0;
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_blockNumber') return '0x10';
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
  const buy = (answer: string | null = null) => submitDmxPurchase({ scope, config, quantity: 2, wallet: () => ({ address: buyer, provider }), check() {}, recover: () => answer });
  await assert.rejects(buy(), /Rejected/);
  assert.equal(readDmxIntent(scope), null);
  await assert.rejects(buy(), /Check your wallet activity/);
  await assert.rejects(buy('NOT SENT'), /Choose Mint again/);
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
  mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname === DMX_SALE_PATHS.config ?
    Response.json(config) : Response.json({ items: [], nextCursor: null, observedBlock: 24 }));
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  const notices: string[] = [];
  const queryClient = client();
  const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(DmxSalePage, {
    header: null, wallet, inventory, suspended: false, blocked: false, showToast: message => notices.push(message),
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

function mountReceiptPoll(readReceipt: () => Promise<unknown>, onCanonicalRead = () => {}) {
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return readReceipt();
    if (method === 'eth_getTransactionByHash') return null;
    if (method === 'eth_getBlockByNumber') {
      if (Array.isArray(params) && params[0] === 'finalized') return { number: '0x30' };
      onCanonicalRead();
      return { hash: blockHash };
    }
    throw new Error('Unexpected poll RPC ' + method);
  } };
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname === DMX_SALE_PATHS.config ?
    Response.json(config) : Response.json({ items: [], nextCursor: null, observedBlock: 30 }));
  const notices: string[] = [];
  const queryClient = client();
  const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(DmxSalePage, {
    header: null, wallet, inventory, suspended: false, blocked: false, showToast: message => notices.push(message),
  })));
  return { notices, queryClient, close: () => { view.unmount(); queryClient.clear(); } };
}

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

for (const outcome of ['finalized', 'deleted', 'aborted'] as const) {
  test(`a queued receipt commit skips an order ${outcome} during recovery`, async t => {
    const manager = installBrowserLocks(t);
    const requested = t.mock.method(manager, 'request');
    const lockCountsDuringRpc: number[] = [];
    const lockName = 'ethereum111k-submission:' + scope;
    const release = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<void>();
    const { runEthereumOperation } = await import('../src/ethereum/state.ts');
    const saved = outcome === 'finalized' ? { ...newerReceipt, settled: true } : outcome === 'deleted' ? null : purchase;
    saveDmxPurchase(scope, hash, purchase);
    const recovery = runEthereumOperation(scope, 'DMX recovery', async () => {
      holding.resolve();
      await release.promise;
      if (outcome !== 'aborted') saveDmxPurchase(scope, hash, saved);
    });
    await holding.promise;
    const poll = mountReceiptPoll(async () => {
      lockCountsDuringRpc.push(requested.mock.callCount());
      return { ...receipt, status: '0x0', logs: [] };
    }, () => { lockCountsDuringRpc.push(requested.mock.callCount()); });
    try {
      await waitFor(() => assert.equal(requested.mock.callCount(), 2));
      assert.deepEqual(requested.mock.calls.map(call => call.arguments[0]), [lockName, lockName]);
      assert.deepEqual(lockCountsDuringRpc, [1, 1]);
      assert.deepEqual(dmxPurchases(scope), [purchase]);
      if (outcome === 'aborted') await poll.queryClient.cancelQueries({ queryKey: receiptKey });
      release.resolve();
      await recovery;
      await manager.request(lockName, () => {});
      if (outcome !== 'aborted') await waitFor(() => assert.equal(poll.queryClient.getQueryState(receiptKey)?.status, 'success'));
      assert.deepEqual(dmxPurchases(scope), saved ? [saved] : []);
      assert.deepEqual(poll.notices, []);
    } finally {
      release.resolve();
      await recovery;
      poll.close();
    }
  });
}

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

test('the existing mint button recovers a hashless request on a sold-out page and tracks intent changes', async () => {
  const storage = await import('../src/ethereum/state.ts');
  const { act } = await import('@testing-library/react');
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    assert.fail('Recovery acknowledgement must not send, estimate, or infer a purchase.');
  } };
  const wallet: EthereumWallet = { address: buyer, provider, ready: true, status: 'connected', providerAvailability: 'available', wallets: [],
    error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {} };
  const inventory = { inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const };
  mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname === DMX_SALE_PATHS.config ?
    Response.json({ ...config, remaining: 0 }) : Response.json({ items: [], nextCursor: null, observedBlock: 30 }));
  const prompt = mock.method(window, 'prompt', () => 'NOT SENT');
  const queryClient = client();
  const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(DmxSalePage, {
    header: null, wallet, inventory, suspended: false, blocked: false, showToast() {},
  })));
  try {
    await view.findByText('Sold out');
    await act(async () => { storage.writeEthereumStorage(scope + ':purchase:wallet-intent',
      { id: crypto.randomUUID(), firstBlock: 30, nonceFloor: '0x0', quantity: 2, submittedAt: Date.now() }, true); });
    const check = await view.findByRole('button', { name: /Check previous mint/i });
    assert.equal(check.hasAttribute('disabled'), false);
    fireEvent.click(check);
    await waitFor(() => assert.equal(readDmxIntent(scope), null));
    assert.equal(prompt.mock.callCount(), 1);
    assert.equal(dmxPurchases(scope).length, 0);
    await waitFor(() => assert.equal(view.queryByRole('button', { name: /Check previous mint/i }), null));
  } finally { view.unmount(); queryClient.clear(); }
});

test('checkout stops before wallet dispatch if browser storage cannot persist an intent', async () => {
  let dispatched = false;
  const provider = { request: async ({ method }: { method: string }) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_estimateGas') return '0x10000';
    dispatched = true;
    return hash;
  } };
  mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Storage full'); });
  await assert.rejects(submitDmxPurchase({ scope, config, quantity: 1, wallet: () => ({ address: buyer, provider }),
    check() {}, recover: () => null }), /Enable browser storage/);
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
  assert.deepEqual(dmxReceiptPurchaseQuantities(config, buyer, {...receipt, logs: batch}), [1, 2, 3]);
  assert.deepEqual(dmxReceiptPurchaseQuantities(config, buyer, {...receipt, logs: [...batch, ...group([21, 22])]}), [1, 2, 3, 2]);
  assert.equal(dmxReceiptPurchaseQuantities(config, buyer, {...receipt, logs: [...batch, transfer(18, buyer)]}), null);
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
