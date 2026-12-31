import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ETHEREUM_FUNCTIONS } from '../../../../shared/ethereum/protocol.ts';
import { computeRevealCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import type { MixedAllocationArtwork, MixedAllocationDefinition } from '../../../../shared/ethereum/revealMixedAllocation.ts';
import { getRevealCatalog, getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { ownerHatchingCatalogSha256 } from '../../../../shared/ethereum/ownerHatchingCatalog.ts';
import supplement from '../../../../shared/ethereum/ownerHatchingCatalog.json';
import { parseHistoricalOwnerHatchingRequest } from '../../../../shared/ethereum/ownerHatchingMaintenance.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { EthereumOwnerHatchingOperations } from '../src/ethereumOwnerHatchingOperations.ts';
import { MixedHatchVerification } from '../src/ethereumMixedHatchVerification.ts';
import { MAX_REVEAL_METADATA_BYTES } from '../src/ethereumRevealAttributes.ts';
import type { EthereumRevealStore, RevealSql } from '../src/ethereumRevealStore.ts';
import type { OwnerHatchingBatchInput } from '../src/ethereumOwnerHatchingTypes.ts';

const descriptor = getRevealCatalogDescriptor('111k-v9')!;
const deployment: EthereumRevealDeployment = {
  deploymentId: 'mainnet-operations-test', dropId: '111k', chainId: 1, contractAddress: `0x${'11'.repeat(20)}`,
  metadataBaseUri: 'https://cdn.mons.shop/111k/', deploymentBlock: 100, catalogVersion: '111k-v8', templateJson: '{}',
  templateSha256: '0'.repeat(64), state: 'active', revision: 9, createdAtMs: 0, updatedAtMs: 0,
  activatedAtMs: 0, provisionedAtMs: 0, lastError: null, effectiveCatalogVersion: descriptor.catalogVersion,
  effectiveCatalogSha256: descriptor.manifestSha256,
};
type OperationAction = Parameters<EthereumOwnerHatchingOperations['run']>[1]['action'];
const begin = {
  action: 'begin' as const, deploymentId: deployment.deploymentId, batchId: 'drowee-fixture', expectedRevision: 9,
  sourceSha256: supplement.batches[0].source.sha256, catalogSha256: ownerHatchingCatalogSha256,
  readyCount: 18, grailIds: Array.from({ length: 9 }, (_, index) => 422 + index),
  freshEggIds: Array.from({ length: 9 }, (_, index) => 55304 + index),
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const blockHash = (block: number) => `0x${block.toString(16).padStart(64, '0')}`;
const OWNER = `0x${'22'.repeat(20)}`;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

function fixture(t: TestContext, overrides: Partial<typeof begin> = {}) {
  const request = { ...begin, ...overrides };
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys=ON');
  database.exec(`CREATE TABLE assignments(id INTEGER PRIMARY KEY);
    CREATE TABLE owner_hatching_tokens(batch_id TEXT,token_id TEXT PRIMARY KEY,grail_asset_id INTEGER,status TEXT,metadata_revision INTEGER DEFAULT 1);
    CREATE TABLE owner_hatching_publication(token_id TEXT PRIMARY KEY,metadata_revision INTEGER DEFAULT 1,status TEXT DEFAULT 'published');
    CREATE TABLE owner_hatching_enrichment(token_id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE owner_hatching_grails(batch_id TEXT,asset_id INTEGER PRIMARY KEY);
    CREATE TABLE owner_hatching_fresh_eggs(batch_id TEXT,egg_id INTEGER PRIMARY KEY,token_id TEXT);
    CREATE TABLE owner_hatching_retired_eggs(token_id TEXT PRIMARY KEY);
    CREATE TABLE owner_hatching_artwork_claims(token_id TEXT PRIMARY KEY)`);
  t.after(() => database.close());
  const sql: RevealSql = { exec(query, ...bindings) {
    const statement = database.prepare(query);
    const parameters = bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    const rows = statement.columns().length ? statement.all(...parameters) : (statement.run(...parameters), []);
    return { toArray: () => rows as never[] };
  } };
  let depth = 0;
  const transaction = <T>(action: () => T): T => {
    if (depth) return action();
    database.exec('BEGIN IMMEDIATE'); depth++;
    try { const result = action(); database.exec('COMMIT'); return result; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
    finally { depth--; }
  };
  const state = {
    now: 1_000_000, head: 500, minted: 240, catalogRevision: 1, registryRevision: 9, recover: true, current: true,
    published: 0, conflicts: 0, pendingEnrichment: 0, failedEnrichment: 0, prepareCalls: 0, wakeCalls: 0, requireCalls: 0, assigned: 0,
    traitsFail: false, malformedTraits: false, missingObject: false, badObject: false, badHeaders: false, oversized: false,
    publicFailure: null as 'stale' | 'headers' | 'offline' | 'superseded' | null, publicReads: 0,
    reorg: false, conservation: true, revisionChanged: false, r2Gate: null as Promise<void> | null, nextRegistryGate: null as Promise<void> | null,
    missing: new Set<string>(), nonEgg: new Set<string>(), protected: new Set<number>(), claimed: new Set<string>(),
    randomCalls: 0, rpcCalls: 0, tokenFailure: null as Error | null, snapshotFailure: null as Error | null,
    canonicalHashes: new Map<number, string>(),
    publishedMetadata: new Map<string, string>(),
    tokenCalls: [] as Array<{ ids: string[]; block: unknown }>, recovered: [] as string[][], traitIds: [] as number[], objectReads: [] as string[],
    prepared: null as OwnerHatchingBatchInput | null,
  };
  const stored = (tokenId: string) => database.prepare('SELECT metadata_revision,status FROM owner_hatching_tokens WHERE token_id=?').get(tokenId)!;
  const revise = (tokenId: string) => {
    database.prepare('UPDATE owner_hatching_tokens SET metadata_revision=metadata_revision+1 WHERE token_id=?').run(tokenId);
    database.prepare('UPDATE owner_hatching_publication SET metadata_revision=metadata_revision+1 WHERE token_id=?').run(tokenId);
  };
  const metadata = (tokenId: string) => {
    const row = stored(tokenId);
    return JSON.stringify({ name: tokenId, readyToHatch: row.status === 'ready' || undefined, metadataRevision: row.metadata_revision });
  };
  const publishedMetadata = (tokenId: string) => state.publishedMetadata.get(tokenId) ?? metadata(tokenId);
  const owner = {
    reader: {
      hasProtectedEgg: (id: number) => state.protected.has(id),
      batchStatus: (batchId: string) => state.prepared?.batchId === batchId ? { readyCount: state.prepared.readyCount, published: state.published,
        hatched: Number(database.prepare("SELECT COUNT(*) AS n FROM owner_hatching_tokens WHERE batch_id=? AND status='hatched'").get(batchId)!.n),
        pendingPublication: state.prepared.readyCount - state.published, conflicts: state.conflicts,
        pendingEnrichment: state.pendingEnrichment, failedEnrichment: state.failedEnrichment } : null,
      canonicals: (ids: string[]) => new Map(ids.map(id => [id, { targetSha256: digest(metadata(id)), metadataRevision: stored(id).metadata_revision }])),
    },
    eligibleCandidate: (tokenId: string) => !state.nonEgg.has(tokenId) && !state.protected.has(Number(tokenId)) &&
      !state.claimed.has(tokenId) && !database.prepare('SELECT 1 FROM owner_hatching_tokens WHERE token_id=?').get(tokenId),
    prepare: (input: OwnerHatchingBatchInput) => {
      state.prepareCalls++;
      assert.equal(input.candidateTokenIds.length, input.readyCount);
      assert.ok(input.candidateTokenIds.every(id => owner.eligibleCandidate(id)));
      assert.equal(input.grails.length, request.grailIds.length);
      for (const [index, id] of input.candidateTokenIds.slice(0, input.readyCount).entries()) {
        database.prepare("INSERT INTO owner_hatching_tokens(batch_id,token_id,grail_asset_id,status) VALUES(?,?,?,'ready')")
          .run(input.batchId, id, input.grails[index]?.assetId ?? null);
        database.prepare('INSERT INTO owner_hatching_publication(token_id) VALUES(?)').run(id);
      }
      for (const grail of input.grails) database.prepare('INSERT INTO owner_hatching_grails(batch_id,asset_id) VALUES(?,?)').run(input.batchId, grail.assetId);
      for (const eggId of input.freshEggIds) database.prepare('INSERT INTO owner_hatching_fresh_eggs(batch_id,egg_id) VALUES(?,?)').run(input.batchId, eggId);
      state.prepared = structuredClone(input);
    },
  };
  const identity = { batchId: request.batchId, deploymentId: request.deploymentId, expectedRevision: request.expectedRevision };
  const base = mixedReleaseFixture();
  const release = { ...base, definition: { ...base.definition, version: 2 as const,
    deploymentId: identity.deploymentId, batchId: identity.batchId, chainId: deployment.chainId,
    contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    deploymentBlock: deployment.deploymentBlock, originCatalogVersion: deployment.catalogVersion,
    ordinaryCount: request.freshEggIds.length, groups: [{ ...base.definition.groups[0], ownerCount: request.grailIds.length,
      firstId: request.grailIds[0], lastId: request.grailIds.at(-1)! }] } };
  const staged = new Map<number, string>();
  const store = { catalogUpdate: {
    ownerHatching: owner,
    mixed: {
      begin() {}, checkFreshMediaPage: async () => false, status: () => ({ metadataStaged: staged.size }),
      pendingTraits: () => request.grailIds.filter(id => !staged.has(id)).slice(0, 8).map(assetId => ({ category: 'animated', assetId })),
      stageTraits: (_batch: string, rows: Array<{ assetId: number; attributesJson: string }>) => {
        for (const row of rows) staged.set(row.assetId, row.attributesJson);
      },
      stageInventory: () => ({ generationSeeded: 111111 }), seal() {}, verify() {}, finalize() {},
      activate: (batchId: string, candidateTokenIds: string[]) => owner.prepare({ batchId, candidateTokenIds,
        sourceSha256: release.definition.sourceSha256, readyCount: request.readyCount,
        grails: request.grailIds.map(assetId => ({ category: 'animated', assetId })), freshEggIds: request.freshEggIds }),
    },
    prune: () => ({ remaining: 0 }),
    reader: {
      effectiveCatalog: () => ({ ...descriptor, generation: 'mainnet-v9-generation', catalogRevision: state.catalogRevision }),
      canonicalMetadata: (tokenIds: string[]) => tokenIds.map(tokenId => ({ tokenId, assetId: Number(tokenId),
        category: state.nonEgg.has(tokenId) ? 'painting' : 'egg' })),
      pools: () => [{ available: 111111 - state.assigned - (state.conservation ? 0 : 1), total: 111111 }],
    },
  } } as unknown as EthereumRevealStore;
  const env = { ALCHEMY_MI_NOTE_API_KEY: 'fixture', ETHEREUM_PROVIDER_CONTROL_ENABLED: 'false',
    ETHEREUM_REVEAL_METADATA: { async get(key: string) {
      const tokenId = /\/(\d+)\.json$/.exec(key)![1];
      state.objectReads.push(tokenId);
      if (state.missingObject) return null;
      if (state.r2Gate) await state.r2Gate;
      if (state.revisionChanged) { revise(tokenId); state.revisionChanged = false; }
      const body = state.badObject ? '{}' : publishedMetadata(tokenId);
      return { size: state.oversized ? MAX_REVEAL_METADATA_BYTES + 1 : Buffer.byteLength(body),
        httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: state.badHeaders ? 'public' : 'no-store' },
        async text() { return body; } };
    } },
  } as unknown as Env;
  const reopen = (mixed?: ConstructorParameters<typeof EthereumOwnerHatchingOperations>[1]) => new EthereumOwnerHatchingOperations({ env, sql, store, transaction,
    randomInteger: maximum => state.randomCalls++ % maximum,
    recover: async tokenIds => { state.recovered.push(tokenIds); return state.recover; },
    requireCurrent: async expectedRevision => {
      state.requireCalls++;
      const gate = state.nextRegistryGate;
      state.nextRegistryGate = null;
      if (gate) await gate;
      if (!state.current || expectedRevision !== undefined && expectedRevision !== state.registryRevision) throw new Error('Registry revision changed.');
    },
    wake: async () => { state.wakeCalls++; },
  }, mixed);
  let operations = reopen(release);
  t.mock.method(Date, 'now', () => state.now);
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(deployment.metadataBaseUri)) {
      state.publicReads++;
      const tokenId = /\/(\d+)\.json$/.exec(String(input))![1];
      if (state.publicFailure === 'offline') throw new Error('Cannot fetch ' + input);
      if (state.publicFailure === 'superseded') revise(tokenId);
      return new Response(state.publicFailure === 'stale' || state.publicFailure === 'superseded' ? '{}' : publishedMetadata(tokenId),
        { headers: { 'Content-Type': 'application/json', 'Cache-Control': state.publicFailure === 'headers' ? 'public' : 'no-store' } });
    }
    if (String(input).startsWith('https://cdn.lil.org/')) {
      const id = Number(/\/(\d+)\.json$/.exec(String(input))![1]); state.traitIds.push(id);
      if (state.traitsFail) return new Response(null, { status: 503 });
      return Response.json(state.malformedTraits ? { attributes: [] } : { 'collection block': 'DROWEE', attributes: [{ trait_type: 'id', value: id }] });
    }
    const payload = JSON.parse(String(init?.body));
    state.rpcCalls++;
    const respond = ({ id, method, params }: { id: number; method: string; params: unknown[] }) => {
      let result: unknown;
      if (method === 'eth_chainId') result = '0x1';
      else if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'latest' && state.snapshotFailure) throw state.snapshotFailure;
        const block = params[0] === 'latest' ? state.head : Number(BigInt(String(params[0])));
        result = { number: `0x${block.toString(16)}`, hash: state.canonicalHashes.get(block) ??
          blockHash(state.reorg && params[0] !== 'latest' ? block + 1 : block) };
      } else if (method === 'eth_call') {
        const data = (params[0] as { data: string }).data;
        if (data.slice(0, 10) === encodeCall(ETHEREUM_FUNCTIONS.stats, [], [])) {
          result = encodeAbi(['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bytes32', 'uint256',
            'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
          [Math.ceil(state.minted / 20), 0, state.minted, 1, 1, true, `0x${'0'.repeat(64)}`, 1, 1, 0, 0, 0, 0, 0, 0]);
        } else {
          assert.equal(data.slice(0, 10), encodeCall(ETHEREUM_FUNCTIONS.tokenInfos, [], []));
          const [ids] = decodeReturn(['uint256[]'], `0x${data.slice(10)}`) as [bigint[]];
          state.tokenCalls.push({ ids: ids.map(String), block: params[1] });
          if (state.tokenFailure) throw state.tokenFailure;
          result = encodeAbi(['(uint8,uint256,address)[]'], [ids.map(tokenId => state.missing.has(String(tokenId))
            ? [0, 0, ZERO_ADDRESS] : [1, tokenId, OWNER])]);
        }
      } else throw new Error(`Unexpected RPC: ${method}`);
      return { jsonrpc: '2.0', id, result };
    };
    return Response.json(Array.isArray(payload) ? payload.map(respond) : respond(payload));
  });
  const run = (action: OperationAction, overrides: Partial<typeof begin> = {}) =>
    operations.run(deployment, { ...identity, action, ...overrides });
  const prepared = async () => {
    await run('begin');
    let result = await run('status');
    while (result.phase === 'scanning') result = await run('scan');
    while (result.phase === 'staging') result = await run('stage');
    return result;
  };
  const finishActivation = async () => {
    let result = await run('status');
    while (result.phase === 'prepared' || result.phase === 'activating') result = await run('activate');
    return result;
  };
  const activate = async () => { await prepared(); return finishActivation(); };
  const complete = async () => {
    await activate();
    state.published = request.readyCount;
    while ((await run('verify')).verificationCursor !== null) {}
    state.now += 300_000;
    while ((await run('verify')).verificationCursor !== null) {}
    return run('complete');
  };
  const history = (phase: 'publishing' | 'complete' = 'complete') => {
    const candidateTokenIds = Array.from({ length: request.readyCount }, (_, index) => String(index + 1));
    owner.prepare({ batchId: request.batchId, candidateTokenIds, readyCount: request.readyCount, sourceSha256: request.sourceSha256,
      grails: request.grailIds.map(assetId => ({ category: 'animated', assetId })), freshEggIds: request.freshEggIds });
    database.prepare(`INSERT INTO owner_hatching_preparations(batch_id,request_json,block_number,block_hash,total,scanned,
      catalog_revision,phase,candidates,verification_passes) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(request.batchId, JSON.stringify(request),
        state.head, blockHash(state.head), state.minted, state.minted, 1, phase, state.minted, phase === 'complete' ? 2 : 0);
    if (phase === 'complete') state.published = request.readyCount;
    operations = reopen();
    return run('status');
  };
  return { state, database, sql, store, open: reopen, run, prepared, activate, finishActivation, complete, history, staged,
    reopen: () => { operations = reopen(release); }, reopenHistory: () => { operations = reopen(); },
    row: () => database.prepare('SELECT * FROM owner_hatching_preparations WHERE batch_id=?').get(request.batchId)!,
    activation: () => database.prepare('SELECT * FROM owner_hatching_activation WHERE batch_id=?').get(request.batchId)!,
    draws: () => database.prepare('SELECT position,token_id,live FROM owner_hatching_activation_candidates WHERE batch_id=? ORDER BY position')
      .all(request.batchId).map(row => ({ ...row })),
    evidence: () => Object.fromEntries(['owner_hatching_preparations', 'owner_hatching_candidates',
      'owner_hatching_activation', 'owner_hatching_activation_candidates', 'owner_hatching_tokens', 'owner_hatching_grails',
      'owner_hatching_fresh_eggs'].map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
    count: (table: string) => Number(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count) };
}

function holdNextRpc(t: TestContext, method = 'eth_call') {
  const originalFetch = globalThis.fetch;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  t.after(() => release());
  let hold = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.body) return originalFetch(input, init);
    const payload = JSON.parse(String(init.body));
    const rows = Array.isArray(payload) ? payload : [payload];
    const defer = hold && rows.some((row: { method: string }) => row.method === method);
    if (defer) hold = false;
    const response = await originalFetch(input, init);
    if (defer) { entered(); await gate; }
    return response;
  });
  return { started, release };
}

const cohort = (readyCount: number) => ({ readyCount,
  freshEggIds: Array.from({ length: readyCount - begin.grailIds.length }, (_, index) => 55304 + index) });

test('owner hatching maintenance parsing accepts exact identities and rejects malformed or secret-bearing inputs', () => {
  const request = { action: 'status', deploymentId: begin.deploymentId, batchId: begin.batchId, expectedRevision: begin.expectedRevision };
  assert.deepEqual(parseHistoricalOwnerHatchingRequest(request), request);
  for (const invalid of [null, [], begin, { ...request, privateMapping: {} }, { ...request, expectedRevision: 0 },
    { ...request, grailIds: [] }, { ...request, batchId: '../other' }]) {
    assert.throws(() => parseHistoricalOwnerHatchingRequest(invalid));
  }
});

test('historical operations reject all allocation steps directly on the coordinator', async t => {
  const f = fixture(t);
  const history = f.open();
  for (const action of ['begin', 'stage', 'scan', 'activate', 'complete', 'refresh-scan', 'refresh-activation'] as const) {
    await assert.rejects(history.run(deployment, { ...begin, action }), /Use mixed allocation/);
  }
  assert.equal(f.count('owner_hatching_preparations'), 0);
  assert.equal(f.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='owner_hatching_trait_staging'").get(), undefined);
  assert.equal(f.state.rpcCalls, 0);
});

test('historical status can count existing staged traits without changing the old ledger', async t => {
  const f = fixture(t);
  f.database.exec(`CREATE TABLE owner_hatching_trait_staging(batch_id TEXT,asset_id INTEGER,attributes_json TEXT);
    DROP TABLE owner_hatching_activation_candidates;
    DROP TABLE owner_hatching_activation`);
  f.database.prepare(`INSERT INTO owner_hatching_preparations(batch_id,request_json,block_number,block_hash,total,scanned,
    catalog_revision,phase,candidates) VALUES(?,?,?,?,240,240,1,'staging',240)`).run(begin.batchId, JSON.stringify(begin), 500, blockHash(500));
  f.database.prepare('INSERT INTO owner_hatching_trait_staging VALUES(?,?,?)').run(begin.batchId, 422, '[]');
  const changes = f.database.prepare('SELECT total_changes() AS n').get()!.n;
  const history = f.open();
  const identity = { deploymentId: deployment.deploymentId, expectedRevision: begin.expectedRevision, batchId: begin.batchId };
  const result = await history.run(deployment, { ...identity, action: 'status' });
  assert.equal(result.staged, 1);
  assert.equal(result.activationSelected, 0);
  await assert.rejects(history.run(deployment, { ...identity, action: 'verify' }), /has not activated/);
  assert.equal(f.database.prepare('SELECT total_changes() AS n').get()!.n, changes);
  assert.equal(f.state.rpcCalls, 0);
});

test('snapshot scanning pages every minted token and includes only unprotected current eggs', async t => {
  const f = fixture(t);
  f.state.nonEgg.add('2'); f.state.protected.add(3); f.state.missing.add('4');
  await f.run('begin');
  f.state.head = 501; f.state.minted = 260;
  let result = await f.run('scan');
  assert.equal(result.scanned, 100);
  f.reopen();
  result = await f.run('scan');
  assert.equal(result.scanned, 200);
  result = await f.run('scan');
  assert.equal(result.total, 240);
  assert.equal(result.scanned, 240);
  assert.equal(result.candidates, 237);
  assert.equal(result.phase, 'staging');
  assert.deepEqual(f.state.tokenCalls.map(call => [call.ids[0], call.ids.at(-1)]), [['1', '100'], ['101', '200'], ['201', '240']]);
  assert.ok(f.state.tokenCalls.every(call => JSON.stringify(call.block) === JSON.stringify({ blockHash: blockHash(500), requireCanonical: true })));
  assert.ok(f.state.recovered.flat().every(id => id !== '4'));
  assert.deepEqual(Object.keys(result).sort(), ['deploymentId', 'batchId', 'phase', 'readyCount', 'grailCount', 'candidates', 'scanned',
    'total', 'staged', 'activationChecked', 'activationSelected', 'published', 'hatched', 'retrying', 'conflicts', 'pendingEnrichment', 'failedEnrichment', 'retryAfterMs',
    'verificationCursor', 'observationUntilMs', 'complete'].sort());
  assert.ok(!JSON.stringify(result).includes('candidateTokenIds'));
  assert.ok(!JSON.stringify(result).includes('grailIds'));
});

test('a failed metadata batch rolls back all candidates and the cursor for the chain page', async t => {
  const f = fixture(t);
  await f.run('begin');
  const reader = f.store.catalogUpdate.reader;
  const read = reader.canonicalMetadata.bind(reader);
  let calls = 0;
  t.mock.method(reader, 'canonicalMetadata', (ids: readonly string[]) => {
    assert.ok(ids.length <= 16);
    if (++calls === 2) {
      assert.ok(f.count('owner_hatching_candidates') > 0);
      throw new Error('Failed metadata read');
    }
    return read(ids);
  });
  await assert.rejects(f.run('scan'), /Failed metadata read/);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.row().scanned, 0);
  const retry = await f.run('scan');
  assert.equal(retry.scanned, 100);
  assert.equal(retry.candidates, 100);
  assert.equal(f.state.tokenCalls.length, 2);
  assert.deepEqual(f.state.tokenCalls[0], f.state.tokenCalls[1]);
});

test('pending recovery, a reorg and a registry change cannot advance the frozen scan', async t => {
  const f = fixture(t);
  await f.run('begin');
  f.state.recover = false;
  assert.equal((await f.run('scan')).scanned, 0);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  f.state.recover = true; f.state.reorg = true;
  await assert.rejects(f.run('scan'), /Ethereum changed/);
  assert.equal(f.row().scanned, 0);
  f.state.reorg = false; f.state.current = false;
  await assert.rejects(f.run('scan'), /Registry revision/);
  assert.equal(f.row().scanned, 0);
  f.state.current = true;
  assert.equal((await f.run('scan')).scanned, 100);
});

test('explicit scan refresh recovers a permanent reorg and rebuilds candidates before completing the original batch', async t => {
  const f = fixture(t, cohort(150));
  await f.run('begin');
  assert.equal((await f.run('scan')).scanned, 100);
  const original = f.row();
  f.state.canonicalHashes.set(500, blockHash(1500));
  f.state.head = 501;
  f.state.minted = 360;
  f.state.nonEgg.add('1');
  await assert.rejects(f.run('scan'), /Ethereum changed/);
  f.reopen();
  await assert.rejects(f.run('scan'), /Ethereum changed/);
  const refreshed = await f.run('refresh-scan');
  assert.equal(refreshed.phase, 'scanning');
  assert.equal(refreshed.scanned, 0);
  assert.equal(refreshed.candidates, 0);
  assert.equal(refreshed.total, 360);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.staged.size, 0);
  assert.equal(f.count('owner_hatching_activation'), 0);
  assert.equal(f.state.randomCalls, 0);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.state.wakeCalls, 0);
  assert.deepEqual({ ...f.row() }, { ...original, block_number: 501, block_hash: blockHash(501), total: 360, scanned: 0, candidates: 0 });
  f.reopen();
  assert.deepEqual(await f.run('begin'), refreshed);
  const calls = f.state.tokenCalls.length;
  const rescanned = await f.run('scan');
  assert.equal(rescanned.scanned, 100);
  assert.equal(rescanned.candidates, 99);
  assert.deepEqual(f.state.tokenCalls[calls].ids, Array.from({ length: 100 }, (_, index) => String(index + 1)));
  assert.deepEqual(f.state.tokenCalls[calls].block, { blockHash: blockHash(501), requireCanonical: true });
  assert.equal((await f.complete()).complete, true);
  assert.equal(f.state.prepared!.batchId, begin.batchId);
  assert.ok(!f.state.prepared!.candidateTokenIds.includes('1'));
  assert.equal(f.state.canonicalHashes.get(500), blockHash(1500));
  assert.equal(f.row().request_json, original.request_json);
  assert.equal(f.count('owner_hatching_candidates'), 0);
});

for (const failure of ['rpc', 'canonical', 'registry', 'catalog'] as const) {
  test(`a ${failure} failure during scan refresh preserves the frozen scan`, async t => {
    const f = fixture(t);
    await f.run('begin');
    await f.run('scan');
    const evidence = f.evidence();
    f.state.head++;
    if (failure === 'rpc') {
      f.state.snapshotFailure = new Error('Injected scan refresh snapshot failure.');
      await assert.rejects(f.run('refresh-scan'));
    } else {
      const gate = holdNextRpc(t, 'eth_getBlockByNumber');
      const delayed = f.run('refresh-scan');
      await gate.started;
      if (failure === 'canonical') f.state.canonicalHashes.set(f.state.head, blockHash(f.state.head + 1000));
      if (failure === 'registry') f.state.current = false;
      if (failure === 'catalog') f.state.catalogRevision++;
      gate.release();
      await assert.rejects(delayed, failure === 'canonical' ? /Ethereum changed/ : failure === 'registry' ? /Registry revision/ : /catalog changed/);
    }
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.randomCalls, 0);
    assert.equal(f.state.prepareCalls, 0);
    assert.equal(f.state.wakeCalls, 0);
  });
}

for (const concurrent of ['scan', 'refresh-scan'] as const) {
  test(`scan refresh cannot erase a concurrently committed ${concurrent}`, async t => {
    const f = fixture(t);
    await f.run('begin');
    await f.run('scan');
    f.state.head++;
    const gate = holdNextRpc(t, 'eth_getBlockByNumber');
    const delayed = f.run('refresh-scan');
    await gate.started;
    f.state.head++;
    await f.run(concurrent);
    const evidence = f.evidence();
    gate.release();
    await assert.rejects(delayed, /Scan changed while refreshing/);
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.randomCalls, 0);
  });
}

test('a scan callback from the old block cannot advance a refreshed snapshot at the same cursor', async t => {
  const f = fixture(t);
  await f.run('begin');
  const gate = holdNextRpc(t);
  const delayed = f.run('scan');
  await gate.started;
  f.state.head++;
  const refreshed = await f.run('refresh-scan');
  const evidence = f.evidence();
  gate.release();
  assert.deepEqual(await delayed, refreshed);
  assert.deepEqual(f.evidence(), evidence);
  assert.equal((await f.run('scan')).scanned, 100);
  assert.equal(f.state.randomCalls, 0);
});

for (const phase of ['staging', 'prepared', 'activating', 'publishing', 'observing', 'complete', 'allocated-scanning'] as const) {
  test(`scan refresh rejects ${phase} batches without changing evidence or reading Ethereum`, async t => {
    const f = fixture(t);
    if (phase === 'staging') {
      await f.run('begin');
      while ((await f.run('scan')).phase === 'scanning') {}
    } else if (phase === 'prepared' || phase === 'activating') {
      await f.prepared();
      if (phase === 'activating') await f.run('activate');
    } else if (phase === 'complete') await f.complete();
    else {
      await f.activate();
      if (phase === 'observing') {
        f.state.published = begin.readyCount;
        while ((await f.run('verify')).verificationCursor !== null) {}
      } else if (phase === 'allocated-scanning') {
        f.database.prepare("UPDATE owner_hatching_preparations SET phase='scanning' WHERE batch_id=?").run(begin.batchId);
      }
    }
    const evidence = f.evidence(), rpcCalls = f.state.rpcCalls, randomCalls = f.state.randomCalls;
    await assert.rejects(f.run('refresh-scan'), /unfinished scan/);
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.rpcCalls, rpcCalls);
    assert.equal(f.state.randomCalls, randomCalls);
  });
}

test('mixed batches resume with reordered keys and preserve the original evidence', async t => {
  const f = fixture(t);
  await f.run('begin');
  const frozen = JSON.parse(String(f.row().request_json));
  const historical = JSON.stringify(Object.fromEntries(Object.entries(frozen).reverse()));
  f.database.prepare('UPDATE owner_hatching_preparations SET request_json=? WHERE batch_id=?').run(historical, begin.batchId);
  const replayed = await f.run('begin');
  assert.equal(replayed.scanned, 0);
  assert.equal(f.row().request_json, historical);
  await assert.rejects(f.run('begin', { catalogSha256: 'c'.repeat(64) }), /frozen release/);
  await assert.rejects(f.run('begin', { expectedRevision: 10 }), /inputs changed/);
});

test('new batches enforce the registry revision while frozen batches retain their original identity', async t => {
  const f = fixture(t);
  f.state.registryRevision++;
  await assert.rejects(f.run('begin'), /Registry revision/);
  assert.equal(f.count('owner_hatching_preparations'), 0);
  f.state.registryRevision--;
  await f.run('begin');
  f.state.registryRevision++;
  await f.run('begin');
  assert.equal((await f.run('scan')).scanned, 100);
  assert.equal(JSON.parse(String(f.row().request_json)).expectedRevision, begin.expectedRevision);
  await assert.rejects(f.run('scan', { expectedRevision: f.state.registryRevision }), /original operation identity/);
});

test('mixed staging retries whole trait pages and activates only the verified cohort', async t => {
  const f = fixture(t);
  await f.run('begin');
  while ((await f.run('scan')).phase === 'scanning') {}
  f.state.traitsFail = true;
  await assert.rejects(f.run('stage'), /Trait source unavailable \(http-503\)/);
  assert.equal(f.staged.size, 0);
  f.state.traitsFail = false;
  assert.equal((await f.run('stage')).staged, 8);
  f.reopen();
  assert.equal((await f.run('stage')).staged, 9);
  assert.equal((await f.run('stage')).phase, 'prepared');
  const traitRequests = f.state.traitIds.length;
  await f.run('stage');
  assert.equal(f.state.traitIds.length, traitRequests);
  f.state.missing.add('1'); f.state.head = 502;
  const scanCalls = f.state.tokenCalls.length;
  assert.equal((await f.run('activate')).phase, 'activating');
  assert.equal(f.state.tokenCalls.length, scanCalls);
  const result = await f.finishActivation();
  assert.equal(result.phase, 'publishing');
  assert.ok(!f.state.prepared!.candidateTokenIds.includes('1'));
  assert.ok(f.state.tokenCalls.slice(scanCalls).every(call => JSON.stringify(call.block) === JSON.stringify({ blockHash: blockHash(502), requireCanonical: true })));
  f.reopen();
  await f.run('activate');
  assert.equal(f.state.prepareCalls, 1);
  assert.equal(f.state.wakeCalls, 1);
  await assert.rejects(f.run('begin', { sourceSha256: 'f'.repeat(64) }), /frozen release/);
});

test('activation draws at most 100 candidates per page and rechecks the whole mixed cohort at the cutoff', async t => {
  const f = fixture(t, cohort(350));
  f.state.minted = 10_000;
  await f.prepared();
  f.state.tokenCalls.length = 0;
  f.state.head = 502;
  const initialized = await f.run('activate');
  assert.equal(initialized.phase, 'activating');
  assert.equal(initialized.activationChecked, 0);
  assert.equal(initialized.activationSelected, 0);
  assert.equal(f.state.randomCalls, 0);
  assert.equal(f.state.tokenCalls.length, 0);
  const progress: number[] = [];
  for (;;) {
    const before = f.state.tokenCalls.length;
    const result = await f.run('activate');
    const page = f.state.tokenCalls.slice(before);
    if (result.phase !== 'publishing') assert.ok(page.length === 1 && page[0].ids.length <= 100);
    else assert.deepEqual(page.flatMap(call => call.ids), f.state.prepared!.candidateTokenIds);
    assert.equal(result.activationSelected, result.activationChecked);
    progress.push(result.activationChecked);
    if (result.phase === 'publishing') break;
    assert.equal(result.phase, 'activating');
    assert.equal(f.state.prepareCalls, 0);
    assert.equal(f.count('owner_hatching_tokens'), 0);
    f.state.head++;
    f.reopen();
  }
  assert.deepEqual(progress, [100, 200, 300, 350]);
  const checked = f.state.prepared!.candidateTokenIds;
  assert.equal(checked.length, 350);
  assert.equal(new Set(checked).size, 350);
  assert.deepEqual(checked, f.draws().map(row => row.token_id));
  assert.deepEqual(f.state.tokenCalls.at(-1)?.block, { blockHash: blockHash(505), requireCanonical: true });
  assert.equal(f.state.randomCalls, 350);
  assert.equal(f.state.prepareCalls, 1);
  assert.equal(f.state.wakeCalls, 1);
});

for (const failure of [new Error('Injected RPC failure.'), new DOMException('Injected RPC timeout.', 'TimeoutError')]) {
  test(`activation resumes its exact private page after ${failure.name} and restart`, async t => {
    const f = fixture(t, cohort(150));
    await f.prepared();
    await f.run('activate');
    f.state.tokenCalls.length = 0;
    f.state.tokenFailure = failure;
    await assert.rejects(f.run('activate'));
    const pending = f.draws();
    assert.equal(pending.length, 100);
    assert.ok(pending.every(row => row.live === null));
    assert.equal(f.activation().checked, 0);
    assert.equal(f.activation().selected, 0);
    assert.equal(f.state.prepareCalls, 0);
    const draws = f.state.randomCalls;
    f.reopen();
    f.state.tokenFailure = null;
    f.state.head++;
    const result = await f.run('activate');
    assert.equal(result.activationChecked, 100);
    assert.equal(result.activationSelected, 100);
    assert.equal(f.state.randomCalls, draws);
    assert.equal(f.state.tokenCalls.length, 2);
    assert.deepEqual(f.state.tokenCalls[0], f.state.tokenCalls[1]);
    assert.deepEqual(f.draws(), pending.map(row => ({ ...row, live: 1 })));
    assert.equal((await f.finishActivation()).phase, 'publishing');
  });
}

test('activation excludes burned, changed, protected, claimed and already selected eggs', async t => {
  const f = fixture(t);
  await f.prepared();
  f.state.missing.add('1');
  f.state.nonEgg.add('2');
  f.state.protected.add(3);
  f.state.claimed.add('4');
  f.database.prepare("INSERT INTO owner_hatching_tokens(batch_id,token_id,status) VALUES('previous','5','ready')").run();
  await f.run('activate');
  const first = await f.run('activate');
  assert.equal(first.activationChecked, 18);
  assert.equal(first.activationSelected, 13);
  assert.equal(first.phase, 'activating');
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.draws()[0].live, 0);
  const result = await f.finishActivation();
  assert.equal(result.activationChecked, 23);
  assert.equal(result.activationSelected, 18);
  assert.equal(result.phase, 'publishing');
  assert.ok(f.state.prepared!.candidateTokenIds.every(id => !['1', '2', '3', '4', '5'].includes(id)));
});

test('a claim arriving during a later activation page refills an earlier selection before allocation', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  await f.run('activate');
  assert.equal((await f.run('activate')).activationSelected, 100);
  const gate = holdNextRpc(t);
  const later = f.run('activate');
  await gate.started;
  const claimed = f.draws().filter(row => row.live === 1).slice(0, 10).map(row => String(row.token_id));
  for (const tokenId of claimed) f.state.claimed.add(tokenId);
  gate.release();
  const rechecked = await later;
  assert.equal(rechecked.phase, 'activating');
  assert.equal(rechecked.activationChecked, 150);
  assert.equal(rechecked.activationSelected, 140);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal((await f.finishActivation()).activationChecked, 160);
  assert.ok(f.state.prepared!.candidateTokenIds.every(id => !claimed.includes(id)));
});

test('exhausted activation retains its checked evidence without partially allocating or redrawing', async t => {
  const f = fixture(t, cohort(150));
  f.state.minted = 160;
  await f.prepared();
  await f.run('activate');
  await f.run('activate');
  const claimed = f.draws().slice(0, 20).map(row => String(row.token_id));
  for (const tokenId of claimed) f.state.claimed.add(tokenId);
  const result = await f.run('activate');
  assert.equal(result.activationChecked, 160);
  assert.equal(result.activationSelected, 140);
  const evidence = f.draws();
  const calls = f.state.rpcCalls, randomCalls = f.state.randomCalls, tokenCalls = f.state.tokenCalls.length;
  f.reopen();
  await assert.rejects(f.run('activate'), /Not enough eligible minted eggs remain/);
  assert.deepEqual(f.draws(), evidence);
  assert.equal(f.state.rpcCalls, calls);
  assert.equal(f.state.randomCalls, randomCalls);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.count('owner_hatching_tokens'), 0);
  assert.equal(f.count('owner_hatching_grails'), 0);
  for (const tokenId of claimed) f.state.claimed.delete(tokenId);
  assert.equal((await f.run('activate')).phase, 'publishing');
  assert.deepEqual(f.state.tokenCalls.slice(tokenCalls).flatMap(call => call.ids), f.state.prepared!.candidateTokenIds);
  assert.equal(f.state.randomCalls, randomCalls);
});

test('reorg and catalog or registry changes cannot advance a pending activation page', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  await f.run('activate');
  f.state.reorg = true;
  await assert.rejects(f.run('activate'), /Ethereum changed/);
  const pending = f.draws(), activation = f.activation();
  assert.equal(activation.checked, 0);
  f.state.reorg = false;
  f.state.current = false;
  await assert.rejects(f.run('activate'), /Registry revision/);
  f.state.current = true;
  f.state.catalogRevision++;
  await assert.rejects(f.run('activate'), /catalog changed/);
  f.state.catalogRevision--;
  assert.deepEqual(f.draws(), pending);
  assert.deepEqual(f.activation(), activation);
  const gate = holdNextRpc(t);
  const delayed = f.run('activate');
  await gate.started;
  f.state.catalogRevision++;
  gate.release();
  await assert.rejects(delayed, /catalog changed/);
  assert.deepEqual(f.draws(), pending);
  assert.deepEqual(f.activation(), activation);
  assert.equal(f.state.prepareCalls, 0);
});

test('explicit activation refresh recovers a permanent reorg at 100 of 150 without replacing private draws', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  f.state.head = 502;
  await f.run('activate');
  assert.equal((await f.run('activate')).activationChecked, 100);
  f.state.canonicalHashes.set(502, blockHash(1502));
  f.state.head = 503;
  await assert.rejects(f.run('activate'), /Ethereum changed/);
  const pending = f.draws(), activation = f.activation(), preparation = f.row();
  const staged = new Map(f.staged);
  assert.equal(pending.length, 150);
  assert.equal(activation.checked, 100);
  assert.equal(activation.selected, 100);
  assert.ok(pending.slice(0, 100).every(row => row.live === 1));
  assert.ok(pending.slice(100).every(row => row.live === null));
  const randomCalls = f.state.randomCalls;
  f.reopen();
  await assert.rejects(f.run('activate'), /Ethereum changed/);
  assert.deepEqual(f.draws(), pending);
  assert.deepEqual(f.activation(), activation);
  assert.equal(f.state.randomCalls, randomCalls);
  f.state.registryRevision++;
  const calls = f.state.tokenCalls.length, traits = f.state.traitIds.length;
  const refreshed = await f.run('refresh-activation');
  assert.equal(refreshed.phase, 'activating');
  assert.equal(refreshed.activationChecked, 0);
  assert.equal(refreshed.activationSelected, 0);
  assert.deepEqual({ ...f.activation() }, { ...activation, block_number: 503, block_hash: blockHash(503), checked: 0, selected: 0 });
  assert.deepEqual(f.draws(), pending.map(row => ({ ...row, live: null })));
  assert.deepEqual(f.row(), preparation);
  assert.deepEqual(f.staged, staged);
  assert.equal(JSON.parse(String(f.row().request_json)).expectedRevision, begin.expectedRevision);
  assert.equal(f.state.randomCalls, randomCalls);
  assert.equal(f.state.tokenCalls.length, calls);
  assert.equal(f.state.traitIds.length, traits);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.state.wakeCalls, 0);
  const refreshedEvidence = f.evidence();
  f.reopen();
  assert.deepEqual(await f.run('status'), refreshed);
  assert.deepEqual(f.evidence(), refreshedEvidence);
  const prefix = await f.run('activate');
  assert.equal(prefix.phase, 'activating');
  assert.equal(prefix.activationChecked, 100);
  assert.equal(prefix.activationSelected, 100);
  assert.deepEqual(f.state.tokenCalls[calls].ids, pending.slice(0, 100).map(row => row.token_id));
  assert.equal(f.state.randomCalls, randomCalls);
  assert.equal(f.state.prepareCalls, 0);
  const activated = await f.run('activate');
  assert.equal(activated.phase, 'publishing');
  assert.equal(activated.activationChecked, 150);
  assert.equal(activated.activationSelected, 150);
  assert.deepEqual(f.state.tokenCalls.slice(calls + 1).flatMap(call => call.ids), pending.map(row => row.token_id));
  assert.ok(f.state.tokenCalls.slice(calls).every(call => JSON.stringify(call.block) ===
    JSON.stringify({ blockHash: blockHash(503), requireCanonical: true })));
  assert.deepEqual(f.draws(), pending.map(row => ({ ...row, live: 1 })));
  assert.deepEqual(f.state.prepared!.candidateTokenIds, pending.map(row => row.token_id));
  assert.equal(f.state.prepared!.batchId, begin.batchId);
  assert.equal(f.state.randomCalls, randomCalls);
  assert.equal(f.state.prepareCalls, 1);
  assert.equal((await f.complete()).complete, true);
  assert.equal(f.state.canonicalHashes.get(502), blockHash(1502));
});

test('activation refresh invalidates rejected as well as accepted candidate checks', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  f.state.missing.add('1');
  await f.run('activate');
  assert.equal((await f.run('activate')).activationSelected, 99);
  const draws = f.draws(), randomCalls = f.state.randomCalls;
  assert.equal(draws[0].live, 0);
  f.state.head++;
  f.state.missing.clear();
  await f.run('refresh-activation');
  assert.deepEqual(f.draws(), draws.map(row => ({ ...row, live: null })));
  assert.equal((await f.run('activate')).activationSelected, 100);
  assert.equal(f.draws()[0].live, 1);
  assert.equal(f.state.randomCalls, randomCalls);
});

for (const failure of ['rpc', 'canonical', 'registry', 'catalog'] as const) {
  test(`a ${failure} failure during activation refresh preserves all preparation evidence`, async t => {
    const f = fixture(t, cohort(150));
    await f.prepared();
    await f.run('activate');
    await f.run('activate');
    const evidence = f.evidence(), randomCalls = f.state.randomCalls;
    f.state.head++;
    if (failure === 'rpc') {
      f.state.snapshotFailure = new Error('Injected latest snapshot failure.');
      await assert.rejects(f.run('refresh-activation'));
    } else {
      const gate = holdNextRpc(t, 'eth_getBlockByNumber');
      const delayed = f.run('refresh-activation');
      await gate.started;
      if (failure === 'canonical') f.state.canonicalHashes.set(f.state.head, blockHash(f.state.head + 1000));
      if (failure === 'registry') f.state.current = false;
      if (failure === 'catalog') f.state.catalogRevision++;
      gate.release();
      await assert.rejects(delayed, failure === 'canonical' ? /Ethereum changed/ : failure === 'registry' ? /Registry revision/ : /catalog changed/);
    }
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.randomCalls, randomCalls);
    assert.equal(f.state.prepareCalls, 0);
    assert.equal(f.state.wakeCalls, 0);
  });
}

test('concurrent activation refreshes cannot replace the first committed snapshot', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  await f.run('activate');
  await f.run('activate');
  f.state.head++;
  const gate = holdNextRpc(t, 'eth_getBlockByNumber');
  const delayed = f.run('refresh-activation');
  await gate.started;
  f.state.head++;
  await f.run('refresh-activation');
  const evidence = f.evidence(), randomCalls = f.state.randomCalls;
  assert.equal(f.activation().block_number, f.state.head);
  gate.release();
  await assert.rejects(delayed, /Activation changed while refreshing/);
  assert.deepEqual(f.evidence(), evidence);
  assert.equal(f.state.randomCalls, randomCalls);
});

for (const readyCount of [150, 350]) {
  test(`activation refresh cannot erase a concurrent ${readyCount === 150 ? 'allocation' : 'page completion'}`, async t => {
    const f = fixture(t, cohort(readyCount));
    f.state.minted = 500;
    await f.prepared();
    await f.run('activate');
    await f.run('activate');
    f.state.head++;
    const gate = holdNextRpc(t, 'eth_getBlockByNumber');
    const delayed = f.run('refresh-activation');
    await gate.started;
    const progressed = await f.run('activate');
    assert.equal(progressed.phase, readyCount === 150 ? 'publishing' : 'activating');
    assert.equal(progressed.activationChecked, Math.min(readyCount, 200));
    const evidence = f.evidence(), randomCalls = f.state.randomCalls;
    gate.release();
    await assert.rejects(delayed, /Activation changed while refreshing/);
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.randomCalls, randomCalls);
  });
}

test('an activation page from the old snapshot cannot commit after refresh at the same checked count', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  await f.run('activate');
  const gate = holdNextRpc(t);
  const delayed = f.run('activate');
  await gate.started;
  const draws = f.draws(), randomCalls = f.state.randomCalls;
  f.state.head++;
  const refreshed = await f.run('refresh-activation');
  const evidence = f.evidence();
  gate.release();
  assert.deepEqual(await delayed, refreshed);
  assert.deepEqual(f.evidence(), evidence);
  assert.equal(f.state.randomCalls, randomCalls);
  assert.equal((await f.run('activate')).activationChecked, 100);
  assert.deepEqual(f.draws(), draws.map(row => ({ ...row, live: 1 })));
  assert.equal(f.state.randomCalls, randomCalls);
});

for (const phase of ['prepared', 'publishing', 'complete', 'allocated-activating'] as const) {
  test(`activation refresh rejects ${phase} batches without changing evidence or reading Ethereum`, async t => {
    const f = fixture(t);
    if (phase === 'prepared') await f.prepared();
    else if (phase === 'complete') await f.complete();
    else await f.activate();
    if (phase === 'allocated-activating') {
      f.database.prepare("UPDATE owner_hatching_preparations SET phase='activating' WHERE batch_id=?").run(begin.batchId);
    }
    const evidence = f.evidence(), rpcCalls = f.state.rpcCalls, randomCalls = f.state.randomCalls;
    await assert.rejects(f.run('refresh-activation'), /Only an unallocated activation/);
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.state.rpcCalls, rpcCalls);
    assert.equal(f.state.randomCalls, randomCalls);
  });
}

test('concurrent activation initialization freezes one snapshot', async t => {
  const f = fixture(t);
  await f.prepared();
  const gate = holdNextRpc(t, 'eth_getBlockByNumber');
  const delayed = f.run('activate');
  await gate.started;
  f.state.head++;
  assert.equal((await f.run('activate')).phase, 'activating');
  const activation = f.activation();
  assert.equal(activation.block_number, f.state.head);
  gate.release();
  assert.equal((await delayed).phase, 'activating');
  assert.deepEqual(f.activation(), activation);
  assert.equal(f.count('owner_hatching_activation'), 1);
  assert.equal(f.state.randomCalls, 0);
});

test('concurrent activation page callbacks cannot commit progress twice', async t => {
  const f = fixture(t, cohort(150));
  await f.prepared();
  await f.run('activate');
  f.state.tokenCalls.length = 0;
  const gate = holdNextRpc(t);
  const delayed = f.run('activate');
  await gate.started;
  const current = await f.run('activate');
  assert.equal(current.activationChecked, 100);
  gate.release();
  assert.deepEqual(await delayed, current);
  assert.equal(f.activation().checked, 100);
  assert.equal(f.state.randomCalls, 100);
  assert.deepEqual(f.state.tokenCalls[0], f.state.tokenCalls[1]);
  assert.equal((await f.finishActivation()).activationChecked, 150);
  assert.equal(f.state.prepareCalls, 1);
});

for (const releasePhase of ['publishing', 'complete'] as const) {
  test(`an existing ${releasePhase} 350-egg cohort without activation state never reruns RPC or random selection`, async t => {
    const f = fixture(t, cohort(350));
    f.state.minted = 500;
    if (releasePhase === 'complete') await f.complete();
    else await f.activate();
    f.database.exec('DELETE FROM owner_hatching_activation_candidates; DELETE FROM owner_hatching_activation');
    const allocation = f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all();
    const prepared = structuredClone(f.state.prepared);
    const calls = f.state.rpcCalls, randomCalls = f.state.randomCalls;
    f.state.catalogRevision++;
    f.state.head++;
    f.state.tokenFailure = new Error('An existing cohort must never read tokens again.');
    f.reopen();
    const result = await f.run('activate');
    assert.equal(result.phase, releasePhase);
    assert.equal(result.activationChecked, 0);
    assert.equal(result.activationSelected, 350);
    assert.equal(f.state.rpcCalls, calls);
    assert.equal(f.state.randomCalls, randomCalls);
    assert.equal(f.state.prepareCalls, 1);
    assert.equal(f.state.wakeCalls, 1);
    assert.deepEqual(f.state.prepared, prepared);
    assert.deepEqual(f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all(), allocation);
    assert.equal(f.count('owner_hatching_activation'), 0);
    assert.equal(f.count('owner_hatching_activation_candidates'), 0);
  });

  test(`a delayed activation page cannot change an already ${releasePhase} allocation`, async t => {
    const f = fixture(t);
    await f.prepared();
    await f.run('activate');
    const gate = holdNextRpc(t);
    const delayed = f.run('activate');
    await gate.started;
    assert.equal((await f.run('activate')).phase, 'publishing');
    if (releasePhase === 'complete') await f.complete();
    const allocation = f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all();
    const activation = f.activation(), draws = f.draws();
    gate.release();
    assert.equal((await delayed).phase, releasePhase);
    assert.deepEqual(f.activation(), activation);
    assert.deepEqual(f.draws(), draws);
    assert.deepEqual(f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all(), allocation);
    assert.equal(f.state.prepareCalls, 1);
    assert.equal(f.state.wakeCalls, 1);
  });
}

for (const releasePhase of ['publishing', 'complete'] as const) {
  test(`a delayed final staging page preserves an already ${releasePhase} batch`, async t => {
    const f = fixture(t);
    await f.run('begin');
    while ((await f.run('scan')).phase === 'scanning') {}
    assert.equal((await f.run('stage')).staged, 8);
    const originalFetch = globalThis.fetch;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    t.after(() => release());
    let hold = true;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://cdn.lil.org/') && hold) {
        hold = false;
        entered();
        await gate;
      }
      return originalFetch(input, init);
    });
    const delayed = f.run('stage');
    await started;
    assert.equal((await f.run('stage')).staged, 9);
    assert.equal((await f.run('stage')).phase, 'prepared');
    assert.equal((await f.finishActivation()).phase, 'publishing');
    const allocation = f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all();
    const prepared = structuredClone(f.state.prepared);
    const completeBatch = async () => {
      f.state.published = begin.readyCount;
      while ((await f.run('verify')).verificationCursor !== null) {}
      f.state.now += 300_000;
      while ((await f.run('verify')).verificationCursor !== null) {}
      assert.equal((await f.run('complete')).complete, true);
    };
    if (releasePhase === 'complete') await completeBatch();
    release();
    assert.equal((await delayed).phase, releasePhase);
    f.reopen();
    assert.equal((await f.run('activate')).phase, releasePhase);
    if (releasePhase === 'publishing') await completeBatch();
    assert.equal((await f.run('status')).complete, true);
    assert.equal(f.state.prepareCalls, 1);
    assert.equal(f.state.wakeCalls, 1);
    assert.deepEqual(f.state.prepared, prepared);
    assert.deepEqual(f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all(), allocation);
    assert.equal(f.count('owner_hatching_candidates'), 0);
    assert.equal(f.staged.size, 9);
  });
}

test('too few eligible eggs and a changed catalog cannot activate a batch', async t => {
  const f = fixture(t);
  for (let id = 1; id <= 230; id++) f.state.nonEgg.add(String(id));
  await f.run('begin');
  while ((await f.run('scan')).phase === 'scanning') {}
  await assert.rejects(f.run('stage'), /too few eligible eggs/);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.staged.size, 0);
  f.state.catalogRevision++;
  await assert.rejects(f.run('stage'), /catalog changed/);
});

test('completion verifies every metadata page twice across the scheduler interval and cleans temporary rows', async t => {
  const f = fixture(t);
  await f.activate();
  f.state.catalogRevision++;
  const waiting = await f.run('verify');
  assert.equal(waiting.verificationCursor, 'pending');
  assert.equal(f.row().verification_passes, 0);
  f.state.published = 18;
  const observed = await f.run('verify');
  assert.equal(observed.verificationCursor, null);
  assert.equal(observed.phase, 'observing');
  assert.equal(observed.observationUntilMs, f.state.now + 300_000);
  await f.run('verify');
  assert.equal(f.row().verification_passes, 1);
  await assert.rejects(f.run('complete'), /two verification passes/);
  f.state.now += 300_000;
  f.reopen();
  assert.equal((await f.run('verify')).verificationCursor, 'pending');
  await f.run('verify');
  const completed = await f.run('complete');
  assert.equal(completed.complete, true);
  assert.equal(completed.staged, 9);
  assert.equal(completed.candidates, 240);
  assert.equal(completed.scanned, 240);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.staged.size, 9);
  assert.equal(f.count('owner_hatching_activation_candidates'), 0);
  assert.equal(f.count('owner_hatching_activation'), 1);
  assert.equal(f.activation().checked, 18);
  assert.equal(f.activation().selected, 18);
  assert.equal(f.count('owner_hatching_tokens'), 18);
  assert.deepEqual(await f.run('complete'), completed);
});

test('metadata errors, concurrent hatching revisions and inventory loss cannot advance verification', async t => {
  const f = fixture(t);
  await f.history('publishing');
  f.state.published = 18;
  for (const fault of ['badObject', 'badHeaders', 'oversized', 'conservation'] as const) {
    f.state[fault] = fault !== 'conservation';
    await assert.rejects(f.run('verify'), /verification did not match|missing or oversized|conservation failed/);
    assert.equal(f.row().verification_cursor, null);
    assert.equal(f.row().verification_passes, 0);
    f.state[fault] = fault === 'conservation';
  }
  f.state.revisionChanged = true;
  assert.equal((await f.run('verify')).verificationCursor, null);
  assert.equal(f.row().verification_passes, 0);
  assert.equal((await f.run('verify')).verificationCursor, 'pending');
});

test('historical verification waits for hatched traits and refuses failed enrichment', async t => {
  const f = fixture(t);
  await f.history('publishing');
  f.state.published = 18;
  f.database.exec("UPDATE owner_hatching_tokens SET status='hatched' WHERE token_id='1'; INSERT INTO owner_hatching_retired_eggs VALUES('1'); INSERT INTO owner_hatching_artwork_claims VALUES('1')");
  f.state.pendingEnrichment = 1;
  const pending = await f.run('verify');
  assert.equal(pending.published, pending.readyCount);
  assert.equal(pending.retrying, 0);
  assert.equal(pending.pendingEnrichment, 1);
  assert.equal(pending.failedEnrichment, 0);
  assert.equal(pending.phase, 'publishing');
  assert.equal(f.row().verification_passes, 0);
  assert.equal(f.state.objectReads.length, 0);
  assert.equal(f.state.wakeCalls, 1);
  f.state.failedEnrichment = 1;
  await assert.rejects(f.run('verify'), /1 failed trait enrichments/);
  assert.equal((await f.run('status')).failedEnrichment, 1);
  assert.equal(f.row().verification_passes, 0);
  f.state.pendingEnrichment = 0;
  f.state.failedEnrichment = 0;
  while ((await f.run('verify')).verificationCursor !== null) {}
  f.state.now += 300_000;
  while ((await f.run('verify')).verificationCursor !== null) {}
  assert.equal(f.row().verification_passes, 2);
  await assert.rejects(f.run('complete'), /Use mixed allocation/);
});

test('traits becoming pending during metadata reads cannot advance verification', async t => {
  const f = fixture(t);
  await f.history('publishing');
  f.state.published = 18;
  let release!: () => void;
  f.state.r2Gate = new Promise<void>(resolve => { release = resolve; });
  const verifying = f.run('verify');
  await new Promise(resolve => setImmediate(resolve));
  f.state.pendingEnrichment = 1;
  release();
  assert.equal((await verifying).pendingEnrichment, 1);
  assert.equal(f.row().verification_cursor, null);
  assert.equal(f.row().verification_passes, 0);
});

test('completed batches verify every page afresh without changing their setup or private allocation', async t => {
  const f = fixture(t);
  const completed = await f.history();
  const original = f.row();
  const allocation = f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all();
  f.state.objectReads.length = 0;
  f.state.registryRevision++;
  f.state.catalogRevision++;
  f.reopenHistory();
  for (let pass = 0; pass < 2; pass++) {
    const first = await f.run('verify');
    assert.equal(first.complete, true);
    assert.equal(first.phase, 'complete');
    assert.equal(first.verificationCursor, 'pending');
    assert.deepEqual(await f.run('verify'), completed);
    assert.deepEqual(f.state.objectReads.slice(pass * 18), Array.from({ length: 18 }, (_, index) => String(index + 1)));
  }
  await f.run('verify');
  let release!: () => void;
  f.state.r2Gate = new Promise<void>(resolve => { release = resolve; });
  const pages = [f.run('verify'), f.run('verify')];
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(await Promise.all(pages), [completed, completed]);
  assert.deepEqual({ ...f.row() }, { ...original, verification_passes: Number(original.verification_passes) + 3 });
  assert.deepEqual(f.database.prepare('SELECT * FROM owner_hatching_tokens ORDER BY token_id').all(), allocation);
  assert.equal(f.state.prepareCalls, 1);
  assert.equal(f.state.wakeCalls, 0);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.staged.size, 0);
});

test('completed verification rejects missing or corrupt metadata, inventory loss and publication errors', async t => {
  const f = fixture(t);
  await f.history();
  f.state.objectReads.length = 0;
  const original = f.row();
  for (const fault of ['missingObject', 'badObject', 'conservation', 'revisionChanged'] as const) {
    f.state[fault] = fault !== 'conservation';
    await assert.rejects(f.run('verify'), /missing or oversized|verification did not match|conservation failed|metadata changed/);
    assert.deepEqual(f.row(), original);
    f.state[fault] = fault === 'conservation';
  }
  assert.equal(f.state.objectReads.length, 64);
  f.state.published--;
  await assert.rejects(f.run('verify'), /publication verification failed/);
  assert.deepEqual(f.row(), original);
  assert.equal(f.state.prepareCalls, 1);
  assert.equal(f.state.wakeCalls, 0);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.staged.size, 0);
});

test('completed setup preserves its phase but rejects pending or failed enrichment until recovery', async t => {
  const f = fixture(t);
  const completed = await f.history();
  const original = f.row();
  const wakeCalls = f.state.wakeCalls;
  f.state.objectReads.length = 0;
  f.state.pendingEnrichment = 1;
  const pending = await f.run('status');
  assert.equal(pending.phase, 'complete');
  assert.equal(pending.complete, true);
  assert.equal(pending.pendingEnrichment, 1);
  await assert.rejects(f.run('verify'), /enrichment is incomplete/);
  f.state.failedEnrichment = 1;
  await assert.rejects(f.run('verify'), /1 failed trait enrichments/);
  assert.deepEqual(f.row(), original);
  assert.equal(f.state.objectReads.length, 0);
  assert.equal(f.state.wakeCalls, wakeCalls);
  f.state.pendingEnrichment = 0;
  f.state.failedEnrichment = 0;
  assert.equal((await f.run('verify')).verificationCursor, 'pending');
  assert.deepEqual(await f.run('verify'), completed);
});

test('concurrent final verification pages cannot count as separate observation passes', async t => {
  const f = fixture(t);
  await f.history('publishing');
  f.state.published = 18;
  await f.run('verify');
  let release!: () => void;
  f.state.r2Gate = new Promise<void>(resolve => { release = resolve; });
  const first = f.run('verify'), second = f.run('verify');
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.equal(f.row().verification_passes, 1);
  f.state.now += 300_000;
  await assert.rejects(f.run('complete'), /Use mixed allocation/);
});

test('private assignment count corruption prevents a successful verification pass', async t => {
  const f = fixture(t);
  await f.history('publishing');
  f.state.published = 18;
  f.database.exec("UPDATE owner_hatching_tokens SET grail_asset_id=NULL WHERE token_id='1'");
  await assert.rejects(f.run('verify'), /private allocation verification failed/);
  assert.equal(f.row().verification_cursor, null);
  f.database.exec("UPDATE owner_hatching_tokens SET grail_asset_id=422 WHERE token_id='1'");
  f.database.exec("UPDATE owner_hatching_tokens SET status='hatched' WHERE token_id='1'");
  await assert.rejects(f.run('verify'), /private allocation verification failed/);
  f.database.exec("INSERT INTO owner_hatching_retired_eggs VALUES('1'); INSERT INTO owner_hatching_artwork_claims VALUES('1')");
  assert.equal((await f.run('verify')).verificationCursor, 'pending');
});


function mixedReleaseFixture() {
  const targetCatalog = structuredClone(getRevealCatalog('111k-v9')!);
  targetCatalog.catalogVersion = '111k-v10';
  const batchId = begin.batchId;
  const definition: MixedAllocationDefinition = { version: 1, sourceSha256: digest('mixed source'), predecessor: descriptor,
    target: computeRevealCatalogDescriptor(targetCatalog), collectionBlocksSha256: digest('blocks'), ownerSupplementSha256: digest('supplement'),
    groups: [{ category: 'animated', collectionBlock: 'DROWEE', firstId: 422, lastId: 422, ownerCount: 1 },
      { category: 'painting', collectionBlock: 'collection', firstId: 100, lastId: 101, ownerCount: 1 }] };
  return { batchId, definition, targetCatalog };
}

async function mixedVerificationFixture(t: TestContext) {
  const readyCount = 60;
  const grailIds = Array.from({ length: readyCount }, (_, i) => i + 422);
  const f = fixture(t, { readyCount, grailIds, freshEggIds: [] });
  f.state.minted = readyCount;
  const release = mixedReleaseFixture();
  const { batchId, definition } = release;
  Object.assign(definition.groups[0], { lastId: grailIds.at(-1), ownerCount: readyCount });
  Object.assign(definition.groups[1], { ownerCount: 0 });
  Object.assign(f.store.catalogUpdate, {
    mixed: {
      begin: () => {}, pendingTraits: () => [], status: () => ({ metadataStaged: readyCount + 2 }),
      stageInventory: () => ({ generationSeeded: 111111 }), seal: () => {}, verify: () => {}, finalize: () => {},
      activate: (_batch: string, candidateTokenIds: string[]) => {
        f.store.catalogUpdate.ownerHatching.prepare({ batchId, candidateTokenIds, sourceSha256: definition.sourceSha256,
          readyCount, grails: grailIds.map(assetId => ({ category: 'animated', assetId })), freshEggIds: [] });
        f.state.catalogRevision++;
      },
    },
    prune: () => ({ remaining: 0 }),
  });
  let operations = f.open(release);
  const run = (action: OperationAction, catalogUpdateId: string | null = null) =>
    operations.run({ ...deployment, catalogUpdateId }, {
      action, deploymentId: deployment.deploymentId, batchId, expectedRevision: deployment.revision,
    });
  for (const action of ['begin', 'scan', 'stage', 'activate', 'activate'] as const) await run(action);
  assert.equal((await run('status')).phase, 'publishing');
  f.state.published = readyCount;
  const claim = (id: string, pending = false) => {
    f.database.prepare("UPDATE owner_hatching_tokens SET status='hatched',metadata_revision=metadata_revision+2 WHERE token_id=?").run(id);
    f.database.prepare('INSERT INTO owner_hatching_retired_eggs VALUES(?)').run(id);
    f.database.prepare('INSERT INTO owner_hatching_artwork_claims VALUES(?)').run(id);
    f.database.prepare('UPDATE owner_hatching_publication SET status=?,metadata_revision=metadata_revision+2 WHERE token_id=?')
      .run(pending ? 'pending' : 'published', id);
    if (pending) f.state.published--;
  };
  const publish = (id: string) => {
    f.database.prepare("UPDATE owner_hatching_publication SET status='published' WHERE token_id=?").run(id);
    f.state.published++;
  };
  return { ...f, run, claim, publish, batchId, confirm: () => operations.confirmMixedRelease(deployment),
    reopen: () => { operations = f.open(release); } };
}

test('mixed verification keeps unaffected pages through claims, publication delays and coordinator restart', async t => {
  const f = await mixedVerificationFixture(t);
  const reads = f.state.objectReads;
  await f.run('verify');
  assert.equal(reads.length, 16);
  const changed = reads.slice(0, 3);
  f.claim(changed[0], true);
  f.reopen();
  assert.equal((await f.run('verify')).retrying, 1);
  f.publish(changed[0]);
  for (const id of changed.slice(1)) {
    f.claim(id);
    await f.run('verify');
  }
  for (let i = 0; i < 3 && f.row().verification_passes === 0; i++) await f.run('verify');
  assert.equal(f.row().verification_passes, 1);
  assert.equal(new Set(reads).size, 60);
  assert.equal(reads.length, 63);
  for (const id of changed) assert.equal(reads.filter(token => token === id).length, 2);
  const deadline = f.row().observation_until_ms;
  reads.length = 0;
  f.state.now += 300_000;
  for (let i = 0; i < 5 && f.row().verification_passes === 1; i++) await f.run('verify');
  assert.equal(f.row().verification_passes, 2);
  assert.equal(new Set(reads).size, 60);
  reads.length = 0;
  const late = '49';
  f.claim(late);
  assert.equal((await f.run('complete')).complete, false);
  f.state.badObject = true;
  await assert.rejects(f.run('verify'), /verification did not match/);
  assert.deepEqual(reads, [late]);
  f.state.badObject = false;
  await f.run('verify');
  assert.deepEqual(reads, [late, late]);
  assert.equal(f.row().observation_until_ms, deadline);
  assert.equal(f.row().verification_passes, 2);
  assert.equal((await f.run('complete')).complete, true);
  assert.equal(f.count('owner_hatching_verification'), 60);
  f.confirm();
  assert.equal(f.count('owner_hatching_verification'), 0);
});

test('resuming a mixed verification pass rechecks an amended HTML hatch after publication', async t => {
  const f = await mixedVerificationFixture(t);
  f.claim('1');
  const pass = 3;
  const before = new MixedHatchVerification(f.sql);
  const first = before.page(f.batchId, pass);
  assert.equal(first[0].token_id, '1');
  before.record(f.batchId, pass, first);
  f.database.exec(`CREATE TABLE reveal_drifella_pages (token_id TEXT PRIMARY KEY,target_sha256 TEXT NOT NULL);
    UPDATE owner_hatching_publication SET status='pending' WHERE token_id='1'`);
  const target = digest('clean HTML page');
  f.database.prepare('INSERT INTO reveal_drifella_pages VALUES(?,?)').run('1', target);
  const resumed = new MixedHatchVerification(f.sql);
  for (let i = 0; i < 3; i++) {
    const page = resumed.page(f.batchId, pass);
    assert.ok(page.every(row => Number(row.token_id) > first.length));
    resumed.record(f.batchId, pass, page);
  }
  assert.deepEqual(resumed.page(f.batchId, pass), []);
  assert.equal(resumed.page(f.batchId, pass, false)[0]?.token_id, '1');
  f.database.exec("UPDATE owner_hatching_publication SET status='published' WHERE token_id='1'");
  const changed = resumed.page(f.batchId, pass);
  assert.deepEqual(changed.map(row => row.token_id), ['1']);
  assert.equal(changed[0].metadata_revision, first[0].metadata_revision);
  assert.equal(changed[0].annotation_sha256, target);
  resumed.record(f.batchId, pass, changed);
  assert.deepEqual(resumed.page(f.batchId, pass, false), []);
  f.database.exec('CREATE TABLE reveal_artist_annotations (token_id TEXT PRIMARY KEY,target_sha256 TEXT NOT NULL)');
  const credited = digest('clean HTML page with new artist credit');
  f.database.prepare('INSERT INTO reveal_artist_annotations VALUES(?,?)').run('1', credited);
  const updated = resumed.page(f.batchId, pass);
  assert.deepEqual(updated.map(row => row.annotation_sha256), [credited]);
  resumed.record(f.batchId, pass, updated);
  assert.deepEqual(resumed.page(f.batchId, pass, false), []);
});

test('verification rechecks only the hatch whose correction changed during the storage read', async t => {
  const f = await mixedVerificationFixture(t);
  f.claim('1');
  f.claim('2');
  const { reader } = f.store.catalogUpdate;
  const page = JSON.stringify({ name: '1', animation_url: 'https://cdn.lil.org/nft/111k/html/clean/1.html' });
  const credited = JSON.stringify({ name: '2', attributes: [{ trait_type: 'artist', value: 'New artist' }] });
  const targets = new Map([['1', digest(page)], ['2', digest(credited)]]);
  f.state.publishedMetadata.set('1', page);
  f.database.exec('CREATE TABLE reveal_drifella_pages(token_id TEXT PRIMARY KEY,target_sha256 TEXT NOT NULL)');
  f.database.prepare('INSERT INTO reveal_drifella_pages VALUES(?,?)').run('1', digest(page));
  const reads: string[][] = [];
  t.mock.method(reader, 'canonicalMetadata', (ids: string[]) => {
    reads.push(ids);
    return ids.map(tokenId => ({ tokenId, targetSha256: targets.get(tokenId)!, metadataRevision: 5 }));
  });
  const blocked = Promise.withResolvers<void>();
  f.state.r2Gate = blocked.promise;
  const pending = f.run('verify');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [['1']]);
  f.database.exec('CREATE TABLE reveal_artist_annotations(token_id TEXT PRIMARY KEY,target_sha256 TEXT NOT NULL)');
  f.database.prepare('INSERT INTO reveal_artist_annotations VALUES(?,?)').run('2', digest(credited));
  blocked.resolve();
  await pending;
  f.state.r2Gate = null;
  assert.deepEqual(reads[1].toSorted(), ['1', '2']);
  assert.equal(f.count('owner_hatching_verification'), 15);
  await assert.rejects(f.run('verify'), /Owner hatching metadata verification did not match/);
  assert.equal(f.count('owner_hatching_verification'), 15);
  f.state.publishedMetadata.set('2', credited);
  await f.run('verify');
  assert.equal(f.state.objectReads.filter(id => id === '1').length, 1);
  assert.equal(f.state.objectReads.filter(id => id === '2').length, 3);
  const verified = f.database.prepare('SELECT annotation_sha256 FROM owner_hatching_verification WHERE token_id=?');
  for (const [tokenId, hash] of targets) assert.equal(verified.get(tokenId)?.annotation_sha256, hash);
});

test('mixed completion retains verified rows across registry retries and rechecks only late claims', async t => {
  const f = await mixedVerificationFixture(t);
  for (const pass of [1, 2]) {
    for (let i = 0; i < 4; i++) await f.run('verify', f.batchId);
    assert.equal(f.row().verification_passes, pass);
    f.state.now += 300_000;
  }
  assert.equal((await f.run('complete', f.batchId)).complete, true);
  f.state.objectReads.length = 0;
  f.claim('1');
  f.reopen();
  await f.run('verify', f.batchId);
  assert.deepEqual(f.state.objectReads, ['1']);
  assert.equal(f.count('owner_hatching_verification'), 60);
  f.claim('2', true);
  f.confirm();
  f.reopen();
  assert.equal((await f.run('verify')).retrying, 1);
  assert.deepEqual(f.state.objectReads, ['1']);
  f.publish('2');
  f.state.badObject = true;
  await assert.rejects(f.run('verify'), /verification did not match/);
  f.state.badObject = false;
  await f.run('verify');
  assert.deepEqual(f.state.objectReads, ['1', '2', '2']);
  assert.equal(f.row().verification_passes, 2);
  assert.equal(f.count('owner_hatching_verification'), 0);
  f.state.objectReads.length = 0;
  for (let i = 0; i < 4; i++) await f.run('verify');
  assert.equal(new Set(f.state.objectReads).size, 60);
  assert.equal(f.row().verification_passes, 3);
  assert.equal(f.count('owner_hatching_verification'), 0);
});

test('a claim during a mixed verification read invalidates only the superseded record', async t => {
  const f = await mixedVerificationFixture(t);
  const blocked = Promise.withResolvers<void>();
  f.state.r2Gate = blocked.promise;
  const pending = f.run('verify');
  await new Promise(resolve => setImmediate(resolve));
  const reads = f.state.objectReads;
  assert.equal(reads.length, 16);
  const changed = reads[5];
  f.claim(changed);
  blocked.resolve();
  await pending;
  f.state.r2Gate = null;
  f.reopen();
  for (let i = 0; i < 5 && f.row().verification_passes === 0; i++) await f.run('verify');
  assert.equal(f.row().verification_passes, 1);
  assert.equal(new Set(reads).size, 60);
  assert.equal(reads.length, 61);
  assert.equal(reads.filter(token => token === changed).length, 2);
});

test('mixed verification rejects a published revision that no longer matches a verified egg', async t => {
  const f = await mixedVerificationFixture(t);
  await f.run('verify');
  const changed = f.state.objectReads[0];
  f.claim(changed);
  f.database.prepare('UPDATE owner_hatching_publication SET metadata_revision=1 WHERE token_id=?').run(changed);
  await assert.rejects(async () => {
    for (let page = 0; page < 4; page++) await f.run('verify');
  }, /publication revision/);
  assert.equal(f.row().verification_passes, 0);
});

test('mixed coordinator preserves its release identity across reorgs, legacy requests and bounded cleanup', async t => {
  const f = fixture(t, { readyCount: 2, grailIds: [422, 423], freshEggIds: [] });
  const release = mixedReleaseFixture();
  const { batchId, definition } = release;
  const identity = { deploymentId: deployment.deploymentId, batchId, expectedRevision: 9 };
  const rewards: MixedAllocationArtwork[] = [{ category: 'animated', assetId: 422 }, { category: 'painting', assetId: 100 }];
  const pending: MixedAllocationArtwork[] = [...rewards, { category: 'painting', assetId: 101 }];
  let stageCount = 0, began = 0, sealed = 0, verified = 0, cleanupPages = 0;
  Object.assign(f.store.catalogUpdate, {
    mixed: {
      begin: () => { began++; },
      pendingTraits: () => pending.slice(stageCount),
      stageTraits: (_batch: string, rows: Array<MixedAllocationArtwork & { attributesJson: string; sha256: string }>) => {
        assert.deepEqual(rows.map(({ category, assetId }) => ({ category, assetId })), pending);
        assert.ok(rows.every(row => row.sha256 === digest(row.attributesJson)));
        stageCount += rows.length;
      },
      stageInventory: () => ({ generationSeeded: 111111 }),
      seal: () => { sealed++; },
      activate: (_batch: string, candidates: string[]) => {
        f.store.catalogUpdate.ownerHatching.prepare({ batchId, candidateTokenIds: candidates, sourceSha256: definition.sourceSha256,
          readyCount: 2, grails: rewards, freshEggIds: [] });
        f.state.catalogRevision++;
      },
      status: () => ({ metadataStaged: stageCount }),
      verify: () => { verified++; },
      finalize: () => {},
      cancel: () => { throw new Error('An activated mixed allocation must resume forward.'); },
    },
    prune: () => ({ remaining: ++cleanupPages === 1 ? 1 : 0 }),
  });
  let operations = f.open(release);
  const run = (action: OperationAction) => operations.run(deployment, { ...identity, action });
  await assert.rejects(operations.run(deployment, begin), /frozen release/);
  const both = await Promise.all([run('begin'), operations.run(deployment, {
    action: 'begin', expectedRevision: identity.expectedRevision, batchId, deploymentId: identity.deploymentId,
  })]);
  assert.deepEqual(both[0], both[1]);
  assert.equal(began, 1);
  await assert.rejects(f.open().run(deployment, { ...identity, action: 'status' }), /original operation identity/);
  const changed = f.open({ ...release, definition: { ...definition, sourceSha256: digest('different') } });
  await assert.rejects(changed.run(deployment, { ...identity, action: 'stage' }), /original operation identity/);
  await assert.rejects(changed.run(deployment, { ...identity, action: 'begin' }), /inputs changed/);
  f.state.reorg = true;
  await assert.rejects(run('scan'), /Ethereum changed/);
  assert.equal((await run('status')).scanned, 0);
  f.state.reorg = false;
  await run('refresh-scan');
  while ((await run('scan')).phase === 'scanning') {}
  f.state.traitsFail = true;
  await assert.rejects(run('stage'));
  assert.equal(stageCount, 0);
  f.state.traitsFail = false;
  await run('stage');
  operations = f.open(release);
  assert.equal((await run('stage')).phase, 'prepared');
  assert.equal(sealed, 1);
  await run('activate');
  f.state.reorg = true;
  await assert.rejects(run('activate'), /Ethereum changed/);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(f.draws().length, 2);
  const originalDraws = f.draws().map(row => row.token_id);
  f.state.reorg = false;
  await run('refresh-activation');
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  f.state.nextRegistryGate = gate.promise;
  const delayed = run('activate');
  const committed = await run('activate');
  assert.equal(committed.phase, 'publishing');
  gate.resolve();
  assert.deepEqual(await delayed, committed);
  assert.deepEqual(f.state.prepared!.candidateTokenIds, originalDraws);
  assert.deepEqual(f.state.prepared!.grails, rewards);
  await run('activate');
  assert.equal(f.state.prepareCalls, 1);
  f.state.published = 2;
  for (const failure of ['stale', 'headers', 'offline'] as const) {
    f.state.publicFailure = failure;
    await assert.rejects(run('verify'), {
      message: failure === 'stale' ? 'Public owner hatching metadata verification did not match.' : 'Public owner hatching metadata could not be verified.',
    });
    assert.equal(f.row().verification_passes, 0);
    assert.equal(f.row().verification_cursor, null);
  }
  assert.equal(f.state.publicReads, 3);
  f.state.publicFailure = 'superseded';
  assert.equal((await run('verify')).verificationCursor, 'pending');
  assert.equal(verified, 0);
  assert.equal(f.count('owner_hatching_verification'), 1);
  f.state.publicFailure = null;
  await run('verify');
  await assert.rejects(run('complete'), /two verification passes/);
  f.state.now += 300_000;
  await run('verify');
  assert.equal(verified, 2);
  assert.equal((await run('complete')).complete, false);
  assert.equal((await run('complete')).complete, true);
  operations.confirmMixedRelease(deployment);
  assert.equal(f.count('owner_hatching_activation_candidates'), 0);
  f.database.prepare(`UPDATE owner_hatching_preparations SET verification_cursor=(
    SELECT token_id FROM owner_hatching_tokens ORDER BY CAST(token_id AS INTEGER) LIMIT 1) WHERE batch_id=?`).run(batchId);
  const blockedRead = Promise.withResolvers<void>();
  f.state.r2Gate = blockedRead.promise;
  f.state.objectReads.length = 0;
  const historical = run('verify');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.objectReads.length, 2);
  f.state.revisionChanged = true;
  f.database.prepare("UPDATE owner_hatching_publication SET status='pending' WHERE token_id=?").run(f.state.objectReads[0]);
  f.state.published = 1;
  blockedRead.resolve();
  assert.equal((await historical).retrying, 1);
  assert.equal(f.row().verification_cursor, '0');
  assert.equal(f.row().verification_passes, 2);
  assert.equal(f.count('owner_hatching_verification'), 1);
  f.database.exec("UPDATE owner_hatching_publication SET status='published'");
  f.state.published = 2;
  f.state.r2Gate = null;
  await run('verify');
  assert.equal(f.state.objectReads.length, 3);
  assert.equal(f.state.objectReads[2], f.state.objectReads[0]);
  assert.equal(f.row().verification_passes, 3);
  assert.equal(f.count('owner_hatching_verification'), 0);
  f.state.badObject = true;
  await assert.rejects(run('verify'), /verification did not match/);
  assert.equal(f.row().verification_passes, 3);
  f.state.badObject = false;
  f.database.exec('ALTER TABLE owner_hatching_preparations DROP COLUMN verification_hatched');
  f.database.prepare(`UPDATE owner_hatching_preparations SET verification_cursor=(
    SELECT token_id FROM owner_hatching_tokens ORDER BY CAST(token_id AS INTEGER) LIMIT 1) WHERE batch_id=?`).run(batchId);
  operations = f.open(release);
  f.state.objectReads.length = 0;
  assert.equal((await run('verify')).complete, true);
  assert.equal(f.state.objectReads.length, 2);
  assert.equal(f.row().verification_passes, 4);
});

test('underfilled scans and exhausted activations replenish eligible eggs with the original mixed draw', async t => {
  const f = fixture(t);
  const release = mixedReleaseFixture();
  const identity = { deploymentId: deployment.deploymentId, expectedRevision: 9, batchId: release.batchId };
  let draws = 0;
  let allocated: string[] = [];
  Object.assign(f.store.catalogUpdate, { mixed: {
    begin: () => { draws++; }, status: () => ({ metadataStaged: 0 }), pendingTraits: () => [],
    stageInventory: () => ({ generationSeeded: 111_111 }), seal: () => {},
    activate: (_batch: string, ids: string[]) => { allocated = ids; },
  } });
  let operations = f.open(release);
  const run = (action: OperationAction) => operations.run(deployment, { ...identity, action });
  f.state.minted = 20;
  for (let id = 1; id < 60; id++) if (id % 20) f.state.nonEgg.add(String(id));
  await run('begin');
  const short = await run('scan');
  assert.equal(short.phase, 'staging');
  assert.equal(short.candidates, 1);
  assert.equal(short.scanned, short.total);
  await assert.rejects(run('stage'), /too few eligible/);
  operations = f.open(release);
  f.state.head++;
  f.state.minted = 40;
  const refreshed = await run('refresh-scan');
  assert.equal(refreshed.phase, 'scanning');
  assert.equal(refreshed.scanned, 0);
  assert.equal(refreshed.candidates, 0);
  assert.equal((await run('scan')).candidates, 2);
  await assert.rejects(run('refresh-scan'), /unfinished scan/);
  assert.equal((await run('stage')).phase, 'prepared');
  await run('activate');
  await assert.rejects(run('refresh-scan'), /unfinished scan/);
  f.state.missing.add('40');
  assert.equal((await run('activate')).activationSelected, 1);
  await assert.rejects(run('activate'), /refresh-scan --write/);
  const order = f.draws().map(row => row.token_id);
  f.state.head++;
  f.state.minted = 60;

  const gate = holdNextRpc(t);
  const delayed = run('refresh-scan');
  await gate.started;
  await run('refresh-activation');
  gate.release();
  await assert.rejects(delayed, /Scan changed/);
  await assert.rejects(run('refresh-scan'), /unfinished scan/);
  assert.equal((await run('activate')).activationSelected, 1);

  operations = f.open(release);
  assert.equal((await run('refresh-scan')).phase, 'scanning');
  assert.equal((await run('scan')).candidates, 2);
  await run('stage');
  await run('activate');
  assert.deepEqual(f.draws().map(row => row.token_id), order);
  f.state.missing.clear();
  assert.equal((await run('activate')).activationSelected, 1);
  assert.equal((await run('activate')).phase, 'publishing');
  assert.deepEqual(allocated, ['20', '60']);
  await assert.rejects(run('refresh-scan'), /unfinished scan/);
  assert.equal(draws, 1);
  assert.equal(f.state.prepareCalls, 0);
});

test('cancelling a mixed preparation invalidates in-flight scanning and preserves the original release evidence', async t => {
  const f = fixture(t);
  const release = mixedReleaseFixture();
  const identity = { deploymentId: deployment.deploymentId, expectedRevision: 9, batchId: release.batchId };
  let cancellations = 0;
  Object.assign(f.store.catalogUpdate, {
    mixed: { begin: () => {}, status: () => ({ metadataStaged: 0 }), cancel: () => { cancellations++; } },
    prune: () => ({ remaining: 0 }),
  });
  const operations = f.open(release);
  await operations.run(deployment, { ...identity, action: 'begin' });
  await operations.run(deployment, { ...identity, action: 'scan' });
  assert.equal(f.count('owner_hatching_candidates'), 100);
  const gate = holdNextRpc(t);
  const pending = operations.run(deployment, { ...identity, action: 'scan' });
  await gate.started;
  await assert.rejects(operations.cancelMixed(deployment, { ...identity, expectedRevision: 8 }), /original operation identity/);
  assert.deepEqual(await operations.cancelMixed(deployment, identity), { cancelled: true, remaining: 0 });
  gate.release();
  assert.equal((await pending).phase, 'cancelled');
  const reopened = f.open(release);
  for (const action of ['begin', 'refresh-scan', 'scan', 'stage', 'activate'] as const) {
    await assert.rejects(reopened.run(deployment, { ...identity, action }), /cancelled/);
  }
  assert.deepEqual(await reopened.cancelMixed(deployment, identity), { cancelled: true, remaining: 0 });
  assert.equal(cancellations, 1);
  assert.equal(f.count('owner_hatching_candidates'), 0);
  assert.equal(f.count('owner_hatching_tokens'), 0);
  assert.equal(JSON.parse(String(f.row().request_json)).sourceSha256, release.definition.sourceSha256);
});

test('mixed activation rechecks its entire cohort at a fresh cutoff and refills burned eggs after restart', async t => {
  const f = fixture(t);
  const release = mixedReleaseFixture();
  Object.assign(release.definition.groups[1], { lastId: 280, ownerCount: 179 });
  const identity = { deploymentId: deployment.deploymentId, expectedRevision: 9, batchId: release.batchId };
  let allocated: string[] = [];
  Object.assign(f.store.catalogUpdate, { mixed: {
    begin: () => {}, status: () => ({ metadataStaged: 0 }), pendingTraits: () => [],
    stageInventory: () => ({ generationSeeded: 111_111 }), seal: () => {},
    activate: (_batch: string, ids: string[]) => { allocated = ids; },
  } });
  let operations = f.open(release);
  const run = (action: OperationAction) => operations.run(deployment, { ...identity, action });
  await run('begin');
  while ((await run('scan')).phase === 'scanning') {}
  await run('stage');
  await run('activate');
  assert.equal((await run('activate')).activationChecked, 100);
  const burned = String(f.draws()[0].token_id);
  f.state.head = 499;
  await assert.rejects(run('activate'), /Ethereum changed/);
  f.state.head = 501;
  f.state.missing.add(burned);
  const refill = await run('activate');
  assert.deepEqual([refill.phase, refill.activationChecked, refill.activationSelected], ['activating', 180, 179]);
  assert.equal(f.activation().block_number, 501);
  assert.equal(f.draws()[0].live, 0);
  assert.equal(allocated.length, 0);

  operations = f.open(release);
  f.state.head = 502;
  f.state.canonicalHashes.set(501, blockHash(1501));
  f.state.missing.delete(burned);
  await assert.rejects(run('activate'), /Ethereum changed/);
  const draws = f.draws().map(row => String(row.token_id));
  await run('refresh-activation');
  assert.deepEqual(f.draws().map(row => row.token_id), draws);
  assert.equal((await run('activate')).activationSelected, 100);
  f.state.head = 503;
  f.state.missing.add(draws[1]);
  f.state.tokenCalls.length = 0;
  assert.equal((await run('activate')).phase, 'publishing');
  assert.deepEqual(allocated, draws.filter(id => id !== draws[1]));
  assert.equal(allocated[0], burned);
  assert.deepEqual(f.state.tokenCalls.flatMap(call => call.ids), draws);
  assert.ok(f.state.tokenCalls.every(call => JSON.stringify(call.block) === JSON.stringify({ blockHash: blockHash(503), requireCanonical: true })));
  assert.deepEqual([f.activation().block_number, f.activation().block_hash], [503, blockHash(503)]);
});

test('future-only mixed operation reaches completion without querying minted tokens or allocating a holder reward', async t => {
  const f = fixture(t);
  const prior = mixedReleaseFixture();
  const release = { ...prior, definition: { ...prior.definition, version: 2 as const, batchId: prior.batchId,
    deploymentId: deployment.deploymentId, contractAddress: deployment.contractAddress, chainId: deployment.chainId,
    metadataBaseUri: deployment.metadataBaseUri, deploymentBlock: deployment.deploymentBlock, originCatalogVersion: deployment.catalogVersion, ordinaryCount: 0,
    groups: prior.definition.groups.map(group => ({ ...group, ownerCount: 0 })) } };
  const identity = { deploymentId: deployment.deploymentId, batchId: release.batchId, expectedRevision: 9 };
  let activations = 0;
  Object.assign(f.store.catalogUpdate, {
    mixed: {
      begin: () => {}, pendingTraits: () => [], status: () => ({ metadataStaged: 3 }),
      stageInventory: () => ({ generationSeeded: 111111 }), seal: () => {}, verify: () => {}, finalize: () => {},
      activate: (_batchId: string, candidates: string[]) => {
        assert.deepEqual(candidates, []);
        activations++;
        f.state.catalogRevision++;
      },
    },
    prune: () => ({ remaining: 0 }),
  });
  const operations = f.open(release);
  const run = (action: OperationAction) => operations.run(deployment, { ...identity, action });
  assert.equal((await run('begin')).phase, 'staging');
  assert.equal((await run('begin')).total, 0);
  assert.equal((await run('stage')).phase, 'prepared');
  assert.equal((await run('activate')).phase, 'publishing');
  assert.equal((await run('activate')).phase, 'publishing');
  assert.equal((await run('verify')).phase, 'observing');
  f.state.now += 300000;
  await run('verify');
  assert.equal((await run('complete')).complete, true);
  assert.equal(f.state.rpcCalls, 0);
  assert.equal(f.state.prepareCalls, 0);
  assert.equal(activations, 1);
});
