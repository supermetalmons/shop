import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement } from 'react';
import { encodeAbi, encodeCall, ETHEREUM_EVENT_TOPICS } from '../../../shared/ethereum/abi.ts';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DMX_DISCOUNT_PATH, dmxDiscountLeaf, type DmxDiscountQuote } from '../../../shared/ethereum/dmxDiscounts.ts';
import v2 from '../../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import { dmxSalePaths, DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI, type DmxSaleChainId, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxControllerScope, dmxEnvelopeHash, dmxPurchaseReceipt, dmxPurchases, fetchDmxSaleConfig, saveDmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { hasDmxIntent } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { mintAvailabilityText, setupFrontendDom } from '../../helpers/frontendDom.ts';

const {dom} = setupFrontendDom();
const {act, cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react');
const {QueryClient, QueryClientProvider} = await import('@tanstack/react-query');
const {SalePageWithFeedback, visibleToast, watchToastTimer} = await import('../../helpers/dmxSalePage.tsx');
afterEach(() => {cleanup(); window.localStorage.clear();});
after(() => dom.window.close());

const buyer = '0x' + '1'.repeat(40);
const controller = '0x' + '2'.repeat(40);
const config: DmxSaleConfig = {chainId: 11155111, collectionAddress: '0x' + '3'.repeat(40), controllerAddress: controller,
  priceWei: '1000000000000000', maxQuantity: 15, remaining: 499, saleOpen: true};
const uint256Max = (1n << 256n) - 1n;
const maxUnitPrice = uint256Max / 15n;
const newPrice = '1000000000000001';

test('the sale config accepts canonical prices up to the maximum safe batch price and permits zero only while closed', async t => {
  let quote: unknown = maxUnitPrice.toString();
  let saleOpen = true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({...config, priceWei: quote, saleOpen}));
  const read = () => fetchDmxSaleConfig(new AbortController().signal);
  for (const valid of [maxUnitPrice.toString(), newPrice, '1']) {
    quote = valid;
    assert.equal((await read()).priceWei, valid);
  }
  for (const invalid of [(maxUnitPrice + 1n).toString(), uint256Max.toString(), (uint256Max + 1n).toString(), '-1', '01', '00', '+1', ' 1', '1 ', '1.0', '1e3', '0x01', '', 1, '0']) {
    quote = invalid;
    await assert.rejects(read(), `Invalid open price: ${JSON.stringify(invalid)}`);
  }
  saleOpen = false;
  assert.equal((await read()).priceWei, '0');
});

function mountCheckout(t: TestContext, initialPrice: string, chainId: DmxSaleChainId = 11155111, beforeConfig?: (chainId: DmxSaleChainId) => Promise<void>,
  v3?: { quote: () => unknown; paused?: boolean; tx?: unknown; receipt?: unknown; missingBlock?: string; inventory?: (expected: number[]) => number[] }) {
  installBrowserLocks(t);
  const state = {walletChain: '0xaa36a7', switches: [] as string[], priceWei: initialPrice, storefrontVisible: true, configReads: 0, estimates: 0, sent: [] as Array<{to: string; value: string; data: string; chainId: string}>,
    estimate: async () => '0x18000', send: async () => '0x' + '5'.repeat(64), receipt: null as unknown, blockHash: '0x' + '4'.repeat(64)};
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (v3 && url.pathname === DMX_DISCOUNT_PATH) {
      assert.equal(url.searchParams.get('wallet'), buyer);
      return Response.json(await v3.quote());
    }
    const mainnet = dmxSalePaths(1);
    const chain = url.pathname === mainnet.config || url.pathname === mainnet.inventory ? 1 : 11155111;
    if (url.pathname === dmxSalePaths(chain).config) {
      state.configReads++;
      if (beforeConfig) await beforeConfig(chain);
      const sale = chain === 1 ? {...config, chainId: chain, collectionAddress: DMX_MAINNET_COLLECTION, storefrontVisible: state.storefrontVisible} : config;
      return Response.json({...sale, priceWei: state.priceWei, ...(v3 && {v3: true, saleOpen: !v3.paused,
        stripeCheckout: {enabled: true, unitAmountCents: 19900}})});
    }
    assert.equal(url.pathname, dmxSalePaths(chain).inventory);
    const ids = v3?.inventory?.(url.searchParams.get('expectedIds')?.split(',').map(Number) ?? []) ?? (chain === 1 ? [17] : []);
    return Response.json({items: ids.map(tokenId => ({tokenId})), nextCursor: null, observedBlock: 30, observedBlockHash: '0x' + '4'.repeat(64)});
  });
  const wallet: EthereumWallet = {address: buyer, ready: true, status: 'connected', providerAvailability: 'available', wallets: [], error: null,
    connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {},
    provider: {request: async ({method, params}) => {
      switch (method) {
        case 'eth_accounts': return [buyer];
        case 'eth_chainId': return state.walletChain;
        case 'wallet_switchEthereumChain':
          assert.ok(Array.isArray(params)); state.walletChain = (params[0] as {chainId: string}).chainId;
          state.switches.push(state.walletChain); return null;
        case 'eth_getBlockByNumber':
          if (v3?.missingBlock && Array.isArray(params) && params[0] === v3.missingBlock) return null;
          return {number: '0x1e', hash: state.blockHash};
        case 'eth_getTransactionCount': return '0x1';
        case 'eth_estimateGas': state.estimates++; return state.estimate();
        case 'eth_sendTransaction':
          assert.ok(Array.isArray(params)); state.sent.push(params[0] as {to: string; value: string; data: string; chainId: string}); return state.send();
        case 'eth_getTransactionByHash': return typeof v3?.tx === 'function' && Array.isArray(params) ? v3.tx(params[0]) : v3?.tx ?? null;
        case 'eth_getTransactionReceipt': return typeof v3?.receipt === 'function' && Array.isArray(params) ? v3.receipt(params[0]) : v3?.receipt ?? state.receipt;
        default: throw new Error('Unexpected wallet request ' + method);
      }
    }}};
  const inventory = {inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const};
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  const notices: string[] = [];
  const page = (chainId: DmxSaleChainId, account?: EthereumWallet) => createElement(QueryClientProvider, {client}, createElement(SalePageWithFeedback,
    {chainId, header: null, wallet: account ?? wallet, inventory, suspended: false, blocked: false,
      showToast: account ? undefined : message => notices.push(message)}));
  const view = render(page(chainId));
  t.after(() => {view.unmount(); client.clear();});
  const mint = () => {
    const button = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]');
    assert.ok(button); return button;
  };
  const price = async (amount: string) => waitFor(() => assert.ok(mint().textContent?.includes(amount + ' ETH'), mint().textContent));
  const setWallet = (changes: Partial<EthereumWallet> = {}) => view.rerender(page(chainId, {...wallet, ...changes}));
  return {state, client, view, mint, price, notices, setWallet, changeChain: (chain: DmxSaleChainId) => view.rerender(page(chain))};
}

test('the purchase button displays every wei for both one card and a batch', async t => {
  const {price, view} = mountCheckout(t, '1');
  await price('0.000000000000000001');
  fireEvent.change(await view.findByRole('slider'), {target: {value: '15'}});
  await price('0.000000000000000015');
});

for (const chainId of [11155111, 1] as const) for (const changed of [false, true]) test(`a first-paint mint click on ${chainId} ${changed ? 'requires approval of a changed price' : 'submits at the verified quote'}`, async t => {
  const gate = Promise.withResolvers<void>();
  const initialPrice = chainId === 1 ? DMX_MAINNET_MINT_PRICE_WEI : config.priceWei;
  const {state, view, mint, price} = mountCheckout(t, changed ? (BigInt(initialPrice) + 1n).toString() : initialPrice, chainId, () => gate.promise);
  fireEvent.change(view.getByRole('slider'), {target: {value: '2'}});
  assert.equal(mint().disabled, false);
  await price(chainId === 1 ? '0.26' : '0.002');
  fireEvent.click(mint());
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
  await act(async () => gate.resolve());
  if (changed) {
    await price(chainId === 1 ? '0.260000000000000002' : '0.002000000000000002');
    assert.equal(state.estimates, 0);
    assert.equal(state.sent.length, 0);
    fireEvent.click(mint());
  }
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.equal(BigInt(state.sent[0].value), 2n * BigInt(state.priceWei));
});

test('a first-paint mainnet mint is cancelled when configuration reveals a hidden storefront', async t => {
  const gate = Promise.withResolvers<void>();
  const {state, view, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, () => gate.promise);
  fireEvent.click(mint());
  state.storefrontVisible = false;
  state.priceWei = newPrice;
  await act(async () => gate.resolve());
  await view.findByText('Mint unavailable');
  await waitFor(() => assert.equal(notices.at(-1), 'Minting is unavailable.'));
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
  assert.equal(mint().disabled, true);
});

test('a failed first config load can be retried with the Mint button', async t => {
  let offline = true;
  const {state, view, mint} = mountCheckout(t, config.priceWei, 11155111, async () => {
    if (offline) throw new Error('Network unavailable');
  });
  await view.findByText('Unavailable', {}, {timeout: 3500});
  assert.equal(mint().disabled, false);
  assert.equal(state.estimates, 0);
  offline = false;
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.equal(BigInt(state.sent[0].value), BigInt(config.priceWei));
});

test('closing the reveal restores the Mint button that initiated the pending payment', async t => {
  const gate = Promise.withResolvers<void>();
  const {view, mint} = mountCheckout(t, config.priceWei, 11155111, () => gate.promise);
  const opener = mint();
  opener.focus();
  fireEvent.click(opener);
  opener.blur();
  await act(async () => gate.resolve());
  const overlay = await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  const scope = `${dmxControllerScope(config)}:${buyer}`;
  const [purchase] = dmxPurchases(scope);
  await act(async () => saveDmxPurchase(scope, purchase.hash, {...purchase, settled: true, failed: true}));
  await view.findByText('This mint did not deliver any cards.');
  fireEvent.click(overlay);
  assert.ok(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}) === overlay);
  fireEvent.keyDown(overlay, {key: 'Escape'});
  await waitFor(() => assert.ok(document.activeElement === opener));
});

test('a mainnet wallet receives the vending reveal for its exact submitted purchase', async t => {
  const {state, view, mint, price} = mountCheckout(t, '130000000000000000', 1);
  await price('0.13');
  fireEvent.click(mint());
  const overlay = await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].chainId, '0x1');
  const scope = `${dmxControllerScope({...config, chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION})}:${buyer}`;
  const [purchase] = dmxPurchases(scope);
  assert.ok(purchase.hash);
  await act(async () => saveDmxPurchase(scope, purchase.hash, {...purchase, settled: true, failed: true}));
  assert.ok(await view.findByText('This mint did not deliver any cards.'));
  fireEvent.click(overlay);
  assert.ok(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}) === overlay);
  fireEvent.keyDown(overlay, {key: 'Escape'});
  assert.equal(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}), null);
});

async function openPendingMint(t: TestContext) {
  t.mock.method(document, 'hasFocus', () => true);
  const {state, view, mint, price, notices, client} = mountCheckout(t, config.priceWei);
  await price('0.001');
  fireEvent.click(mint());
  const overlay = await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  const scope = `${dmxControllerScope(config)}:${buyer}`;
  const [purchase] = dmxPurchases(scope);
  const refresh = () => act(async () => { await client.refetchQueries({queryKey: ['dmx-sale', 'receipts', scope], exact: true}); });
  return {state, view, notices, scope, purchase, overlay, refresh};
}

test('the first receipt check can report a revert immediately in a newly opened vending machine', async t => {
  t.mock.method(document, 'hasFocus', () => true);
  const {state, view, mint, price} = mountCheckout(t, config.priceWei);
  const transactionHash = '0x' + '7'.repeat(64);
  state.send = async () => transactionHash;
  state.receipt = {transactionHash, blockHash: '0x' + '4'.repeat(64), blockNumber: '0x20', logs: [], status: '0x0'};
  await price('0.001');
  fireEvent.click(mint());
  assert.ok(await view.findByText('This mint did not deliver any cards.'));
  assert.equal(visibleToast(), undefined);
});

test('an unavailable mint record is explained inline without queuing a guest checkout error', async t => {
  const {view, scope, purchase, notices} = await openPendingMint(t);
  act(() => saveDmxPurchase(scope, purchase.hash, null));
  assert.ok(view.getByText('Card delivery could not be verified. Check your wallet.').closest('.dmx-vending-error'));
  fireEvent.click(view.getByRole('button', {name: 'Close vending machine'}));
  assert.equal(visibleToast(), undefined);
  assert.deepEqual(notices, []);
});

test('the vending machine ignores a provisional failure from storage until a receipt verifies the same record', async t => {
  const {state, view, notices, scope, purchase, overlay, refresh} = await openPendingMint(t);
  const blockHash = '0x' + '4'.repeat(64);
  const failure = {...purchase, failed: true, blockNumber: 32, blockHash};
  act(() => saveDmxPurchase(scope, purchase.hash, failure));
  await refresh();
  assert.equal(view.queryByText('This mint did not deliver any cards.'), null);
  assert.equal(view.queryByRole('button', {name: 'Close vending machine'}), null);
  fireEvent.keyDown(overlay, {key: 'Escape'});
  assert.ok(overlay.isConnected);
  state.receipt = {transactionHash: purchase.hash, blockHash, blockNumber: '0x20', logs: [], status: '0x0'};
  await refresh();
  assert.ok(view.getByText('This mint did not deliver any cards.'));
  assert.equal(visibleToast(), undefined);
  act(() => { window.dispatchEvent(new window.Event('focus')); });
  assert.equal(view.queryByText('This mint did not deliver any cards.'), null);
  await refresh();
  assert.ok(view.getByText('This mint did not deliver any cards.'));
  fireEvent.click(view.getByRole('button', {name: 'Close vending machine'}));
  assert.ok(!overlay.isConnected);
  assert.deepEqual(notices, []);
  assert.equal(visibleToast(), undefined);
  await refresh();
  assert.equal(visibleToast(), 'The purchase did not deliver any cards.');
});

for (const outcome of ['pending', 'delivered']) {
  test(`the vending machine retracts a revert while the journal is busy after a reorg (${outcome})`, async t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const {state, view, notices, scope, purchase, overlay, refresh} = await openPendingMint(t);
    const transactionHash = purchase.hash;
    const blockNumber = '0x20';
    state.receipt = {transactionHash, blockNumber, blockHash: state.blockHash, status: '0x0', logs: []};
    await refresh();
    const close = () => view.queryByRole('button', {name: 'Close vending machine'});
    assert.ok(close());
    const previous = dmxPurchases(scope)[0];
    assert.partialDeepStrictEqual(previous, {failed: true, settled: false});
    const images = t.mock.setter(dom.window.HTMLImageElement.prototype, 'src');
    const requestedCard = () => images.mock.calls.some(call => call.arguments[0].endsWith('/cards/12.webp'));
    const wallet = encodeAbi(['address'], [buyer]);
    state.blockHash = '0x' + '6'.repeat(64);
    state.receipt = outcome === 'pending' ? null : {transactionHash, blockNumber, blockHash: state.blockHash, status: '0x1', logs: [
      {address: config.collectionAddress, topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [controller]), wallet,
        encodeAbi(['uint256'], [12])], data: '0x'},
      {address: controller, topics: ['0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])'))), wallet],
        data: encodeAbi(['uint256[]'], [[12]])},
    ]};
    await navigator.locks.request('dmx-journal:' + scope, async () => {
      await refresh();
      assert.deepEqual(dmxPurchases(scope)[0], previous);
      assert.ok(!view.queryByText('This mint did not deliver any cards.'));
      assert.ok(!close());
      assert.equal(requestedCard(), false);
      fireEvent.keyDown(overlay, {key: 'Escape'});
      assert.ok(overlay.isConnected);
    });
    await act(async () => { t.mock.timers.tick(1_000); });
    await waitFor(() => assert.equal(dmxPurchases(scope)[0].failed, false));
    assert.deepEqual(dmxPurchases(scope)[0].cardIds, outcome === 'delivered' ? [12] : []);
    assert.equal(requestedCard(), outcome === 'delivered');
    assert.ok(overlay.isConnected);
    assert.equal(visibleToast(), undefined);
    assert.deepEqual(notices, []);
  });
}

test('a settled failure waits for another mint’s vending machine to close and reports only once', async t => {
  const {notices, scope, purchase, overlay} = await openPendingMint(t);
  const earlier = {...purchase, hash: '0x' + '6'.repeat(64), requestId: 'earlier'};
  act(() => saveDmxPurchase(scope, earlier.hash, earlier));
  act(() => saveDmxPurchase(scope, earlier.hash, {...earlier, failed: true, settled: true}));
  assert.equal(visibleToast(), undefined);
  fireEvent.error(overlay.querySelector('img.dmx-mechanism__machine')!);
  const fadeToast = watchToastTimer(t);
  fireEvent.keyDown(overlay, {key: 'Escape'});
  assert.ok(!overlay.isConnected);
  assert.equal(visibleToast(), 'The purchase did not deliver any cards.');
  fadeToast();
  act(() => { window.dispatchEvent(new window.Event('focus')); });
  assert.equal(visibleToast(), undefined);
  assert.deepEqual(notices, []);
});

test('a stale mainnet mint button checks visibility again before sending', async t => {
  const {state, view, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1);
  await view.findByText(mintAvailabilityText('499 left'));
  const before = state.configReads;
  state.storefrontVisible = false;
  state.priceWei = newPrice;
  fireEvent.click(mint());
  await view.findByText('Mint unavailable');
  await waitFor(() => assert.equal(notices.at(-1), 'Minting is unavailable.'));
  assert.ok(state.configReads > before);
  assert.equal(mint().disabled, true);
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
});

const insufficientFunds = {code: -32000, message: 'insufficient funds for gas * price + value'};
const wrappedFundsError = {code: -32603, message: 'Internal JSON-RPC error.', data: {originalError: insufficientFunds}};
const mainnetScope = `${dmxControllerScope({...config, chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION})}:${buyer}`;

for (const [format, error] of [['plain', insufficientFunds], ['wrapped', wrappedFundsError]] as const) {
  test(`mainnet mint shows the ${format} wallet error when gas estimation rejects the purchase`, async t => {
    const {state, view, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1);
    state.estimate = async () => { throw error; };
    await view.findByText(mintAvailabilityText('499 left'));
    fireEvent.click(mint());
    await waitFor(() => assert.match(notices.at(-1) ?? '', /insufficient funds/i));
    assert.equal(state.estimates, 1);
    assert.equal(state.sent.length, 0);
    assert.equal(hasDmxIntent(mainnetScope), false);
    assert.deepEqual(dmxPurchases(mainnetScope), []);
  });
}

for (const error of [
  wrappedFundsError,
  {code: -32000, message: 'Invalid transaction hash returned by provider'},
  {code: -32000, message: 'Invalid sender in returned transaction receipt'},
  {code: -32000, message: 'Original transaction already submitted, insufficient funds for replacement'},
]) test(`mainnet mint opens recovery instead of sending again after ${error.message}`, async t => {
  const {state, view, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1);
  state.send = async () => { throw error; };
  await view.findByText(mintAvailabilityText('499 left'));
  fireEvent.click(mint());
  await waitFor(() => assert.ok(notices.length));
  assert.equal(hasDmxIntent(mainnetScope), true);
  assert.match(notices.at(-1) ?? '', /check your wallet activity before minting again/i);
  fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
  await view.findByRole('combobox', {name: 'What happened?'});
  assert.equal(state.sent.length, 1);
  assert.equal(hasDmxIntent(mainnetScope), true);
});

test('a pending first-paint Sepolia mint cannot follow a route change to mainnet at the same price', async t => {
  const gate = Promise.withResolvers<void>();
  const {state, view, mint, changeChain} = mountCheckout(t, config.priceWei, 11155111,
    chain => chain === 11155111 ? gate.promise : Promise.resolve());
  fireEvent.click(mint());
  assert.equal(mint().disabled, true);
  changeChain(1);
  await view.findByRole('img', {name: 'Card #17'});
  await act(async () => gate.resolve());
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.deepEqual(state.switches, []);
  assert.equal(state.estimates, 0);
  assert.deepEqual(state.sent, []);
});

test('connecting from the header and switching accounts do not replay a cancelled Mint connection', async t => {
  const {mint, view, setWallet} = mountCheckout(t, config.priceWei);
  const disconnected = {address: null, provider: null, status: 'disconnected'} as const;
  setWallet({...disconnected, connect: () => setWallet({...disconnected, status: 'connecting'})});
  await view.findByText(mintAvailabilityText('499 left'));
  const fade = watchToastTimer(t);
  fireEvent.click(mint());
  setWallet({...disconnected, error: 'Wallet connection was cancelled.'});
  assert.equal(visibleToast(), 'Wallet connection was cancelled.');
  fade();
  setWallet();
  assert.equal(visibleToast(), undefined);
  setWallet({address: '0x' + '4'.repeat(40)});
  assert.equal(visibleToast(), undefined);
});

test('a successful mint retry clears the old price warning after the reveal closes', async t => {
  const {state, view, mint, price, setWallet} = mountCheckout(t, config.priceWei);
  setWallet();
  await view.findByText(mintAvailabilityText('499 left'));
  state.priceWei = newPrice;
  fireEvent.click(mint());
  await price('0.001000000000000001');
  assert.match(visibleToast()!, /mint price changed/i);
  fireEvent.click(mint());
  const overlay = await view.findByRole('dialog');
  const scope = `${dmxControllerScope(config)}:${buyer}`;
  const [purchase] = dmxPurchases(scope);
  t.mock.getter(dom.window.HTMLImageElement.prototype, 'complete', () => true);
  t.mock.getter(dom.window.HTMLImageElement.prototype, 'naturalWidth', () => 128);
  await act(async () => saveDmxPurchase(scope, purchase.hash, {...purchase, settled: true, cardIds: [12]}));
  const knob = within(overlay).getByRole('button', {name: 'Insert a coin'});
  fireEvent.click(knob);
  await within(overlay).findByText('Turn the knob');
  for (let i = 0; i < 3; i++) fireEvent.click(knob);
  await within(overlay).findByRole('img', {name: 'Card #12'});
  fireEvent.click(overlay);
  await waitFor(() => assert.ok(!overlay.isConnected));
  assert.equal(visibleToast(), undefined);
});

test('a fresh changed quote requires a separate click and sends the newly displayed exact total', async t => {
  const {state, view, mint, price} = mountCheckout(t, config.priceWei);
  fireEvent.change(await view.findByRole('slider'), {target: {value: '2'}});
  await price('0.002');
  const reads = state.configReads;
  state.priceWei = newPrice;
  fireEvent.click(mint());
  await price('0.002000000000000002');
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.ok(state.configReads > reads);
  assert.equal(state.sent.length, 0);
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.equal(state.sent[0].to, controller);
  assert.equal(BigInt(state.sent[0].value), BigInt(newPrice) * 2n);
  assert.equal(state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [2]));
});

test('a cache price change during wallet gas estimation cancels dispatch', async t => {
  const {state, client, mint, price} = mountCheckout(t, config.priceWei);
  const estimation = Promise.withResolvers<string>();
  state.estimate = () => estimation.promise;
  await price('0.001');
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.estimates, 1));
  state.priceWei = newPrice;
  await act(async () => {client.setQueryData(['dmx-sale', 'config', 11155111], {...config, priceWei: newPrice});});
  assert.equal(client.getQueryData<DmxSaleConfig>(['dmx-sale', 'config', 11155111])?.priceWei, newPrice);
  await act(async () => {estimation.resolve('0x18000');});
  await price('0.001000000000000001');
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.equal(state.sent.length, 0);
  assert.equal(window.localStorage.getItem(`ethereum111k:dmx-sale:11155111:${config.collectionAddress}:${controller}:${buyer}:purchase:wallet-intent`), null);
});

test('mainnet batch checkout switches a Sepolia wallet to chain 1 and uses the mainnet config, inventory and journal', async t => {
  const {state, view, mint, price} = mountCheckout(t, newPrice, 1);
  assert.ok(await view.findByRole('img', {name: 'Card #17'}));
  fireEvent.change(await view.findByRole('slider'), {target: {value: '2'}});
  await price('0.002000000000000002');
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.deepEqual(state.switches, ['0x1']);
  assert.equal(state.sent[0].chainId, '0x1');
  assert.equal(state.sent[0].to, controller);
  assert.equal(state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [2]));
  assert.equal(BigInt(state.sent[0].value), 2n * BigInt(newPrice));
  const recorded = 'ethereum111k:dmx-sale:1:' + DMX_MAINNET_COLLECTION + ':' + controller + ':' + buyer + ':purchase:0x' + '5'.repeat(64);
  await waitFor(() => assert.ok(window.localStorage.getItem(recorded)));
  assert.ok(Object.keys(window.localStorage).every(key => !key.includes('dmx-sale:11155111:')));
});

test('an unsent mainnet request is reviewed on the correct network with the saved quote', async t => {
  const intent = {id: 'guarded', quantity: 2, unitPriceWei: '12000000000000000', submittedAt: Date.now(), firstBlock: 30, nonceFloor: '0x1'};
  const key = (chain: number, collection: string) => `ethereum111k:dmx-sale:${chain}:${collection}:${controller}:${buyer}:purchase:wallet-intent`;
  const mainnetKey = key(1, DMX_MAINNET_COLLECTION);
  const sepoliaKey = key(11155111, config.collectionAddress);
  window.localStorage.setItem(mainnetKey, JSON.stringify(intent));
  window.localStorage.setItem(sepoliaKey, JSON.stringify(intent));
  const {state, view} = mountCheckout(t, newPrice, 1);
  fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
  fireEvent.change(await view.findByRole('combobox', {name: 'What happened?'}), {target: {value: 'unsent'}});
  fireEvent.click(view.getByRole('button', {name: 'Review request'}));
  await view.findByRole('button', {name: 'Clear unsent request'});
  assert.equal(state.walletChain, '0x1');
  const dialog = view.getByRole('dialog');
  assert.match(dialog.textContent!, /Ethereum mainnet.*0\.024 ETH/);
  assert.ok(dialog.textContent!.includes(buyer));
  state.walletChain = '0xaa36a7';
  fireEvent.click(view.getByRole('button', {name: 'Clear unsent request'}));
  await view.findByText(/network changed/i);
  assert.equal(window.localStorage.getItem(mainnetKey), JSON.stringify(intent));
  assert.equal(state.walletChain, '0xaa36a7');
  fireEvent.click(view.getByRole('button', {name: 'Review request'}));
  fireEvent.click(await view.findByRole('button', {name: 'Clear unsent request'}));
  await waitFor(() => assert.equal(window.localStorage.getItem(mainnetKey), null));
  assert.equal(window.localStorage.getItem(sepoliaKey), JSON.stringify(intent));
  assert.deepEqual(state.switches, ['0x1', '0x1']);
  assert.equal(state.sent.length, 0);
});

function walletQuote(): DmxDiscountQuote {
  const offer = (tierId: number, maxQuantity: number, unitPriceWei: string) => ({
    tierId, maxQuantity, tierRemaining: maxQuantity, unitPriceWei, root: dmxDiscountLeaf(1, controller, tierId, buyer), proof: [],
  });
  return { chainId: 1, controllerAddress: controller, wallet: buyer, blockNumber: 30, blockHash: '0x' + '4'.repeat(64),
    revision: '7', allowance: 4, used: 1,
    remaining: 499, globalRemaining: 12, priceWei: DMX_MAINNET_MINT_PRICE_WEI,
    offers: [offer(0, 1, '65000000000000000'), offer(3, 3, '90000000000000000')] };
}

test('V3 shows only the best price for the selected quantity and saves the exact discounted purchase', async t => {
  const {view, state, mint} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: walletQuote});
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH.*0\.13 ETH/);
  fireEvent.change(view.getByRole('slider'), {target: {value: '2'}});
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.18 ETH.*0\.26 ETH/));
  assert.ok(view.getByRole('button', {name: /Checkout.*398/}));
  assert.doesNotMatch(view.container.textContent!, /discount|regular price|select 1 at/i);
  fireEvent.change(view.getByRole('slider'), {target: {value: '4'}});
  await view.findByRole('button', {name: /^Mint\s*0\.52 ETH$/});
  assert.doesNotMatch(view.container.textContent!, /discount|regular price|select 1 at/i);
  fireEvent.change(view.getByRole('slider'), {target: {value: '1'}});
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/));
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  const data = encodeCall('buyDiscounted(uint256,uint256,uint256,bytes32[])', ['uint256','uint256','uint256','bytes32[]'], [1, 0, '7', []]);
  assert.equal(state.sent[0].data, data);
  assert.equal(BigInt(state.sent[0].value), 65_000_000_000_000_000n);
  const [row] = dmxPurchases(mainnetScope);
  assert.equal(row.transaction?.data, data);
  assert.equal(row.transaction?.value, state.sent[0].value);
  assert.equal(row.discount?.revision, '7');
  assert.equal(row.discount?.tierId, 0);
});

test('V3 requires review after a tier change during gas estimation', async t => {
  const quote = walletQuote();
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  state.estimate = async () => { quote.revision = '8'; quote.offers.shift(); return '0x10000'; };
  fireEvent.click(mint());
  await waitFor(() => assert.match(notices.at(-1) ?? '', /offer changed/i));
  assert.equal(state.sent.length, 0);
  assert.equal(hasDmxIntent(mainnetScope), false);
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.09 ETH/));
});

test('V3 keeps the regular Mint button during a slow lookup and waits for approval of a new discount', async t => {
  const gate = Promise.withResolvers<DmxDiscountQuote>();
  const {view, state, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: () => gate.promise});
  await view.findByText(mintAvailabilityText('499 left'));
  const button = view.getByRole('button', {name: /^Mint\s*0\.13 ETH$/});
  assert.equal(mint().disabled, false);
  assert.doesNotMatch(view.container.textContent!, /discount|regular price|connect wallet/i);
  const labels = new Set<string | null>();
  const observer = new window.MutationObserver(() => labels.add(button.querySelector('.mint-panel__submit-text')!.textContent));
  observer.observe(button, {childList: true, characterData: true, subtree: true});
  t.after(() => observer.disconnect());
  button.focus();
  act(() => {
    fireEvent.click(button);
    button.blur();
  });
  assert.ok(document.activeElement === document.body);
  assert.equal(view.getByRole('button', {name: /^Mint\s*0\.13 ETH$/}), button);
  assert.equal(state.estimates, 0);
  await act(async () => gate.resolve(walletQuote()));
  await view.findByRole('button', {name: /Mint with discount for 0\.065 ETH/});
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.ok(document.activeElement === button);
  assert.deepEqual([...labels], ['Mint']);
  assert.equal(state.sent.length, 0);
  assert.equal(state.estimates, 0);
  assert.deepEqual(notices, []);
});

test('a newly available discount leaves focus on a control the buyer moved to', async t => {
  const gate = Promise.withResolvers<DmxDiscountQuote>();
  const {view, mint} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: () => gate.promise});
  await view.findByText(mintAvailabilityText('499 left'));
  mint().focus();
  fireEvent.click(mint());
  const other = document.createElement('button');
  view.container.append(other);
  other.focus();
  await act(async () => gate.resolve(walletQuote()));
  await view.findByRole('button', {name: /^Mint with discount/});
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.ok(document.activeElement === other);
});

test('V3 silently retries a failed proof on Mint without submitting a regular purchase', async t => {
  const quote = walletQuote();
  const root = quote.offers[0].root;
  quote.offers[0].root = quote.offers[1].root;
  const {view, state, mint, notices, client} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await waitFor(() => assert.equal(client.getQueryState(['dmx-sale', 'discounts', mainnetScope, quote.priceWei])?.status, 'error'));
  assert.equal(mint().disabled, false);
  assert.equal(view.getByRole('button', {name: /Checkout.*199/}).hasAttribute('disabled'), false);
  assert.doesNotMatch(view.container.textContent!, /discount|retry|regular price/i);
  quote.offers[0].root = root;
  fireEvent.click(view.getByRole('button', {name: /^Mint\s*0\.13 ETH$/}));
  await view.findByRole('button', {name: /Mint with discount for 0\.065 ETH/});
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.deepEqual(notices, []);
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
});

test('V3 releases Mint after repeated lookup failures and never falls back to the public price', async t => {
  const quote = walletQuote();
  let offline = false;
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => offline ? null : quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  offline = true;
  for (let i = 1; i <= 2; i++) {
    fireEvent.click(mint());
    await waitFor(() => assert.equal(notices.length, i));
    assert.match(notices.at(-1)!, /verify the mint price/i);
    assert.equal(mint().disabled, false);
    assert.ok(view.getByRole('button', {name: /^Mint\s*0\.13 ETH$/}));
    assert.doesNotMatch(view.container.textContent!, /discount|retry|regular price/i);
  }
  assert.equal(state.sent.length, 0);
  assert.equal(state.estimates, 0);
});

test('V3 continues the original Mint click when a slow lookup confirms the regular price', async t => {
  const quote = {...walletQuote(), used: 4, offers: []};
  const gate = Promise.withResolvers<DmxDiscountQuote>();
  const {view, state, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => gate.promise});
  await view.findByText(mintAvailabilityText('499 left'));
  fireEvent.click(view.getByRole('button', {name: /^Mint\s*0\.13 ETH$/}));
  assert.equal(state.estimates, 0);
  await act(async () => gate.resolve(quote));
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.doesNotMatch(view.container.textContent!, /discount|regular price/i);
  assert.equal(state.sent[0].data, encodeCall('buy(uint256)', ['uint256'], [1]));
  assert.equal(BigInt(state.sent[0].value), BigInt(quote.priceWei));
  assert.deepEqual(notices, []);
});

test('V3 rechecks the public price after estimating a regular mint', async t => {
  const {view, state, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: () => ({...walletQuote(), offers: []})});
  await view.findByText(mintAvailabilityText('499 left'));
  state.estimate = async () => { state.priceWei = '150000000000000000'; return '0x10000'; };
  fireEvent.click(mint());
  await waitFor(() => assert.match(notices.at(-1) ?? '', /price changed/i));
  assert.equal(state.sent.length, 0);
  assert.equal(hasDmxIntent(mainnetScope), false);
});

test('V3 keeps the quoted price without showing pending counts or allowance', async t => {
  const quote = walletQuote();
  const hash = '0x' + '4'.repeat(64);
  const row = {hash, submittedAt: Date.now(), quantity: 1, cardIds: [] as number[], settled: false,
    discount: {tierId: 0, revision: quote.revision, proof: [], unitPriceWei: quote.offers[0].unitPriceWei}};
  saveDmxPurchase(mainnetScope, hash, row);
  const {view, mint} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.doesNotMatch(view.container.textContent!, /pending|discount/i);
  assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/);
  await act(async () => saveDmxPurchase(mainnetScope, hash, {...row, discount: {...row.discount, tierId: 3, unitPriceWei: quote.offers[1].unitPriceWei}}));
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.doesNotMatch(view.container.textContent!, /pending|discount/i);
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/));
  await act(async () => saveDmxPurchase(mainnetScope, hash, {...row, cardIds: [17], blockNumber: 30,
    blockHash: '0x' + '4'.repeat(64), settled: true}));
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/);
});

function pendingDiscount() {
  const quote = walletQuote();
  const sale: DmxSaleConfig = {...config, chainId: 1, v3: true, collectionAddress: DMX_MAINNET_COLLECTION, priceWei: quote.priceWei};
  const discount = {tierId: 0, revision: quote.revision, proof: [], unitPriceWei: quote.offers[0].unitPriceWei};
  const transaction = dmxBuy(sale, 1, discount);
  const row = {hash: '0x' + '3'.repeat(64), submittedAt: Date.now(), quantity: 1, cardIds: [], settled: false,
    discount, transaction, unitPriceWei: discount.unitPriceWei};
  return {quote, sale, row};
}

for (const reason of ['old revision', 'insufficient tier capacity', 'sold out tier']) test(`V3 ignores an unfillable pending mint with ${reason}`, async t => {
  const {quote, sale, row} = pendingDiscount();
  if (reason === 'old revision') quote.revision = '8';
  if (reason === 'sold out tier') quote.offers.shift();
  const quantity = reason === 'insufficient tier capacity' ? 2 : 1;
  const saved = {...row, quantity, failed: false, transaction: dmxBuy(sale, quantity, row.discount)};
  saveDmxPurchase(mainnetScope, row.hash, saved);
  const {view, state, mint} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.equal(BigInt(state.sent[0].value), BigInt(quote.offers[0].unitPriceWei));
  assert.deepEqual(dmxPurchases(mainnetScope).find(p => p.hash === row.hash), saved);
});

for (const invalid of ['regular', 'discounted']) test(`V3 discount review scopes a malformed nonce to the ${invalid} order`, async t => {
  const {quote, sale, row} = pendingDiscount();
  const regular = {hash: '0x' + '6'.repeat(64), submittedAt: row.submittedAt - 1, transaction: dmxBuy(sale, 1),
    quantity: 1, cardIds: [], settled: false, unitPriceWei: sale.priceWei};
  for (const order of [regular, row]) saveDmxPurchase(mainnetScope, order.hash, order);
  const invalidHash = invalid === 'regular' ? regular.hash : row.hash;
  const tx = (hash: string) => ({...(hash === row.hash ? row.transaction : regular.transaction), chainId: '0x1', hash, from: buyer,
    nonce: hash === invalidHash ? '0x10000000000000000' : '0x1'});
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  const review = {name: 'I checked my wallet'};
  if (invalid === 'regular') await view.findByRole('button', review, {timeout: 4000});
  else {
    await waitFor(() => assert.match(notices.at(-1) ?? '', /verify your previous mint/i), {timeout: 4000});
    assert.equal(view.queryByRole('button', review), null);
  }
  assert.equal(state.sent.length, 0);
});

for (const cached of [false, true]) test(`V3 blocks a pending nonce ${cached ? 'conflicting with a legacy record' : 'seen only at the final lookup'}`, async t => {
  const {quote, row} = pendingDiscount();
  const saved = cached ? {...row, nonce: '0x1', sender: buyer} : row;
  saveDmxPurchase(mainnetScope, row.hash, saved);
  let reads = 0;
  const tx = () => !cached && ++reads === 1 ? null : {...row.transaction, hash: row.hash, chainId: '0x1', from: buyer, nonce: '0x2'};
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  await waitFor(() => assert.ok(notices.length), {timeout: 4000});
  assert.match(notices.at(-1) ?? '', /verify your previous mint/i);
  if (cached) assert.equal(dmxPurchases(mainnetScope)[0].nonce, '0x1');
  assert.equal(state.sent.length, 0);
});

for (const invalid of ['0x10000000000000000', '0x2', undefined]) {
  test(`V3 blocks a changed or invalid pending nonce before signing (${invalid})`, async t => {
    const {quote, row} = pendingDiscount();
    saveDmxPurchase(mainnetScope, row.hash, row);
    let nonce: string | undefined = '0x1';
    const tx = () => ({...row.transaction, hash: row.hash, chainId: '0x1', from: buyer, nonce});
    const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx});
    await view.findByRole('button', {name: /^Mint with discount/});
    fireEvent.click(mint());
    fireEvent.click(await view.findByRole('button', {name: 'I checked my wallet'}));
    state.estimate = async () => { nonce = invalid; return '0x10000'; };
    fireEvent.click(mint());
    await waitFor(() => assert.match(notices.at(-1) ?? '', /verify your previous mint/i));
    assert.equal(state.sent.length, 0);
    assert.equal(hasDmxIntent(mainnetScope), false);
  });
}

for (const retry of [false, true]) test(`V3 stops signing after a peer update during ${retry ? 'a receipt retry' : 'the final lookup'}`, async t => {
  const {quote, row, sale} = pendingDiscount();
  const second = '0x' + '6'.repeat(64);
  saveDmxPurchase(mainnetScope, second, {...row, hash: second});
  saveDmxPurchase(mainnetScope, row.hash, retry ? {...row, discount: undefined, unitPriceWei: sale.priceWei,
    transaction: dmxBuy(sale, 1), submittedAt: row.submittedAt + 1} : row);
  const lookup = Promise.withResolvers<null>();
  let reads = 0, changed = false;
  const {view, state, mint, notices, client} = mountCheckout(t, quote.priceWei, 1, undefined, {
    quote: () => quote,
    tx: (hash: string) => !retry && state.estimates && hash === row.hash && ++reads === 2 ? lookup.promise : null,
    receipt: async (hash: string) => {
      if (retry && hash === row.hash) {
        if (state.estimates && ++reads === 2) await lookup.promise;
        throw new Error('Unrelated RPC failure');
      }
      return changed && hash === second ?
        {transactionHash: hash, blockNumber: '0x1e', blockHash: quote.blockHash, status: '0x0', logs: []} : null;
    },
  });
  state.walletChain = '0x1';
  const receiptKey = ['dmx-sale', 'receipts', mainnetScope];
  client.setQueryDefaults(receiptKey, {retryDelay: 0});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  fireEvent.click(await view.findByRole('button', {name: 'I checked my wallet'}));
  fireEvent.click(mint());
  try {
    await waitFor(() => assert.equal(reads, 2));
    changed = true;
    const key = 'ethereum111k:' + mainnetScope + ':purchase:' + second;
    const updates = () => client.getQueryState(receiptKey)!.dataUpdateCount;
    const before = updates();
    if (retry) assert.equal(before, 0);
    window.localStorage.setItem(key, JSON.stringify({...row, hash: second, sender: buyer, nonce: '0x2'}));
    await act(async () => { window.dispatchEvent(new window.StorageEvent('storage', {key, storageArea: window.localStorage})); });
    if (!retry) await waitFor(() => assert.ok(updates() > before));
  } finally { lookup.resolve(null); }
  await waitFor(() => assert.ok(state.sent.length || notices.length > 1));
  assert.equal(state.sent.length, 0);
  assert.match(notices.at(-1) ?? '', /verify your previous mint/i);
});

for (const [conflict, nonces] of [
  ['two pending mints for one tier slot', ['0x1', '0x2']],
  ['a pending hash with an already consumed nonce', ['0x0']],
] as const) {
  test(`V3 requires review and never raises the quoted price for ${conflict}`, async t => {
    const {quote, row} = pendingDiscount();
    quote.allowance = 2;
    quote.used = 2 - nonces.length;
    quote.offers[1].maxQuantity = quote.allowance - quote.used;
    const hashes = [row.hash, '0x' + '6'.repeat(64)].slice(0, nonces.length);
    for (const hash of hashes) saveDmxPurchase(mainnetScope, hash, {...row, hash});
    const tx = (hash: string) => ({hash, chainId: '0x1', from: buyer, to: controller,
      input: row.transaction.data, value: row.transaction.value, nonce: nonces[hashes.indexOf(hash)],
      blockNumber: null, blockHash: null});
    const {view, state, mint} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx});
    await view.findByRole('button', {name: /^Mint with discount/});
    assert.match(mint().getAttribute('aria-label') ?? '', /0\.065 ETH/);
    fireEvent.click(mint());
    const review = await view.findByRole('button', {name: 'I checked my wallet'});
    assert.ok(mint().disabled);
    assert.equal(state.sent.length, 0);
    assert.equal(state.estimates, 0);
    assert.ok(view.getByText(/An earlier mint could still go through/));
    fireEvent.click(review);
    fireEvent.click(mint());
    await waitFor(() => assert.equal(state.sent.length, 1));
    assert.equal(state.sent[0].data, row.transaction.data);
    assert.equal(state.sent[0].value, row.transaction.value);
  });
}

for (const mismatch of ['wallet behind', 'different hash', 'receipt ahead', 'receipt on another fork']) test(`V3 blocks a higher price on inconsistent blocks (${mismatch})`, async t => {
  const {quote, row} = pendingDiscount();
  quote.allowance = 2;
  quote.offers.pop();
  if (mismatch === 'wallet behind') quote.blockNumber = 31;
  if (mismatch === 'different hash') quote.blockHash = '0x' + 'a'.repeat(64);
  const saved = mismatch === 'receipt ahead' || mismatch === 'receipt on another fork' ? {
    blockNumber: mismatch === 'receipt ahead' ? 31 : 30, blockHash: '0x' + 'a'.repeat(64), cardIds: [23],
    settled: mismatch === 'receipt on another fork',
  } : {};
  saveDmxPurchase(mainnetScope, row.hash, {...row, ...saved});
  const tx = saved.blockNumber !== undefined ? null : {hash: row.hash, chainId: '0x1', from: buyer, to: controller,
    input: row.transaction.data, value: row.transaction.value, nonce: '0x1', blockNumber: null, blockHash: null};
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx, missingBlock: '0x1f'});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  await waitFor(() => assert.match(notices.at(-1) ?? '', /verify your previous mint/i));
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
});

test('V3 reviews a dropped hash when only a smaller order qualifies and keeps the review on selection', async t => {
  const {quote, row} = pendingDiscount();
  quote.allowance = 1;
  quote.used = 0;
  quote.offers.pop();
  saveDmxPurchase(mainnetScope, row.hash, row);
  const {view, state, mint} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.change(view.getByRole('slider'), {target: {value: '2'}});
  fireEvent.click(mint());
  fireEvent.click(await view.findByRole('button', {name: 'I checked my wallet'}));
  assert.equal(state.estimates, 0);
  assert.equal(state.sent.length, 0);
  fireEvent.change(view.getByRole('slider'), {target: {value: '1'}});
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/));
  fireEvent.click(mint());
  await waitFor(() => assert.equal(state.sent.length, 1));
  assert.equal(BigInt(state.sent[0].value), BigInt(row.unitPriceWei));
  assert.ok(dmxPurchases(mainnetScope).some(p => p.hash === row.hash && !p.settled));
});

for (const visible of [false, true]) test(`V3 reviews a dropped hash and rechecks it before signing (visible again: ${visible})`, async t => {
  const {quote, row} = pendingDiscount();
  if (!visible) {
    quote.allowance = 2;
    quote.offers.pop();
  }
  row.submittedAt -= 45 * 24 * 3_600_000;
  saveDmxPurchase(mainnetScope, row.hash, row);
  const provider = {quote: () => quote, tx: null as unknown};
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, provider);
  await view.findByRole('button', {name: /^Mint with discount/});
  fireEvent.click(mint());
  const review = await view.findByRole('button', {name: 'I checked my wallet'});
  assert.ok(view.getByText(/An earlier mint could still go through/));
  assert.equal(state.sent.length, 0);
  assert.equal(state.estimates, 0);
  fireEvent.click(review);
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/));
  if (visible) state.estimate = async () => {
    provider.tx = {hash: row.hash, from: buyer, to: controller, input: row.transaction.data, value: row.transaction.value, nonce: '0x1'};
    return '0x10000';
  };
  fireEvent.click(mint());
  if (visible) {
    await waitFor(() => assert.match(notices.at(-1) ?? '', /offer changed/i));
    assert.equal(state.sent.length, 0);
    assert.equal(hasDmxIntent(mainnetScope), false);
  } else {
    await waitFor(() => assert.equal(state.sent.length, 1));
    assert.equal(BigInt(state.sent[0].value), BigInt(row.unitPriceWei));
  }
  assert.ok(dmxPurchases(mainnetScope).find(p => p.hash === row.hash && !p.settled));
});

for (const fallback of ['regular', 'higher tier', 'unverified block']) test(`V3 checks receipts after switching networks (${fallback})`, async t => {
  const {quote, row} = pendingDiscount();
  quote.remaining = 498;
  if (fallback === 'regular') {
    quote.allowance = 2;
    quote.offers.pop();
  }
  saveDmxPurchase(mainnetScope, row.hash, row);
  const wallet = encodeAbi(['address'], [buyer]);
  const topic = (signature: string) => '0x' + bytesToHex(keccak_256(utf8ToBytes(signature)));
  const data = encodeAbi(['uint256[]'], [[17]]);
  const receipt = {transactionHash: row.hash, blockNumber: '0x1e', blockHash: '0x' + '4'.repeat(64), status: '0x1', logs: [
    {address: DMX_MAINNET_COLLECTION, topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [controller]), wallet,
      encodeAbi(['uint256'], [17])], data: '0x'},
    {address: controller, topics: [topic('CardsPurchased(address,uint256[])'), wallet], data},
    {address: controller, topics: [topic('DiscountApplied(address,uint256,uint256,uint256,uint256,bytes32)'), wallet],
      data: encodeAbi(['uint256', 'uint256', 'uint256', 'uint256', 'bytes32'],
        [0, quote.revision, 1, row.unitPriceWei, '0x' + bytesToHex(keccak_256(hexToBytes(data.slice(2))))])},
  ]};
  const tx = {hash: row.hash, from: buyer, to: controller, input: row.transaction.data, value: row.transaction.value, nonce: '0x1', chainId: '0x1'};
  const missingBlock = fallback === 'unverified block' ? '0x1d' : undefined;
  if (missingBlock) receipt.blockNumber = missingBlock;
  const {view, state, mint, notices} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote, tx, receipt, missingBlock});
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/);
  fireEvent.click(mint());
  if (missingBlock) {
    await waitFor(() => assert.match(notices.at(-1) ?? '', /verify your previous mint/i));
    assert.equal(state.sent.length, 0);
    assert.equal(hasDmxIntent(mainnetScope), false);
    assert.equal(view.queryByRole('button', {name: 'I checked my wallet'}), null);
    return;
  }
  await waitFor(() => assert.match(notices.at(-1) ?? '', /offer changed/i));
  assert.deepEqual(state.switches, ['0x1']);
  assert.equal(state.sent.length, 0);
  assert.equal(hasDmxIntent(mainnetScope), false);
  assert.deepEqual(dmxPurchases(mainnetScope)[0].cardIds, [17]);
  await waitFor(() => assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/));
});

test('V3 releases a pending discount after a finalized same-nonce wallet cancellation', async t => {
  const {quote, sale, row} = pendingDiscount();
  const hash = '0x' + '6'.repeat(64);
  const blockHash = '0x' + '4'.repeat(64);
  const purchase = {...row, sender: buyer, nonce: '0x1', submissionBlock: 29,
    envelopeHash: dmxEnvelopeHash(controller, row.transaction.data, row.transaction.value)};
  const result = await dmxPurchaseReceipt({request: async ({method, params}) => {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_chainId': return '0x1';
      case 'eth_getTransactionCount': return Number(args[1]) >= 30 ? '0x2' : '0x1';
      case 'eth_getTransactionReceipt': return args[0] === hash
        ? {transactionHash: hash, blockNumber: '0x1e', blockHash, status: '0x1', logs: []} : null;
      case 'eth_getBlockByNumber': return {number: '0x1e', hash: blockHash, transactions: [
        {hash, from: buyer, to: buyer, nonce: purchase.nonce, input: '0x', value: '0x0'}]};
      default: throw new Error(method);
    }
  }}, sale, buyer, purchase);
  assert.equal(result?.settled, true);
  saveDmxPurchase(mainnetScope, row.hash, {...purchase, ...result});
  const {view, mint} = mountCheckout(t, quote.priceWei, 1, undefined, {quote: () => quote});
  await view.findByRole('button', {name: /^Mint with discount/});
  assert.match(mint().getAttribute('aria-label')!, /0\.065 ETH/);
});

test('V3 never sends the first-paint regular quote before the buyer reviews their offer', async t => {
  const gate = Promise.withResolvers<void>();
  const {view, mint, state, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, () => gate.promise, {quote: walletQuote});
  fireEvent.click(mint());
  await act(async () => gate.resolve());
  await view.findByRole('button', {name: /^Mint with discount/});
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.deepEqual(notices, []);
  assert.equal(state.sent.length, 0);
  assert.equal(state.estimates, 0);
});

test('V3 verifies cached V2 holdings and receipt checks once and keeps only cards still owned', async t => {
  const scope = mainnetScope.replace(controller, v2.controller);
  const cached = {ids: [63, 64], observedBlock: 29, receiptCheck: {ids: [64, 65], block: 29}};
  window.localStorage.setItem('ethereum111k:' + scope + ':owned', JSON.stringify(cached));
  const checks: number[][] = [];
  const {view, client} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: walletQuote, inventory: expected => {
    checks.push(expected);
    return expected.filter(id => id !== 64);
  }});
  await view.findByRole('img', {name: 'Card #63'});
  assert.ok(view.getByRole('img', {name: 'Card #65'}));
  assert.equal(view.queryByRole('img', {name: 'Card #64'}), null);
  await act(async () => { await client.refetchQueries({queryKey: ['dmx-sale', 'inventory', mainnetScope]}); });
  assert.deepEqual(checks, [[63, 64, 65], [63, 65]]);
});

test('a paused V3 sale still recovers an earlier V2 intent and displays the shared collection inventory', async t => {
  const scope = mainnetScope.replace(controller, v2.controller);
  const intent = {id: 'older', quantity: 2, unitPriceWei: '120000000000000000', submittedAt: Date.now(), firstBlock: 30, nonceFloor: '0x1'};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  const {view, state} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: walletQuote, paused: true});
  await view.findByText('Minting is paused');
  assert.ok(await view.findByRole('img', {name: 'Card #17'}));
  fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
  assert.match(view.getByRole('dialog').textContent!, /Ethereum mainnet.*0\.24 ETH/);
  fireEvent.change(await view.findByRole('combobox', {name: 'What happened?'}), {target: {value: 'unsent'}});
  fireEvent.click(view.getByRole('button', {name: 'Review request'}));
  fireEvent.click(await view.findByRole('button', {name: 'Clear unsent request'}));
  await waitFor(() => assert.equal(hasDmxIntent(scope), false));
  assert.equal(state.sent.length, 0);
});

test('a paid V2 mint under the paused V3 storefront matches its own contract and original amount only', async t => {
  const scope = mainnetScope.replace(controller, v2.controller);
  const hash = '0x' + '5'.repeat(64);
  const unitPriceWei = '120000000000000000';
  const data = encodeCall('buy(uint256)', ['uint256'], [1]);
  const value = '0x' + BigInt(unitPriceWei).toString(16);
  const intent = {id: 'v2-purchase', quantity: 1, unitPriceWei, submittedAt: Date.now(), firstBlock: 20, nonceFloor: '0x1',
    transaction: {chainId: 1, to: v2.controller, data, value}};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(intent));
  const wallet = encodeAbi(['address'], [buyer]);
  const receipt = {transactionHash: hash, blockNumber: '0x1e', blockHash: '0x' + '4'.repeat(64), status:'0x1', logs: [
    {address: DMX_MAINNET_COLLECTION, topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [controller]), wallet,
      encodeAbi(['uint256'], [17])], data:'0x'},
    {address: controller, topics: ['0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])'))), wallet],
      data: encodeAbi(['uint256[]'], [[17]])},
  ]};
  const tx = {hash, from: buyer, to: controller, input: data, value, nonce:'0x1', chainId:'0x1'};
  const {view, state} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1, undefined, {quote: walletQuote, paused: true, receipt, tx});
  fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
  fireEvent.change(view.getByLabelText('Transaction hash'), {target: {value: hash}});
  fireEvent.click(view.getByRole('button', {name: 'Check payment'}));
  await view.findByText(/does not match the saved purchase/);
  assert.equal(hasDmxIntent(scope), true);
  tx.to = v2.controller;
  receipt.logs[0].topics[1] = encodeAbi(['address'], [v2.controller]);
  receipt.logs[1].address = v2.controller;
  fireEvent.click(view.getByRole('button', {name: 'Check payment'}));
  await waitFor(() => assert.deepEqual(dmxPurchases(scope)[0]?.cardIds, [17]));
  assert.equal(dmxPurchases(scope)[0].unitPriceWei, unitPriceWei);
  assert.deepEqual(dmxPurchases(mainnetScope), []);
  assert.equal(state.sent.length, 0);
});
