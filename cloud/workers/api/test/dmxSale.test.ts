import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { DMX_SALE_PATHS, DMX_SALE_PRICE_WEI } from '../../../../shared/ethereum/dmxSale.ts';
import { loadApiWorkerIndex } from './cloudflareWorkersTestLoader.ts';
import { failOnDeferredWork } from './deferredWork.ts';

const { handleRequest, EthereumPublicReadCacheObject } = await loadApiWorkerIndex();
const collection = '0x' + '11'.repeat(20);
const controller = '0x' + '22'.repeat(20);
const wallet = '0x' + '33'.repeat(20);
const head = '0x' + 'ab'.repeat(32);

function fixture() {
  const state = { paused: false, owner: controller, configured: true, requests: 0, blockReads: 0 };
  const env = { ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: collection, get ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS() {
    return state.configured ? controller : '';
  }, PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) }, ALCHEMY_MI_NOTE_API_KEY: 'test' } satisfies Partial<Env>;
  const fetcher: typeof fetch = async (url, init) => {
    state.requests++;
    if (String(url).includes('getNFTsForOwner')) {
      const query = new URL(String(url)).searchParams;
      assert.equal(query.get('owner'), wallet);
      assert.equal(query.get('contractAddresses[]'), collection);
      return Response.json({ ownedNfts: [19, 22, 1_000_018].map(id => ({ tokenId: String(id), contractAddress: collection })), pageKey: 'next' });
    }
    const rpc = (request: { id: number; method: string; params: [{ to: string; data: string }, unknown] }) => {
      let result: string | Record<string, unknown>;
      if (request.method === 'eth_chainId') result = '0xaa36a7';
      else if (request.method === 'eth_getBlockByNumber') {
        state.blockReads++;
        result = { number: '0x42', hash: head };
      }
      else {
        assert.equal(request.method, 'eth_call');
        const [{ to, data }, block] = request.params;
        if (data === encodeCall('ownedCards(address,uint256[])', ['address', 'uint256[]'], [wallet, [7, 19, 22]])) {
          assert.equal(to, controller);
          assert.deepEqual(block, { blockHash: head, requireCanonical: true });
          result = encodeAbi(['uint256[]'], [[7, 22]]);
        } else {
          assert.deepEqual(block, { blockHash: head, requireCanonical: true });
          const calls = Object.entries({
            'collection()': [controller, 'address', collection], 'PRICE()': [controller, 'uint256', DMX_SALE_PRICE_WEI],
            'MAX_QUANTITY()': [controller, 'uint256', 15], 'remaining()': [controller, 'uint256', 491],
            'saleOpen()': [controller, 'bool', true], 'owner()': [collection, 'address', state.owner],
            'mintingPaused()': [collection, 'bool', state.paused],
          }).find(([sig]) => encodeCall(sig, [], []) === data);
          assert.ok(calls);
          assert.equal(to, calls[1][0]);
          result = encodeAbi([String(calls[1][1])], [calls[1][2]]);
        }
      }
      return { id: request.id, jsonrpc: '2.0', result };
    };
    const body = JSON.parse(String(init?.body));
    return Response.json(Array.isArray(body) ? body.map(rpc) : rpc(body));
  };
  const get = (path: string, method = 'GET') => handleRequest(new Request('https://api.mons.shop' + path,
    { method, headers: { Origin: 'https://mons.shop', 'CF-Connecting-IP': '198.51.100.2' } }), env as unknown as Env,
  failOnDeferredWork, { cache: null, providerFetch: fetcher, log: () => undefined });
  return { state, get, env, fetcher };
}

test('Sepolia sale reads the controller and collection at one canonical block before enabling purchases', async () => {
  const { get, state } = fixture();
  const config = async () => {
    const res = await get(DMX_SALE_PATHS.config);
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { saleOpen: boolean; remaining: number };
  };
  assert.deepEqual(await config(), { chainId: 11155111, collectionAddress: collection, controllerAddress: controller,
    priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 491, saleOpen: true });
  state.paused = true;
  assert.equal((await config()).saleOpen, false);
  state.paused = false;
  state.owner = wallet;
  assert.equal((await config()).saleOpen, false);
});

test('inventory merges recent cards before indexed cards and excludes receipts and cards that changed owners', async () => {
  const { get } = fixture();
  const result = await get(DMX_SALE_PATHS.inventory + '?wallet=' + wallet + '&expectedIds=7,19');
  assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual(await result.json(), { items: [{ tokenId: 7 }, { tokenId: 22 }], nextCursor: 'next', observedBlock: 66 });
});

test('unconfigured sale is closed and invalid requests do not perform provider reads', async () => {
  const { get, state } = fixture();
  state.configured = false;
  assert.deepEqual(await (await get(DMX_SALE_PATHS.config)).json(), { chainId: 11155111, collectionAddress: collection,
    controllerAddress: null, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 0, saleOpen: false });
  assert.equal((await get(DMX_SALE_PATHS.config, 'POST')).status, 405);
  for (const query of ['wallet=invalid', 'wallet=' + wallet + '&expectedIds=778', 'wallet=' + wallet + '&wallet=' + wallet]) {
    assert.equal((await get(DMX_SALE_PATHS.inventory + '?' + query)).status, 400);
  }
  assert.equal(state.requests, 0);
});


test('a burst of 100 sale page reads shares a single collection snapshot', async t => {
  const { env, get, state, fetcher } = fixture();
  t.mock.method(globalThis, 'fetch', fetcher);
  const key = 'dmx-sale:11155111:' + collection + ':' + controller;
  const ctx = { id: { equals: (other: unknown) => other === key } } as unknown as DurableObjectState;
  const cache = new EthereumPublicReadCacheObject(ctx, env as unknown as Env);
  Object.assign(env, { ETHEREUM_PUBLIC_READ_CACHE: {
    idFromName: (name: string) => name,
    getByName: (name: string) => { assert.equal(name, key); return cache; },
  } });
  const responses = await Promise.all(Array.from({ length: 100 }, () => get(DMX_SALE_PATHS.config)));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { remaining: number }).remaining, 491);
  }
  assert.equal(state.blockReads, 1);
});
