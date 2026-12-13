import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement } from 'react';
import { encodeCall } from '../shared/ethereum/abi.ts';
import { dmxSalePaths, DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI, type DmxSaleChainId, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { dmxControllerScope, dmxPurchases, fetchDmxSaleConfig, saveDmxPurchase } from '../src/ethereum/dmxSale.ts';
import { hasDmxIntent } from '../src/ethereum/dmxPurchaseJournal.ts';
import type { EthereumWallet } from '../src/ethereum/useEthereum111k.ts';
import { installBrowserLocks } from './helpers/browserLocks.ts';
import { mintAvailabilityText, setupFrontendDom } from './helpers/frontendDom.ts';

const {dom} = setupFrontendDom();
const {act, cleanup, fireEvent, render, waitFor} = await import('@testing-library/react');
const {QueryClient, QueryClientProvider} = await import('@tanstack/react-query');
const {default: DmxSalePage} = await import('./helpers/dmxSalePage.tsx');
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

function mountCheckout(t: TestContext, initialPrice: string, chainId: DmxSaleChainId = 11155111, beforeConfig?: (chainId: DmxSaleChainId) => Promise<void>) {
  installBrowserLocks(t);
  const state = {walletChain: '0xaa36a7', switches: [] as string[], priceWei: initialPrice, storefrontVisible: true, configReads: 0, estimates: 0, sent: [] as Array<{to: string; value: string; data: string; chainId: string}>,
    estimate: async () => '0x18000', send: async () => '0x' + '5'.repeat(64)};
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    const mainnet = dmxSalePaths(1);
    const chain = url.pathname === mainnet.config || url.pathname === mainnet.inventory ? 1 : 11155111;
    if (url.pathname === dmxSalePaths(chain).config) {
      state.configReads++;
      if (beforeConfig) await beforeConfig(chain);
      const sale = chain === 1 ? {...config, chainId: chain, collectionAddress: DMX_MAINNET_COLLECTION, storefrontVisible: state.storefrontVisible} : config;
      return Response.json({...sale, priceWei: state.priceWei});
    }
    assert.equal(url.pathname, dmxSalePaths(chain).inventory);
    return Response.json({items: chain === 1 ? [{tokenId: 17}] : [], nextCursor: null, observedBlock: 30, observedBlockHash: '0x' + '4'.repeat(64)});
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
        case 'eth_getBlockByNumber': return {number: '0x1e', hash: '0x' + '4'.repeat(64)};
        case 'eth_getTransactionCount': return '0x1';
        case 'eth_estimateGas': state.estimates++; return state.estimate();
        case 'eth_sendTransaction':
          assert.ok(Array.isArray(params)); state.sent.push(params[0] as {to: string; value: string; data: string; chainId: string}); return state.send();
        case 'eth_getTransactionByHash':
        case 'eth_getTransactionReceipt': return null;
        default: throw new Error('Unexpected wallet request ' + method);
      }
    }}};
  const inventory = {inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const};
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  const notices: string[] = [];
  const page = (chainId: DmxSaleChainId) => createElement(QueryClientProvider, {client}, createElement(DmxSalePage,
    {chainId, header: null, wallet, inventory, suspended: false, blocked: false, showToast: message => notices.push(message)}));
  const view = render(page(chainId));
  t.after(() => {view.unmount(); client.clear();});
  const mint = () => {
    const button = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]');
    assert.ok(button); return button;
  };
  const price = async (amount: string) => waitFor(() => assert.ok(mint().textContent?.includes(amount + ' ETH'), mint().textContent));
  return {state, client, view, mint, price, notices, changeChain: (chain: DmxSaleChainId) => view.rerender(page(chain))};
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

test('mainnet mint preserves wallet activity recovery after an ambiguous send error', async t => {
  const {state, view, mint, notices} = mountCheckout(t, DMX_MAINNET_MINT_PRICE_WEI, 1);
  state.send = async () => { throw wrappedFundsError; };
  await view.findByText(mintAvailabilityText('499 left'));
  fireEvent.click(mint());
  await waitFor(() => assert.match(notices.at(-1) ?? '', /check your wallet activity before minting again/i));
  assert.equal(state.sent.length, 1);
  assert.equal(hasDmxIntent(mainnetScope), true);
  assert.ok(await view.findByRole('button', {name: /Check previous mint/i}));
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
