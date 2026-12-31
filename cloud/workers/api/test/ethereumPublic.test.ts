import assert from 'node:assert/strict';
import test from 'node:test';
import { ethereumPublicRoutes as routes } from '../../../../shared/api/ethereumPublic.ts';
import { decodeReturn, encodeAbi, encodeCall, ETHEREUM_EVENT_TOPICS } from '../../../../shared/ethereum/abi.ts';
import { ETHEREUM_API_PATHS as paths, type EthereumInventoryResponse, type EthereumPublicCollectionConfig, type EthereumPublicCollectionScope, type EthereumStats } from '../../../../shared/ethereum/api.ts';
import { ETHEREUM_CRATES_PER_RELIC, ethereumMetadataTokenId, type EthereumInventoryItem } from '../../../../shared/ethereum/protocol.ts';
import descriptor from '../../../../shared/ethereum/revealCatalog.json';
import { parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { ethereumCatalogSnapshot, requireEthereumCatalogSnapshot, type EthereumRevealCatalogSnapshot } from '../src/ethereumCatalogRevision.ts';
import { ethereumPublicRequest } from '../src/ethereumPublic.ts';
import { ethereumRpc, type EthereumCollectionReadContext, type EthereumEnvironment, type EthereumRequestContext } from '../src/ethereumRuntime.ts';
import { ethereumCollectionRead, ethereumCollectionStats, ethereumInventoryItems } from '../src/ethereumRead.ts';
import { EthereumPublicReadCache, ethereumPublicReadCacheKey } from '../src/ethereumPublicReadCache.ts';
import { EthereumProviderBudgetStore, ProviderBudgetClient, type ProviderBudgetRequest, type ProviderBudgetSql } from '../src/ethereumProviderBudget.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';
import { d1Database } from './commerceD1Harness.ts';

const { EthereumPublicReadCacheObject } = await loadCloudflareWorkersModule(() => import('../src/ethereumPublicReadCacheObject.ts'));
const CONTRACT = `0x${'11'.repeat(20)}`;
const MAINNET_CONTRACT = '0x08cded8258730bda384ff198001e47a1b50f7f9d';
const BLOCK_HASH = `0x${'ab'.repeat(32)}`;
const TRANSACTION_HASH = `0x${'cd'.repeat(32)}`;
type Rpc = { id: number; method: string; params: unknown[] };
type PublicStats = EthereumStats & EthereumPublicCollectionScope;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(chainId = 1, state: EthereumRevealDeployment['state'] = 'active', contract = CONTRACT) {
  const database = createOpsTestDatabase();
  const deploymentId = chainId === 1 ? 'mainnet-v1' : 'test-sepolia';
  const metadataBaseUri = chainId === 1 ? 'https://cdn.mons.shop/111k/' : 'https://cdn.mons.shop/111k-sepolia/test-sepolia/';
  const dropId = chainId === 1 ? '111k' : '111k_devnet';
  const price = chainId === 1 ? 30_000_000_000_000_000n : 100_000_000_000_000n;
  database.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,deployment_block,catalog_version,template_json,
      template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
    VALUES(?,?,?,?,?,100,?,?,?, ?,3,1,1,1,1)`)
    .run(deploymentId, dropId, chainId, contract, metadataBaseUri, descriptor.catalogVersion,
      JSON.stringify({ name: '{{tokenId}}', description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png', attributes: [] }),
      '0'.repeat(64), state);
  const controller = new AbortController();
  const counts = { registry: 0, snapshots: 0, stats: 0, rpc: 0 };
  let missing = false;
  let beforeRegistry: (read: number) => void | Promise<void> = () => {};
  let duringStats: () => void | Promise<void> = () => {};
  let snapshot: (tokenIds: string[]) => EthereumRevealCatalogSnapshot | Promise<EthereumRevealCatalogSnapshot> = () =>
    ({ deploymentId, catalogRevision: 0, artworks: [] });
  const original = d1Database(database);
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
      if (property === 'first') return async <T>(column?: string): Promise<T | null> => {
        await beforeRegistry(++counts.registry);
        if (missing) return null;
        return column === undefined ? target.first<T>() : target.first<T>(column);
      };
      return Reflect.get(target, property);
    },
  });
  const ops = new Proxy(original, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      return Reflect.get(target, property);
    },
  });
  const commerce = new Proxy({} as D1Database, { get: () => assert.fail('Public reads must not access Commerce') });
  const namespace = new Proxy({} as Env['ETHEREUM_REVEAL'], {
    get(_target, property) {
      assert.equal(property, 'getByName');
      return (name: string) => {
        assert.equal(name, `${chainId}:${contract}`);
        return { catalogSnapshot: async (_deployment: EthereumRevealDeployment, tokenIds: string[], open?: boolean) => {
          counts.snapshots++;
          const first = await snapshot(tokenIds);
          return open && !('nextOffset' in first) ? { ...first, readNext: snapshot } : first;
        } };
      };
    },
  });
  const limiter: RateLimit = { limit: async () => ({ success: true }) };
  const env: EthereumEnvironment = {
    OPS_DB: ops, COMMERCE_DB: commerce, ALCHEMY_MI_NOTE_API_KEY: 'public-test-only',
    ETHEREUM_111K_CHAIN_ID: '11155111', ETHEREUM_111K_CONTRACT_ADDRESS: contract,
    ETHEREUM_111K_METADATA_BASE_URI: 'https://cdn.mons.shop/111k-sepolia/test-sepolia/',
    ETHEREUM_111K_DEPLOYMENT_BLOCK: '100', ETHEREUM_111K_RPC_URL: '',
    STAFF_AUTH_CHALLENGE_RATE_LIMITER: limiter, STAFF_AUTH_SESSION_RATE_LIMITER: limiter,
    PUBLIC_SHOP_RATE_LIMITER: limiter, ETHEREUM_REVEAL: namespace,
  };
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, chainId === 1 ? 'eth-mainnet.g.alchemy.com' : 'eth-sepolia.g.alchemy.com');
    if (url.pathname.includes('/nft/v3/')) return Response.json({ ownedNfts: [] });
    const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
    const respond = async ({ id, method, params }: Rpc) => {
      counts.rpc++;
      let result: unknown;
      if (method === 'eth_chainId') result = `0x${chainId.toString(16)}`;
      else if (method === 'eth_getBlockByNumber') result = { number: '0x64', hash: BLOCK_HASH };
      else if (method === 'eth_getTransactionReceipt') result = null;
      else {
        assert.equal(method, 'eth_call');
        const call = params[0] as { to: string; data: string };
        assert.equal(call.to, contract);
        if (call.data === encodeCall('MAX_RELICS()', [], [])) result = encodeAbi(['uint256'], [18]);
        else if (call.data === encodeCall('getRelicClaimedMask()', [], [])) result = encodeAbi(['uint256'], [0]);
        else {
          assert.equal(call.data.slice(0, 10), encodeCall('stats(address)', [], []));
          assert.equal(call.data.length, 74);
          counts.stats++;
          await duringStats();
          result = encodeAbi(['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bytes32',
            'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
          [0, 0, 0, price, price * 10n, false, `0x${'00'.repeat(32)}`, price / 2n, 1, 0, 0, 0, 500, 0, 0]);
        }
      }
      return { jsonrpc: '2.0', id, result };
    };
    return Response.json(Array.isArray(payload) ? await Promise.all(payload.map(respond)) : await respond(payload));
  };
  const context: EthereumRequestContext = { env, signal: controller.signal, nowMs: 1, fetch: providerFetch };
  const readContext: EthereumCollectionReadContext = { ...context,
    config: { chainId, contractAddress: contract, enabled: true, metadataBaseUri, deploymentBlock: 100 } };
  const request = (path: string, extra = '') => ethereumPublicRequest(new Request(
    `https://api.mons.shop${path}?chainId=${chainId}&contractAddress=${contract}${extra}`,
    { headers: { Origin: 'https://vvv.so' } }), context, path);
  const readDeployment = () => parseEthereumRevealDeployment(database.prepare('SELECT * FROM ethereum_reveal_deployments WHERE deployment_id=?')
    .get(deploymentId) as Record<string, unknown>);
  return { database, controller, counts, context, readContext, env, request, readDeployment,
    chainId, deploymentId, dropId, metadataBaseUri, price,
    beforeRegistry: (hook: typeof beforeRegistry) => { beforeRegistry = hook; },
    disappear: () => { missing = true; },
    duringStats: (hook: typeof duringStats) => { duringStats = hook; },
    snapshot: (hook: typeof snapshot) => { snapshot = hook; },
    beginUpdate: () => database.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=1,revision=revision+1 WHERE deployment_id=?')
      .run('test-update', deploymentId),
    finishUpdate: () => database.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=revision+1 WHERE deployment_id=?')
      .run(deploymentId),
    setCatalogRevision: (revision: number) => database.prepare(`UPDATE ethereum_reveal_deployments
      SET effective_catalog_version=?,effective_catalog_sha256=?,catalog_revision=?,revision=revision+1 WHERE deployment_id=?`)
      .run(descriptor.catalogVersion, descriptor.manifestSha256, revision, deploymentId),
  };
}

function publicCacheBinding(env: EthereumEnvironment) {
  const objects = new Map<string, InstanceType<typeof EthereumPublicReadCacheObject>>();
  return {
    idFromName: (name: string) => name,
    getByName(name: string) {
      const id = { equals: (other: string) => other === name };
      if (!objects.has(name)) objects.set(name, new EthereumPublicReadCacheObject({ id } as unknown as DurableObjectState, env as Env));
      return objects.get(name)!;
    },
  };
}

function storefrontStats(context: EthereumRequestContext, owner?: string) {
  const url = new URL(paths.stats, 'https://api.mons.shop');
  if (owner) url.searchParams.set('owner', owner);
  return ethereumPublicRequest(new Request(url, { headers: { Origin: 'https://mons.shop' } }), context, paths.stats) as Promise<EthereumStats>;
}

test('anonymous storefront stats coalesce for two seconds without accessing D1', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(11155111);
  t.after(() => f.database.close());
  f.env.OPS_DB = new Proxy(f.env.OPS_DB, { get: () => assert.fail('Storefront stats must not access Ops') });
  const provider = t.mock.method(globalThis, 'fetch', f.context.fetch);
  f.context.fetch = provider;
  const grants: number[] = [];
  f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'true';
  f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: () => ({
    async grant({ wanted }) {
      grants.push(wanted);
      return { granted: wanted, issuedAtMs: now, expiresAtMs: now + 1_000, retryAfterMs: 0 };
    },
    async reportThrottle() { assert.fail('Unexpected provider throttle'); },
  }) };
  f.env.ETHEREUM_PUBLIC_READ_CACHE = publicCacheBinding(f.env);
  const burst = await Promise.all(Array.from({ length: 20 }, () => storefrontStats(f.context)));
  assert.deepEqual(f.counts, { registry: 0, snapshots: 0, stats: 1, rpc: 4 });
  assert.equal(provider.mock.callCount(), 2);
  now += 1_999;
  assert.deepEqual(await storefrontStats(f.context), burst[0]);
  assert.equal(provider.mock.callCount(), 2);
  assert.deepEqual(grants, [100]);
  now++;
  await storefrontStats(f.context);
  assert.equal(f.counts.stats, 2);
  assert.deepEqual(grants, [100, 100]);
  f.env.ETHEREUM_PUBLIC_READ_CACHE_ENABLED = 'false';
  const direct = await storefrontStats(f.context);
  assert.equal(f.counts.stats, 3);
  for (const stats of burst) assert.deepEqual(stats, direct);
});

test('storefront stats retry a cache hit that expires in transit', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(11155111);
  t.after(() => f.database.close());
  t.mock.method(globalThis, 'fetch', f.context.fetch);
  const binding = publicCacheBinding(f.env);
  f.env.ETHEREUM_PUBLIC_READ_CACHE = binding;
  const lookup = t.mock.method(binding, 'getByName');
  await storefrontStats(f.context);
  const object = lookup.mock.calls[0].result!;
  const read = object.storefrontStats.bind(object);
  const delayed = t.mock.method(object, 'storefrontStats', async () => {
    const result = await read();
    now += 2;
    return result;
  });
  now += 1_999;
  await storefrontStats(f.context);
  assert.equal(delayed.mock.callCount(), 2);
  assert.equal(f.counts.stats, 2);
});

test('wallet stats and storefront stats without a cache binding stay fresh', async t => {
  const f = fixture(11155111);
  t.after(() => f.database.close());
  assert.equal((await storefrontStats(f.context)).owner, null);
  const wallet = `0x${'22'.repeat(20)}`;
  f.env.ETHEREUM_PUBLIC_READ_CACHE = { getByName: () => assert.fail('Wallet stats must bypass the storefront cache') };
  for (let i = 0; i < 2; i++) assert.equal((await storefrontStats(f.context, wallet)).owner, wallet);
  assert.equal(f.counts.stats, 3);
  assert.equal(f.counts.registry, 0);
});

test('storefront stats isolate scoped requests and reject outdated storefront identities', async t => {
  t.mock.method(Date, 'now', () => 1_000_000);
  const f = fixture(11155111);
  t.after(() => f.database.close());
  t.mock.method(globalThis, 'fetch', f.context.fetch);
  f.env.ETHEREUM_PUBLIC_READ_CACHE = publicCacheBinding(f.env);
  await storefrontStats(f.context);
  const [config, scoped] = await Promise.all([f.request(paths.config), f.request(paths.stats)]) as [EthereumPublicCollectionConfig, PublicStats];
  assert.equal(config.deploymentId, f.deploymentId);
  assert.equal(scoped.deploymentId, f.deploymentId);
  assert.equal(f.counts.stats, 2);
  assert.equal(f.counts.registry, 4);

  const previous = { ...f.context, env: { ...f.env } };
  f.env.ETHEREUM_111K_DEPLOYMENT_BLOCK = '101';
  await storefrontStats(f.context);
  f.env.ETHEREUM_111K_METADATA_BASE_URI = 'https://cdn.mons.shop/111k-sepolia/replacement/';
  await storefrontStats(f.context);
  assert.equal(f.counts.stats, 4);
  await assert.rejects(storefrontStats(previous), { code: 'unavailable', message: 'Storefront statistics cache scope changed.' });
  assert.equal(f.counts.stats, 4);
  assert.equal(f.counts.registry, 4);
});

function installPublicCache(f: ReturnType<typeof fixture>) {
  const cache = new EthereumPublicReadCache();
  f.env.ETHEREUM_PUBLIC_READ_CACHE = {
    getByName: () => ({
      storefrontStats: async () => assert.fail('Unexpected storefront stats request'),
      stats: async (scope, owner) => ({ ok: true, value: await cache.readEntry(ethereumPublicReadCacheKey(scope, 'stats', owner),
        owner === null ? 2_000 : 1_000, signal => ethereumCollectionStats({ ...f.readContext, signal,
          chainCheck: undefined, relicInterfaceCheck: undefined }, owner)) }),
      ownerIds: async () => assert.fail('Stats requests must not load inventory'),
    }),
  };
}

for (const enabled of [undefined, 'true']) test(`scoped config and stats use cache when enabled=${enabled}`, async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.env.ETHEREUM_PUBLIC_READ_CACHE_ENABLED = enabled;
  installPublicCache(f);
  const [config, stats] = await Promise.all([f.request(paths.config), f.request(paths.stats)]);
  assert.equal((config as EthereumPublicCollectionConfig).cratePriceWei, (stats as PublicStats).cratePriceWei);
  assert.equal(f.counts.stats, 1);
  assert.equal(f.counts.registry, 4);
  assert.equal(f.counts.snapshots, 0);
  const walletA = `0x${'22'.repeat(20)}`;
  const walletB = `0x${'33'.repeat(20)}`;
  const [first, second, repeat] = await Promise.all([
    f.request(paths.stats, `&owner=${walletA}`), f.request(paths.stats, `&owner=${walletB}`), f.request(paths.stats, `&owner=${walletA}`),
  ]) as PublicStats[];
  assert.equal(first.owner, walletA);
  assert.equal(second.owner, walletB);
  assert.equal(repeat.owner, walletA);
  assert.equal(f.counts.stats, 3);
});

test('fallback reads remain fresh while bypassing public cache and provider budget bindings', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.env.ETHEREUM_PUBLIC_READ_CACHE_ENABLED = 'false';
  f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'false';
  f.env.QUICKNODE_ETHEREUM_MAINNET_ENABLED = 'false';
  f.env.ETHEREUM_PUBLIC_READ_CACHE = { getByName: () => assert.fail('Fallback must not use the public cache') };
  f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: () => assert.fail('Fallback must not acquire provider budget') };
  const originalFetch = f.context.fetch;
  let ownerReads = 0;
  f.context.fetch = (input, init) => {
    if (String(input).includes('/nft/v3/')) ownerReads++;
    return originalFetch(input, init);
  };
  const first = await f.request(paths.stats) as PublicStats;
  const second = await f.request(paths.stats) as PublicStats;
  assert.deepEqual(second, first);
  assert.equal(f.counts.stats, 2);
  const wallet = `0x${'22'.repeat(20)}`;
  const firstInventory = await f.request(paths.inventory, `&owner=${wallet}`);
  const secondInventory = await f.request(paths.inventory, `&owner=${wallet}`);
  assert.deepEqual(secondInventory, firstInventory);
  assert.equal(ownerReads, 2);
});

for (const { name, path, extra, ttlMs } of [
  { name: 'anonymous stats', path: paths.stats, extra: '', ttlMs: 2_000 },
  { name: 'config', path: paths.config, extra: '', ttlMs: 2_000 },
  { name: 'wallet stats', path: paths.stats, extra: `&owner=0x${'22'.repeat(20)}`, ttlMs: 1_000 },
]) {
  test(`${name} refills a cached snapshot that expires during the final registry read`, async t => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const f = fixture();
    t.after(() => f.database.close());
    installPublicCache(f);
    await f.request(path, extra);
    assert.equal(f.counts.stats, 1);
    now += ttlMs - 100;
    const finalRead = f.counts.registry + 2;
    f.beforeRegistry(read => { if (read === finalRead) now += 1_200; });
    const result = await f.request(path, extra) as Record<string, unknown>;
    assert.equal(f.counts.stats, 2);
    assert.equal(f.counts.registry, 6);
    assert.equal(Object.hasOwn(result, 'expiresAtMs'), false);
    assert.equal(Object.hasOwn(result, 'publicReadCacheExpiresAtMs'), false);
  });
}

test('a cold statistics fill taking longer than its cache TTL is returned without repeated provider reads', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  t.after(() => f.database.close());
  installPublicCache(f);
  f.duringStats(() => { now += 3_000; });
  const result = await f.request(paths.stats) as PublicStats;
  assert.equal(result.contractAddress, CONTRACT);
  assert.equal(f.counts.stats, 1);
  await f.request(paths.stats);
  assert.equal(f.counts.stats, 2);
});

test('repeated final-registry expiry yields to the request deadline instead of returning stale data', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  t.after(() => f.database.close());
  installPublicCache(f);
  f.beforeRegistry(read => { if (read % 2 === 0) now += 2_500; });
  const reason = new Error('Request deadline reached');
  const timer = setTimeout(() => f.controller.abort(reason), 20);
  try {
    await assert.rejects(f.request(paths.stats), error => error === reason);
    assert.ok(f.counts.stats >= 1);
  } finally { clearTimeout(timer); }
});

test('cached stats cannot bypass final registry checks or authoritative catalog-update revisions', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  installPublicCache(f);
  await f.request(paths.stats);
  f.beginUpdate();
  f.snapshot(() => ({ deploymentId: f.deploymentId, catalogRevision: 1, artworks: [] }));
  const updated = await f.request(paths.stats) as PublicStats;
  assert.equal(updated.catalogRevision, 1);
  assert.equal(f.counts.stats, 2);
  const before = f.counts.registry;
  f.beforeRegistry(read => {
    if (read === before + 2) f.disappear();
  });
  await assert.rejects(f.request(paths.stats), /not registered/);
  assert.equal(f.counts.stats, 2);
});

test('cached inventory candidates still recheck ownership and merge each callers recent IDs', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const wallet = `0x${'22'.repeat(20)}`;
  const otherWallet = `0x${'33'.repeat(20)}`;
  const cache = new EthereumPublicReadCache();
  let candidateReads = 0;
  let ownershipReads = 0;
  let head = 100;
  let crateOwner = wallet;
  f.env.ETHEREUM_PUBLIC_READ_CACHE = { getByName: () => ({
    storefrontStats: async () => assert.fail('Unexpected storefront stats request'),
    stats: async () => assert.fail('Inventory does not request stats'),
    ownerIds: async (scope, owner, cursor) => ({ ok: true,
      value: await cache.read(ethereumPublicReadCacheKey(scope, 'owner-ids', owner, cursor), 2_000, async () => {
        candidateReads++;
        return { ids: ['111112'], nextCursor: null };
      }) }),
  }) };
  const originalFetch = f.context.fetch;
  f.context.fetch = async (input, init) => {
    if (String(input).startsWith('https://cdn.mons.shop/')) {
      return Response.json({ name: 'Item', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
    }
    const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
    const blockHash = `0x${head.toString(16).padStart(64, '0')}`;
    if (!Array.isArray(payload) && payload.method === 'eth_getBlockByNumber') {
      return Response.json({ jsonrpc: '2.0', id: payload.id, result: { number: `0x${head.toString(16)}`, hash: blockHash } });
    }
    if (Array.isArray(payload)) {
      return Response.json(payload.map(call => {
        const { data } = call.params[0] as { data: string };
        assert.equal(data.slice(0, 10), encodeCall('getTokenInfos(uint256[])', [], []));
        assert.deepEqual(call.params[1], { blockHash, requireCanonical: true });
        ownershipReads++;
        const [ids] = decodeReturn(['uint256[]'], `0x${data.slice(10)}`) as [bigint[]];
        return { jsonrpc: '2.0', id: call.id, result: encodeAbi(['(uint8,uint256,address)[]'], [ids.map(id =>
          id === 111112n ? [2, 1, crateOwner] : [1, id, wallet])]) };
      }));
    }
    return originalFetch(input, init);
  };
  type Inventory = { items: Array<{ tokenId: string; owner: string }>; observedBlock: number };
  const first = await f.request(paths.inventory, `&owner=${wallet}&expectedTokenIds=7`) as Inventory;
  assert.deepEqual(first.items.map(item => item.tokenId), ['111112', '7']);
  assert.equal(first.observedBlock, 100);
  head = 101;
  crateOwner = otherWallet;
  const second = await f.request(paths.inventory, `&owner=${wallet}&expectedTokenIds=21`) as Inventory;
  assert.deepEqual(second.items.map(item => item.tokenId), ['21']);
  assert.ok(second.items.every(item => item.owner === wallet));
  assert.equal(second.observedBlock, 101);
  assert.equal(candidateReads, 1);
  assert.equal(ownershipReads, 2);
});

for (const mode of ['legacy', 'scoped', 'prechecked', 'persistent'] as const) {
  test(`cold ${mode} inventory completes within the public burst using actual permit accounting`, async t => {
    t.mock.method(Date, 'now', () => 1_000_000);
    const f = fixture(11155111);
    t.after(() => f.database.close());
    const sql: ProviderBudgetSql = { exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>) {
      const statement = f.database.prepare(query);
      const values = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => values as T[] };
    } };
    const store = new EthereumProviderBudgetStore(sql, action => {
      f.database.exec('BEGIN');
      try { const result = action(); f.database.exec('COMMIT'); return result; }
      catch (error) { f.database.exec('ROLLBACK'); throw error; }
    });
    const grants: Array<ProviderBudgetRequest & { granted: number }> = [];
    f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'true';
    f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: provider => {
      assert.equal(provider, 'alchemy');
      return {
        async grant(request) {
          const result = store.grant(request, Date.now());
          grants.push({ ...request, granted: result.granted });
          return result;
        },
        async reportThrottle() { assert.fail('Successful local providers must not be throttled'); },
      };
    } };
    const wallet = `0x${'22'.repeat(20)}`;
    const originalFetch = f.context.fetch;
    const blocks: unknown[][] = [];
    let candidateReads = 0;
    let ownershipReads = 0;
    f.context.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'cdn.mons.shop') return Response.json({ name: 'Item', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
      if (url.pathname.includes('/nft/v3/')) {
        candidateReads++;
        return Response.json({ ownedNfts: [{ tokenId: '111112', contractAddress: CONTRACT }] });
      }
      const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
      if (Array.isArray(payload)) {
        assert.equal(payload.length, 1);
        return Response.json(payload.map(call => {
          const { data } = call.params[0] as { data: string };
          assert.equal(data.slice(0, 10), encodeCall('getTokenInfos(uint256[])', [], []));
          assert.deepEqual(call.params[1], { blockHash: BLOCK_HASH, requireCanonical: true });
          ownershipReads++;
          const [ids] = decodeReturn(['uint256[]'], `0x${data.slice(10)}`) as [bigint[]];
          return { jsonrpc: '2.0', id: call.id, result: encodeAbi(['(uint8,uint256,address)[]'], [ids.map(id =>
            id === 111112n ? [2, 1, wallet] : [1, id, wallet])]) };
        }));
      }
      if (payload.method === 'eth_getBlockByNumber') blocks.push(payload.params);
      return originalFetch(input, init);
    };
    if (mode === 'scoped') {
      t.mock.method(globalThis, 'fetch', f.context.fetch);
      f.env.ETHEREUM_PUBLIC_READ_CACHE = publicCacheBinding(f.env);
    }
    const extra = `owner=${wallet}&expectedTokenIds=7`;
    const request = new Request(`https://api.mons.shop${paths.inventory}?${extra}`, { headers: { Origin: 'https://mons.shop' } });
    let result: object;
    if (mode === 'prechecked' || mode === 'persistent') {
      const context = { ...f.readContext, fetch: f.context.fetch };
      if (mode === 'persistent') context.providerBudgetClient = new ProviderBudgetClient(f.env.ETHEREUM_PROVIDER_BUDGET);
      else await ethereumRpc(context, 'eth_chainId', []);
      assert.ok(context.providerBudgetClient);
      result = await ethereumCollectionRead(request, context, paths.inventory);
    } else {
      result = await (mode === 'scoped' ? f.request(paths.inventory, `&${extra}`)
        : ethereumPublicRequest(request, f.context, paths.inventory)) as object;
    }
    assert.deepEqual((result as { items: Array<{ tokenId: string; owner: string }> }).items.map(item => [item.tokenId, item.owner]),
      [['111112', wallet], ['7', wallet]]);
    assert.equal(candidateReads, 1);
    assert.equal(ownershipReads, 1);
    assert.deepEqual(blocks, [['latest', false], ['0x64', false]]);
    assert.deepEqual(grants.map(grant => ({ minimum: grant.minimum, wanted: grant.wanted, granted: grant.granted })),
      mode === 'persistent' ? [{ minimum: 5, wanted: 250, granted: 250 }] : [{ minimum: 5, wanted: 100, granted: 100 },
        { minimum: 100, wanted: mode === 'scoped' ? 250 : 100, granted: mode === 'scoped' ? 150 : 100 }]);
  });
}

for (const chainId of [1, 11155111]) for (const state of ['ready', 'active', 'paused'] as const) {
  test(`stable ${chainId} ${state} config and stats need two registry reads and no reveal object`, async t => {
    const f = fixture(chainId, state);
    t.after(() => f.database.close());
    const catalogRevision = state === 'ready' ? 0 : 1;
    if (catalogRevision) {
      f.beginUpdate();
      f.setCatalogRevision(catalogRevision);
      f.finishUpdate();
    }
    f.snapshot(() => assert.fail('Stable config and stats must not depend on the reveal object'));
    const config = await f.request(paths.config) as EthereumPublicCollectionConfig;
    assert.deepEqual(config, {
      deploymentId: f.deploymentId, dropId: f.dropId, chainId, contractAddress: CONTRACT, catalogRevision,
      chainName: chainId === 1 ? 'Ethereum' : 'Sepolia', metadataBaseUri: f.metadataBaseUri, deploymentBlock: 100,
      explorerUrl: chainId === 1 ? 'https://etherscan.io' : 'https://sepolia.etherscan.io',
      walletRpcUrl: chainId === 1 ? 'https://ethereum-rpc.publicnode.com' : 'https://ethereum-sepolia-rpc.publicnode.com',
      testnet: chainId !== 1, enabled: true, revealEnabled: state === 'active', saleActive: false,
      cratePriceWei: String(f.price), warehousePriceWei: String(f.price * 10n), confirmationBlocks: 3, maxMintQuantity: 15, maxUnboxQuantity: 15,
    });
    assert.deepEqual(f.counts, { registry: 2, snapshots: 0, stats: 1, rpc: 4 });
    delete f.env.ETHEREUM_REVEAL;
    const stats = await f.request(paths.stats) as PublicStats;
    assert.equal(stats.chainId, chainId);
    assert.equal(stats.contractAddress, CONTRACT);
    assert.equal(stats.catalogRevision, catalogRevision);
    assert.equal(stats.cratePriceWei, String(f.price));
    assert.equal(stats.saleActive, false);
    assert.deepEqual(f.counts, { registry: 4, snapshots: 0, stats: 2, rpc: 8 });
  });
}

for (const path of [paths.config, paths.stats]) {
  test(`in-progress ${path} reads one authoritative catalog snapshot while the registry mirror lags`, async t => {
    const f = fixture();
    t.after(() => f.database.close());
    f.beginUpdate();
    f.snapshot(() => ({ deploymentId: f.deploymentId, catalogRevision: 1, artworks: [] }));
    const result = await f.request(path) as EthereumPublicCollectionScope;
    assert.equal(result.catalogRevision, 1);
    assert.equal(f.readDeployment().catalogRevision, 0);
    assert.equal(f.counts.snapshots, 1);
    assert.equal(f.counts.stats, 1);
  });
}

test('an in-progress update fails closed when the authoritative reveal object is unavailable', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.beginUpdate();
  delete f.env.ETHEREUM_REVEAL;
  await assert.rejects(f.request(paths.stats), /temporarily unavailable/);
  assert.equal(f.counts.stats, 1);
});

test('an activation during the onchain read uses the advanced DO revision before its registry mirror arrives', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.beginUpdate();
  let activeCatalogRevision = 0;
  f.duringStats(() => { activeCatalogRevision = 1; });
  f.snapshot(() => ({ deploymentId: f.deploymentId, catalogRevision: activeCatalogRevision, artworks: [] }));
  const result = await f.request(paths.stats) as PublicStats;
  assert.equal(result.catalogRevision, 1);
  assert.equal(f.readDeployment().catalogRevision, 0);
  assert.equal(f.counts.snapshots, 1);
  assert.equal(f.counts.stats, 1);
});

for (const transition of ['begin', 'finish', 'cancel', 'pause', 'catalog-revision'] as const) {
  test(`pure reads retry when ${transition} changes their registry snapshot`, async t => {
    const f = fixture();
    t.after(() => f.database.close());
    if (transition === 'finish' || transition === 'cancel' || transition === 'catalog-revision') f.beginUpdate();
    f.snapshot(() => ({ deploymentId: f.deploymentId, catalogRevision: transition === 'cancel' ? 0 : 1, artworks: [] }));
    f.duringStats(() => {
      if (f.counts.stats !== 1) return;
      if (transition === 'begin') f.beginUpdate();
      else if (transition === 'catalog-revision') f.setCatalogRevision(1);
      else if (transition === 'pause') f.database.prepare("UPDATE ethereum_reveal_deployments SET state='paused',revision=revision+1 WHERE deployment_id=?").run(f.deploymentId);
      else {
        if (transition === 'finish') f.setCatalogRevision(1);
        f.finishUpdate();
      }
    });
    const result = await f.request(paths.config) as EthereumPublicCollectionConfig;
    assert.equal(f.counts.stats, 2);
    assert.equal(result.catalogRevision, transition === 'cancel' || transition === 'pause' ? 0 : 1);
    assert.equal(result.revealEnabled, transition !== 'pause');
    assert.equal(result.enabled, true);
  });
}

function retireDeployment(f: ReturnType<typeof fixture>) {
  f.database.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,deployment_block,
     catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,activated_at_ms,
     provisioned_at_ms,last_error)
    SELECT 'replacement',drop_id,chain_id,?, 'https://cdn.mons.shop/111k-sepolia/replacement/',deployment_block,
    catalog_version,template_json,template_sha256,'active',revision,created_at_ms,updated_at_ms,activated_at_ms,
    provisioned_at_ms,last_error FROM ethereum_reveal_deployments WHERE deployment_id=?`)
    .run(`0x${'22'.repeat(20)}`, f.deploymentId);
  f.database.prepare(`UPDATE ethereum_reveal_deployments SET retired_at_ms=1,replacement_deployment_id='replacement',
    revision=revision+1 WHERE deployment_id=?`).run(f.deploymentId);
}

for (const change of ['disappear', 'retire'] as const) {
  test(`pure reads reject a collection that ${change}s during the onchain read`, async t => {
    const f = fixture(11155111, change === 'retire' ? 'paused' : 'active');
    t.after(() => f.database.close());
    f.duringStats(() => {
      if (change === 'disappear') f.disappear();
      else retireDeployment(f);
    });
    await assert.rejects(f.request(paths.stats), change === 'disappear' ? /not registered/ : /retired/);
  });
}

function canonicalSnapshot(deploymentId: string, tokenIds: string[], catalogRevision = 0, description?: string): EthereumRevealCatalogSnapshot {
  return { deploymentId, catalogRevision, artworks: tokenIds.map(tokenId => ({
    tokenId, metadataRevision: catalogRevision, metadataJson: JSON.stringify({
      name: `Canonical artwork v${catalogRevision}`, image: 'https://cdn.lil.org/nft/111k/placeholder.png', description,
    }),
  })) };
}

test('stable scoped metadata reads only actual artwork pages and revalidates the deployment once', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.snapshot(tokenIds => canonicalSnapshot(f.deploymentId, tokenIds));
  const scope = { chainId: f.chainId, contractAddress: CONTRACT, deploymentId: f.deploymentId, dropId: f.dropId };
  const request = { ...scope, scoped: true };
  const metadata = await f.request(paths.metadata, '&kind=artwork&displayId=1');
  assert.deepEqual(routes.metadata.decode(metadata, { ...request, kind: 'artwork', displayId: 1 }), metadata);
  assert.ok('name' in metadata && 'catalogRevision' in metadata);
  assert.equal(metadata.name, 'Canonical artwork v0');
  assert.equal(metadata.catalogRevision, 0);
  assert.equal(f.counts.snapshots, 1);
  assert.equal(f.counts.registry, 2);
  const inventory = await f.request(paths.inventory, `&owner=${CONTRACT}`);
  const page = routes.inventory.decode(inventory, { ...request, owner: CONTRACT, cursor: null });
  assert.deepEqual(page, inventory);
  assert.deepEqual(page?.items, []);
  assert.equal(f.counts.snapshots, 1);
  assert.equal(f.counts.registry, 4);
  const pending = await ethereumPublicRequest(new Request(`https://api.mons.shop${paths.transactionsConfirm}`, {
    method: 'POST', headers: { Origin: 'https://vvv.so', 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' },
    body: JSON.stringify({ chainId: f.chainId, contractAddress: CONTRACT, transactionHash: TRANSACTION_HASH }),
  }), f.context, paths.transactionsConfirm);
  assert.deepEqual(routes.transactionsConfirm.decode(pending, { ...request, transactionHash: TRANSACTION_HASH }),
    { ...scope, catalogRevision: 0, status: 'pending', confirmations: 0, items: [], burnedTokenIds: [] });
  assert.equal(f.counts.snapshots, 1);
  assert.equal(f.counts.registry, 6);
});

test('a full scoped inventory page reads the registry twice and the ledger once', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const ids = Array.from({ length: 30 }, (_, index) => String(index + 1));
  const providerFetch = f.context.fetch;
  f.context.fetch = async (input, init) => {
    if (String(input).includes('/nft/v3/')) return Response.json({ ownedNfts: ids.map(tokenId => ({ tokenId, contractAddress: CONTRACT })) });
    const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
    if (!Array.isArray(payload)) return providerFetch(input, init);
    assert.equal(payload.length, 1);
    assert.equal(payload[0].method, 'eth_call');
    assert.deepEqual(payload[0].params[1], { blockHash: BLOCK_HASH, requireCanonical: true });
    return Response.json([{ jsonrpc: '2.0', id: payload[0].id,
      result: encodeAbi(['(uint8,uint256,address)[]'], [ids.map(id => [1, BigInt(id), CONTRACT])]) }]);
  };
  const pages: string[][] = [];
  f.snapshot(tokenIds => {
    pages.push(tokenIds);
    return canonicalSnapshot(f.deploymentId, tokenIds);
  });
  const result = await f.request(paths.inventory, `&owner=${CONTRACT}`) as { items: { tokenId: string }[] };
  assert.deepEqual(result.items.map(item => item.tokenId), ids);
  assert.deepEqual(pages, [ids]);
  assert.equal(f.counts.registry, 2);
});

function cachedInventoryFixture(chainId = 1) {
  const f = fixture(chainId);
  const cursors: Array<string | null> = [];
  const pages = new Map([
    [null, { ids: ['10'], nextCursor: 'a' }],
    ['a', { ids: ['1', '2'], nextCursor: 'b' }],
    ['b', { ids: [], nextCursor: 'c' }],
    ['c', { ids: ['1', '3'], nextCursor: null }],
  ]);
  f.env.ETHEREUM_PUBLIC_READ_CACHE = { getByName: () => ({
    storefrontStats: async () => assert.fail('Unexpected storefront stats request'),
    stats: async () => assert.fail('Unexpected stats request'),
    ownerIds: async (_scope, _wallet, cursor) => {
      cursors.push(cursor);
      return { ok: true, value: pages.get(cursor)! };
    },
  }) };
  const originalFetch = f.context.fetch;
  f.context.fetch = async (input, init) => {
    const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
    if (!Array.isArray(payload)) return originalFetch(input, init);
    const { data } = payload[0].params[0] as { data: string };
    const [ids] = decodeReturn(['uint256[]'], `0x${data.slice(10)}`) as [bigint[]];
    return Response.json([{ jsonrpc: '2.0', id: payload[0].id, result: encodeAbi(['(uint8,uint256,address)[]'],
      [ids.map(id => [1, id, id === 2n ? MAINNET_CONTRACT : CONTRACT])]) }]);
  };
  f.snapshot(ids => canonicalSnapshot(f.deploymentId, ids));
  const read = () => f.request(paths.inventory, `&owner=${CONTRACT}&cursor=a`) as Promise<EthereumInventoryResponse>;
  return { ...f, pages, cursors, read };
}

test('cached inventory continuations handle empty pages, duplicates, transfers and cursor cycles', async t => {
  const f = cachedInventoryFixture();
  t.after(() => f.database.close());
  const result = await f.read();
  assert.deepEqual(result.items.map(item => item.tokenId), ['1', '3']);
  assert.equal(result.nextCursor, null);

  f.pages.set('b', { ids: [], nextCursor: 'a' });
  await assert.rejects(f.read(), /Invalid inventory pagination/);
  f.pages.set('b', { ids: ['3'], nextCursor: null });
  f.snapshot(ids => canonicalSnapshot(f.deploymentId, ids, ids.includes('3') ? 1 : 0));
  await assert.rejects(f.read(), /collection changed/);
});

for (const failure of ['caller', 'ledger']) test(`inventory merging propagates a ${failure} timeout on a later page`, async t => {
  const f = cachedInventoryFixture();
  t.after(() => f.database.close());
  const error = new DOMException('Read timed out', 'TimeoutError');
  f.snapshot(ids => {
    if (ids.includes('3')) {
      if (failure === 'caller') f.controller.abort(error);
      else throw error;
    }
    return canonicalSnapshot(f.deploymentId, ids);
  });
  await assert.rejects(f.read(), reason => reason === error);
});

test('catalog activation between inventory pages retries the original cursor without mixing revisions', async t => {
  const f = cachedInventoryFixture();
  t.after(() => f.database.close());
  f.pages.set('b', { ids: ['3'], nextCursor: null });
  f.snapshot(ids => {
    if (f.counts.snapshots === 1) f.beginUpdate();
    return canonicalSnapshot(f.deploymentId, ids, f.counts.snapshots === 1 ? 0 : 1);
  });
  const result = await f.read();
  assert.deepEqual(f.cursors, ['a', 'b', 'a', 'b']);
  assert.equal(result.catalogRevision, 1);
  assert.deepEqual(result.items.map(item => [item.tokenId, item.name]), [['1', 'Canonical artwork v1'], ['3', 'Canonical artwork v1']]);
  assert.equal(result.nextCursor, null);
});

function storefrontInventoryFixture() {
  const f = cachedInventoryFixture(11155111);
  f.pages.set('b', { ids: ['3'], nextCursor: null });
  const originalFetch = f.context.fetch;
  f.context.fetch = async (input, init) => {
    if (!String(input).includes('/getNFTsForOwner')) return originalFetch(input, init);
    const cursor = new URL(String(input)).searchParams.get('pageKey');
    f.cursors.push(cursor);
    const page = f.pages.get(cursor)!;
    return Response.json({ ownedNfts: page.ids.map(tokenId => ({ tokenId, contractAddress: CONTRACT })), pageKey: page.nextCursor });
  };
  const read = (cursor: string) => ethereumPublicRequest(new Request(
    `https://api.mons.shop${paths.inventory}?owner=${CONTRACT}&cursor=${cursor}`,
    { headers: { Origin: 'https://mons.shop' } }), f.context, paths.inventory) as Promise<EthereumInventoryResponse>;
  return { ...f, read };
}

for (const scope of ['public', 'storefront']) test(`${scope} inventory reads the owner page once across supplemental batches`, async t => {
  const f = scope === 'public' ? cachedInventoryFixture() : storefrontInventoryFixture();
  t.after(() => f.database.close());
  const pages: string[][] = [];
  f.snapshot(ids => {
    pages.push(ids);
    return canonicalSnapshot(f.deploymentId, ids);
  });
  const read = (query: string) => (scope === 'public' ? f.request(paths.inventory, `&owner=${CONTRACT}&${query}`)
    : ethereumPublicRequest(new Request(`https://api.mons.shop${paths.inventory}?owner=${CONTRACT}&${query}`,
      { headers: { Origin: 'https://mons.shop' } }), f.context, paths.inventory)) as Promise<EthereumInventoryResponse>;
  const first = await read('expectedTokenIds=7');
  assert.deepEqual(first.items.map(item => item.tokenId), ['10', '7']);
  assert.equal(first.nextCursor, 'a');
  for (const id of ['8', '9']) {
    const result = await read(`expectedOnly=true&expectedTokenIds=${id},2,${id}`);
    assert.deepEqual(result.items.map(item => item.tokenId), [id]);
    assert.equal(result.nextCursor, null);
    assert.equal(result.observedBlock, 100);
    assert.equal(result.deploymentId, f.deploymentId);
    assert.equal(result.catalogRevision, 0);
  }
  assert.deepEqual(f.cursors, [null]);
  assert.deepEqual(pages, [['10', '7'], ['8'], ['9']]);
});

test('supplemental inventory requires a bounded nonempty ID list and no cursor', async t => {
  const f = cachedInventoryFixture();
  t.after(() => f.database.close());
  for (const query of [
    'expectedOnly=true', 'expectedOnly=true&expectedTokenIds=', 'expectedOnly=true&expectedTokenIds=7,0',
    'expectedOnly=false&expectedTokenIds=7', 'expectedOnly=true&expectedTokenIds=7&cursor=a',
    'expectedOnly=true&expectedTokenIds=7&cursor=', `expectedOnly=true&expectedTokenIds=${Array(101).fill('7').join(',')}`,
  ]) {
    await assert.rejects(f.request(paths.inventory, `&owner=${CONTRACT}&${query}`), { code: 'invalid-argument' }, query);
  }
  assert.deepEqual(f.cursors, []);
  assert.equal(f.counts.snapshots, 0);
});

function fullArtworkPages(pages: ReturnType<typeof cachedInventoryFixture>['pages']) {
  const ids = Array.from({ length: 90 }, (_, i) => String(i + 101));
  pages.set('a', { ids: ids.slice(0, 30), nextCursor: 'b' });
  pages.set('b', { ids: ids.slice(30, 60), nextCursor: 'c' });
  pages.set('c', { ids: ids.slice(60), nextCursor: 'd' });
  return ids;
}

for (const scope of ['public', 'storefront']) test(`${scope} inventory reads 90 canonical artworks with one authorization`, async t => {
  const f = scope === 'public' ? cachedInventoryFixture() : storefrontInventoryFixture();
  t.after(() => f.database.close());
  const expected = fullArtworkPages(f.pages);
  const pages: string[][] = [];
  f.snapshot(ids => {
    pages.push(ids);
    assert.equal(f.cursors.length, pages.length);
    return canonicalSnapshot(f.deploymentId, ids);
  });
  const result = await f.read('a');
  assert.deepEqual(pages, [expected.slice(0, 30), expected.slice(30, 60), expected.slice(60)]);
  assert.deepEqual(result.items.map(item => item.tokenId), expected);
  assert.equal(result.nextCursor, 'd');
  assert.deepEqual(f.cursors, ['a', 'b', 'c']);
  assert.equal(f.counts.snapshots, 1);
  assert.equal(f.counts.registry, 2);
  assert.equal(f.counts.rpc, 3);
});

for (const [mode, cursor, count] of [
  ['storefront', 'b', 30], ['storefront', 'c', 60], ['cached', 'b', 30], ['cached', 'c', 60],
] as const) test(`${mode} inventory checks its size before a throttled cursor ${cursor}`, async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  const ids = fullArtworkPages(f.pages);
  const original = f.context.fetch;
  let throttles = 0;
  let reports = 0;
  f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'true';
  f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: () => ({
    async grant({ wanted }) {
      const now = Date.now();
      return { granted: wanted, issuedAtMs: now, expiresAtMs: now + 1_000, retryAfterMs: 0 };
    },
    async reportThrottle({ retryAfterMs }) {
      assert.equal(retryAfterMs, 60_000);
      reports++;
    },
  }) };
  const deadline = setTimeout(() => f.controller.abort(new Error('Blocked by speculative throttle')), 2_000);
  t.after(() => clearTimeout(deadline));
  f.context.fetch = async (input, init) => {
    if (new URL(String(input)).searchParams.get('pageKey') !== cursor) return original(input, init);
    throttles++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  };
  if (mode === 'cached') {
    t.mock.method(globalThis, 'fetch', f.context.fetch);
    f.env.ETHEREUM_PUBLIC_READ_CACHE = publicCacheBinding(f.env);
  }
  const read = (key: string) => mode === 'cached'
    ? f.request(paths.inventory, `&owner=${CONTRACT}&cursor=${key}`) as Promise<EthereumInventoryResponse>
    : f.read(key);
  f.snapshot(requested => canonicalSnapshot(f.deploymentId, requested, 0, 'x'.repeat(600_000 / count)));
  const result = await read('a');
  assert.equal(throttles, 0);
  assert.equal(reports, 0);
  assert.deepEqual(result.items.map(item => item.tokenId), ids.slice(0, count));
  assert.equal(result.nextCursor, cursor);
  assert.equal(f.counts.rpc, 3);
  f.snapshot(requested => canonicalSnapshot(f.deploymentId, requested));
  await assert.rejects(read('a'), /throttled/);
  assert.equal(throttles, 1);
  assert.equal(reports, 1);
  if (mode === 'storefront') await assert.rejects(read(cursor), /throttled/);
});

for (const [latency, status] of [[2_400, 429], [3_000, 429], [3_000, 503]] as const)
test(`an eligible inventory lookup still reports HTTP ${status} after ${latency}ms`, async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  fullArtworkPages(f.pages);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const original = f.context.fetch;
  f.context.fetch = async (input, init) => {
    if (new URL(String(input)).searchParams.get('pageKey') !== 'b') return original(input, init);
    now += latency;
    return new Response(null, { status });
  };
  await assert.rejects(f.read('a'), status === 429 ? /throttled/ : /inventory is unavailable/);
});

test('an inventory continuation rejects a reorg after the last catalog read', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  fullArtworkPages(f.pages);
  const original = f.context.fetch;
  let pages = 0;
  f.snapshot(requested => {
    pages++;
    return canonicalSnapshot(f.deploymentId, requested);
  });
  f.context.fetch = async (input, init) => {
    const rpc = init?.body && JSON.parse(String(init.body));
    if (rpc?.method === 'eth_getBlockByNumber' && rpc.params[0] !== 'latest') {
      assert.equal(pages, 3);
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { number: '0x64', hash: TRANSACTION_HASH } });
    }
    return original(input, init);
  };
  await assert.rejects(f.read('a'), /Ethereum changed/);
  assert.equal(f.counts.snapshots, 1);
});

test('a registered storefront stops at the provider cursor when a legacy coordinator omits readNext', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  const ids = fullArtworkPages(f.pages);
  f.env.ETHEREUM_REVEAL = { getByName: () => ({
    catalogSnapshot: async (_deployment: EthereumRevealDeployment, requested: string[]) => canonicalSnapshot(f.deploymentId, requested),
  }) } as unknown as EthereumEnvironment['ETHEREUM_REVEAL'];
  const result = await f.read('a');
  assert.deepEqual(result.items.map(item => item.tokenId), ids.slice(0, 30));
  assert.equal(result.nextCursor, 'b');
  assert.deepEqual(f.cursors, ['a']);
});

test('a large artwork snapshot finishes only the required provider page and resumes at its cursor', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  const ids = fullArtworkPages(f.pages);
  const requests: string[][] = [];
  f.snapshot(requested => {
    requests.push(requested);
    return requested.length > 16 && requested[0] === ids[0]
      ? { ...canonicalSnapshot(f.deploymentId, requested.slice(0, 16), 0, 'x'.repeat(40_000)), nextOffset: 16 }
      : canonicalSnapshot(f.deploymentId, requested);
  });
  const result = await f.read('a');
  assert.deepEqual(requests, [ids.slice(0, 30), ids.slice(16, 30)]);
  assert.deepEqual(f.cursors, ['a']);
  assert.deepEqual(result.items.map(item => item.tokenId), ids.slice(0, 30));
  assert.equal(result.nextCursor, 'b');
  assert.equal(f.counts.registry, 2);
  f.pages.get('b')!.nextCursor = null;
  const next = await f.read(result.nextCursor);
  assert.deepEqual(next.items.map(item => item.tokenId), ids.slice(30, 60));
});

test('a CDN miss in a batched continuation rechecks its page and defers a changed revision', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  const ids = fullArtworkPages(f.pages);
  const requests: string[][] = [];
  const original = f.context.fetch;
  let cdn = 0;
  f.context.fetch = async (input, init) => {
    if (!String(input).startsWith(f.metadataBaseUri)) return original(input, init);
    cdn++;
    return Response.json({ name: 'Placeholder', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
  };
  f.snapshot(requested => {
    requests.push(requested);
    return cdn ? canonicalSnapshot(f.deploymentId, requested, 1)
      : canonicalSnapshot(f.deploymentId, requested.filter(id => id !== ids[30]));
  });
  const result = await f.read('a');
  assert.equal(cdn, 1);
  assert.deepEqual(requests, [ids.slice(0, 30), ids.slice(30, 60), ids.slice(30, 60)]);
  assert.deepEqual(f.cursors, ['a', 'b']);
  assert.equal(result.catalogRevision, 0);
  assert.deepEqual(result.items.map(item => item.tokenId), ids.slice(0, 30));
  assert.equal(result.nextCursor, 'b');
});

test('a timed-out catalog continuation keeps the required page and its next cursor', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const ids = fullArtworkPages(f.pages);
  const started = deferred();
  const stalled = deferred<EthereumRevealCatalogSnapshot>();
  f.snapshot(requested => {
    if (requested[0] === ids[0]) return canonicalSnapshot(f.deploymentId, requested);
    started.resolve();
    return stalled.promise;
  });
  const pending = f.read('a');
  await started.promise;
  t.mock.timers.tick(5_000);
  const result = await pending;
  assert.deepEqual(result.items.map(item => item.tokenId), ids.slice(0, 30));
  assert.equal(result.nextCursor, 'b');
  assert.equal(f.counts.snapshots, 1);
  assert.deepEqual(f.cursors, ['a', 'b']);
});

for (const mode of ['storefront', 'cached']) test(`${mode} inventory only tolerates provider budget denial on optional pages`, async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  t.mock.method(Date, 'now', () => 1_000_000);
  t.mock.method(performance, 'now', () => 0);
  let credits = 200;
  const grant = async ({ minimum, wanted = minimum }: { minimum: number; wanted?: number }) => {
    const granted = minimum <= credits ? Math.min(wanted, credits) : 0;
    credits -= granted;
    return { granted, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 1_000, retryAfterMs: granted ? 0 : 1_000 };
  };
  f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'true';
  f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: () => ({
    grant, acquirePublic: grant, async cancelPublic() {}, async reportThrottle() {},
  }) };
  if (mode === 'cached') {
    t.mock.method(globalThis, 'fetch', f.context.fetch);
    f.env.ETHEREUM_PUBLIC_READ_CACHE = publicCacheBinding(f.env);
  }
  const read = (cursor: string) => mode === 'cached'
    ? f.request(paths.inventory, `&owner=${CONTRACT}&cursor=${cursor}`) as Promise<EthereumInventoryResponse>
    : f.read(cursor);
  const result = await read('a');
  assert.deepEqual(result.items.map(item => item.tokenId), ['1']);
  assert.equal(result.nextCursor, 'b');
  assert.deepEqual(f.cursors, ['a']);
  assert.equal(f.counts.rpc, 3);
  credits = 100;
  await assert.rejects(read('b'), /capacity/);
});

test('unscoped storefront inventory rejects retirement while an optional page times out', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  f.database.prepare("UPDATE ethereum_reveal_deployments SET state='paused',revision=revision+1 WHERE deployment_id=?").run(f.deploymentId);
  const started = deferred();
  const stalled = deferred<EthereumRevealCatalogSnapshot>();
  f.snapshot(ids => {
    if (!ids.includes('3')) return canonicalSnapshot(f.deploymentId, ids);
    started.resolve();
    return stalled.promise;
  });
  const pending = f.read('a');
  await started.promise;
  retireDeployment(f);
  t.mock.timers.tick(5_000);
  await assert.rejects(pending, /collection changed|retired/);
});

test('unscoped storefront inventory resumes at the deferred cursor after catalog activation', async t => {
  const f = storefrontInventoryFixture();
  t.after(() => f.database.close());
  f.snapshot(ids => {
    if (f.counts.snapshots === 1) f.beginUpdate();
    return canonicalSnapshot(f.deploymentId, ids, f.counts.snapshots === 1 ? 0 : 1);
  });
  const first = await f.read('a');
  assert.equal(first.catalogRevision, 0);
  assert.deepEqual(first.items.map(item => item.tokenId), ['1']);
  assert.equal(first.nextCursor, 'b');
  const next = await f.read(first.nextCursor);
  assert.equal(next.catalogRevision, 1);
  assert.deepEqual(next.items.map(item => [item.tokenId, item.name]), [['3', 'Canonical artwork v1']]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(f.cursors, ['a', 'b', 'b']);
});

test('confirming a relic opening validates the chain and returns all crates without CDN or ledger reads', async t => {
  const f = fixture(1, 'active', MAINNET_CONTRACT);
  t.after(() => f.database.close());
  f.beginUpdate();
  f.setCatalogRevision(1);
  f.finishUpdate();
  const ids = Array.from({ length: ETHEREUM_CRATES_PER_RELIC }, (_, index) => ethereumMetadataTokenId('crate', index + 1));
  const logs = ids.map((id, index) => ({
    address: MAINNET_CONTRACT, blockNumber: '0x64', blockHash: BLOCK_HASH, transactionHash: TRANSACTION_HASH,
    logIndex: `0x${index.toString(16)}`, data: '0x',
    topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['uint256'], [0]), encodeAbi(['address'], [CONTRACT]), encodeAbi(['uint256'], [BigInt(id)])],
  }));
  const providerFetch = f.context.fetch;
  f.context.fetch = async (input, init) => {
    assert.ok(init?.body, 'Unexpected metadata fetch');
    const payload = JSON.parse(String(init.body)) as Rpc | Rpc[];
    if (Array.isArray(payload)) {
      assert.equal(payload.length, 1);
      assert.equal(payload[0].method, 'eth_call');
      assert.deepEqual(payload[0].params[1], { blockHash: BLOCK_HASH, requireCanonical: true });
      return Response.json([{ jsonrpc: '2.0', id: payload[0].id,
        result: encodeAbi(['(uint8,uint256,address)[]'], [ids.map((_, index) => [2, index + 1, CONTRACT])]) }]);
    }
    if (payload.method === 'eth_getTransactionReceipt') return Response.json({ jsonrpc: '2.0', id: payload.id,
      result: { transactionHash: TRANSACTION_HASH, blockNumber: '0x64', blockHash: BLOCK_HASH, status: '0x1', from: CONTRACT, logs } });
    if (payload.method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: payload.id, result: '0x64' });
    return providerFetch(input, init);
  };
  const result = await ethereumPublicRequest(new Request(`https://api.mons.shop${paths.transactionsConfirm}`, {
    method: 'POST', headers: { Origin: 'https://vvv.so', 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' },
    body: JSON.stringify({ chainId: 1, contractAddress: MAINNET_CONTRACT, transactionHash: TRANSACTION_HASH }),
  }), f.context, paths.transactionsConfirm) as { items: EthereumInventoryItem[]; catalogRevision: number };
  assert.deepEqual(result.items.map(item => item.tokenId), ids);
  assert.equal(result.items.at(-1)?.name, 'Crate #111');
  assert.equal(result.catalogRevision, 1);
  assert.equal(f.counts.snapshots, 0);
  assert.equal(f.counts.registry, 2);
});

test('mixed inventory reads each missing object once and preserves duplicate positions', async t => {
  const f = fixture(1, 'active', MAINNET_CONTRACT);
  t.after(() => f.database.close());
  const requests: string[] = [];
  f.readContext.fetch = async input => {
    requests.push(String(input));
    return Response.json({ name: 'Current receipt', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
  };
  f.snapshot(ids => {
    assert.deepEqual(ids, ['1']);
    return canonicalSnapshot(f.deploymentId, ids);
  });
  const kinds = ['artwork', 'crate', 'crate_receipt', 'artwork', 'crate_receipt', 'relic', 'warehouse'] as const;
  const items = await ethereumInventoryItems(f.readContext, kinds.map(kind => ({
    kind, displayId: 1, tokenId: ethereumMetadataTokenId(kind, 1), owner: CONTRACT,
  })));
  assert.deepEqual(requests, [`${f.metadataBaseUri}2000001.json`]);
  assert.deepEqual(items.map(item => item.name), ['Canonical artwork v0', 'Crate #1', 'Current receipt',
    'Canonical artwork v0', 'Current receipt', 'back_crucifix', 'Warehouse #1']);
});

test('scoped artwork is rechecked after a CDN fallback even when the catalog revision is stable', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  let cdnReads = 0;
  f.context.fetch = async () => {
    cdnReads++;
    return Response.json({ name: 'Placeholder', image: 'https://cdn.lil.org/nft/111k/placeholder.png' });
  };
  f.snapshot(ids => canonicalSnapshot(f.deploymentId, cdnReads ? ids : []));
  const metadata = await f.request(paths.metadata, '&kind=artwork&displayId=1') as { name: string };
  assert.equal(metadata.name, 'Canonical artwork v0');
  assert.equal(cdnReads, 1);
  assert.equal(f.counts.snapshots, 2);
  assert.equal(f.counts.registry, 2);
});

test('scoped metadata retries with authoritative snapshots if an update begins during the read', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const pages: string[][] = [];
  f.snapshot(ids => {
    pages.push(ids);
    if (pages.length === 1) f.beginUpdate();
    return canonicalSnapshot(f.deploymentId, ids, pages.length === 1 ? 0 : 1);
  });
  const metadata = await f.request(paths.metadata, '&kind=artwork&displayId=1') as { name: string; catalogRevision: number };
  assert.equal(metadata.name, 'Canonical artwork v1');
  assert.equal(metadata.catalogRevision, 1);
  assert.equal(f.readDeployment().catalogRevision, 0);
  assert.deepEqual(pages, [['1'], [], ['1'], []]);
  assert.equal(f.counts.registry, 4);
});

test('a stable registry cannot relabel artwork from a different catalog revision', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.snapshot(ids => canonicalSnapshot(f.deploymentId, ids, 1));
  await assert.rejects(f.request(paths.metadata, '&kind=artwork&displayId=1'), /collection changed/);
  assert.equal(f.counts.registry, 2);
});

test('scoped non-artwork metadata keeps its final deployment check without contacting the ledger', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.snapshot(() => assert.fail('No artwork was requested'));
  f.context.fetch = async () => {
    f.disappear();
    return Response.json({ name: 'Crate', image: 'https://cdn.lil.org/nft/111k/crate.webp' });
  };
  await assert.rejects(f.request(paths.metadata, '&kind=crate&displayId=1'), /not registered/);
  assert.equal(f.counts.registry, 2);
});

async function abortBlockedRead(start: () => Promise<unknown>, entered: Promise<void>, release: () => void, controller: AbortController) {
  const reason = new Error('request deadline reached');
  const operation = start();
  const rejected = assert.rejects(operation, error => error === reason);
  await entered;
  controller.abort(reason);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([rejected, new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Registry read ignored the request deadline')), 1000);
    })]);
  } finally {
    clearTimeout(timeout);
    release();
    await rejected;
  }
}

for (const location of ['initial-public', 'final-public', 'catalog-snapshot', 'catalog-revalidation'] as const) {
  test(`${location} registry reads stop waiting when the request deadline aborts`, async t => {
    const f = fixture();
    t.after(() => f.database.close());
    const entered = deferred();
    const blocked = deferred();
    f.beforeRegistry(read => {
      if (read !== (location === 'final-public' ? 2 : 1)) return;
      entered.resolve();
      return blocked.promise;
    });
    const start = location === 'catalog-snapshot' ? () => ethereumCatalogSnapshot(f.readContext)
      : location === 'catalog-revalidation' ? () => requireEthereumCatalogSnapshot(f.readContext,
        { deploymentId: f.deploymentId, catalogRevision: 0, artworks: [] })
        : () => f.request(paths.stats);
    await abortBlockedRead(start, entered.promise, () => blocked.resolve(), f.controller);
    assert.equal(f.counts.stats, location === 'final-public' ? 1 : 0);
    assert.equal(f.counts.snapshots, 0);
  });
}
