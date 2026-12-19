import { mockMethod } from './helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import { testPre111kConfig } from './helpers/pre111k.ts';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { Root } from 'react-dom/client';
import type { EIP1193Provider, EthereumProviderListener } from '../src/wallet/injectedEthereumProviders.ts';
import { encodePre111kReservation, type Pre111kNetwork, type Pre111kPrepareResponse } from '../shared/ethereum/pre111k.ts';
import { pre111kApi } from '../src/ethereum/pre111kApi.ts';
import { checkoutApi, CheckoutApiError } from '../src/checkout/api.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const OWNER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'ab'.repeat(32)}`;
const DEVNET_HASH = `0x${'cd'.repeat(32)}`;
const contracts = { mainnet: '0x3333333333333333333333333333333333333333', devnet: '0x4444444444444444444444444444444444444444' };
const config = (network: Pre111kNetwork) => testPre111kConfig(network, { contractAddress: contracts[network], enabled: true });
function prepared(network: Pre111kNetwork, wallet: string, nonce = 0): Pre111kPrepareResponse {
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const signature = `0x${'11'.repeat(65)}`;
  return { network, wallet, nonce, deadline, expiresAtMs: deadline * 1000, signature,
    transaction: { to: contracts[network], data: encodePre111kReservation(nonce, deadline, signature), value: `0x${BigInt(config(network).priceWei).toString(16)}`, chainId: config(network).chainId } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('relic and checkout routes discard abandoned wallet and return requests', async t => {
  const { dom } = setupFrontendDom();
  Object.defineProperty(globalThis, 'Event', { configurable: true, value: dom.window.Event });
  window.localStorage.setItem('mons.shop.pre111k.access-code', 'TESTPASS');
  const access = t.mock.method(pre111kApi, 'verifyAccess', async () => ({ ok: true }));
  const confirmation = mockMethod(t, pre111kApi, 'confirm', async (_network, _wallet, transactionHash) => ({
    status: 'pending', confirmations: 0, transactionHash, reservationNonce: null,
  }));
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(null, '', '/111k/relics_devnet');
  const { act, fireEvent, getByRole, getByText, getByTitle, queryByRole, waitFor } = await import('@testing-library/react');
  const { default: ReactDOM } = await import('react-dom/client');
  const { QueryClient } = await import('@tanstack/react-query');
  const { navigate } = await import('../src/navigation.ts');
  const clients: InstanceType<typeof QueryClient>[] = [];
  const originalMount = QueryClient.prototype.mount;
  t.mock.method(QueryClient.prototype, 'mount', function (this: InstanceType<typeof QueryClient>) {
    this.setDefaultOptions({ mutations: { gcTime: Infinity } });
    clients.push(this);
    originalMount.call(this);
  });
  const createRoot = ReactDOM.createRoot;
  let root: Root | undefined;
  t.mock.method(ReactDOM, 'createRoot', (...args: Parameters<typeof createRoot>) => { root = createRoot(...args); return root; });

  let address = OWNER;
  let chain = '0xaa36a7';
  const requests: Parameters<EIP1193Provider['request']>[0][] = [];
  const listeners = new Map<string, Set<EthereumProviderListener>>();
  let pendingSend: ReturnType<typeof deferred<string>> | null = null;
  const provider: EIP1193Provider = {
    async request(request) {
      requests.push(request);
      if (request.method === 'eth_accounts' || request.method === 'eth_requestAccounts') return [address];
      if (request.method === 'eth_chainId') return chain;
      if (request.method === 'wallet_switchEthereumChain') { chain = (request.params as [{ chainId: string }])[0].chainId; return null; }
      if (request.method === 'eth_sendTransaction') return pendingSend ? pendingSend.promise : HASH;
      assert.fail(`Unexpected wallet request: ${request.method}`);
    },
    on(event, listener) { const entries = listeners.get(event) ?? new Set(); entries.add(listener); listeners.set(event, entries); },
    removeListener(event, listener) { listeners.get(event)?.delete(listener); },
  };
  Object.defineProperty(window, 'ethereum', { configurable: true, value: provider });
  window.localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({ type: 'legacy' }));
  let prepareGate: ReturnType<typeof deferred<Pre111kPrepareResponse>> | null = null;
  let prepareCalls = 0;
  const status = mockMethod(t, pre111kApi, 'status', async (network, wallet) => ({ config: config(network), wallet,
    totalReserved: 0, reservedRelics: wallet ? 0 : null, remainingRelics: 17, observedBlock: 1, blockHash: `0x${'aa'.repeat(32)}` }));
  mockMethod(t, pre111kApi, 'prepare', async (network, wallet) => { prepareCalls++; return prepareGate ? prepareGate.promise : prepared(network, wallet); });
  const destination = deferred<void>();
  const shop = deferred<void>();
  const bridge = { ready: destination.promise, shopReady: shop.promise, loads: 0, recoveries: 0, cancelledRecoveries: 0 };
  const routeLoadingUrl = new URL('../src/lib/routeLoading.ts', import.meta.url).href;
  let shopLoads = 0;
  const productLoads: string[] = [];
  Object.defineProperty(globalThis, '__directPaymentRoutingTest', { configurable: true, value: bridge });
  const imports = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.endsWith('/src/components/LazyRoute.tsx') && specifier === '../lib/routeLoading') {
        return { url: 'test:payment-route-recovery', shortCircuit: true };
      }
      if (context.parentURL?.endsWith('/src/main.tsx')) {
        if (specifier === './ShopRoute') return { url: 'test:payment-shop-route', shortCircuit: true };
        if (specifier === './FulfillmentRoute') return { url: 'test:payment-fulfillment', shortCircuit: true };
      }
      if (context.parentURL?.endsWith('/src/shop/productPages.ts') &&
        (specifier === '../ethereum/DmxSaleRuntime' || specifier === '../ethereum/Ethereum111kPage')) {
        return { url: 'test:product/' + specifier.split('/').pop(), shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'test:payment-route-recovery') {
        return { format: 'module', source: `export * from ${JSON.stringify(routeLoadingUrl)};
          export function scheduleRouteReload() {
            const bridge = globalThis.__directPaymentRoutingTest;
            bridge.recoveries += 1;
            return () => { bridge.cancelledRecoveries += 1; };
          }`, shortCircuit: true };
      }
      if (url === 'test:payment-shop-route') shopLoads++;
      if (url.startsWith('test:product/')) {
        productLoads.push(url.slice('test:product/'.length));
        return { format: 'module', source: 'throw new Error("Product chunk unavailable");', shortCircuit: true };
      }
      const source = url.endsWith('.css') ? ''
        : url === 'test:payment-shop-route' ? 'await globalThis.__directPaymentRoutingTest.shopReady; throw new Error("Shop chunk unavailable");'
        : url === 'test:payment-fulfillment' ? 'const bridge = globalThis.__directPaymentRoutingTest; bridge.loads += 1; await bridge.ready; export default function FulfillmentRoute() { return null; }' : null;
      return source === null ? nextLoad(url, context) : { format: 'module', source, shortCircuit: true };
    },
  });
  t.after(async () => {
    await act(async () => { root?.unmount(); shop.resolve(); destination.resolve(); pendingSend?.resolve(HASH); prepareGate?.resolve(prepared('devnet', OWNER)); });
    clients.forEach(client => client.clear());
    imports.deregister(); Reflect.deleteProperty(globalThis, '__directPaymentRoutingTest'); dom.window.close();
  });
  const reserveButton = (network: Pre111kNetwork) => getByRole(document.body, 'button', { name: `Reserve · ${network === 'mainnet' ? '2.23' : '0.00333'} ETH` }) as HTMLButtonElement;
  const transactionKey = (network: Pre111kNetwork) => `mons.shop.pre111k.last-transaction:${config(network).chainId}:${contracts[network]}:${OWNER}`;
  const ready = async (network: Pre111kNetwork) => {
    await waitFor(() => {
      getByTitle(document.body, address);
      assert.equal(reserveButton(network).disabled, false);
    }, { timeout: 3_000 });
  };
  const activity = () => ({
    wallet: requests.length,
    access: access.mock.callCount(),
    status: status.mock.callCount(),
    preparation: prepareCalls,
    confirmation: confirmation.mock.callCount(),
  });
  const visitMainnet = async () => {
    const before = activity();
    await act(async () => navigate('/111k/relics'));
    const claim = getByRole(document.body, 'link', { name: 'Claim on VVV' });
    assert.equal(claim.getAttribute('href'), 'https://www.vvv.so/111k');
    getByText(document.body, 'Live');
    assert.equal(queryByRole(document.body, 'textbox', { name: 'Secret code' }), null);
    assert.equal(queryByRole(document.body, 'button', { name: /Reserve|Connect Wallet|Confirm in your wallet/ }), null);
    assert.equal(queryByRole(document.body, 'link', { name: 'View transaction ↗' }), null);
    assert.equal([...listeners.values()].reduce((count, entries) => count + entries.size, 0), 0);
    assert.deepEqual(activity(), before);
  };
  await act(async () => { await import('../src/main.tsx'); });
  await ready('devnet');

  await t.test('leaving for a loading route cancels an outstanding authorization', async () => {
    prepareGate = deferred<Pre111kPrepareResponse>();
    await act(async () => fireEvent.click(reserveButton('devnet')));
    assert.equal(prepareCalls, 1);
    await act(async () => navigate('/fulfillment'));
    await waitFor(() => assert.equal(bridge.loads, 1));
    await act(async () => prepareGate!.resolve(prepared('devnet', OWNER)));
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 0);
    assert.equal(document.body.classList.contains('drif-body'), false);
    prepareGate = null;
  });

  await t.test('a late checkout return cannot redirect away from a loading destination', async t => {
    const lookup = deferred<void>();
    const status = t.mock.method(checkoutApi, 'status', async () => {
      await lookup.promise;
      throw new CheckoutApiError(404, 'Checkout not found.', null, 'not-found');
    });
    await act(async () => navigate('/checkout/11111111-1111-4111-8111-111111111111'));
    const arrow = await waitFor(() => getByRole(document.body, 'button', { name: 'return' }));
    await act(async () => fireEvent.click(arrow));
    assert.equal(status.mock.callCount(), 1);
    await act(async () => navigate('/fulfillment'));
    await act(async () => lookup.resolve());
    assert.equal(window.location.pathname, '/fulfillment');
    await act(async () => destination.resolve());
  });

  await t.test('a prepared response for the previous account never opens a transaction request', async () => {
    await act(async () => navigate('/111k/relics_devnet'));
    await ready('devnet');
    prepareGate = deferred<Pre111kPrepareResponse>();
    await act(async () => fireEvent.click(reserveButton('devnet')));
    assert.equal(prepareCalls, 2);
    await act(async () => { address = OTHER; for (const listener of listeners.get('accountsChanged') ?? []) listener([OTHER]); });
    await act(async () => prepareGate!.resolve(prepared('devnet', OWNER)));
    prepareGate = null;
    await ready('devnet');
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 0);
    getByText(document.body, '0x2222…2222');
    await act(async () => { address = OWNER; for (const listener of listeners.get('accountsChanged') ?? []) listener([OWNER]); });
    await ready('devnet');
  });

  await t.test('network navigation releases the old attempt and late wallet responses cannot finish the next attempt', async () => {
    const abandonedSend = deferred<string>();
    pendingSend = abandonedSend;
    await act(async () => fireEvent.click(reserveButton('devnet')));
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 1);
    await visitMainnet();
    await act(async () => navigate('/111k/relics_devnet'));
    await ready('devnet');
    pendingSend = deferred<string>();
    await act(async () => fireEvent.click(reserveButton('devnet')));
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 2);
    assert.equal(prepareCalls, 4);
    await act(async () => abandonedSend.resolve(HASH));
    assert.equal((getByRole(document.body, 'button', { name: 'Confirm in your wallet…' }) as HTMLButtonElement).disabled, true);
    assert.equal(queryByRole(document.body, 'alert'), null);
    assert.equal(queryByRole(document.body, 'link', { name: 'View transaction ↗' }), null);
    assert.equal(window.localStorage.getItem(transactionKey('mainnet')), null);
    assert.equal(window.localStorage.getItem(transactionKey('devnet')), null);
    const last = requests.filter(request => request.method === 'eth_sendTransaction').at(-1)!;
    const transaction = (last.params as Array<{ to: string; value: string; data: string; chainId: string }>)[0];
    assert.equal(transaction.to, contracts.devnet);
    assert.equal(BigInt(transaction.value), 3330000000000000n);
    assert.equal(transaction.chainId, '0xaa36a7');
    assert.notEqual(transaction.data, '0x');
    await act(async () => pendingSend!.resolve(DEVNET_HASH));
    pendingSend = null;
    await ready('devnet');
    assert.equal(window.localStorage.getItem(transactionKey('devnet')), null);
    assert.equal(getByRole(document.body, 'link', { name: 'View transaction ↗' }).getAttribute('href'), `https://sepolia.etherscan.io/tx/${DEVNET_HASH}`);
    assert.equal(window.localStorage.getItem(`mons.shop.pre111k.pending:1:${contracts.mainnet}:${OWNER}`), null);
    assert.equal(window.localStorage.getItem(`mons.shop.pre111k.pending:11155111:${contracts.devnet}:${OWNER}`), null);
  });

  await t.test('transaction links only appear for the current devnet visit and never on public mainnet', async () => {
    await visitMainnet();
    await act(async () => navigate('/111k/relics_devnet'));
    await ready('devnet');
    assert.equal(queryByRole(document.body, 'link', { name: 'View transaction ↗' }), null);
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 2);
    await act(async () => fireEvent.click(reserveButton('devnet')));
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 3);
    await ready('devnet');
    assert.equal(window.localStorage.getItem(transactionKey('devnet')), null);
    assert.equal(getByRole(document.body, 'link', { name: 'View transaction ↗' }).getAttribute('href'), `https://sepolia.etherscan.io/tx/${HASH}`);
    await visitMainnet();
    await act(async () => navigate('/111k/relics_devnet'));
    await ready('devnet');
    assert.equal(queryByRole(document.body, 'link', { name: 'View transaction ↗' }), null);
    await visitMainnet();
    assert.equal(requests.filter(request => request.method === 'eth_sendTransaction').length, 3);
  });

  await t.test('product imports start individually while the shop module is still loading', async () => {
    await act(async () => navigate('/checkout'));
    await waitFor(() => getByRole(document.body, 'button', { name: 'return' }));
    assert.equal(shopLoads, 0);
    assert.deepEqual(productLoads, []);
    await act(async () => navigate('/'));
    await waitFor(() => assert.equal(shopLoads, 1));
    const tile = await waitFor(() => getByRole(document.body, 'link', { name: 'Divination Machina X' }));
    assert.equal(queryByRole(document.body, 'button', { name: 'Wallet' }), null);
    assert.deepEqual(productLoads, []);
    await act(async () => fireEvent.click(tile));
    assert.equal(window.location.pathname, '/divination_machina_x');
    assert.equal(document.querySelector('.drops-panel'), null);
    assert.match(getByRole(document.body, 'status').textContent ?? '', /loading Divination Machina X/i);
    const home = getByRole(document.body, 'link', { name: 'Go to mons.shop home' });
    await waitFor(() => assert.deepEqual(productLoads, ['DmxSaleRuntime']));
    await act(async () => fireEvent.click(home));
    assert.equal(window.location.pathname, '/');
    assert.ok(getByRole(document.body, 'link', { name: 'Divination Machina X' }));
    assert.equal(queryByRole(document.body, 'status'), null);
    assert.equal(shopLoads, 1);
    await act(async () => navigate('/111k_devnet'));
    await waitFor(() => assert.deepEqual(productLoads, ['DmxSaleRuntime', 'Ethereum111kPage']));
    await act(async () => navigate('/divination_machina_x_testnet'));
    const { dmxSaleChainForRoute } = await import('../src/shop/productPages.ts');
    const { resolveAppRoute } = await import('../src/routes.ts');
    assert.equal(dmxSaleChainForRoute(resolveAppRoute(window.location)), 11155111);
    assert.deepEqual(productLoads, ['DmxSaleRuntime', 'Ethereum111kPage']);
    assert.equal(bridge.recoveries, 0);
  });

  await t.test('a failed lazy shop import recovers without new UI and Back cancels recovery', async () => {
    await act(async () => navigate('/checkout'));
    await waitFor(() => getByRole(document.body, 'button', { name: 'return' }));
    await act(async () => navigate('/'));
    await act(async () => shop.resolve());
    await waitFor(() => assert.ok(bridge.recoveries > 0));
    assert.equal(bridge.recoveries - bridge.cancelledRecoveries, 1);
    assert.equal(queryByRole(document.body, 'button'), null);
    assert.equal(queryByRole(document.body, 'alert'), null);
    assert.equal(document.getElementById('root')!.textContent, '');
    assert.equal(shopLoads, 1);
    await act(async () => {
      const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
      window.history.back();
      await back;
    });
    getByRole(document.body, 'button', { name: 'return' });
    assert.equal(bridge.cancelledRecoveries, bridge.recoveries);
  });
});
