import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { encodeRevealCatalog } from '../../../../scripts/ethereum-metadata/revealCatalogHistory.ts';
import { sha256Text } from '../../../../shared/sha256.ts';
import type { StageMixedReleaseRequest } from '../../../../shared/ethereum/mixedAllocationMaintenance.ts';
import { mainnet111kArtists } from '../../../../shared/ethereum/mainnet111kArtists.ts';
import { parseArtistMetadataRequest, type ArtistMetadataScope } from '../../../../shared/ethereum/artistMetadataMaintenance.ts';
import { ownerHatchingCatalogSha256 } from '../../../../shared/ethereum/ownerHatchingCatalog.ts';
import { computeRevealCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { revealCatalogPackageHash, type RevealCatalogPackage } from '../../../../shared/ethereum/revealCatalogPackage.ts';
import { getRevealCatalog } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { lookupRevealCollectionBlock, type RevealCollectionBlocks } from '../../../../shared/ethereum/revealCollectionBlocks.ts';
import { parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { mixedAllocationHash, mixedReleaseBlockData, mixedReleaseBlockHash } from '../../../../shared/ethereum/revealMixedAllocation.ts';
import { acknowledgeRevealArtistAnnotation, initializeRevealArtistAnnotations, stageRevealArtistAnnotation } from '../src/ethereumRevealArtistAnnotations.ts';
import { parseDrifellaTargets, stageDrifellaPages, verifyDrifellaRepairs } from '../src/ethereumDrifellaPages.ts';
import { EthereumMixedAllocationOperation, requireMixedDeployment } from '../src/ethereumMixedAllocationOperation.ts';
import { EthereumArtistMetadataOperation } from '../src/ethereumArtistMetadata.ts';
import { fetchRevealAttributePayload } from '../src/ethereumRevealAttributes.ts';
import { EthereumRevealCatalogReader } from '../src/ethereumRevealCatalogReader.ts';
import { bundledCollectionBlocks, bundledRevealOrigin } from '../src/ethereumRevealCollectionBlocks.ts';
import { EthereumRevealStore, type RevealSql } from '../src/ethereumRevealStore.ts';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';
import { d1Database } from './commerceD1Harness.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { seedHistoricalReservation } from './historicalAllocationBase.ts';

const { EthereumRevealMaintenance } = await loadCloudflareWorkersModule(() => import('../src/ethereumRevealMaintenance.ts'));
const { EthereumRevealObject } = await loadCloudflareWorkersModule(() => import('../src/ethereumRevealObject.ts'));
const templateJson = JSON.stringify({ name: '{{tokenId}}', description: '', image: 'placeholder', attributes: [] });
const scope = { deploymentId: 'test-package', chainId: 11155111, contractAddress: '0x' + '12'.repeat(20),
  metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/test-package/', deploymentBlock: 80 };
const deployment: EthereumRevealDeployment = { ...scope, dropId: '111k_devnet', templateJson, templateSha256: sha256Text(templateJson),
  catalogVersion: '111k-v5', state: 'active', revision: 3, createdAtMs: 1, updatedAtMs: 3, activatedAtMs: 3,
  provisionedAtMs: 2, lastError: null };

function candidate(version = '111k-v987654321', source = 'fixture source'): RevealCatalogPackage {
  const catalog = structuredClone(getRevealCatalog(deployment.catalogVersion)!);
  const predecessor = computeRevealCatalogDescriptor(catalog);
  catalog.catalogVersion = version;
  catalog.source.sha256 = sha256Text(source);
  const videos = catalog.categories.videos;
  videos.count++;
  videos.aspectRatioIndexById = [...videos.aspectRatioIndexById!, 0];
  catalog.categories.eggs.count--;
  const target = computeRevealCatalogDescriptor(catalog);
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, predecessor);
  const collectionBlock = 'New videos';
  ranges.video.push([videos.count, collectionBlock]);
  const collectionBlocks: RevealCollectionBlocks = { version: 1, source: catalog.source, ranges,
    catalogs: [{ ...target, counts: { ...binding.counts, video: videos.count } }] };
  const definition: RevealCatalogPackage['definition'] = {
    version: 2, ...scope, batchId: 'sepolia-new-video', originCatalogVersion: deployment.catalogVersion,
    sourceSha256: catalog.source.sha256, predecessor, target, ordinaryCount: 0, ownerSupplementSha256: ownerHatchingCatalogSha256,
    collectionBlocksSha256: mixedReleaseBlockHash(collectionBlocks, target),
    groups: [{ category: 'video', collectionBlock, firstId: videos.count, lastId: videos.count, ownerCount: 1 }],
  };
  return { version: 1, definition, catalog: encodeRevealCatalog(catalog, target), collectionBlocks, artists: { source: {}, overrides: {} } };
}

function request(pkg = candidate()): StageMixedReleaseRequest {
  return { deploymentId: pkg.definition.deploymentId, batchId: pkg.definition.batchId, expectedRevision: deployment.revision,
    definitionSha256: mixedAllocationHash(pkg.definition), packageSha256: revealCatalogPackageHash(pkg), pkg };
}

function seedStoredPackage(ledger: DatabaseSync, input: StageMixedReleaseRequest, sourceRevision = 0) {
  const { target } = input.pkg.definition;
  ledger.prepare(`INSERT INTO reveal_catalog_packages(batch_id,expected_revision,source_revision,
    package_sha256,definition_sha256,catalog_version,manifest_sha256,package_json)
    VALUES(?,?,?,?,?,?,?,?)`).run(input.batchId, input.expectedRevision, sourceRevision, input.packageSha256, input.definitionSha256,
    target.catalogVersion, target.manifestSha256, JSON.stringify(input.pkg));
}

function fixture(t: TestContext, initial = deployment, random?: (maximum: number) => number, sharedOps?: DatabaseSync) {
  const deployment = initial;
  const ops = sharedOps ?? createOpsTestDatabase();
  const ledger = new DatabaseSync(':memory:');
  t.after(() => { if (!sharedOps) ops.close(); ledger.close(); });
  ops.prepare(`INSERT INTO ethereum_reveal_deployments(deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,
    deployment_block,catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms,
    origin_manifest_sha256,origin_collection_blocks_sha256)
    VALUES(?,?,?,?,?,?,?,?,?,'active',3,1,3,2,3,?,?)`).run(deployment.deploymentId, deployment.dropId, deployment.chainId,
    deployment.contractAddress, deployment.metadataBaseUri, deployment.deploymentBlock, deployment.catalogVersion, templateJson, deployment.templateSha256,
    deployment.originManifestSha256 ?? null, deployment.originCollectionBlocksSha256 ?? null);
  const sql: RevealSql = { exec(query, ...bindings) {
    const rows = ledger.prepare(query).all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
    return { toArray: () => rows as never[] };
  } };
  const transactionSync = <T>(run: () => T) => {
    ledger.exec('BEGIN');
    try { const result = run(); ledger.exec('COMMIT'); return result; }
    catch (error) { ledger.exec('ROLLBACK'); throw error; }
  };
  const store = new EthereumRevealStore(sql, transactionSync, random);
  if (initial.state === 'provisioning') {
    ops.prepare(`UPDATE ethereum_reveal_deployments SET state='provisioning',revision=1,activated_at_ms=NULL,provisioned_at_ms=NULL
      WHERE deployment_id=?`).run(initial.deploymentId);
  } else {
    store.configure(deployment);
    while (!store.initializeChunk()) {}
  }
  const name = `${deployment.chainId}:${deployment.contractAddress}`;
  const pending: Promise<unknown>[] = [];
  const context = { id: { equals: (other: DurableObjectId) => other.toString() === name },
    waitUntil: (work: Promise<unknown>) => pending.push(work),
    storage: { sql, transactionSync, get: async () => undefined, getAlarm: async () => null, setAlarm: async () => {} },
  } as unknown as DurableObjectState;
  let object: InstanceType<typeof EthereumRevealObject>;
  const env = { OPS_DB: d1Database(ops), ETHEREUM_REVEAL: {
    idFromName: (key: string) => ({ toString: () => key }),
    getByName(key: string) { assert.equal(key, name); return object; },
  } } as unknown as Env;
  const restart = () => object = new EthereumRevealObject(context, env);
  restart();
  const service = new EthereumRevealMaintenance({} as ExecutionContext, env);
  const packageCount = () => ledger.prepare('SELECT COUNT(*) AS n FROM reveal_catalog_packages').get()!.n;
  return { service, ledger, sql, ops, restart, store, pending, packageCount, context, env, reader: () => new EthereumRevealCatalogReader(sql) };
}

test('mixed rehearsal reads a bundled predecessor without writing or returning any ledger records', async t => {
  const { service, ops, ledger, restart } = fixture(t);
  const input = { deploymentId: deployment.deploymentId, expectedRevision: deployment.revision };
  const origin = bundledRevealOrigin(deployment.catalogVersion)!;
  ops.exec('PRAGMA query_only=ON');
  ledger.exec('PRAGMA query_only=ON');
  assert.deepEqual(await service.mixedReleasePredecessor(input), {
    ...input, chainId: deployment.chainId, contractAddress: deployment.contractAddress, ...origin, catalogRevision: 0,
    artistsSha256: mainnet111kArtists.sha256, artistsJson: JSON.stringify(mainnet111kArtists.mapping),
  });
  await assert.rejects(service.mixedReleasePredecessor({ ...input, action: 'begin' }), /Invalid reveal maintenance request/);
  await assert.rejects(service.mixedReleasePredecessor({ ...input, expectedRevision: 2 }), /expected revision/);
  await assert.rejects(restart().mixedReleasePredecessor({ ...input, expectedRevision: 4 }), /expected revision/);
  ledger.exec('PRAGMA query_only=OFF');
  ledger.exec('UPDATE settings SET ready=0');
  await assert.rejects(service.mixedReleasePredecessor(input), /not ready/);
  ledger.exec("UPDATE settings SET ready=1, deployment_json=json_set(deployment_json,'$.deploymentId','other')");
  await assert.rejects(service.mixedReleasePredecessor(input), /inventory identity/);
  ops.exec('PRAGMA query_only=OFF');
  ops.exec("UPDATE ethereum_reveal_deployments SET state='paused', revision=4");
  await assert.rejects(service.mixedReleasePredecessor({ ...input, expectedRevision: 4 }), /inactive/);
});

test('a historical rebuild journal reserves its ID even without a saved catalog generation', async t => {
  const mainnet = { ...deployment, chainId: 1, deploymentId: 'mainnet-v1', dropId: '111k', metadataBaseUri: 'https://cdn.mons.shop/111k/' };
  const { context, ops, service, packageCount } = fixture(t, mainnet);
  const pkg = candidate();
  const batchId = 'empty-' + 'a'.repeat(32);
  Object.assign(pkg.definition, { batchId, deploymentId: mainnet.deploymentId, chainId: 1, metadataBaseUri: mainnet.metadataBaseUri });
  pkg.artists = structuredClone(mainnet111kArtists.mapping);
  pkg.artists.source['New videos'] = ['Video artist'];
  Object.assign(context.storage, { get: async (key: string) => key === `empty-pool-rebuild:${batchId}` ? { operationId: batchId } : undefined });
  await assert.rejects(service.stageMixedRelease(request(pkg)), /belongs to an empty-pool rebuild/);
  assert.equal(packageCount(), 0);
  assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_catalog_versions').get()!.n, 0);
});

test('a registration in progress during rollout binds its origin before the first inventory chunk', async t => {
  const { ops, ledger, restart } = fixture(t, { ...deployment, state: 'provisioning' });
  const origin = bundledRevealOrigin(deployment.catalogVersion)!;
  const registered = parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  assert.equal(registered.originManifestSha256, undefined);
  const object = restart();
  ops.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON ethereum_reveal_catalog_versions
    BEGIN SELECT RAISE(ABORT, 'version unavailable'); END`);
  await assert.rejects(object.initialize(registered), /version unavailable/);
  assert.equal(ledger.prepare('SELECT COUNT(*) AS n FROM settings').get()!.n, 0);
  assert.equal(ops.prepare('SELECT origin_manifest_sha256 FROM ethereum_reveal_deployments').get()!.origin_manifest_sha256, null);
  ops.exec('DROP TRIGGER unavailable');
  const result = await object.initialize(registered);
  assert.ok(!result.ready && result.seeded > 0);
  const binding = ops.prepare('SELECT * FROM ethereum_reveal_catalog_versions WHERE catalog_version=?').get(origin.catalogVersion);
  assert.equal(binding?.manifest_sha256, origin.manifestSha256);
  assert.equal(binding?.collection_blocks_sha256, origin.collectionBlocksSha256);
  const pinned = parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  assert.equal(pinned.originManifestSha256, origin.manifestSha256);
  assert.equal(pinned.originCollectionBlocksSha256, origin.collectionBlocksSha256);
  assert.equal(pinned.revision, registered.revision);
  assert.throws(() => ops.exec("UPDATE ethereum_reveal_deployments SET origin_manifest_sha256='other'"), /immutable/);
  assert.ok((await restart().initialize(registered)).seeded > result.seeded);
});

test('the private service stages once across concurrent requests and reloads the exact package without activating it', async t => {
  const { service, restart, packageCount, reader, ledger, ops } = fixture(t);
  const input = request();
  const { pkg, ...receipt } = input;
  const target = pkg.definition.target;
  assert.equal(getRevealCatalog(target.catalogVersion), undefined);
  assert.deepEqual(await Promise.all([service.stageMixedRelease(input), service.stageMixedRelease(structuredClone(input))]), [receipt, receipt]);
  const fresh = restart();
  assert.deepEqual(await service.stageMixedRelease(input), receipt);
  const store = reader();
  const saved = store.packages.get(input.batchId)!;
  assert.deepEqual(saved.pkg, pkg);
  assert.ok(Object.isFrozen(saved.targetCatalog.categories.videos));
  assert.ok(Object.isFrozen(saved.pkg.definition.groups));
  assert.ok(Object.isFrozen(saved.blocks.ranges.video));
  assert.equal(saved.packageSha256, input.packageSha256);
  assert.deepEqual(computeRevealCatalogDescriptor(saved.targetCatalog), target);
  const blocks = store.packages.blocks({ ...target, generation: input.batchId });
  assert.equal(lookupRevealCollectionBlock(blocks, 'video', saved.targetCatalog.categories.videos.count), 'New videos');
  assert.equal(store.packages.blocks({ ...pkg.definition.predecessor, generation: input.batchId }), null);
  const status = await service.mixedAllocation({ ...receipt, action: 'status' });
  assert.equal(status.phase, 'unstarted');
  assert.equal(status.targetVersion, target.catalogVersion);
  assert.equal(status.targetSha256, target.manifestSha256);
  assert.equal(status.readyCount, 1);
  const probe = { ...receipt, action: 'status', readyListSha256: sha256Text('[]') };
  await assert.rejects(service.mixedAllocation(probe), /completed active release/);
  for (const update of [{ readyListSha256: 'bad' }, { action: 'begin' }, { packageSha256: undefined }]) {
    await assert.rejects(service.mixedAllocation({ ...probe, ...update }), /Invalid mixed allocation/);
  }
  assert.equal(packageCount(), 1);
  assert.equal(store.effectiveCatalog()?.catalogVersion, deployment.catalogVersion);
  assert.equal(store.settings()?.candidate_catalog_generation, null);
  assert.equal(ops.prepare('SELECT revision FROM ethereum_reveal_deployments').get()!.revision, deployment.revision);
  await assert.rejects(fresh.catalogPayload(deployment, target.catalogVersion, target.manifestSha256), /unavailable/);
  assert.throws(() => ledger.exec("UPDATE reveal_catalog_packages SET package_json='{}'"), /immutable/);
  assert.throws(() => ledger.exec('DELETE FROM reveal_catalog_packages'), /immutable/);
});

test('independent deployments race to register one manifest and block history per version', async t => {
  const first = fixture(t);
  const { ops } = first;
  const mainnet = { deploymentId: 'mainnet-v1', chainId: 1, contractAddress: '0x' + '34'.repeat(20),
    metadataBaseUri: 'https://cdn.mons.shop/111k/' };
  const second = fixture(t, { ...deployment, ...mainnet, dropId: '111k' }, undefined, ops);
  const version = '111k-v987654321';
  const make = (source: string, production: boolean) => {
    const pkg = candidate(version, source);
    if (production) {
      Object.assign(pkg.definition, mainnet, { batchId: 'mainnet-new-video' });
      pkg.definition.groups[0].ownerCount = 0;
      pkg.artists = structuredClone(mainnet111kArtists.mapping);
      pkg.artists.source['New videos'] = ['Video artist'];
    }
    return pkg;
  };
  const inputs = [request(make('first', false)), request(make('second', true))];
  const fixtures = [first, second];
  const results = await Promise.allSettled(fixtures.map((f, i) => f.service.stageMixedRelease(inputs[i])));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  const loser = 1 - winner;
  const rejected = results[loser];
  assert.ok(rejected.status === 'rejected');
  assert.match(rejected.reason.message, /different manifest or collection blocks/);
  assert.equal(fixtures[winner].packageCount(), 1);
  assert.equal(fixtures[loser].packageCount(), 0);
  assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_deployments WHERE revision=3 AND catalog_update_id IS NULL').get()!.n, 2);
  const other = fixtures[loser];
  const compatible = make(winner === 0 ? 'first' : 'second', loser === 1);
  const conflicting = structuredClone(compatible);
  const ranges = conflicting.collectionBlocks.ranges;
  ranges.video = [...ranges.video.slice(0, -1), [ranges.video.at(-1)![0], 'PreFellas']];
  conflicting.definition.groups[0].collectionBlock = 'PreFellas';
  conflicting.definition.collectionBlocksSha256 = mixedReleaseBlockHash(conflicting.collectionBlocks, conflicting.definition.target);
  await assert.rejects(other.service.stageMixedRelease(request(conflicting)), /different manifest or collection blocks/);
  assert.equal(other.packageCount(), 0);
  const receipt = await other.service.stageMixedRelease(request(compatible));
  assert.notEqual(receipt.packageSha256, inputs[winner].packageSha256);
  assert.equal(other.packageCount(), 1);
  assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_catalog_versions').get()!.n, 1);
  assert.throws(() => ops.exec('DELETE FROM ethereum_reveal_catalog_versions'), /permanent/);
  assert.throws(() => ops.exec("UPDATE ethereum_reveal_catalog_versions SET catalog_version='111k-v50'"), /immutable/);
  assert.throws(() => ops.prepare('INSERT OR REPLACE INTO ethereum_reveal_catalog_versions VALUES(?,?,?)')
    .run(version, inputs[loser].pkg.definition.target.manifestSha256, compatible.definition.collectionBlocksSha256), /different manifest/);
});

test('a version reservation survives an interrupted local stage and rejects conflicting retries', async t => {
  const { service, ops, ledger, restart, packageCount } = fixture(t);
  const input = request();
  ledger.exec(`CREATE TRIGGER fail_stage BEFORE INSERT ON reveal_catalog_packages BEGIN SELECT RAISE(ABORT,'interrupted stage'); END`);
  await assert.rejects(service.stageMixedRelease(input), /interrupted stage/);
  assert.equal(packageCount(), 0);
  ledger.exec('DROP TRIGGER fail_stage');
  restart();
  const { target } = input.pkg.definition;
  await assert.rejects(service.stageMixedRelease(request(candidate(target.catalogVersion, 'other'))), /different manifest/);
  assert.equal(packageCount(), 0);
  const receipt = await service.stageMixedRelease(input);
  assert.equal(receipt.packageSha256, input.packageSha256);
  ops.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=1,revision=4').run(receipt.batchId);
  const activate = ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    effective_package_sha256=?,catalog_revision=1,revision=5`);
  assert.throws(() => activate.run(target.catalogVersion, 'd'.repeat(64), receipt.packageSha256), /registered catalog version/);
  assert.throws(() => activate.run('111k-v51', target.manifestSha256, receipt.packageSha256), /registered catalog version/);
});

test('an existing version reservation cannot authorize staging after the deployment revision changes', async t => {
  const { service, ops, reader, packageCount } = fixture(t);
  const input = request();
  await service.stageMixedRelease(input);
  const before = parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  const current = reader();
  const next = structuredClone(input.pkg);
  next.definition.batchId = 'same-catalog-other-batch';
  ops.exec("UPDATE ethereum_reveal_deployments SET state='paused',revision=4");
  await assert.rejects(current.packages.stage(request(next), before, d1Database(ops)), /reviewed deployment revision/);
  assert.equal(packageCount(), 1);
});

test('an unbundled legacy origin permits reads but blocks package staging, retry and initial claim', async t => {
  const pkg = candidate();
  pkg.definition.originCatalogVersion = '111k-v4';
  const { predecessor, target, collectionBlocksSha256, originCatalogVersion } = pkg.definition;
  const { service, ops, ledger, store, restart, packageCount } = fixture(t,
    { ...deployment, state: 'provisioning', catalogVersion: originCatalogVersion });
  ops.exec(`UPDATE ethereum_reveal_deployments SET state='active',provisioned_at_ms=2,activated_at_ms=3,
    catalog_update_id='legacy',catalog_update_started_at_ms=4,revision=2`);
  ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    catalog_update_id=NULL,catalog_update_started_at_ms=NULL,catalog_revision=1,revision=3`)
    .run(predecessor.catalogVersion, predecessor.manifestSha256);
  const current = parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  store.configure(current);
  ledger.prepare(`INSERT INTO reveal_catalog_generations(batch_id,batch_sha256,predecessor_json,target_json,target_manifest_json,
    source_revision,target_revision,mapping_count,mapping_sha256,phase,started_at_ms,activated_at_ms,seeded)
    VALUES('legacy',?,'{}',?,?,0,1,0,?,'complete',1,2,111111)`).run('a'.repeat(64), JSON.stringify(predecessor),
    JSON.stringify(getRevealCatalog(predecessor.catalogVersion)), sha256Text('[]'));
  ledger.prepare(`UPDATE settings SET ready=1,active_catalog_generation='legacy',catalog_revision=1,
    effective_catalog_version=?,effective_catalog_sha256=?`).run(predecessor.catalogVersion, predecessor.manifestSha256);
  assert.equal((await restart().ownerHatchingReady(current)).catalogRevision, 1);
  const input = request(pkg);
  await assert.rejects(service.stageMixedRelease(input), /origin catalog/);
  assert.equal(packageCount(), 0);
  assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_catalog_versions').get()!.n, 0);

  seedStoredPackage(ledger, input, 1);
  ops.prepare('INSERT INTO ethereum_reveal_catalog_versions VALUES(?,?,?)')
    .run(target.catalogVersion, target.manifestSha256, collectionBlocksSha256);
  ops.exec('UPDATE ethereum_reveal_deployments SET revision=5');
  restart();
  await assert.rejects(service.stageMixedRelease(input), /origin catalog/);
  const { pkg: _, ...receipt } = input;
  await assert.rejects(service.mixedAllocation({ ...receipt, expectedRevision: 5, action: 'begin' }), /origin catalog/);
  assert.equal(ops.prepare('SELECT catalog_update_id FROM ethereum_reveal_deployments').get()!.catalog_update_id, null);
});

test('a missing or conflicting shared catalog entry stops a stored package before the registry claim', async t => {
  const { service, ledger, ops, restart } = fixture(t);
  const input = request();
  const { pkg, ...receipt } = input;
  seedStoredPackage(ledger, input);
  restart();
  const begin = () => service.mixedAllocation({ ...receipt, action: 'begin' });
  await assert.rejects(begin(), /registered catalog version/);
  const { catalogVersion, manifestSha256 } = pkg.definition.target;
  ops.prepare('INSERT INTO ethereum_reveal_catalog_versions VALUES(?,?,?)').run(catalogVersion, manifestSha256, 'a'.repeat(64));
  await assert.rejects(begin(), /registered catalog version/);
  assert.equal(ops.prepare('SELECT revision FROM ethereum_reveal_deployments').get()!.revision, 3);
  assert.equal(ledger.prepare('SELECT COUNT(*) AS n FROM reveal_catalog_generations').get()!.n, 0);
});

test('a staged batch pins its original revision, exact bytes and both hashes across retries', async t => {
  const { service, restart, packageCount } = fixture(t);
  const input = request();
  const receipt = await service.stageMixedRelease(input);
  restart();
  const changed = structuredClone(input.pkg);
  changed.artists.source['New videos'] = ['an artist'];
  await assert.rejects(service.stageMixedRelease({ ...input, expectedRevision: 4 }), /idle predecessor/);
  for (const retry of [{ ...input, definitionSha256: '0'.repeat(64) },
    { ...input, pkg: changed }, request(changed)]) {
    await assert.rejects(service.stageMixedRelease(retry), /different catalog package/);
  }
  await assert.rejects(service.mixedAllocation({ ...receipt, action: 'status', packageSha256: '0'.repeat(64) }), /does not match/);
  await assert.rejects(service.mixedAllocation({ ...receipt, action: 'begin', packageSha256: undefined }), /does not match/);
  assert.deepEqual(await service.stageMixedRelease(input), receipt);
  assert.equal(packageCount(), 1);
});

test('a lost staging receipt permits reapproval of identical bytes only on the same idle predecessor', async t => {
  const { service, ops, restart, packageCount } = fixture(t);
  const input = request();
  const receipt = await service.stageMixedRelease(input);
  ops.exec("UPDATE ethereum_reveal_deployments SET revision=4,catalog_update_id='other',catalog_update_started_at_ms=1");
  await assert.rejects(service.stageMixedRelease({ ...input, expectedRevision: 4 }), /idle predecessor/);
  ops.exec('UPDATE ethereum_reveal_deployments SET revision=5,catalog_update_id=NULL,catalog_update_started_at_ms=NULL');
  restart();
  assert.deepEqual(await service.stageMixedRelease({ ...input, expectedRevision: 5 }), { ...receipt, expectedRevision: 5 });
  assert.equal(packageCount(), 1);
});

test('wrong deployment, malformed or stale packages and conflicting catalog versions leave no stage record', async t => {
  const { service, packageCount, ops } = fixture(t);
  const input = request();
  await assert.rejects(service.stageMixedRelease({ ...input, action: 'begin' }), /identity/);
  await assert.rejects(service.stageMixedRelease({ ...input, packageSha256: 'bad' }), /identity/);
  await assert.rejects(service.stageMixedRelease({ ...input, deploymentId: 'other' }), /not registered/);
  await assert.rejects(service.stageMixedRelease({ ...input, expectedRevision: 2 }), /revision/);
  await assert.rejects(service.stageMixedRelease({ ...input, packageSha256: '0'.repeat(64) }), /checksum/);
  await assert.rejects(service.stageMixedRelease({ ...input, definitionSha256: '0'.repeat(64) }), /reviewed package/);
  await assert.rejects(service.stageMixedRelease(request(candidate('111k-v6'))), /conflicts with a bundled catalog/);
  const malformed = { ...input.pkg, extra: true };
  await assert.rejects(service.stageMixedRelease(request(malformed)), /Invalid reveal catalog package/);
  for (const change of [{ contractAddress: '0x' + '34'.repeat(20) }, { deploymentId: 'other' },
    { deploymentBlock: 100 }, { originCatalogVersion: '111k-v4' }, { chainId: 1, metadataBaseUri: 'https://cdn.mons.shop/111k/' }]) {
    const pkg = structuredClone(input.pkg);
    Object.assign(pkg.definition, change);
    await assert.rejects(service.stageMixedRelease({ ...request(pkg), deploymentId: input.deploymentId }), /deployment does not match/);
  }
  ops.exec("UPDATE ethereum_reveal_deployments SET state='paused'");
  await assert.rejects(service.stageMixedRelease(input), /inactive/);
  assert.equal(packageCount(), 0);
  assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_catalog_versions').get()!.n, 0);
});

test('staging rejects a busy registry and a D1 revision ahead of the local allocation ledger', async t => {
  const { service, packageCount, ops } = fixture(t);
  const input = request();
  ops.exec("UPDATE ethereum_reveal_deployments SET catalog_update_id='other',catalog_update_started_at_ms=4,revision=4");
  await assert.rejects(service.mixedReleasePredecessor({ deploymentId: input.deploymentId, expectedRevision: 4 }), /idle predecessor/);
  await assert.rejects(service.stageMixedRelease({ ...input, expectedRevision: 4 }), /idle predecessor/);
  const { catalogVersion, manifestSha256 } = computeRevealCatalogDescriptor(getRevealCatalog('111k-v6')!);
  ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    catalog_revision=1,revision=5`).run(catalogVersion, manifestSha256);
  ops.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=6');
  await assert.rejects(service.mixedReleasePredecessor({ deploymentId: input.deploymentId, expectedRevision: 6 }), /idle predecessor/);
  await assert.rejects(service.stageMixedRelease({ ...input, expectedRevision: 6 }), /idle predecessor/);
  assert.equal(packageCount(), 0);
});

test('a first package cannot claim a deployment when the release proof table is unavailable', async t => {
  const { service, ledger, ops } = fixture(t);
  const receipt = await service.stageMixedRelease(request());
  ops.exec('DROP TABLE ethereum_reveal_release_proofs');
  await assert.rejects(service.mixedAllocation({ ...receipt, action: 'begin' }), /ethereum_reveal_release_proofs/);
  assert.equal(ops.prepare('SELECT catalog_update_id FROM ethereum_reveal_deployments').get()!.catalog_update_id, null);
  assert.equal(ledger.prepare('SELECT COUNT(*) AS n FROM reveal_catalog_generations').get()!.n, 0);
});

test('a packaged catalog survives the activation mirror gap and another release on the same Worker', async t => {
  const { service, store, ops, restart, reader, pending } = fixture(t);
  t.mock.method(console, 'log', () => {});
  const pkg = candidate();
  pkg.definition.groups[0].ownerCount = 0;
  const input = request(pkg);
  const { batchId, packageSha256 } = await service.stageMixedRelease(input);
  const { target, groups: [group] } = pkg.definition;
  const { mixed } = store.catalogUpdate;
  const current = () => parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  const mirror = ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    effective_package_sha256=?,catalog_revision=catalog_revision+1,revision=revision+1`);
  assert.throws(() => mirror.run(target.catalogVersion, target.manifestSha256, packageSha256), /activation|transition/);
  ops.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=1,revision=revision+1').run(batchId);
  const loaded = reader().packages.get(batchId)!;
  mixed.begin({ batchId, ...loaded });
  const attributesJson = JSON.stringify([{ trait_type: 'collection block', value: group.collectionBlock }]);
  mixed.stageTraits(batchId, [{ category: group.category, assetId: group.firstId, attributesJson, sha256: sha256Text(attributesJson) }]);
  while (mixed.stageInventory(batchId, 4096).generationSeeded < 111_111) {}
  mixed.seal(batchId);
  mixed.activate(batchId, []);
  const read = async () => restart().catalogPayload(current(), target.catalogVersion, target.manifestSha256);
  const watchdog = async () => {
    const result = await restart().watchdog(current());
    while (pending.length) await Promise.all(pending.splice(0));
    return result;
  };
  assert.equal(await read(), pkg.catalog.payload);
  assert.equal(await watchdog(), undefined);
  assert.throws(() => mirror.run(target.catalogVersion, target.manifestSha256, 'bad'), /CHECK/);
  mirror.run(target.catalogVersion, target.manifestSha256, packageSha256);
  assert.throws(() => mirror.run(target.catalogVersion, target.manifestSha256, packageSha256), /activation/);
  assert.equal(await read(), pkg.catalog.payload);
  assert.equal(await watchdog(), undefined);
  mixed.finalize(batchId);
  ops.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=revision+1');
  assert.throws(() => ops.exec('UPDATE ethereum_reveal_deployments SET effective_package_sha256=NULL'), /activation/);
  assert.equal(await read(), pkg.catalog.payload);
  assert.deepEqual(await watchdog(), {
    deploymentId: deployment.deploymentId, registryRevision: current().revision, catalogRevision: 1,
    ...target, packageSha256,
  });
  const next = structuredClone(pkg);
  Object.assign(next.definition, { batchId: 'next-ordinary', predecessor: target, groups: [], ordinaryCount: 1 });
  const nextInput = { ...request(next), expectedRevision: current().revision };
  assert.deepEqual(await service.mixedReleasePredecessor({ deploymentId: deployment.deploymentId, expectedRevision: current().revision }), {
    deploymentId: deployment.deploymentId, expectedRevision: current().revision, chainId: deployment.chainId, contractAddress: deployment.contractAddress,
    ...target, catalogRevision: 1, collectionBlocksSha256: pkg.definition.collectionBlocksSha256,
    artistsSha256: mixedAllocationHash(pkg.artists), artistsJson: JSON.stringify(pkg.artists),
  });
  const receipt = await service.stageMixedRelease(nextInput);
  assert.equal((await service.mixedAllocation({ ...receipt, action: 'status' })).phase, 'unstarted');
  restart();
  await assert.rejects(service.mixedAllocation({ ...receipt, action: 'begin' }), /Resume verification for batch/);
  assert.equal(current().catalogUpdateId, null);
  assert.equal(current().revision, nextInput.expectedRevision);
  assert.equal(current().effectivePackageSha256, packageSha256);
  assert.equal(await read(), pkg.catalog.payload);
});

async function prepareArtistPackage(t: TestContext, deploymentId = 'mainnet-v1') {
  const metadataBaseUri = 'https://cdn.mons.shop/111k/' + (deploymentId === 'mainnet-v1' ? '' : deploymentId + '/');
  const mainnet = { ...deployment, deploymentId, chainId: 1, dropId: '111k', metadataBaseUri } as const;
  const choices: number[] = [];
  const { ledger, sql, ops, store, restart, reader, service } = fixture(t, mainnet, () => choices.shift() ?? 0);
  const pkg = candidate();
  const { definition, collectionBlocks } = pkg;
  Object.assign(definition, { deploymentId: mainnet.deploymentId, chainId: mainnet.chainId, metadataBaseUri: mainnet.metadataBaseUri });
  const catalog = structuredClone(getRevealCatalog(mainnet.catalogVersion)!);
  catalog.catalogVersion = definition.target.catalogVersion;
  catalog.source.sha256 = definition.sourceSha256;
  const videos = catalog.categories.videos;
  videos.count += 2;
  videos.aspectRatioIndexById = [...videos.aspectRatioIndexById!, 0, 0];
  catalog.categories.eggs.count -= 2;
  definition.target = computeRevealCatalogDescriptor(catalog);
  pkg.catalog = encodeRevealCatalog(catalog, definition.target);
  const block = 'PreFellas';
  Object.assign(definition.groups[0], { collectionBlock: block, lastId: videos.count });
  Object.assign(collectionBlocks.catalogs[0], definition.target);
  collectionBlocks.catalogs[0].counts.video = videos.count;
  collectionBlocks.ranges.video = [...collectionBlocks.ranges.video.slice(0, -1), [videos.count, block]];
  definition.collectionBlocksSha256 = mixedReleaseBlockHash(collectionBlocks, definition.target);
  pkg.artists = structuredClone(mainnet111kArtists.mapping);
  pkg.artists.source[block] = ['Former artist'];
  const current = () => parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
  const { mixed } = store.catalogUpdate;
  const freeze = (index: number, now = index + 10) => {
    const ids = Array.from({ length: 20 }, (_, i) => String(20 * index + i + 1));
    store.freeze(current(), { transactionHash: '0x' + String(index + 1).repeat(64), blockNumber: 111,
      blockHash: '0x' + 'a'.repeat(64) }, [{ crateTokenId: String(111112 + index), tokenIds: ids }], now);
    return store.frozen(ids)[0];
  };
  const freezeWithReservedEgg = (index: number) => {
    seedHistoricalReservation(sql, store, String(111112 + index), 0, 'egg');
    return freeze(index);
  };
  const egg = freezeWithReservedEgg(0);
  assert.equal(egg.category, 'egg');
  const { batchId, packageSha256 } = await service.stageMixedRelease(request(pkg));
  ops.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=1,revision=4').run(batchId);
  mixed.begin({ batchId, ...reader().packages.get(batchId)! });
  const attributesJson = JSON.stringify([{ trait_type: 'collection block', value: block }]);
  mixed.stageTraits(batchId, mixed.pendingTraits(batchId).map(asset => ({ ...asset, attributesJson, sha256: sha256Text(attributesJson) })));
  while (mixed.stageInventory(batchId, 4096).generationSeeded < 111_111) {}
  mixed.seal(batchId);
  mixed.activate(batchId, [egg.tokenId]);
  ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    effective_package_sha256=?,catalog_revision=1,revision=5`).run(definition.target.catalogVersion, definition.target.manifestSha256, packageSha256);
  const publications = store.claimPublications(Date.now(), 32);
  store.completePublications(publications.map(job => ({ job, status: 'published' })), Date.now());
  mixed.finalize(batchId);
  ops.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=6');
  const successor = structuredClone(pkg);
  Object.assign(successor.definition, { batchId: 'stale-artists', predecessor: definition.target, groups: [], ordinaryCount: 1 });
  const stage = (value: RevealCatalogPackage) => service.stageMixedRelease({ ...request(value), expectedRevision: 6 });
  const scope: ArtistMetadataScope = { deploymentId: mainnet.deploymentId, chainId: 1, contractAddress: mainnet.contractAddress,
    metadataBaseUri: mainnet.metadataBaseUri, deploymentBlock: mainnet.deploymentBlock, expectedRevision: 6, catalogRevision: 1,
    catalogVersion: definition.target.catalogVersion, catalogSha256: definition.target.manifestSha256, mappingSha256: mainnet111kArtists.sha256,
    operationId: 'artist-' + 'b'.repeat(32), packageSha256, frozenThroughMs: 100 };
  const artists = () => store.catalogUpdate.reader.packages.artwork(batchId)!.artists.get(block, 'video', videos.count);
  return { sql, ledger, ops, restart, current, store, reader, service, pkg, batchId, stage, successor, scope, artists, block, videos,
    choices, freeze, freezeWithReservedEgg, egg };
}

const drifella = 'Drifella V: Alien Triptych Frame Card';
test('other HTML blocks retain their page paths and publication revisions', async t => {
  const { reader, claimed, revealed } = await htmlPackage(t, 'Interactive');
  const ids = [claimed.tokenId, revealed.tokenId];
  assert.deepEqual(reader().snapshotPage(ids).artworks.map(item => item.metadataRevision),
    reader().canonicalMetadata(ids).map(item => item.metadataRevision));
});
test('fresh Drifella V hatches and crate reveals keep enriched traits ahead of delayed responses and artist corrections', async t => {
  const { sql, reader, claimed, revealed, hatch, store } = await htmlPackage(t, drifella);
  const ids = [claimed.tokenId, revealed.tokenId];
  const jobs = store.claimPublications(Date.now(), 64);
  store.completePublications(jobs.map(job => ({ job, status: 'published' })), Date.now());
  const initial = reader().canonicalMetadata(ids);
  const check = (artist: string) => {
    const compact = reader().canonicalArtworks(ids);
    const snapshots = reader().snapshotPage(ids).artworks;
    assert.deepEqual(hatch(), compact[0]);
    for (const [i, snapshot] of snapshots.entries()) {
      const metadata = JSON.parse(snapshot.metadataJson);
      assert.equal(compact[i].animation_url, metadata.animation_url);
      assert.equal(compact[i].attributes![1].value, artist);
      assert.equal(metadata.attributes[1].value, artist);
      assert.equal(compact[i].attributes!.some(trait => trait.trait_type === 'frame'), false);
      assert.deepEqual(metadata.attributes.at(-1), { trait_type: 'frame', value: 'silver' });
      assert.equal(compact[i].metadataRevision! % 2, 0);
      assert.equal(snapshot.metadataRevision, compact[i].metadataRevision! + 1);
    }
    return snapshots;
  };
  const before = check('Interactive artist');
  assert.equal(before[0].metadataRevision, claimed.metadataRevision! + 1);
  assert.equal(before[1].metadataRevision, revealed.metadataRevision! + 1);
  assert.deepEqual(reader().canonicalMetadata(ids), initial);
  initializeRevealArtistAnnotations(sql);
  for (const item of initial) assert.ok(stageRevealArtistAnnotation(sql, item, drifella, ['Revised'], 'artist-correction', 'old-etag'));
  const after = check('Revised');
  for (const [i, value] of reader().canonicalMetadata(ids).entries()) {
    assert.equal(value.metadataRevision, initial[i].metadataRevision + 2);
    assert.ok(after[i].metadataRevision > before[i].metadataRevision);
    assert.equal(after[i].metadataJson, value.metadataJson);
    assert.equal(sha256Text(after[i].metadataJson), value.targetSha256);
  }
});

async function htmlPackage(t: TestContext, block: string, legacy = false) {
  const directory = block === drifella && !legacy ? 'clean/' : '';
  const { sql, ledger, ops, reader, store, stage, successor, service, choices, freeze, freezeWithReservedEgg, egg, current,
    batchId: predecessor } = await prepareArtistPackage(t);
  const { mixed, ownerHatching } = store.catalogUpdate;
  ops.prepare('UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=? WHERE batch_id=?')
    .run(mixedAllocationHash(mixed.verify(predecessor)), predecessor);
  const before = reader().pools();
  assert.equal(before.some(pool => pool.category === 'html'), false);
  const ready = freezeWithReservedEgg(1);
  assert.equal(ready.category, 'egg');
  const previousEgg = reader().canonicalMetadata([egg.tokenId])[0];
  const catalog = structuredClone(reader().activeCatalog());
  catalog.catalogVersion = '111k-v987654322';
  catalog.source.sha256 = sha256Text('new HTML works');
  catalog.categories.eggs.count -= 2;
  catalog.categories.html = { count: 2, pathTemplate: 'html/{id}.html', imagePathTemplate: 'html/{id}.png', aspectRatio: [4, 3] };
  const target = computeRevealCatalogDescriptor(catalog);
  successor.catalog = encodeRevealCatalog(catalog, target);
  const blocks = successor.collectionBlocks;
  blocks.source = catalog.source;
  Object.assign(blocks.catalogs[0], target);
  blocks.catalogs[0].counts.html = 2;
  blocks.ranges.html = [[2, block]];
  successor.artists.source[block] = ['Interactive artist'];
  Object.assign(successor.definition, { batchId: 'mainnet-first-html', target, sourceSha256: catalog.source.sha256,
    collectionBlocksSha256: mixedReleaseBlockHash(blocks, target), ordinaryCount: 0,
    groups: [{ category: 'html', collectionBlock: block, firstId: 1, lastId: 2, ownerCount: 1 }] });
  const { batchId, packageSha256 } = await stage(successor);
  ops.prepare('UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=2,revision=7').run(batchId);
  mixed.begin({ batchId, ...reader().packages.get(batchId)! });
  const attributes = await Promise.all(mixed.pendingTraits(batchId).map(async asset => {
    const attributesJson = await fetchRevealAttributePayload(asset.category, asset.assetId, new AbortController().signal, async url => {
      assert.equal(url, `https://cdn.lil.org/nft/111k/html/json/v0/${asset.assetId}.json`);
      return Response.json({ 'collection block': block, attributes: [{ trait_type: 'frame', value: 'silver' }] });
    }, catalog);
    return { ...asset, attributesJson, sha256: sha256Text(attributesJson) };
  }));
  mixed.stageTraits(batchId, attributes);
  while (mixed.stageInventory(batchId, 4096).generationSeeded < 111_111) {}
  mixed.seal(batchId);
  assert.equal(reader().pools().some(pool => pool.category === 'html'), false);
  mixed.activate(batchId, [ready.tokenId]);
  ops.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    effective_package_sha256=?,catalog_revision=2,revision=8`).run(target.catalogVersion, target.manifestSha256, packageSha256);
  const publications = store.claimPublications(Date.now(), 64);
  store.completePublications(publications.map(job => ({ job, status: 'published' })), Date.now());
  mixed.finalize(batchId);
  assert.equal(reader().canonicalMetadata([egg.tokenId])[0].metadataJson, previousEgg.metadataJson);
  const pools = reader().pools();
  assert.equal(pools.find(pool => pool.category === 'html')?.available, 1);
  assert.equal(pools.reduce((sum, pool) => sum + pool.total, 0), 111_111);
  assert.equal(store.frozen([ready.tokenId])[0].category, 'egg');
  if (legacy) {
    const exec = sql.exec.bind(sql);
    t.mock.method(sql, 'exec', (...params: Parameters<RevealSql['exec']>) => {
      const [query, ...args] = params;
      if (query.startsWith('UPDATE assignments SET token_id=')) {
        for (const index of [1, 2]) args[index] = String(args[index]).replace('/html/clean/', '/html/');
      }
      if (query.startsWith("UPDATE owner_hatching_tokens SET status='hatched'")) {
        const record = JSON.parse(String(args[0]).replaceAll('/html/clean/', '/html/'));
        record.targetSha256 = sha256Text(record.metadataJson);
        args[0] = JSON.stringify(record);
      }
      return exec(query, ...args);
    });
  }
  const hatch = () => {
    const claim = ownerHatching.hatch(ready.tokenId);
    assert.equal(claim.kind, 'hatched');
    return claim.artwork;
  };
  if (legacy) hatch();
  const claimed = hatch();
  choices.push(pools.filter(pool => pool.category !== 'egg' && pool.category < 'html').reduce((sum, pool) => sum + pool.total, 0), 0);
  const revealed = freeze(2);
  assert.notEqual(revealed.image, claimed.image);
  for (const artwork of [claimed, revealed]) {
    assert.equal(artwork.category, 'html');
    assert.match(artwork.image, /^https:\/\/cdn\.lil\.org\/nft\/111k\/html\/[12]\.png$/);
    assert.equal(artwork.animation_url, artwork.image.replace('/html/', '/html/' + directory).replace('.png', '.html'));
    assert.equal(reader().canonicalArtworks([artwork.tokenId])[0].animation_url, artwork.animation_url);
    assert.deepEqual(artwork.aspectRatio, { width: 4, height: 3 });
    assert.deepEqual(artwork.attributes, [{ trait_type: 'collection block', value: block },
      { trait_type: 'artist', value: 'Interactive artist' }, { trait_type: 'type', value: 'html' }]);
    const [canonical] = reader().canonicalMetadata([artwork.tokenId]);
    assert.equal(JSON.parse(canonical.metadataJson).animation_url, artwork.animation_url);
  }
  assert.equal(mixed.verify(batchId).hatched, 1);
  return { sql, ledger, ops, reader, store, mixed, batchId, egg, claimed, revealed, hatch, current, service, successor, definition: successor.definition };
}

async function legacyDrifella(t: TestContext) {
  const fixture = await htmlPackage(t, drifella, true);
  const { sql, ledger, reader, store, claimed, revealed } = fixture;
  const ids = [claimed.tokenId, revealed.tokenId];
  const targets = reader().canonicalMetadata(ids).map(value => ({ tokenId: value.tokenId, predecessorSha256: value.targetSha256,
    targetSha256: sha256Text(value.metadataJson.replace(/(html\/)(\d+\.html)/, '$1clean/$2')) }));
  function amend(input: unknown, recovery?: Parameters<typeof stageDrifellaPages>[3]) {
    ledger.exec('BEGIN');
    try {
      const result = stageDrifellaPages(sql, reader(), parseDrifellaTargets(input), recovery);
      ledger.exec('COMMIT');
      return result;
    } catch (error) { ledger.exec('ROLLBACK'); throw error; }
  }
  assert.throws(() => amend(targets), /publication is not current/);
  const jobs = store.claimPublications(Date.now(), 64);
  store.completePublications(jobs.map(job => ({ job, status: 'published' })), Date.now());
  const old = reader().canonicalMetadata(ids);
  return { ...fixture, ids, targets, amend, old };
}

test('published Drifella V hatches and crate reveals retain ordered revisions and exact publication checks', async t => {
  const { sql, ids, targets, old, amend, reader, store, mixed, batchId, egg, claimed, hatch } = await legacyDrifella(t);
  assert.throws(() => amend([targets[0], { ...targets[1], targetSha256: '0'.repeat(64) }]), /checksum/);
  assert.throws(() => amend([{ ...targets[0], predecessorSha256: '0'.repeat(64) }]), /predecessor/);
  assert.throws(() => amend([{ ...targets[0], tokenId: egg.tokenId }]), /Expected a revealed/);
  assert.deepEqual(reader().canonicalMetadata(ids), old);
  assert.deepEqual(amend(targets), { queued: 2, existing: 0 });
  const publish = store.claimPublications(Date.now(), 64);
  assert.equal(publish.length, 2);
  for (const [index, item] of reader().canonicalMetadata(ids).entries()) {
    const job = publish.find(row => row.token_id === item.tokenId)!;
    assert.equal(job.metadata_json, item.metadataJson);
    assert.equal(item.metadataRevision, old[index].metadataRevision + 2);
    assert.equal(item.targetSha256, targets[index].targetSha256);
    assert.deepEqual(JSON.parse(job.expected_jsons_json!), [old[index].metadataJson]);
    assert.equal(job.allow_missing, false);
    const [compact] = reader().canonicalArtworks([item.tokenId]);
    const [inventory] = reader().snapshotPage([item.tokenId]).artworks;
    assert.equal(compact.animation_url, item.artwork.animation_url);
    assert.ok(compact.metadataRevision! >= item.metadataRevision);
    assert.equal(compact.metadataRevision! % 2, 0);
    assert.equal(inventory.metadataRevision, compact.metadataRevision! + 1);
    assert.equal(inventory.metadataJson, item.metadataJson);
    assert.equal(compact.attributes!.some(trait => trait.trait_type === 'frame'), false);
    assert.deepEqual(JSON.parse(inventory.metadataJson).attributes.at(-1), { trait_type: 'frame', value: 'silver' });
    assert.equal(store.validateMetadataWrite({ ...item, metadataJson: old[index].metadataJson }), false);
    assert.equal(store.validateMetadataWrite(item), true);
  }
  assert.equal(store.completePublications(publish.map(job => ({ job, status: 'published' })), Date.now()).length, 2);
  assert.equal(hatch().animation_url, claimed.animation_url!.replace('/html/', '/html/clean/'));
  assert.deepEqual(amend(targets), { queued: 0, existing: 2 });
  assert.deepEqual(store.claimPublications(Date.now(), 64), []);
  assert.equal(mixed.verify(batchId).hatched, 1);
  const catalog = reader();
  const before = catalog.snapshotPage(ids).artworks;
  const clean = catalog.canonicalMetadata(ids);
  initializeRevealArtistAnnotations(sql);
  for (const item of clean) {
    assert.ok(stageRevealArtistAnnotation(sql, item, drifella, ['New artist'], 'artist-operation', 'previous'));
  }
  assert.deepEqual(catalog.canonicalMetadataBeforeArtists(ids), clean);
  const credited = catalog.canonicalMetadata(ids);
  const compact = catalog.canonicalArtworks(ids);
  assert.deepEqual(hatch(), compact[0]);
  for (const [i, item] of catalog.snapshotPage(ids).artworks.entries()) {
    const page = old[i].artwork.animation_url!;
    const cleanJson = old[i].metadataJson.replace(page, page.replace('/html/', '/html/clean/'));
    const creditedJson = cleanJson.replace('"Interactive artist"', '"New artist"');
    assert.equal(clean[i].metadataJson, cleanJson);
    assert.equal(credited[i].metadataJson, creditedJson);
    assert.equal(credited[i].metadataRevision, clean[i].metadataRevision + 2);
    assert.equal(credited[i].targetSha256, sha256Text(creditedJson));
    assert.deepEqual(credited[i].expectedJsons, [cleanJson]);
    assert.equal(credited[i].allowMissing, false);
    assert.equal(store.validateMetadataWrite(credited[i]), true);
    assert.equal(store.validateMetadataWrite({ ...credited[i], expectedJsons: [old[i].metadataJson] }), false);
    assert.equal(item.metadataJson, creditedJson);
    assert.equal(item.metadataRevision, before[i].metadataRevision + 2);
    assert.equal(compact[i].metadataRevision, item.metadataRevision - 1);
    assert.equal(compact[i].attributes![1].value, 'New artist');
    assert.equal(compact[i].animation_url, clean[i].artwork.animation_url);
  }
});

test('Drifella V rechecks repaired conflicts for both publication queues without authorizing unrelated writes', async t => {
  const { sql, reader, store, targets, ids, old, amend, current, definition } = await legacyDrifella(t);
  const deployment = { ...current(), lastError: 'metadata-conflict' };
  assert.throws(() => requireMixedDeployment(deployment, definition), /does not match/);
  requireMixedDeployment(deployment, definition, 'metadata-conflict');
  assert.throws(() => requireMixedDeployment({ ...deployment, lastError: 'other' }, definition, 'metadata-conflict'), /does not match/);
  assert.throws(() => amend(targets, { replayOnly: true, verified: new Set() }), /Only existing/);
  assert.deepEqual(amend(targets), { queued: 2, existing: 0 });
  const jobs = store.claimPublications(Date.now(), 64);
  assert.equal(store.completePublications(jobs.map(job => ({ job, status: 'conflict' })), Date.now()).length, 2);
  assert.equal(store.publicationError(), 'metadata-conflict');
  assert.throws(() => amend(targets), /verified repair/);
  const objects = new Map<string, string>();
  const bucket = { async get(key: string) {
    const value = objects.get(key);
    if (value === undefined) return null;
    const bytes = new TextEncoder().encode(value);
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
  } } as unknown as Pick<R2Bucket, 'get'>;
  const verify = (input = targets) => verifyDrifellaRepairs(sql, input, deployment, bucket);
  await assert.rejects(verify([{ ...targets[0], predecessorSha256: '0'.repeat(64) }]), /original reviewed hashes/);
  await assert.rejects(verify(), /missing or oversized/);
  objects.set(`111k/${ids[0]}.json`, old[0].metadataJson);
  objects.set(`111k/${ids[1]}.json`, 'foreign');
  await assert.rejects(verify(), /differs from both/);
  assert.deepEqual(store.claimPublications(Date.now(), 64), []);
  const corrected = reader().canonicalMetadata(ids);
  objects.set(`111k/${ids[1]}.json`, corrected[1].metadataJson);
  const verified = await verify();
  assert.deepEqual(verified, new Set(ids));
  const recovery = { verified, replayOnly: true };
  assert.deepEqual(amend(targets, recovery), { queued: 2, existing: 0 });
  const retries = store.claimPublications(Date.now(), 64);
  assert.deepEqual(amend(targets, recovery), { queued: 0, existing: 2 });
  assert.equal(retries.length, 2);
  for (const job of retries) {
    const index = ids.indexOf(job.token_id);
    assert.equal(job.metadata_revision, corrected[index].metadataRevision);
    assert.equal(job.metadata_json, corrected[index].metadataJson);
    assert.deepEqual(JSON.parse(job.expected_jsons_json!), [old[index].metadataJson]);
    assert.equal(job.allow_missing, false);
  }
  assert.equal(store.completePublications(retries.map(job => ({ job, status: 'published' })), Date.now()).length, 2);
  assert.equal(store.publicationError(), null);
  assert.equal((await verify()).size, 0);
  assert.deepEqual(amend(targets), { queued: 0, existing: 2 });
});

test('artist maintenance rolls back a correction that contradicts immutable published credits', async t => {
  const { sql, ledger, reader, scope, current, artists, restart } = await prepareArtistPackage(t);
  initializeRevealArtistAnnotations(sql);
  const metadata = reader().canonicalMetadata(['2'])[0];
  const block = metadata.artwork.attributes?.find(trait => trait.trait_type === 'collection block')?.value;
  assert.ok(typeof block === 'string');
  assert.ok(stageRevealArtistAnnotation(sql, metadata, block, ['Prior correction'], 'existing-operation', 'test-etag'));
  assert.ok(acknowledgeRevealArtistAnnotation(sql, metadata.tokenId, 'existing-operation'));
  const artist = restart();
  await assert.rejects(artist.artistMetadata(current(), { action: 'start', scope }), /immutable artwork annotation/);
  assert.equal((await artist.artistMetadata(current(), { action: 'inspect', scope })).started, false);
  assert.equal(ledger.prepare('SELECT COUNT(*) AS n FROM reveal_artist_corrections').get()!.n, 0);
  assert.deepEqual(artists(), ['Former artist']);
});

test('a verified artist correction survives eviction and governs new reveals, hatches and successor packages', async t => {
  const { ledger, restart, current, store, reader, service, pkg, batchId, stage, successor, scope, artists, block, videos,
    choices, freeze, egg } = await prepareArtistPackage(t);
  const { ownerHatching } = store.catalogUpdate;
  const input = { deploymentId: scope.deploymentId, expectedRevision: scope.expectedRevision };
  const before = await service.mixedReleasePredecessor(input);
  assert.equal(before.artistsJson, JSON.stringify(pkg.artists));
  assert.equal(before.artistsSha256, mixedAllocationHash(pkg.artists));
  const stale = await stage(successor);
  const old = artists();
  assert.deepEqual(old, ['Former artist']);
  const artist = restart();
  await assert.rejects(artist.artistMetadata(current(), { action: 'start', scope: { ...scope, mappingSha256: '0'.repeat(64) } }), /checksum/);
  assert.equal((await artist.artistMetadata(current(), { action: 'inspect', scope })).started, false);
  assert.deepEqual(artists(), old);
  const [start, observed] = await Promise.all([
    artist.artistMetadata(current(), { action: 'start', scope }),
    artist.mixedReleasePredecessor(input),
  ]);
  assert.equal(start.started, true);
  assert.deepEqual(observed, { ...before, artistsJson: JSON.stringify(mainnet111kArtists.mapping), artistsSha256: mainnet111kArtists.sha256 });
  const corrected = mainnet111kArtists.get(block, 'video', videos.count);
  assert.deepEqual(artists(), corrected);
  assert.equal((await restart().artistMetadata(current(), { action: 'start', scope })).started, true);
  assert.deepEqual(await service.mixedReleasePredecessor(input), observed);
  assert.equal(ledger.prepare('SELECT COUNT(*) AS n FROM reveal_artist_corrections').get()!.n, 1);
  assert.throws(() => ledger.exec('DELETE FROM reveal_artist_corrections'), /immutable/);
  assert.deepEqual(reader().packages.get(batchId)!.pkg, pkg);
  assert.deepEqual(reader().packages.artwork(batchId)!.artists.get(block, 'video', videos.count), corrected);
  await assert.rejects(stage(successor), /changes existing artist credits/);
  await assert.rejects(service.mixedAllocation({ ...stale, action: 'begin' }), /changes existing artist credits/);
  assert.equal(current().catalogUpdateId, null);
  const claim = ownerHatching.hatch(egg.tokenId);
  assert.equal(claim.kind, 'hatched');
  if (claim.kind !== 'hatched') assert.fail();
  const pools = store.catalogUpdate.reader.pools().filter(pool => pool.category !== 'egg');
  choices.push(pools.reduce((n, pool) => n + pool.total, 0) - 1, pools.find(pool => pool.category === 'video')!.available - 1);
  const revealed = freeze(1);
  for (const artwork of [claim.artwork, revealed]) {
    assert.equal(artwork.category, 'video');
    assert.equal(artwork.attributes?.[0].value, block);
    assert.deepEqual(artwork.attributes?.filter(item => item.trait_type === 'artist').map(item => item.value), corrected);
  }
  successor.definition.batchId = 'new-artists';
  successor.artists = mainnet111kArtists.mapping;
  assert.equal((await stage(successor)).batchId, 'new-artists');
});

for (const includeSwitch of [false, true]) test('a prefixed deployment audits the exact artist switch window with ' +
  (includeSwitch ? 'a full scan' : 'a fixed cutoff'), async t => {
  const { ledger, sql, restart, current, store, reader, service, scope, choices, freeze, egg } = await prepareArtistPackage(t, 'mainnet-v2');
  if (includeSwitch) scope.includeSwitch = true;
  const pools = store.catalogUpdate.reader.pools();
  choices.push(pools.reduce((n, pool) => n + pool.total, 0) - 1, pools.find(pool => pool.category === 'video')!.available - 1);
  const video = freeze(1, 110);
  const claim = store.catalogUpdate.ownerHatching.hatch(egg.tokenId, 121);
  assert.equal(claim.kind, 'hatched');
  assert.equal(video.category, 'video');
  assert.equal(video.attributes?.[1]?.value, 'Former artist');
  const publications = store.claimPublications(Date.now(), 64);
  store.completePublications(publications.map(job => ({ job, status: 'published' })), Date.now());
  const snapshot = new Map(publications.map(job => [job.token_id, job.metadata_json]));
  const inspect = { action: 'inspect' as const, scope };
  for (const patch of [
    { metadataBaseUri: 'https://cdn.mons.shop/111k/' }, { metadataBaseUri: 'https://cdn.mons.shop/111k/other/' },
    { deploymentId: 'mainnet-v1' }, { chainId: 11155111 }, { packageSha256: '0'.repeat(64) },
  ]) await assert.rejects(service.artistMetadata({ ...inspect, scope: { ...scope, ...patch } }), /scope|pinned/);
  const audit = { scope, action: 'catch-up' as const, limit: 64, after: null };
  assert.throws(() => parseArtistMetadataRequest({ ...audit, retryTokenIds: ['1'] }), /scope/);
  assert.throws(() => parseArtistMetadataRequest({ ...audit, frozenThroughMs: 555 }), /scope/);
  const receipt = await restart().artistMetadata(current(), { action: 'start', scope });
  const switched = receipt.switchedAtMs!;
  assert.ok(switched >= 121);
  assert.equal(ledger.prepare('SELECT switched_at_ms FROM reveal_artist_corrections').get()!.switched_at_ms, switched);
  const again = await restart().artistMetadata(current(), { action: 'start', scope });
  assert.equal(again.switchedAtMs, switched);
  assert.equal((await service.artistMetadata(inspect)).switchedAtMs, switched);
  assert.equal(again.frozenThroughMs, includeSwitch ? switched : scope.frozenThroughMs);
  freeze(2, switched + 1);
  const planned = await service.artistMetadata({ ...audit, action: 'plan' });
  assert.equal(planned.scanned, includeSwitch ? 40 : 20);
  if (includeSwitch) await assert.rejects(service.artistMetadata({ ...audit, action: 'plan', frozenThroughMs: 101 }), /pinned cutoff/);
  let writes = 0;
  const operation = new EthereumArtistMetadataOperation({ sql, transaction: action => action(), reader: reader(), current: async () => current(),
    bucket: {
      async get(key: string) {
        assert.ok(key.startsWith('111k/mainnet-v2/'));
        const id = key.match(/(\d+)\.json$/)![1];
        const body = snapshot.get(id)!;
        const bytes = new TextEncoder().encode(body);
        return { size: bytes.byteLength, etag: sha256Text(body), httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
          arrayBuffer: async () => bytes.buffer } as R2ObjectBody;
      },
      async put(key: string, body: string, options: R2PutOptions) {
        assert.ok(key.startsWith('111k/mainnet-v2/'));
        const id = key.match(/(\d+)\.json$/)![1];
        assert.equal(options.customMetadata?.revealDeployment, scope.deploymentId);
        assert.deepEqual(options.onlyIf, { etagMatches: sha256Text(snapshot.get(id)!) });
        snapshot.set(id, body);
        writes++;
        return { etag: sha256Text(body) } as R2Object;
      },
    } as Pick<R2Bucket, 'get' | 'put'>,
  });
  const gap = await operation.run(audit);
  assert.equal(gap.scanned, 21);
  assert.equal(gap.frozenThroughMs, switched);
  assert.deepEqual(gap.needsCredit, [egg.tokenId, video.tokenId].sort());
  assert.deepEqual(gap.conflicts, []);
  assert.deepEqual(gap.deferred, []);
  assert.equal(writes, 0);
  if (!includeSwitch) {
    await assert.rejects(operation.run({ ...audit, action: 'apply', retryTokenIds: gap.needsCredit }), /outside the frozen cohort/);
    assert.equal(writes, 0);
  }
  const correction = includeSwitch ? scope : { ...scope, operationId: 'artist-' + 'e'.repeat(32), frozenThroughMs: switched };
  if (!includeSwitch) await restart().artistMetadata(current(), { scope: correction, action: 'start' });
  const applied = await operation.run({ ...audit, scope: correction, action: 'apply', retryTokenIds: gap.needsCredit });
  assert.equal(applied.published, 2);
  assert.equal(writes, 2);
  const final = await operation.run(audit);
  assert.equal(final.credited + final.eggs, 21);
  assert.deepEqual(final.needsCredit, []);
  assert.equal(writes, 2);
});

test('a prefixed collection without an expansion pins the registered origin and rejects other catalog identities', async t => {
  const fresh = { ...deployment, deploymentId: 'new-mainnet', chainId: 1, dropId: '111k',
    metadataBaseUri: 'https://cdn.mons.shop/111k/new-mainnet/' } as const;
  const { service } = fixture(t, fresh);
  const descriptor = computeRevealCatalogDescriptor(getRevealCatalog(fresh.catalogVersion)!);
  const scope: ArtistMetadataScope = { deploymentId: fresh.deploymentId, chainId: 1, contractAddress: fresh.contractAddress,
    metadataBaseUri: fresh.metadataBaseUri, deploymentBlock: fresh.deploymentBlock, expectedRevision: fresh.revision, catalogRevision: 0,
    catalogVersion: fresh.catalogVersion, catalogSha256: descriptor.manifestSha256, mappingSha256: mainnet111kArtists.sha256,
    operationId: 'artist-' + 'c'.repeat(32), frozenThroughMs: 100 };
  assert.equal((await service.artistMetadata({ action: 'inspect', scope })).started, false);
  await assert.rejects(service.artistMetadata({ action: 'inspect', scope: { ...scope, catalogSha256: '1'.repeat(64) } }), /pinned/);
  await assert.rejects(service.artistMetadata({ action: 'inspect', scope: { ...scope, packageSha256: '1'.repeat(64) } }), /scope/);
  const conflict = fixture(t, { ...fresh, originManifestSha256: descriptor.manifestSha256, originCollectionBlocksSha256: 'd'.repeat(64) });
  await assert.rejects(conflict.service.artistMetadata({ action: 'inspect', scope }), /supported catalog origin/);
  await assert.rejects(conflict.restart().initialize(fresh), { code: 'unavailable' });
});

test('an already staged mainnet package can start after a new owner block is installed', async t => {
  const owners = (await import('../../../../shared/ethereum/ownerHatchingCatalog.json', { with: { type: 'json' } })).default;
  const mainnet = { ...deployment, deploymentId: 'mainnet-v1', chainId: 1, dropId: '111k',
    metadataBaseUri: 'https://cdn.mons.shop/111k/', catalogVersion: '111k-v9' };
  const { ledger, ops, reader, store, restart, service } = fixture(t, mainnet);
  const catalog = getRevealCatalog(mainnet.catalogVersion)!;
  const target = computeRevealCatalogDescriptor(catalog);
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, target);
  const collectionBlocks: RevealCollectionBlocks = { version: 1, source: catalog.source, catalogs: [binding], ranges };
  const pkg: RevealCatalogPackage = {
    version: 1,
    definition: {
      version: 2, deploymentId: mainnet.deploymentId, chainId: mainnet.chainId, contractAddress: mainnet.contractAddress,
      metadataBaseUri: mainnet.metadataBaseUri, deploymentBlock: mainnet.deploymentBlock, originCatalogVersion: mainnet.catalogVersion,
      batchId: 'historical-ordinary', sourceSha256: catalog.source.sha256, predecessor: target, target, ordinaryCount: 1, groups: [],
      ownerSupplementSha256: mixedAllocationHash({ ...owners, batches: owners.batches.slice(0, 1) }),
      collectionBlocksSha256: mixedReleaseBlockHash(collectionBlocks, target),
    },
    catalog: encodeRevealCatalog(catalog, target), collectionBlocks, artists: structuredClone(mainnet111kArtists.mapping),
  };
  delete pkg.artists.source['GAN videos'];
  const input = request(pkg);
  await assert.rejects(service.stageMixedRelease(input), /current owner supplement/);
  ops.prepare('INSERT INTO ethereum_reveal_catalog_versions(catalog_version,manifest_sha256,collection_blocks_sha256) VALUES(?,?,?)')
    .run(target.catalogVersion, target.manifestSha256, pkg.definition.collectionBlocksSha256);
  seedStoredPackage(ledger, input);
  restart();
  const current = reader();
  const stored = current.packages.get(input.batchId)!;
  assert.deepEqual(stored.ownerBlocks, [{ collectionBlock: 'DROWEE' }]);
  assert.equal((await service.stageMixedRelease(input)).packageSha256, input.packageSha256);
  ops.exec('UPDATE ethereum_reveal_deployments SET revision=5');
  assert.equal((await service.stageMixedRelease({ ...input, expectedRevision: 5 })).expectedRevision, 5);
  await current.packages.checkBeforeClaim(input.batchId, d1Database(ops));
  const status = store.catalogUpdate.mixed.begin({ batchId: input.batchId, ...stored });
  assert.equal(status.phase, 'staging');
  assert.equal(status.readyCount, 1);
  assert.equal(status.futureCount, 0);
});

for (const suspension of ['version check', 'journal write']) {
  test('retirement drains a pending mixed ' + suspension + ' and cold stale RPCs cannot recreate the ledger', async t => {
    const { context, env, ops, pending, restart, service } = fixture(t);
    const receipt = await service.stageMixedRelease(request());
    const stale = parseEthereumRevealDeployment(ops.prepare('SELECT * FROM ethereum_reveal_deployments').get()!);
    const object = restart();
    const release = Promise.withResolvers<void>();
    const kv = new Map<string, unknown>();
    const empty = new DatabaseSync(':memory:');
    t.after(() => empty.close());
    const coldSql: RevealSql = { exec(query, ...bindings) {
      const rows = empty.prepare(query).all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
      return { toArray: () => rows as never[] };
    } };
    let blocked = false, purged = false, writes = 0, publishers = 0;
    const wait = () => { blocked = true; return release.promise; };
    const prepare = env.OPS_DB.prepare.bind(env.OPS_DB);
    if (suspension === 'version check') {
      env.OPS_DB.prepare = query => {
        const statement = prepare(query);
        if (!query.includes('FROM ethereum_reveal_catalog_versions')) return statement;
        return { bind: (...values: unknown[]) => ({ first: async () => {
          const row = await statement.bind(...values).first();
          await wait();
          return row;
        } }) } as D1PreparedStatement;
      };
    }
    Object.assign(context, { blockConcurrencyWhile: async (fn: () => Promise<void>) => fn() });
    Object.assign(context.storage, {
      list: async () => kv,
      put: async (key: string, value: unknown) => {
        if (suspension === 'journal write') await wait();
        assert.equal(purged, false);
        writes++;
        kv.set(key, value);
      },
      deleteAlarm: async () => {},
      deleteAll: async () => {
        purged = true;
        kv.clear();
        Object.assign(context.storage, { sql: coldSql });
      },
    });
    const replacement = '0x' + 'aa'.repeat(20);
    Object.assign(env, {
      ETHEREUM_111K_CHAIN_ID: '11155111', ETHEREUM_111K_CONTRACT_ADDRESS: replacement,
      COMMERCE_DB: { prepare: () => ({ first: async () => ({ paused: 0, revision: 1, paused_at_ms: null, chain_id: 11155111,
        contract_address: replacement, reset_guard_id: null, last_reset_id: null, updated_at_ms: 1 }) }) },
      ETHEREUM_REVEAL_PUBLISHER: { getByName: () => ({ drainRetired: async () => { publishers++; } }) },
    });
    const begin = assert.rejects(object.mixedAllocationOperation(stale, { ...receipt, action: 'begin' }), { code: 'unavailable' });
    const queued = assert.rejects(object.mixedAllocationOperation(stale, { ...receipt, action: 'status' }), { code: 'unavailable' });
    const retired = { deploymentId: deployment.deploymentId, expectedRevision: 5 };
    let purge: ReturnType<typeof object.purgeRetired> | undefined;
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(blocked, true);
      ops.prepare(`INSERT INTO ethereum_reveal_deployments(deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,
        deployment_block,catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
        SELECT 'replacement',drop_id,chain_id,?,'https://cdn.mons.shop/111k-sepolia/replacement/',deployment_block,
          catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms
        FROM ethereum_reveal_deployments WHERE deployment_id=?`).run(replacement, deployment.deploymentId);
      ops.prepare("UPDATE ethereum_reveal_deployments SET state='paused',revision=4 WHERE deployment_id=?").run(deployment.deploymentId);
      ops.prepare(`UPDATE ethereum_reveal_deployments SET retired_at_ms=1,replacement_deployment_id='replacement',revision=5
        WHERE deployment_id=?`).run(deployment.deploymentId);
      purge = object.purgeRetired(retired);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(publishers, 2);
      assert.equal(purged, false);
      await assert.rejects(object.mixedAllocationOperation(stale, { ...receipt, action: 'status' }), { code: 'unavailable' });
      release.resolve();
      await Promise.all([begin, queued]);
      assert.equal((await purge).storageEmpty, true);
      assert.equal(writes, suspension === 'journal write' ? 1 : 0);
      for (const action of ['status', 'begin']) {
        const cold = restart();
        await assert.rejects(cold.mixedAllocationOperation(stale, { ...receipt, action }), { code: 'unavailable' });
        assert.equal((await cold.inspectRetired(retired)).storageEmpty, true);
      }
      assert.equal(ops.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_catalog_versions').get()!.n, 1);
    } finally {
      release.resolve();
      await Promise.allSettled([begin, queued, purge, ...pending]);
    }
  });
}

test('a successor waits for Drifella V hatch and crate amendments before claiming the registry', async t => {
  const { sql, ledger, ops, current, reader, store, mixed, batchId, service, successor, amend, targets, egg } = await legacyDrifella(t);
  ops.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=9');
  ops.prepare('UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=? WHERE batch_id=?')
    .run(mixedAllocationHash(mixed.verify(batchId)), batchId);
  const next = structuredClone(successor);
  Object.assign(next.definition, { batchId: 'next-ordinary', predecessor: next.definition.target, groups: [], ordinaryCount: 1 });
  const receipt = await service.stageMixedRelease({ ...request(next), expectedRevision: current().revision });
  const saved = new Map<string, unknown>();
  const storage = { get: async (key: string) => saved.get(key),
    put: async (key: string, value: unknown) => { saved.set(key, value); } } as unknown as DurableObjectStorage;
  const operation = new EthereumMixedAllocationOperation({ sql, db: d1Database(ops), storage,
    operations: () => { throw new Error('Stopped after registry claim'); } },
    { batchId: receipt.batchId, ...reader().packages.get(receipt.batchId)! });
  const begin = () => operation.run({ ...receipt, action: 'begin' });
  const blocked = async () => {
    await assert.rejects(begin(), /Drifella V publication/);
    assert.equal(saved.size, 0);
    assert.equal(current().catalogUpdateId, null);
    assert.equal(current().revision, receipt.expectedRevision);
  };
  for (const target of targets) {
    assert.equal(amend([target]).queued, 1);
    await blocked();
    const [job] = store.claimPublications(Date.now());
    assert.equal(job.token_id, target.tokenId);
    store.completePublications([{ job, status: 'conflict' }], Date.now());
    await blocked();
    assert.equal(amend([target], { verified: new Set([target.tokenId]), replayOnly: true }).queued, 1);
    const [retry] = store.claimPublications(Date.now());
    await blocked();
    store.completePublications([{ job: retry, status: 'published' }], Date.now());
    const table = reader().ownerHatching.token(target.tokenId) ? 'owner_hatching_publication' : 'publication';
    ledger.exec('SAVEPOINT stale_publication');
    ledger.prepare(`UPDATE ${table} SET metadata_revision=metadata_revision-1 WHERE token_id=?`).run(target.tokenId);
    await blocked();
    ledger.exec('ROLLBACK TO stale_publication; RELEASE stale_publication');
  }
  ledger.prepare("UPDATE owner_hatching_publication SET status='pending',next_check_ms=0 WHERE token_id=?").run(egg.tokenId);
  assert.equal(store.claimPublications(Date.now())[0]?.token_id, egg.tokenId);
  await assert.rejects(begin(), /Stopped after registry claim/);
  assert.equal(current().catalogUpdateId, receipt.batchId);
});
