import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { requireAttributeBackfillDeployment, requireRetiredRevealDeployment, requireRevealReplacement } from '../src/ethereumRevealMaintenanceSupport.ts';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';
import { createDeferredWorkCollector } from './deferredWork.ts';
import { encodeAbi } from '../../../../shared/ethereum/abi.ts';
import { MAINNET_111K_ARTISTS_SHA256 } from '../../../../shared/ethereum/mainnet111kArtists.ts';
import type { ArtistMetadataScope, ArtistMetadataRequest, ArtistMetadataPage } from '../../../../shared/ethereum/artistMetadataMaintenance.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { EthereumArtistMetadataOperation } from '../src/ethereumArtistMetadata.ts';

const { EthereumRevealMaintenance } = await loadCloudflareWorkersModule(() => import('../src/ethereumRevealMaintenance.ts'));
const { EthereumRevealObject } = await loadCloudflareWorkersModule(() => import('../src/ethereumRevealObject.ts'));
const oldContract = `0x${'11'.repeat(20)}`;
const currentContract = `0x${'22'.repeat(20)}`;
const request = { deploymentId: 'old-sepolia', expectedRevision: 4 };
const row = {
  deployment_id: request.deploymentId, drop_id: '111k_devnet', chain_id: 11155111, contract_address: oldContract,
  metadata_base_uri: 'https://cdn.mons.shop/111k-sepolia/old-sepolia/', deployment_block: 100, catalog_version: '111k-v4',
  template_json: '{"name":"artwork","description":"","image":"placeholder","attributes":[]}', template_sha256: 'a'.repeat(64),
  state: 'paused', revision: 4, created_at_ms: 1, updated_at_ms: 4, activated_at_ms: 3, provisioned_at_ms: 2, last_error: null,
  retired_at_ms: 1, replacement_deployment_id: 'current-sepolia',
};
const identity = { deploymentId: request.deploymentId, chainId: 11155111, contractAddress: oldContract,
  metadataBaseUri: row.metadata_base_uri, revision: 4 };

function fixture() {
  const registry = { row: { ...row } as Record<string, unknown> | null };
  const control = { paused: 0, revision: 46, paused_at_ms: null, chain_id: 11155111, contract_address: currentContract,
    reset_guard_id: null as string | null, last_reset_id: null, updated_at_ms: 1 };
  const calls: Array<{ operation: string; value: unknown }> = [];
  const object = {
    async purgeRetired(value: unknown) {
      calls.push({ operation: 'purge', value });
      return { ...identity, purged: true as const, storageEmpty: true as const, alarmCleared: true as const };
    },
    async inspectRetired(value: unknown) {
      calls.push({ operation: 'inspect', value });
      return { ...identity, storageEmpty: true, alarmCleared: true };
    },
  };
  const database = { prepare(sql: string) {
    if (sql.includes('ethereum_reveal_release_proofs')) {
      return { bind: () => ({ first: async () => null, run: async () => ({ success: true }) }) };
    }
    let bound: unknown[] = [];
    const statement = { bind(...values: unknown[]) { bound = values; return statement; }, async first() {
      return sql.includes('ethereum_111k_control') ? { ...control }
        : bound[0] === request.deploymentId ? registry.row && { ...registry.row } : null;
    } };
    return statement;
  } };
  const env = { OPS_DB: database, COMMERCE_DB: database, ETHEREUM_111K_CHAIN_ID: '11155111',
    ETHEREUM_111K_CONTRACT_ADDRESS: currentContract,
    ETHEREUM_REVEAL: { getByName(name: string) { assert.equal(name, `11155111:${oldContract}`); return object; },
      idFromName: (name: string) => ({ toString: () => name }) },
    ETHEREUM_REVEAL_PUBLISHER: { getByName: () => ({ drainRetired: async () => ({ drained: true }) }) },
  } as unknown as Env;
  const deferred = createDeferredWorkCollector();
  const maintenance = new EthereumRevealMaintenance({ waitUntil: deferred.defer } as ExecutionContext, env);
  return { maintenance, registry, control, calls, object, env, deferred };
}

test('private reveal maintenance accepts only explicit identities and revisions', async () => {
  const f = fixture();
  await assert.rejects(f.maintenance.duplicateCorrection({ ...request, action: 'apply' }), /duplicate correction request/);
  await assert.rejects(f.maintenance.twinMetadata({ ...request, action: 'prepare' }), /twin metadata scope/);
  await assert.rejects(f.maintenance.artistMetadata({ ...request, action: 'start' }), /artist maintenance scope/);
  assert.deepEqual(Object.getOwnPropertyNames(EthereumRevealMaintenance.prototype).sort(),
    ['artistMetadata', 'backfillAttributes', 'cancelRetirement', 'catalogUpdate', 'constructor', 'duplicateCorrection', 'inspectReplacement',
      'inspectRetired', 'mixedAllocation', 'mixedReleasePredecessor', 'ownerHatching', 'purgeRetired', 'rebuildEmptyPool', 'relicImages',
      'retireForReplacement', 'stageMixedRelease', 'twinMetadata']);
  for (const value of [null, {}, { ...request, expectedRevision: 0 }, { ...request, expectedRevision: '4' },
    { ...request, deploymentId: '../old' }, { ...request, contractAddress: currentContract }]) {
    await assert.rejects(f.maintenance.purgeRetired(value), /Invalid reveal maintenance/);
    await assert.rejects(f.maintenance.inspectRetired(value), /Invalid reveal maintenance/);
    await assert.rejects(f.maintenance.mixedReleasePredecessor(value), /Invalid reveal maintenance/);
    await assert.rejects(f.maintenance.stageMixedRelease(value), /package staging|reviewed release identity/);
    await assert.rejects(f.maintenance.mixedAllocation(value), /Invalid mixed allocation/);
  }
  assert.deepEqual(f.calls, []);
});

test('explicit artist pages run in parallel with disjoint reservations and keep the maintenance queue ordered', async t => {
  const scope: ArtistMetadataScope = { deploymentId: 'mainnet-v1', chainId: 1, contractAddress: oldContract,
    metadataBaseUri: 'https://cdn.mons.shop/111k/', deploymentBlock: 42, expectedRevision: 18, catalogRevision: 4,
    catalogVersion: '111k-v11', catalogSha256: 'a'.repeat(64), mappingSha256: MAINNET_111K_ARTISTS_SHA256,
    operationId: `artist-${'b'.repeat(32)}`, frozenThroughMs: 5 };
  const started: string[] = [];
  const work = new Map(Array.from({ length: 4 }, (_, index) => [String(index + 1), Promise.withResolvers<void>()]));
  t.after(() => { for (const job of work.values()) job.resolve(); });
  t.mock.method(EthereumArtistMetadataOperation.prototype, 'run', async (value: ArtistMetadataRequest): Promise<ArtistMetadataPage> => {
    const tokenId = value.retryTokenIds?.[0] ?? value.action;
    started.push(tokenId);
    await work.get(tokenId)?.promise;
    return { scope, action: value.action, started: true, frozenThroughMs: scope.frozenThroughMs,
      next: null, scanned: 0, eggs: 0, credited: 0, published: 0, deferred: [], conflicts: [], records: [] };
  });
  const identity = { equals: () => true } as unknown as DurableObjectId;
  const storage = { sql: { exec: () => ({ toArray: () => [] }) } };
  const instance = new EthereumRevealObject({ id: identity, storage } as unknown as DurableObjectState,
    { ETHEREUM_REVEAL: { idFromName: () => identity } } as unknown as Env);
  const deployment = {} as EthereumRevealDeployment;
  const send = (value: Omit<ArtistMetadataRequest, 'scope'>) => instance.artistMetadata(deployment, { scope, ...value });
  const sendToken = (tokenId: string) => send({ action: 'apply', after: null, limit: 1, retryTokenIds: [tokenId] });
  const first = sendToken('1');
  await assert.rejects(sendToken('1'), /capacity is busy/);
  const others = ['2', '3', '4'].map(sendToken);
  await assert.rejects(sendToken('5'), /capacity is busy/);
  const inspect = send({ action: 'inspect' });
  await send({ action: 'plan', after: null, limit: 1024 });
  assert.deepEqual(started, ['1', '2', '3', '4', 'plan']);
  work.get('1')!.resolve();
  await first;
  await assert.rejects(sendToken('5'), /capacity is busy/);
  for (const job of work.values()) job.resolve();
  await Promise.all([...others, inspect]);
  assert.equal(started.at(-1), 'inspect');
  await sendToken('5');
  assert.equal(started.at(-1), '5');
});

for (const chainId of [1, 11155111]) test(`private relic maintenance forwards only the verified ${chainId} identity`, async () => {
  const scope = { deploymentId: chainId === 1 ? 'mainnet-v1' : 'relic-test', chainId, contractAddress: oldContract,
    metadataBaseUri: chainId === 1 ? 'https://cdn.mons.shop/111k/' : 'https://cdn.mons.shop/111k-sepolia/relic-test/', expectedRevision: 4 };
  const registration = { ...row, deployment_id: scope.deploymentId, chain_id: chainId,
    drop_id: chainId === 1 ? '111k' : '111k_devnet', metadata_base_uri: scope.metadataBaseUri,
    state: chainId === 1 ? 'ready' : 'active', catalog_version: '111k-v8', retired_at_ms: null, replacement_deployment_id: null };
  const calls: unknown[] = [];
  const deferred = createDeferredWorkCollector();
  const environment = { OPS_DB: { prepare: () => ({ bind: (...values: unknown[]) => {
    assert.deepEqual(values, [chainId, oldContract]);
    return { first: async () => registration };
  } }) }, ETHEREUM_REVEAL_PUBLISHER: { getByName(name: string) {
    assert.equal(name, `${chainId}:${oldContract}`);
    return { relicImages: async (value: unknown, deadline: number) => {
      assert.ok(deadline > Date.now() && deadline <= Date.now() + 25_000);
      calls.push(value);
      return { action: 'inspect', objects: [] };
    } };
  } } } as unknown as Env;
  const maintenance = new EthereumRevealMaintenance({ waitUntil: deferred.defer } as ExecutionContext, environment);
  const request = { scope, action: 'inspect' };
  assert.deepEqual(await maintenance.relicImages(request), { action: 'inspect', objects: [] });
  assert.deepEqual(calls, [request]);
  registration.revision++;
  await assert.rejects(maintenance.relicImages(request), /identity, revision, or maintenance state/);
  assert.equal(calls.length, 1);
  await deferred.drain();
});

for (const invalid of ['missing', 'revision', 'active', 'not-retired', 'mainnet', 'drop', 'configured', 'commerce', 'reset'] as const) {
  test(`maintenance rejects ${invalid} targets without contacting a Durable Object`, async () => {
    const f = fixture();
    if (invalid === 'missing') f.registry.row = null;
    if (invalid === 'revision') f.registry.row!.revision = 5;
    if (invalid === 'active') f.registry.row!.state = 'active';
    if (invalid === 'not-retired') Object.assign(f.registry.row!, { retired_at_ms: null, replacement_deployment_id: null });
    if (invalid === 'drop') f.registry.row!.drop_id = 'other';
    if (invalid === 'mainnet') {
      f.registry.row!.chain_id = 1;
      f.registry.row!.metadata_base_uri = 'https://cdn.mons.shop/111k/old-sepolia/';
    }
    if (invalid === 'configured') f.env.ETHEREUM_111K_CONTRACT_ADDRESS = oldContract;
    if (invalid === 'commerce') f.control.contract_address = oldContract;
    if (invalid === 'reset') f.control.reset_guard_id = 'unfinished';
    await assert.rejects(f.maintenance.purgeRetired(request));
    await assert.rejects(f.maintenance.inspectRetired(request));
    assert.deepEqual(f.calls, []);
  });
}

for (const catalogVersion of ['111k-v1', '111k-v4', '111k-v5', '111k-v6', '111k-v7', '111k-v8', '111k-v9', '111k-v10']) {
  test(`catalog ${catalogVersion} requires an explicit retirement marker before purge`, async () => {
    const f = fixture();
    Object.assign(f.registry.row!, { catalog_version: catalogVersion, retired_at_ms: null, replacement_deployment_id: null });
    await assert.rejects(f.maintenance.purgeRetired(request), /retired Sepolia/);
    Object.assign(f.registry.row!, { retired_at_ms: 1, replacement_deployment_id: 'current-sepolia' });
    assert.equal((await f.maintenance.purgeRetired(request)).purged, true);
    await f.deferred.drain();
  });
}

test('maintenance keeps registry and commerce control unchanged and exposes verified purge receipts', async () => {
  const f = fixture();
  const before = JSON.stringify([f.registry, f.control]);
  assert.deepEqual(await f.maintenance.purgeRetired(request), { ...identity, purged: true, storageEmpty: true, alarmCleared: true });
  assert.deepEqual(await f.maintenance.inspectRetired(request), { ...identity, storageEmpty: true, alarmCleared: true });
  await f.deferred.drain();
  assert.equal(JSON.stringify([f.registry, f.control]), before);
  assert.deepEqual(f.calls, [{ operation: 'purge', value: request }, { operation: 'inspect', value: request }]);
});

test('the coordinator checks the fresh registry and receiving object before touching storage', async () => {
  const f = fixture();
  let reads = 0;
  const context = { id: { equals: () => false }, storage: { get sql() { reads++; throw new Error('Unexpected storage access'); } } };
  const object = new EthereumRevealObject(context as unknown as DurableObjectState, f.env);
  await assert.rejects(object.purgeRetired(request), /object does not match/);
  await assert.rejects(object.inspectRetired(request), /object does not match/);
  f.registry.row!.revision = 5;
  await assert.rejects(object.purgeRetired(request), /expected retired/);
  assert.equal(reads, 0);
});

test('a cold coordinator counts historical attributes without schema writes or alarms and rechecks the revision each page', async t => {
  const f = fixture();
  Object.assign(f.registry.row!, { catalog_version: '111k-v5', state: 'active', last_error: 'metadata-conflict',
    retired_at_ms: null, replacement_deployment_id: null });
  Object.assign(f.control, { contract_address: oldContract, paused: 1, paused_at_ms: 1 });
  Object.assign(f.env, { ETHEREUM_111K_CONTRACT_ADDRESS: oldContract, ETHEREUM_111K_METADATA_BASE_URI: row.metadata_base_uri,
    ETHEREUM_111K_DEPLOYMENT_BLOCK: String(row.deployment_block) });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE settings(id INTEGER, deployment_json TEXT, ready INTEGER);
    CREATE TABLE publication(token_id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE assignments(token_id TEXT PRIMARY KEY,category TEXT);
    INSERT INTO assignments VALUES('1','painting'),('2','egg'),('3','video');
    INSERT INTO publication VALUES('1','published'),('2','published'),('3','conflict');`);
  const saved = { deploymentId: identity.deploymentId, chainId: identity.chainId,
    contractAddress: identity.contractAddress, metadataBaseUri: identity.metadataBaseUri };
  db.prepare('INSERT INTO settings VALUES(1,?,1)').run(JSON.stringify(saved));
  db.exec('PRAGMA query_only=ON');
  const context = { id: { equals: () => true }, storage: { sql: { exec(statement: string, ...args: Array<string | number>) {
    return { toArray: () => db.prepare(statement).all(...args) };
  } } } };
  const object = new EthereumRevealObject(context as unknown as DurableObjectState, f.env);
  const query = { ...request, afterTokenId: null, write: false };
  Object.assign(f.object, { backfillAttributes: object.backfillAttributes.bind(object) });
  assert.deepEqual(await f.maintenance.backfillAttributes(query), { eligible: 1, missing: 1, invalid: 0, conflict: 0, conflictRechecks: 0, enqueued: 0, requeued: 0, nextCursor: null });
  await assert.rejects(f.maintenance.inspectReplacement(request), /Replacement reveal deployment/);
  f.control.reset_guard_id = 'resetting';
  await assert.rejects(f.maintenance.backfillAttributes(query), /Backfill reveal deployment/);
  f.control.reset_guard_id = null;
  f.registry.row!.revision = 5;
  await assert.rejects(object.backfillAttributes({ ...query, write: true }), /Backfill reveal deployment/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='reveal_enrichment'").get()?.n, 0);
});

test('mainnet attribute maintenance is registry-scoped independently of the Sepolia storefront', async () => {
  const f = fixture();
  Object.assign(f.registry.row!, { chain_id: 1, drop_id: '111k', metadata_base_uri: 'https://cdn.mons.shop/111k/',
    catalog_version: '111k-v9', state: 'active', retired_at_ms: null, replacement_deployment_id: null });
  const before = JSON.stringify([f.registry, f.control]);
  const query = { ...request, afterTokenId: null, write: false };
  const mainnet = await requireAttributeBackfillDeployment(f.env, query);
  assert.equal(mainnet.chainId, 1);
  assert.equal(mainnet.contractAddress, oldContract);
  assert.equal(mainnet.metadataBaseUri, 'https://cdn.mons.shop/111k/');
  assert.equal(JSON.stringify([f.registry, f.control]), before);
  await assert.rejects(requireRevealReplacement(f.env, request), /Replacement reveal deployment/);
  const baseline = { ...f.registry.row };
  for (const change of [{ revision: 5 }, { state: 'paused' }, { retired_at_ms: 1 }, { provisioned_at_ms: null },
    { catalog_update_id: 'catalog-running' }, { drop_id: '111k_devnet' }, { catalog_version: '111k-v4' }]) {
    f.registry.row = { ...baseline, ...change };
    await assert.rejects(requireAttributeBackfillDeployment(f.env, query), /Backfill reveal deployment|Invalid reveal/);
  }
});

test('mainnet attribute write preflight uses Worker RPC credentials, rejects changed chain identity, and skips read-only or continuation pages', async t => {
  const f = fixture();
  Object.assign(f.registry.row!, { chain_id: 1, drop_id: '111k', metadata_base_uri: 'https://cdn.mons.shop/111k/',
    catalog_version: '111k-v9', state: 'active', retired_at_ms: null, replacement_deployment_id: null });
  f.env.ALCHEMY_MI_NOTE_API_KEY = 'worker-test-only';
  const calls: string[] = [];
  const forwarded: unknown[] = [];
  let chain = 1;
  let metadataBaseUri = 'https://cdn.mons.shop/111k/';
  const hash = (number: number) => `0x${number.toString(16).padStart(64, '0')}`;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://eth-mainnet.g.alchemy.com/v2/worker-test-only');
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push(method);
    let result: unknown;
    if (method === 'eth_chainId') result = `0x${chain.toString(16)}`;
    else if (method === 'eth_getBlockByNumber') {
      const number = params[0] === 'latest' ? 200 : Number(params[0]);
      result = { number: `0x${number.toString(16)}`, hash: hash(number) };
    } else if (method === 'eth_getCode') result = (params[1] as { blockHash: string }).blockHash === hash(99) ? '0x' : '0x6000';
    else if (method === 'eth_call') result = encodeAbi(['string'], [metadataBaseUri]);
    else assert.fail(`Unexpected RPC method ${method}`);
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  t.mock.method(f.env.ETHEREUM_REVEAL, 'getByName', (name: string) => {
    assert.equal(name, `1:${oldContract}`);
    return { backfillAttributes: async (value: unknown) => {
      forwarded.push(value);
      return { nextCursor: null, eligible: 1, missing: 0, invalid: 1, conflict: 0, conflictRechecks: 0, enqueued: 0, requeued: 0 };
    } } as unknown as DurableObjectStub<InstanceType<typeof EthereumRevealObject>>;
  });
  const query = { ...request, afterTokenId: null, write: false };
  await f.maintenance.backfillAttributes(query);
  await f.maintenance.backfillAttributes({ ...query, audit: true, frozenThroughMs: 1000 });
  await f.maintenance.backfillAttributes({ ...query, write: true, afterTokenId: '1' });
  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 3);
  chain = 11155111;
  await assert.rejects(f.maintenance.backfillAttributes({ ...query, write: true }));
  assert.equal(forwarded.length, 3);
  chain = 1;
  metadataBaseUri = 'https://cdn.mons.shop/111k/other/';
  await assert.rejects(f.maintenance.backfillAttributes({ ...query, write: true }), /does not match/);
  assert.equal(forwarded.length, 3);
  metadataBaseUri = 'https://cdn.mons.shop/111k/';
  await f.maintenance.backfillAttributes({ ...query, write: true });
  assert.equal(forwarded.length, 4);
  assert.ok(calls.includes('eth_getCode') && calls.includes('eth_call'));
  const verified = calls.length;
  await f.maintenance.backfillAttributes({ ...query, write: true, recheckTokenId: '24482' });
  assert.ok(calls.length > verified);
  assert.equal(forwarded.length, 5);
});

test('a failed storage purge can retry without changing the permanent registration', async () => {
  const f = fixture();
  let tables = 1, alarm: number | null = 1, deletes = 0;
  const context = { id: { equals: () => true }, waitUntil: f.deferred.defer,
    blockConcurrencyWhile: async <T>(operation: () => Promise<T>) => operation(),
    storage: {
      sql: { exec: () => ({ toArray: () => [{ count: tables }] }) }, list: async () => new Map(),
      getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; },
      deleteAll: async () => { if (++deletes === 1) throw new Error('Transient storage failure'); tables = 0; },
    },
  };
  const object = new EthereumRevealObject(context as unknown as DurableObjectState, f.env);
  await assert.rejects(object.purgeRetired(request), /Transient storage failure/);
  assert.equal(tables, 1);
  assert.deepEqual(await object.purgeRetired(request), { ...identity, purged: true, storageEmpty: true, alarmCleared: true });
  assert.equal(deletes, 2);
  assert.deepEqual(await requireRetiredRevealDeployment(f.env, request), {
    ...identity, dropId: '111k_devnet', deploymentBlock: 100, catalogVersion: '111k-v4', templateJson: row.template_json,
    templateSha256: row.template_sha256, state: 'paused', createdAtMs: 1, updatedAtMs: 4,
    activatedAtMs: 3, provisionedAtMs: 2, lastError: null,
    retiredAtMs: 1, replacementDeploymentId: 'current-sepolia', effectiveCatalogVersion: null, effectiveCatalogSha256: null,
    catalogRevision: 0, catalogUpdateId: null, catalogUpdateStartedAtMs: null,
  });
  await f.deferred.drain();
});
