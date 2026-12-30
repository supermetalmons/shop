import legacy from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with {type:'json'};
import { DMX_DISCOUNT_PATH, validDmxDiscountQuote, dmxDiscountLeaf } from '../../../../shared/ethereum/dmxDiscounts.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_SALE_STATE_PATH, DMX_SALE_PRICE_WEI, dmxSalePaths } from '../../../../shared/ethereum/dmxSale.ts';
import { loadApiWorkerIndex } from './cloudflareWorkersTestLoader.ts';
import { failOnDeferredWork } from './deferredWork.ts';

const { handleRequest, EthereumPublicReadCacheObject } = await loadApiWorkerIndex();
const collection = '0x' + '11'.repeat(20);
const controller = legacy.controller;
const successor = '0x' + '22'.repeat(20);
const wallet = '0x' + '33'.repeat(20);
const head = '0x' + 'ab'.repeat(32);
const nextHead = '0x' + 'cd'.repeat(32);
const deploymentHash = '0x' + 'ef'.repeat(32);
const sepoliaPaths = dmxSalePaths(11155111);
const inventoryPath = sepoliaPaths.inventory + '?wallet=' + wallet;
const pin = 'blockNumber=66&blockHash=' + head;
const ownerSelector = encodeCall('ownedCards(address,uint256[])', ['address', 'uint256[]'], [wallet, []]).slice(0, 10);

function fixture(chainId: 1 | 11155111 = 11155111, controller = legacy.controller) {
  const expectedCollection = chainId === 1 ? DMX_MAINNET_COLLECTION : collection;
  const network = chainId === 1 ? 'eth-mainnet' : 'eth-sepolia';
  const state = { priceWei: DMX_SALE_PRICE_WEI, saleOpen: true, paused: false, owner: controller, configured: true, requests: 0, blockReads: 0,
    discountPaused: false,
    rpcChain: '0x' + chainId.toString(16), boundCollection: expectedCollection, remaining: 491, initialRemaining: 491, emptyController: false,
    latest: { number: '0x42', hash: head }, pinned: { number: '0x42', hash: head } as {number: string; hash: string} | null,
    indexed: [19, 22, 1_000_018], indexedNext: [23, 1_000_022], cursors: [] as Array<string | null>,
    ownerCalls: [] as Array<{ ids: number[]; blockHash: string }>, visibility: 1 as number | null | Error };
  const env = { ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: collection, ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: DMX_MAINNET_COLLECTION,
    ETHEREUM_DMX_MAINNET_SALE_VERSION: controller === legacy.controller ? '2' : '3',
    OPS_DB: {prepare: (sql: string) => ({
      first: async () => {
        assert.equal(sql, 'SELECT paused FROM dmx_mainnet_checkout_admission WHERE singleton=1');
        return 0;
      },
      bind: (address: string) => ({first: async (column: string) => {
        if (sql.includes('FROM dmx_discount_proofs')) return {proof:'[]'};
        assert.equal(sql, 'SELECT visible FROM dmx_mainnet_storefront WHERE controller_address = ?');
        assert.equal(address, controller);
        assert.equal(column, 'visible');
        if (state.visibility instanceof Error) throw state.visibility;
        return state.visibility;
      }}),
    })} as unknown as D1Database,
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: '',
    get ETHEREUM_DMX_MAINNET_SALE_ADDRESS() { return state.configured ? controller : ''; },
    get ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS() { return state.configured ? controller : ''; },
    PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) }, ALCHEMY_MI_NOTE_API_KEY: 'test' } satisfies Partial<Env>;
  const fetcher: typeof fetch = async (url, init) => {
    state.requests++;
    const upstream = new URL(String(url));
    if (upstream.pathname.includes('getNFTsForOwner')) {
      assert.equal(upstream.hostname, network + '.g.alchemy.com');
      const query = upstream.searchParams;
      assert.equal(query.get('owner'), wallet);
      assert.equal(query.get('contractAddresses[]'), expectedCollection);
      const cursor = query.get('pageKey');
      state.cursors.push(cursor);
      assert.ok(cursor === null || cursor === 'next');
      const page = cursor ? state.indexedNext : state.indexed;
      return Response.json({ ownedNfts: page.map(id => ({ tokenId: String(id), contractAddress: expectedCollection })), pageKey: cursor ? null : 'next' });
    }
    assert.equal(upstream.hostname, network + '.g.alchemy.com');
    const rpc = (request: { id: number; method: string; params: [string | { to: string; data: string }, unknown] }) => {
      let result: string | Record<string, unknown> | null;
      if (request.method === 'eth_chainId') result = state.rpcChain;
      else if (request.method === 'eth_getBlockByNumber') {
        state.blockReads++;
        const tag = request.params[0];
        assert.ok(tag === 'latest' || tag === '0x42' || tag === '0x43');
        result = tag === '0x42' ? state.pinned : state.latest;
      }
      else {
        assert.equal(request.method, 'eth_call');
        const [call, block] = request.params;
        assert.ok(typeof call === 'object');
        const { to, data } = call;
        if (data.startsWith(ownerSelector)) {
          assert.equal(to, controller);
          assert.ok(block && typeof block === 'object' && 'blockHash' in block && typeof block.blockHash === 'string');
          assert.deepEqual(block, {blockHash: block.blockHash, requireCanonical: true});
          const [buyerAddress, cardIds] = decodeReturn(['address', 'uint256[]'], '0x' + data.slice(10));
          assert.equal(buyerAddress, wallet);
          assert.ok(Array.isArray(cardIds));
          const ids = cardIds.map(Number);
          state.ownerCalls.push({ids, blockHash: block.blockHash});
          const owned = block.blockHash === head ? [7, 22, 23] : [19, 23];
          result = encodeAbi(['uint256[]'], [ids.filter(id => owned.includes(id))]);
        } else if (data === encodeCall('discountState(address)', ['address'], [wallet])) {
          assert.equal(to,controller);
          assert.deepEqual(block, {blockHash:state.latest.hash, requireCanonical:true});
          result = encodeAbi(['uint256','uint256','uint256','uint256','uint256','bool','(bytes32,uint256,uint256,bool,uint256)[8]'],
            [3,2,1,100,5,state.discountPaused,Array.from({length:8},(_,id)=>[dmxDiscountLeaf(1,controller,id,wallet),100-id,10,id<2,1])]);
        } else if (typeof block === 'object' && block !== null && 'blockHash' in block && block.blockHash === deploymentHash) {
          assert.deepEqual(block, {blockHash: deploymentHash, requireCanonical: true});
          assert.equal(to, controller);
          assert.equal(data, encodeCall('remaining()', [], []));
          result = state.initialRemaining < 0 ? '0x' : encodeAbi(['uint256'], [state.initialRemaining]);
        } else {
          assert.deepEqual(block, { blockHash: state.latest.hash, requireCanonical: true });
          const calls = Object.entries({
            'collection()': [controller, 'address', state.boundCollection], 'PRICE()': [controller, 'uint256', state.priceWei],
            'MAX_QUANTITY()': [controller, 'uint256', 15], 'remaining()': [controller, 'uint256', state.remaining],
            'saleOpen()': [controller, 'bool', state.saleOpen], 'owner()': [expectedCollection, 'address', state.owner],
            'predecessor()': [controller,'address',legacy.controller], 'initialCount()':[controller,'uint256',499],
            'mintingPaused()': [expectedCollection, 'bool', state.paused],
          }).find(([sig]) => encodeCall(sig, [], []) === data);
          assert.ok(calls);
          assert.equal(to, calls[1][0]);
          result = state.emptyController && to === controller ? '0x' : encodeAbi([String(calls[1][1])], [calls[1][2]]);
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
    const res = await get(sepoliaPaths.config);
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

test('configured sale returns the exact controller price through the maximum safe 15-card purchase', async () => {
  const { get, state } = fixture();
  const maxUnitPrice = ((1n << 256n) - 1n) / 15n;
  for (const wei of [9_007_199_254_740_993n, maxUnitPrice]) {
    state.priceWei = wei.toString();
    const response = await get(sepoliaPaths.config);
    assert.equal(response.status, 200, await response.clone().text());
    const config = await response.json() as { priceWei: string; saleOpen: boolean };
    assert.equal(config.priceWei, wei.toString());
    assert.equal(config.saleOpen, true);
  }
  state.priceWei = (maxUnitPrice + 1n).toString();
  state.saleOpen = false;
  const invalid = await get(sepoliaPaths.config);
  assert.equal(invalid.status, 503);
  assert.equal((await invalid.json() as {error: {code: string}}).error.code, 'unavailable');
});

test('zero price requires a closed controller even when the collection is paused', async () => {
  const { get, state } = fixture();
  state.priceWei = '0';
  state.saleOpen = false;
  const closed = await get(sepoliaPaths.config);
  assert.equal(closed.status, 200, await closed.clone().text());
  const config = await closed.json() as { priceWei: string; saleOpen: boolean };
  assert.equal(config.priceWei, '0');
  assert.equal(config.saleOpen, false);
  state.saleOpen = true;
  for (const paused of [false, true]) {
    state.paused = paused;
    const invalid = await get(sepoliaPaths.config);
    assert.equal(invalid.status, 503);
    assert.equal((await invalid.json() as {error: {code: string}}).error.code, 'unavailable');
  }
});

test('inventory merges recent cards before indexed cards and excludes receipts and cards that changed owners', async () => {
  const { get } = fixture();
  const result = await get(inventoryPath + '&expectedIds=7,19');
  assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual(await result.json(), { items: [{ tokenId: 7 }, { tokenId: 22 }], nextCursor: 'next', observedBlock: 66, observedBlockHash: head });
});

test('pinned inventory continuation keeps the first block after the head moves; legacy cursors still use the current head', async () => {
  const { get, state } = fixture();
  const first = await get(inventoryPath);
  assert.equal(first.status, 200);
  const page = await first.json() as { nextCursor: string; observedBlock: number; observedBlockHash: string };
  assert.equal(page.observedBlockHash, head);
  state.latest = {number: '0x43', hash: nextHead};
  const continuation = inventoryPath + '&cursor=' + page.nextCursor + '&expectedIds=7,19';
  const pinned = await get(continuation + '&blockNumber=' + page.observedBlock + '&blockHash=' + page.observedBlockHash);
  assert.equal(pinned.status, 200, await pinned.clone().text());
  assert.deepEqual(await pinned.json(), {items: [{tokenId: 7}, {tokenId: 23}], nextCursor: null, observedBlock: 66, observedBlockHash: head});
  const legacy = await get(continuation);
  assert.equal(legacy.status, 200, await legacy.clone().text());
  assert.deepEqual(await legacy.json(), {items: [{tokenId: 19}, {tokenId: 23}], nextCursor: null, observedBlock: 67, observedBlockHash: nextHead});
  assert.deepEqual(state.cursors, [null, 'next', 'next']);
  assert.deepEqual(state.ownerCalls.slice(1), [{ids: [7, 19, 23], blockHash: head}, {ids: [7, 19, 23], blockHash: nextHead}]);
});

test('expected-only verification bypasses the NFT indexer and reads only requested IDs at the pinned block', async () => {
  const {get, state} = fixture();
  state.latest = {number: '0x43', hash: nextHead};
  const response = await get(inventoryPath + '&expectedIds=7,19&expectedOnly=true&' + pin);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), {items: [{tokenId: 7}], nextCursor: null, observedBlock: 66, observedBlockHash: head});
  assert.deepEqual(state.cursors, []);
  assert.deepEqual(state.ownerCalls, [{ids: [7, 19], blockHash: head}]);
});

test('incomplete pins and invalid expected-only queries fail before any provider reads', async () => {
  const {get, state} = fixture();
  const queries = ['blockNumber=66', 'blockHash=' + head, 'blockNumber=0x42&blockHash=' + head,
    'blockNumber=1.5&blockHash=' + head, 'blockNumber=-1&blockHash=' + head, 'blockNumber=9007199254740992&blockHash=' + head,
    'blockNumber=66&blockHash=0x1234', pin + '&blockNumber=66', pin + '&blockHash=' + head,
    'expectedOnly=true&expectedIds=7', pin + '&expectedOnly=true', pin + '&expectedOnly=true&expectedIds=',
    pin + '&expectedOnly=true&expectedIds=7&cursor=next', pin + '&expectedOnly=invalid&expectedIds=7'];
  for (const query of queries) {
    const response = await get(inventoryPath + '&' + query);
    assert.equal(response.status, 400, query);
    assert.equal(state.requests, 0, query);
  }
});

for (const mismatch of ['height', 'hash', 'missing block']) {
  for (const empty of [false, true]) {
    test(`pinned inventory reports a conflict for ${mismatch} with ${empty ? 'no eligible cards' : 'indexed cards'}`, async () => {
      const {get, state} = fixture();
      state.latest = {number: '0x43', hash: nextHead};
      if (mismatch === 'height') state.pinned = {number: '0x43', hash: head};
      else if (mismatch === 'hash') state.pinned = {number: '0x42', hash: nextHead};
      else state.pinned = null;
      if (empty) state.indexedNext = [1_000_022];
      const response = await get(inventoryPath + '&cursor=next&' + pin);
      assert.equal(response.status, 409, await response.clone().text());
      const body = await response.json() as {error: {code: string}};
      assert.equal(body.error.code, 'aborted');
    });
  }
}

test('malformed provider data stays unavailable instead of reporting a canonical change', async () => {
  const {get, state} = fixture();
  for (const malformed of [{number: 'invalid', hash: head}, {number: '0x42', hash: '0x123'}]) {
    state.pinned = malformed;
    const response = await get(inventoryPath + '&cursor=next&' + pin);
    assert.equal(response.status, 503, await response.clone().text());
    assert.equal((await response.json() as {error: {code: string}}).error.code, 'unavailable');
  }
});

test('unconfigured sale is closed and invalid requests do not perform provider reads', async () => {
  const { get, state } = fixture();
  state.configured = false;
  assert.deepEqual(await (await get(sepoliaPaths.config)).json(), { chainId: 11155111, collectionAddress: collection,
    controllerAddress: null, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 0, saleOpen: false });
  assert.equal((await get(sepoliaPaths.config, 'POST')).status, 405);
  for (const query of ['wallet=invalid', 'wallet=' + wallet + '&expectedIds=778', 'wallet=' + wallet + '&wallet=' + wallet]) {
    assert.equal((await get(sepoliaPaths.inventory + '?' + query)).status, 400);
  }
  assert.equal(state.requests, 0);
});

const mainnet = dmxSalePaths(1);

async function assertDeploymentMismatch(response: Response) {
  assert.equal(response.status, 409);
  assert.equal((await response.json() as {error: {code: string}}).error.code, 'failed-precondition');
}

test('mainnet requires the pinned collection and returns a zero-price closed configuration for a blank controller', async () => {
  const {env, get, state} = fixture(1);
  state.configured = false;
  const disabled = await get(mainnet.config);
  assert.equal(disabled.status, 200);
  assert.deepEqual(await disabled.json(), {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION,
    controllerAddress: null, priceWei: '0', maxQuantity: 15, remaining: 0, saleOpen: false, storefrontVisible: false});
  assert.equal((await get(mainnet.inventory + '?wallet=' + wallet)).status, 503);
  assert.equal(state.requests, 0);
  state.configured = true;
  Object.assign(env, {ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: collection});
  await assertDeploymentMismatch(await get(mainnet.config));
  Object.assign(env, {ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: DMX_MAINNET_COLLECTION});
  Object.defineProperty(env, 'ETHEREUM_DMX_MAINNET_SALE_ADDRESS', {value: 'bad-address'});
  await assertDeploymentMismatch(await get(mainnet.config));
  assert.equal(state.requests, 0);
});

test('mainnet rejects missing or mismatched controller versions before serving sale state', async () => {
  for (const address of [legacy.controller, successor]) {
    const {get, state, env} = fixture(1, address);
    for (const version of [undefined, '', '4', address === legacy.controller ? '3' : '2']) {
      Object.assign(env, {ETHEREUM_DMX_MAINNET_SALE_VERSION: version});
      await assertDeploymentMismatch(await get(mainnet.config));
      await assertDeploymentMismatch(await get(DMX_MAINNET_SALE_STATE_PATH));
    }
    assert.equal(state.requests, 0);
  }
});

test('mainnet opens only when the correct controller and collection agree on chain 1', async () => {
  const {get, state} = fixture(1);
  const config = async () => {
    const response = await get(mainnet.config);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as {saleOpen: boolean};
  };
  state.priceWei = '543210987654321';
  state.remaining = 397;
  assert.deepEqual(await config(), {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: controller,
    priceWei: state.priceWei, maxQuantity: 15, remaining: 397, saleOpen: true, storefrontVisible: true});
  state.owner = wallet;
  assert.equal((await config()).saleOpen, false);
  state.owner = controller;
  state.paused = true;
  assert.equal((await config()).saleOpen, false);
  state.paused = false;
  state.saleOpen = false;
  assert.equal((await config()).saleOpen, false);
  state.saleOpen = true;
  state.boundCollection = collection;
  await assertDeploymentMismatch(await get(mainnet.config));
  state.boundCollection = DMX_MAINNET_COLLECTION;
  state.emptyController = true;
  await assertDeploymentMismatch(await get(mainnet.config));
  state.emptyController = false;
  state.priceWei = '0';
  await assertDeploymentMismatch(await get(mainnet.config));
});

test('mainnet visibility immediately gates legacy storefront reads independently of chain state, checkout and inventory', async () => {
  const {get, state, env} = fixture(1);
  Object.assign(env, {ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '19900'});
  for (const visibility of [0, null, new Error('Database unavailable')]) {
    state.visibility = visibility;
    const storefront = await get(mainnet.config);
    assert.equal(storefront.status, 200);
    assert.deepEqual(await storefront.json(), {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: null,
      priceWei: '0', maxQuantity: 15, remaining: 0, saleOpen: false, storefrontVisible: false});
  }
  assert.equal(state.requests, 0);
  const real = await (await get(DMX_MAINNET_SALE_STATE_PATH)).json();
  assert.deepEqual(real, {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: controller, priceWei: state.priceWei,
    maxQuantity: 15, remaining: 491, saleOpen: true, stripeCheckout: {enabled: true, unitAmountCents: 19900}});
  assert.equal((await get(mainnet.inventory + '?wallet=' + wallet)).status, 200);
  state.visibility = 1;
  assert.deepEqual(await (await get(mainnet.config)).json(), {...real, storefrontVisible: true});
  state.visibility = 0;
  assert.equal((await (await get(mainnet.config)).json() as {controllerAddress: string | null}).controllerAddress, null);
  assert.equal((await get(DMX_MAINNET_SALE_STATE_PATH + '?visible=true')).status, 400);
});

test('mainnet inventory indexes the mainnet collection and verifies only at the requested canonical block', async () => {
  const {get, state} = fixture(1);
  state.latest = {number: '0x43', hash: nextHead};
  const response = await get(mainnet.inventory + '?wallet=' + wallet + '&expectedIds=7&' + pin);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), {items: [{tokenId: 7}, {tokenId: 22}], nextCursor: 'next', observedBlock: 66, observedBlockHash: head});
  assert.deepEqual(state.ownerCalls, [{ids: [7, 19, 22], blockHash: head}]);
  assert.deepEqual(state.cursors, [null]);
});

test('a closed controller proves a previous purchase only when its own on-chain pool has shrunk', async () => {
  const {env, get, state} = fixture(1);
  env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH = deploymentHash;
  state.saleOpen = false;
  state.remaining = 100;
  const read = async () => {
    const response = await get(mainnet.config);
    assert.equal(response.status, 200, await response.clone().text());
    const config = await response.json() as {saleOpen: boolean; hasPurchases?: boolean};
    assert.equal(config.saleOpen, false);
    return config.hasPurchases === true;
  };
  for (const amount of [100, 99, -1]) {
    state.initialRemaining = amount;
    assert.equal(await read(), false);
  }
  state.initialRemaining = 102;
  assert.equal(await read(), true);
  env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH = '';
  assert.equal(await read(), false);
  state.remaining = 0;
  assert.equal(await read(), true);
});

test('mainnet rejects a provider answering with the Sepolia chain ID for configuration and inventory', async () => {
  const {get, state} = fixture(1);
  state.rpcChain = '0xaa36a7';
  for (const path of [mainnet.config, mainnet.inventory + '?wallet=' + wallet + '&expectedOnly=true&expectedIds=7&' + pin]) {
    const response = await get(path);
    assert.equal(response.status, 503);
    assert.equal((await response.json() as {error: {code: string}}).error.code, 'unavailable');
  }
  assert.deepEqual(state.ownerCalls, []);
});

test('mainnet and Sepolia cache priming stays independent with the same controller address', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const eth = fixture(1);
  const sep = fixture(11155111);
  eth.state.priceWei = '123456789';
  eth.state.remaining = 397;
  const keys = {eth: 'dmx-sale:1:' + DMX_MAINNET_COLLECTION + ':' + controller, sep: 'dmx-sale:11155111:' + collection + ':' + controller};
  const caches = new Map<string, InstanceType<typeof EthereumPublicReadCacheObject>>();
  const namespace = {
    idFromName: (name: string) => name,
    getByName: (name: string) => {
      const cache = caches.get(name);
      assert.ok(cache, 'Unexpected sale cache key ' + name);
      return cache;
    },
  };
  for (const [key, f] of [[keys.eth, eth], [keys.sep, sep]] as const) {
    Object.assign(f.env, {ETHEREUM_PUBLIC_READ_CACHE: namespace});
    const ctx = {id: {equals: (target: unknown) => target === key}} as unknown as DurableObjectState;
    caches.set(key, new EthereumPublicReadCacheObject(ctx, f.env as unknown as Env));
  }
  t.mock.method(globalThis, 'fetch', ((url, init) =>
    new URL(String(url)).hostname === 'eth-mainnet.g.alchemy.com' ? eth.fetcher(url, init) : sep.fetcher(url, init)) satisfies typeof fetch);
  for (const [f, chainId] of [[eth, 1], [sep, 11155111], [eth, 1], [sep, 11155111]] as const) {
    const response = await f.get(dmxSalePaths(chainId).config);
    assert.equal(response.status, 200, await response.clone().text());
    const config = await response.json() as {chainId: number; remaining: number; priceWei: string};
    assert.equal(config.chainId, chainId);
    assert.equal(config.priceWei, f.state.priceWei);
    assert.equal(config.remaining, f.state.remaining);
  }
  assert.equal(eth.state.blockReads, 1);
  assert.equal(sep.state.blockReads, 1);
  now += 3_001;
  eth.state.boundCollection = collection;
  await assertDeploymentMismatch(await eth.get(mainnet.config));
});


test('a burst of 100 sale page reads shares one price snapshot per three-second cache interval', async t => {
  const { env, get, state, fetcher } = fixture();
  t.mock.method(globalThis, 'fetch', fetcher);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const key = 'dmx-sale:11155111:' + collection + ':' + controller;
  const ctx = { id: { equals: (other: unknown) => other === key } } as unknown as DurableObjectState;
  const cache = new EthereumPublicReadCacheObject(ctx, env as unknown as Env);
  Object.assign(env, { ETHEREUM_PUBLIC_READ_CACHE: {
    idFromName: (name: string) => name,
    getByName: (name: string) => { assert.equal(name, key); return cache; },
  } });
  const readPrices = async (count: number, expected: string) => {
    const responses = await Promise.all(Array.from({length: count}, () => get(sepoliaPaths.config)));
    for (const response of responses) {
      assert.equal(response.status, 200);
      const config = await response.json() as {remaining: number; priceWei: string};
      assert.equal(config.remaining, 491);
      assert.equal(config.priceWei, expected);
    }
  };
  const initial = '2500000000000001';
  state.priceWei = initial;
  await readPrices(100, initial);
  assert.equal(state.blockReads, 1);
  state.priceWei = '3750000000000001';
  state.latest = {number: '0x43', hash: nextHead};
  now += 2999;
  await readPrices(1, initial);
  assert.equal(state.blockReads, 1);
  now++;
  await readPrices(100, state.priceWei);
  assert.equal(state.blockReads, 2);
});

test('V3 rejects the former owner and quotes one canonical V3 block', async () => {
  const {get,state} = fixture(1, successor);
  const read = async () => {
    const response = await get(mainnet.config);
    assert.equal(response.status,200);
    return await response.json() as import('../../../../shared/ethereum/dmxSale.ts').DmxSaleConfig;
  };
  state.owner = legacy.controller;
  await assertDeploymentMismatch(await get(mainnet.config));
  await assertDeploymentMismatch(await get(DMX_MAINNET_SALE_STATE_PATH));
  state.owner = successor;
  const v3 = await read();
  assert.equal(v3.controllerAddress,successor);
  assert.ok(v3.saleOpen && v3.v3);
  const path = DMX_DISCOUNT_PATH+'?wallet='+wallet;
  const result = await get(path);
  assert.equal(result.status,200,await result.clone().text());
  const quote = await result.json();
  assert.ok(validDmxDiscountQuote(quote,v3,wallet));
  assert.deepEqual(quote.offers.map(t=>[t.tierId,t.maxQuantity]),[[1,1],[0,1]]);
  assert.equal(quote.blockNumber,66);
  assert.equal(quote.blockHash,head);
  assert.equal(quote.used,1);
  state.discountPaused=true;
  assert.deepEqual((await (await get(path)).json() as {offers: unknown[]}).offers,[]);
  assert.equal((await get(path+'&wallet='+wallet)).status,400);
  state.pinned=null;
  assert.equal((await get(path)).status,503);
});

test('a cached V2 sale cannot replace the configured V3 controller', async () => {
  const { env, get } = fixture(1, successor);
  const value = { chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: legacy.controller,
    priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 73, saleOpen: true };
  Object.assign(env, { ETHEREUM_PUBLIC_READ_CACHE: {
    getByName: () => ({ dmxSaleConfig: async () => ({ ok: true, value }) }),
  } });
  await assertDeploymentMismatch(await get(mainnet.config));
  await assertDeploymentMismatch(await get(DMX_MAINNET_SALE_STATE_PATH));
});

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} rejects malformed sale data and keeps cache outages retryable`, async () => {
    const { env, get } = fixture(chainId);
    const { config } = dmxSalePaths(chainId);
    const sale = { chainId, collectionAddress: chainId === 1 ? DMX_MAINNET_COLLECTION : collection,
      controllerAddress: controller, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 73, saleOpen: true };
    let cached: typeof sale | null = sale;
    let available = true;
    Object.assign(env, { ETHEREUM_PUBLIC_READ_CACHE: {
      getByName: () => ({ dmxSaleConfig: async () => {
        if (!available) throw new Error('Cache unavailable');
        return { ok: true, value: cached };
      } }),
    } });
    assert.equal((await get(config)).status, 200);
    for (const value of [{ ...sale, remaining: 500 }, null]) {
      cached = value;
      const invalid = await get(config);
      if (chainId === 1) await assertDeploymentMismatch(invalid);
      else {
        assert.equal(invalid.status, 503);
        assert.equal((await invalid.json() as { error: { code: string } }).error.code, 'unavailable');
      }
    }
    available = false;
    assert.equal((await get(config)).status, 503);
  });
}
