import assert from 'node:assert/strict';
import test, { after, afterEach, mock } from 'node:test';
import { createElement } from 'react';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { DMX_SALE_PATHS, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { ETHEREUM_EVENT_TOPICS, encodeAbi, encodeCall } from '../shared/ethereum/abi.ts';
import type { EthereumWallet } from '../src/ethereum/useEthereum111k.ts';
import { dmxBuy, dmxPurchaseGas, dmxPurchaseReceipt, dmxPurchases, fetchDmxInventory, reconcileDmxOwnership } from '../src/ethereum/dmxSale.ts';
import { resolveAppRoute } from '../src/routes.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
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
    return Array.isArray(params) && params[0] === 'finalized' ? { number: '0x22' } : { hash: canonicalHash };
  } };
  const read = () => dmxPurchaseReceipt(provider, config, buyer, purchase, 2000);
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
  assert.deepEqual(paths.map(url => url.searchParams.get('expectedIds')?.split(',').length ?? 0), [15, 0, 2]);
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

test('a finalized sender nonce resolves a sped-up purchase or cancellation and unknown orphan hashes retire', async () => {
  const replacementHash = '0x' + '9'.repeat(64);
  let originalVisible = true;
  let nonceConsumed = false;
  let cancelled = false;
  let sentRequests = 0;
  const tx = (txHash: string) => ({ hash: txHash, from: buyer, to: controller, nonce: '0x3', chainId: '0xaa36a7',
    input: encodeCall('buy(uint256)', ['uint256'], [purchase.quantity]), value: dmxBuy(config, purchase.quantity).value });
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    const arg = Array.isArray(params) ? params[0] : null;
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getTransactionReceipt') return arg === replacementHash ? { ...receipt, transactionHash: replacementHash } : null;
    if (method === 'eth_getTransactionByHash') return arg === replacementHash || originalVisible ? tx(String(arg)) : null;
    if (method === 'eth_getBlockByNumber') return arg === 'finalized' ? { number: '0x28' } : { hash: blockHash };
    if (method === 'eth_getTransactionCount') return nonceConsumed ? '0x4' : '0x3';
    if (method === 'eth_getLogs') return cancelled ? [] : [{ transactionHash: replacementHash }];
    if (method === 'eth_sendTransaction') sentRequests++;
    throw new Error(method);
  } };
  const pending = await dmxPurchaseReceipt(provider, config, buyer, purchase, 2000);
  assert.equal(pending?.nonce, '0x3');
  assert.equal(pending?.settled, false);
  const tracked = { ...purchase, ...pending };
  originalVisible = false;
  nonceConsumed = true;
  const replacement = await dmxPurchaseReceipt(provider, config, buyer, tracked, 3000);
  assert.equal(replacement?.replacementHash, replacementHash);
  assert.deepEqual(replacement?.cardIds, cardIds);
  assert.equal(replacement?.settled, true);
  cancelled = true;
  const cancellation = await dmxPurchaseReceipt(provider, config, buyer, tracked, 3000);
  assert.deepEqual(cancellation?.cardIds, []);
  assert.equal(cancellation?.settled, true);
  const orphan = await dmxPurchaseReceipt(provider, config, buyer, purchase, 1000 + 24 * 60 * 60_000);
  assert.equal(orphan?.settled, true);
  assert.equal(sentRequests, 0);
});
