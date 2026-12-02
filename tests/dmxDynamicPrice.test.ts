import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement } from 'react';
import { encodeCall } from '../shared/ethereum/abi.ts';
import { DMX_SALE_PATHS, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { fetchDmxSaleConfig } from '../src/ethereum/dmxSale.ts';
import type { EthereumWallet } from '../src/ethereum/useEthereum111k.ts';
import { installBrowserLocks } from './helpers/browserLocks.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const {dom} = setupFrontendDom();
const {act, cleanup, fireEvent, render, waitFor} = await import('@testing-library/react');
const {QueryClient, QueryClientProvider} = await import('@tanstack/react-query');
const {default: DmxSalePage} = await import('../src/ethereum/DmxSalePage.tsx');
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

function mountCheckout(t: TestContext, initialPrice: string) {
  installBrowserLocks(t);
  const state = {priceWei: initialPrice, configReads: 0, estimates: 0, sent: [] as Array<{to: string; value: string; data: string}>,
    estimate: async () => '0x18000'};
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === DMX_SALE_PATHS.config) {
      state.configReads++;
      return Response.json({...config, priceWei: state.priceWei});
    }
    assert.equal(url.pathname, DMX_SALE_PATHS.inventory);
    return Response.json({items: [], nextCursor: null, observedBlock: 30, observedBlockHash: '0x' + '4'.repeat(64)});
  });
  const wallet: EthereumWallet = {address: buyer, ready: true, status: 'connected', providerAvailability: 'available', wallets: [], error: null,
    connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {},
    provider: {request: async ({method, params}) => {
      switch (method) {
        case 'eth_accounts': return [buyer];
        case 'eth_chainId': return '0xaa36a7';
        case 'eth_getBlockByNumber': return {number: '0x1e', hash: '0x' + '4'.repeat(64)};
        case 'eth_getTransactionCount': return '0x1';
        case 'eth_estimateGas': state.estimates++; return state.estimate();
        case 'eth_sendTransaction':
          assert.ok(Array.isArray(params)); state.sent.push(params[0] as {to: string; value: string; data: string}); return '0x' + '5'.repeat(64);
        case 'eth_getTransactionByHash':
        case 'eth_getTransactionReceipt': return null;
        default: throw new Error('Unexpected wallet request ' + method);
      }
    }}};
  const inventory = {inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const};
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  const view = render(createElement(QueryClientProvider, {client}, createElement(DmxSalePage,
    {header: null, wallet, inventory, suspended: false, blocked: false, showToast() {}})));
  t.after(() => {view.unmount(); client.clear();});
  const mint = () => {
    const button = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]');
    assert.ok(button); return button;
  };
  const price = async (amount: string) => waitFor(() => assert.ok(mint().textContent?.includes(amount + ' ETH'), mint().textContent));
  return {state, client, view, mint, price};
}

test('the purchase button displays every wei for both one card and a batch', async t => {
  const {price, view} = mountCheckout(t, '1');
  await price('0.000000000000000001');
  fireEvent.change(await view.findByRole('slider'), {target: {value: '15'}});
  await price('0.000000000000000015');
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
  await act(async () => {client.setQueryData(['dmx-sale', 'config'], {...config, priceWei: newPrice});});
  assert.equal(client.getQueryData<DmxSaleConfig>(['dmx-sale', 'config'])?.priceWei, newPrice);
  await act(async () => {estimation.resolve('0x18000');});
  await price('0.001000000000000001');
  await waitFor(() => assert.equal(mint().disabled, false));
  assert.equal(state.sent.length, 0);
  assert.equal(window.localStorage.getItem(`ethereum111k:dmx-sale:11155111:${config.collectionAddress}:${controller}:${buyer}:purchase:wallet-intent`), null);
});
