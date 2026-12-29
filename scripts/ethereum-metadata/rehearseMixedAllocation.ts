import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mixedAllocationControlMain } from '../ops/ethereumMixedAllocationControl.ts';
import { parseEthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { mixedAllocationHash, mixedReleaseBlockData, mixedReleaseBlockHash, validateMixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, type MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { buildEthereumRevealRegistration } from '../ops/ethereumRevealControl.ts';
import { ethereumSignerAddress, personalMessageHash, signDigest } from '../../shared/ethereum/crypto.ts';
import { ETHEREUM_OWNER_HATCHING_MESSAGE } from '../../shared/ethereum/ownerHatching.ts';
import { MIXED_ALLOCATION_DEFINITION_SHA256, MIXED_MAINNET_BATCH_ID } from '../../shared/ethereum/mixedAllocation20261117.ts';
import { mixedAllocationScope, type MixedAllocationMaintenanceResult } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import { getRevealCatalog, getSupportedRevealCatalogVersions } from '../../shared/ethereum/revealCatalogRegistry.ts';
import artworkTemplate from './templates/artwork.json';
import { inspectMixedAllocation } from './mixedAllocation.ts';
import { buildMixedReleasePackage, type MixedPackageInput } from './mixedReleasePackage.ts';
import { revealCatalogPackageHash } from '../../shared/ethereum/revealCatalogPackage.ts';
import { buildRevealCatalogHistory, encodeRevealCatalog } from './revealCatalogHistory.ts';

type Release = Awaited<ReturnType<typeof inspectMixedAllocation>>;
const ownerKey = `0x${'11'.repeat(32)}`;
type Inventory = { revision: number; free: number; reserved: number; frozen: number; freeEggs: number };
type Snapshot = { inventory: Inventory; fingerprint: string; ready: number; hatched: number };
type Stage = { metadataStaged: number; generationSeeded: number; phase: string };

async function createMixedFixture(release: MixedPackageInput) {
  const versions = new Set(release.definition.version === 1 ? ['111k-v8'] : getSupportedRevealCatalogVersions());
  versions.add(release.predecessor.catalogVersion);
  versions.delete(release.targetCatalog.catalogVersion);
  const ancestors = [...versions].map(version => {
    const catalog = version === release.predecessor.catalogVersion ? release.predecessor : getRevealCatalog(version);
    assert.ok(catalog, `Missing rehearsal catalog ${version}`);
    return catalog;
  });
  const legacy = release.definition.version === 1;
  const descriptor = legacy ? release.definition.target : release.definition.predecessor;
  const artists = release.predecessorArtists ?? mainnet111kArtists;
  const bindings: Record<string, unknown> = {
    'revealCatalog.json': descriptor,
    'revealCatalogCurrent.json': encodeRevealCatalog(legacy ? release.targetCatalog : release.predecessor, descriptor),
    'revealCatalogHistory.json': buildRevealCatalogHistory(ancestors.filter(catalog =>
      Number(catalog.catalogVersion.slice(6)) < Number(descriptor.catalogVersion.slice(6)))),
    'ownerHatchingCatalog.json': release.ownerSupplement,
    'mainnet111kArtists.json': artists.mapping.source,
    'mainnet111kArtistOverrides.json': artists.mapping.overrides,
    'collection-blocks.json': legacy ? release.collectionBlocks : { ...release.collectionBlocks,
      source: release.predecessor.source, ranges: mixedReleaseBlockData(release.collectionBlocks, descriptor).ranges,
      catalogs: release.collectionBlocks.catalogs.filter(entry =>
        Number(entry.catalogVersion.slice(6)) <= Number(descriptor.catalogVersion.slice(6))) },
  };
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const workerName = 'local-mixed-review';
  const output = await build({
    entryPoints: [resolve(root, 'cloud/workers/api/runtime-test/mixedAllocationFixtureWorker.ts')],
    define: { REHEARSAL_DEFINITION: JSON.stringify(release.definition) },
    bundle: true, write: false, target: 'es2022', platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'],
    plugins: [{
      name: 'local-candidate-catalog', setup(plugin) {
        plugin.onLoad({ filter: /\.json$/ }, args => {
          const name = basename(args.path);
          if (Object.hasOwn(bindings, name)) return { loader: 'json', contents: JSON.stringify(bindings[name]) };
        });
      }
    }]
  });
  const options = (restart: number): MiniflareOptions => ({
    log: new Log(LogLevel.WARN), workers: [{
      config: {
        name: workerName, compatibilityDate: '2026-08-08',
        compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
        manifest: { mainModule: 'fixture.mjs', modulesRoot: root, modules: { 'fixture.mjs': { type: 'esm', contents: `${output.outputFiles[0].text}\nvoid ${restart};` } } },
        env: {
          POOL: { type: 'durable-object', worker: workerName, exportName: 'LocalMixedPool' },
          ETHEREUM_REVEAL: { type: 'durable-object', worker: workerName, exportName: 'LocalMixedPool' },
          ETHEREUM_REVEAL_PUBLISHER: { type: 'durable-object', worker: workerName, exportName: 'LocalPublisher' }, OPS_DB: { type: 'd1', name: 'local-mixed-ops' },
          ETHEREUM_REVEAL_METADATA: { type: 'r2', name: 'local-mixed-metadata' },
          DEFINITION: { type: 'text', value: JSON.stringify(release.definition) }, WALLET: { type: 'text', value: ethereumSignerAddress(ownerKey) }
        },
        exports: { LocalPublisher: { type: 'durable-object', storage: 'sqlite' }, LocalMixedPool: { type: 'durable-object', storage: 'sqlite' } },
      }
    }]
  });
  let runtimeRevision = 0;
  const runtime = new Miniflare(options(runtimeRevision));
  const request = async <T = Stage>(path: string, body: object = {}, fixture = 'full'): Promise<T> => {
    const response = await runtime.dispatchFetch(`https://fixture.test/${path}?fixture=${fixture}`, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const restart = () => runtime.setOptions(options(++runtimeRevision));
  return { request, runtime, restart, root };
}

async function fixtureRegistry(runtime: Miniflare, root: string) {
  const db = await runtime.getD1Database('OPS_DB');
  for (const migration of ['0009_ethereum_reveal_deployments', '0011_ethereum_reveal_retirement', '0012_ethereum_reveal_catalog_updates',
    '0013_mixed_allocation_revisions', '0041_reveal_catalog_packages']) {
    const sql = await readFile(resolve(root, `cloud/workers/api/ops-migrations/${migration}.sql`), 'utf8');
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  return db;
}

export async function rehearsePreparedMixedRelease(release: MixedPackageInput) {
  const { definition } = release;
  if (definition.version !== 2) throw new Error('Reusable rehearsal requires a prepared mixed release.');
  const pkg = buildMixedReleasePackage(release);
  const packageSha256 = revealCatalogPackageHash(pkg);
  const { runtime, root, request, restart } = await createMixedFixture(release);
  const dir = await mkdtemp(join(tmpdir(), 'mixed-rehearsal-'));
  try {
    const scope = mixedAllocationScope(definition);
    const db = await fixtureRegistry(runtime, root);
    const templateJson = JSON.stringify(artworkTemplate);
    const upgraded = definition.originCatalogVersion !== definition.predecessor.catalogVersion;
    await db.prepare(buildEthereumRevealRegistration({ ...scope, dropId: scope.chainId === 1 ? '111k' : '111k_devnet',
      catalogVersion: definition.originCatalogVersion, templateJson,
      templateSha256: createHash('sha256').update(templateJson).digest('hex') })).run();
    await db.prepare(`UPDATE ethereum_reveal_deployments SET state='active',revision=2,provisioned_at_ms=2,activated_at_ms=3,
      catalog_update_id=?,catalog_update_started_at_ms=?`).bind(upgraded ? 'local-base' : null, upgraded ? 2 : null).run();
    if (upgraded) await db.prepare(`UPDATE ethereum_reveal_deployments SET revision=3,catalog_revision=1,effective_catalog_version=?,
      effective_catalog_sha256=?,catalog_update_id=NULL,catalog_update_started_at_ms=NULL`)
      .bind(definition.predecessor.catalogVersion, definition.predecessor.manifestSha256).run();
    assert.deepEqual(await request<unknown>('seed'), {
      artistsSha256: (release.predecessorArtists ?? mainnet111kArtists).sha256,
      collectionBlocksSha256: mixedReleaseBlockHash(release.collectionBlocks, definition.predecessor),
    });
    await request('seed-metadata');
    const assignments = await request<string>('assignment-fingerprint');
    const identity = { batchId: scope.batchId, deploymentId: scope.deploymentId, expectedRevision: upgraded ? 3 : 2,
      definitionSha256: mixedAllocationHash(definition), packageSha256 };
    await assert.rejects(request('stage-package', { ...identity, packageSha256: '0'.repeat(64), pkg }), /checksum/);
    assert.deepEqual(await request('stage-package', { ...identity, pkg }), identity);
    await restart();
    assert.deepEqual(await request('stage-package', { ...identity, pkg }), identity);
    let localTime = 0;
    const drive = (action: 'apply' | 'verify') => mixedAllocationControlMain([action, '--write', '--deployment-id', scope.deploymentId,
      '--batch-id', scope.batchId, '--package-sha256', packageSha256, '--expected-revision', String(identity.expectedRevision),
      '--journal', join(dir, 'journal.json')], {
      installed: () => ({ definition, targetCatalog: release.targetCatalog }),
      registry: async () => parseEthereumRevealDeployment((await (await runtime.getD1Database('OPS_DB')).prepare('SELECT * FROM ethereum_reveal_deployments').first())!),
      preflight: async () => ({ mediaObjects: 0, traitSources: 0, checkedAt: new Date().toISOString(), definitionSha256: mixedAllocationHash(definition) }),
      transport: async input => {
        if (input.action === 'verify') await request('publish-page');
        return request(`operation/${input.action}`, { expectedRevision: input.expectedRevision, definitionSha256: input.definitionSha256, packageSha256: input.packageSha256 });
      },
      sleep: async ms => { if (ms > 2000) { await request('advance-clock'); localTime += 300_001; } },
      now: () => Date.now() + localTime,
    });
    const result = await drive('apply');
    assert.ok(result.complete && result.hatched === 0);
    assert.equal(result.remainingCleanup, 0);
    await restart();
    const registry = await runtime.getD1Database('OPS_DB');
    const pending = await registry.prepare(`SELECT batch_id, package_sha256, expected_revision, catalog_revision
      FROM ethereum_reveal_release_proofs WHERE deployment_id=? AND checkpoint_sha256 IS NULL`).bind(scope.deploymentId).first();
    assert.deepEqual(pending, { batch_id: scope.batchId, package_sha256: packageSha256,
      expected_revision: identity.expectedRevision, catalog_revision: result.catalogRevision });
    await assert.rejects(registry.prepare(`UPDATE ethereum_reveal_deployments
      SET catalog_update_id='next-release',catalog_update_started_at_ms=1,revision=revision+1`).run(), /finish verification/);
    await request('verify-package', { packageSha256 });
    const verification = await drive('verify');
    assert.ok(verification.complete && !verification.verificationInProgress && verification.remainingCleanup === 0);
    assert.equal(verification.verificationPasses, result.verificationPasses + 1);
    assert.equal(await request<string>('assignment-fingerprint'), assignments);
    if (result.grailCount) {
      const digest = personalMessageHash(ETHEREUM_OWNER_HATCHING_MESSAGE);
      await assert.rejects(request('claim-package', { signature: signDigest(`0x${'22'.repeat(32)}`, digest) }), /current token owner/);
      await request('claim-package', { signature: signDigest(ownerKey, digest) });
    }
    await registry.prepare('UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=? WHERE package_sha256=?')
      .bind(mixedAllocationHash({ rehearsal: verification.verificationPasses }), packageSha256).run();
    assert.equal(await registry.prepare('SELECT COUNT(*) FROM ethereum_reveal_release_proofs WHERE checkpoint_sha256 IS NULL')
      .first('COUNT(*)'), 0);
    return { runtime: 'local Miniflare with SQLite, D1, R2 and simulated chain and traits', batchId: scope.batchId,
      ready: result.readyCount, preassigned: result.grailCount, future: result.futureCount,
      supply: result.generationSeeded, published: result.published, verificationPasses: result.verificationPasses };
  } finally {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function rehearseMixedBundle(bundle: string) {
  const definition: unknown = JSON.parse(await readFile(join(bundle, 'definition.json'), 'utf8'));
  validateMixedAllocationDefinition(definition);
  if (definition.version === 1) {
    if (mixedAllocationHash(definition) !== MIXED_ALLOCATION_DEFINITION_SHA256) throw new Error('Unrecognized historical mixed release.');
    const release = await inspectMixedAllocation(join(bundle, 'original-input.json'));
    if (mixedAllocationHash(release.definition) !== MIXED_ALLOCATION_DEFINITION_SHA256) throw new Error('Historical mixed source does not reproduce its release.');
    return rehearseMixedAllocation(release);
  }
  const { readPreparedMixedRelease } = await import('./mixedAllocation.ts');
  return rehearsePreparedMixedRelease(await readPreparedMixedRelease(bundle));
}

async function rehearseMixedAllocation(release: Release) {
  const { request, runtime, restart, root } = await createMixedFixture(release);
  const contractAddress = '0x08cded8258730bda384ff198001e47a1b50f7f9d';
  try {
    const db = await fixtureRegistry(runtime, root);
    const templateJson = JSON.stringify(artworkTemplate);
    await db.prepare(buildEthereumRevealRegistration({
      deploymentId: 'mainnet-v1', dropId: '111k', chainId: 1, contractAddress,
      metadataBaseUri: 'https://cdn.mons.shop/111k/', deploymentBlock: 26387160, catalogVersion: '111k-v8', templateJson,
      templateSha256: createHash('sha256').update(templateJson).digest('hex')
    })).run();
    await db.prepare("UPDATE ethereum_reveal_deployments SET state='active',revision=2,provisioned_at_ms=2,activated_at_ms=3,catalog_update_id='fixture-v9',catalog_update_started_at_ms=2 WHERE deployment_id='mainnet-v1'").run();
    await db.prepare('UPDATE ethereum_reveal_deployments SET revision=3,catalog_revision=1,effective_catalog_version=?,effective_catalog_sha256=?,catalog_update_id=NULL,catalog_update_started_at_ms=NULL')
      .bind(release.definition.predecessor.catalogVersion, release.definition.predecessor.manifestSha256).run();
    const registry = async () => (await runtime.getD1Database('OPS_DB')).prepare('SELECT state,revision,catalog_update_id,catalog_revision FROM ethereum_reveal_deployments').first();
    const failTransition = async (condition: string) => (await runtime.getD1Database('OPS_DB')).prepare(`CREATE TRIGGER fixture_registry_failure BEFORE UPDATE ON ethereum_reveal_deployments
      WHEN ${condition} BEGIN SELECT RAISE(ABORT,'fixture registry failure'); END`).run();
    const unlock = async () => (await runtime.getD1Database('OPS_DB')).prepare('DROP TRIGGER fixture_registry_failure').run();
    const original = await request<Inventory>('seed');
    await request('seed-metadata');
    assert.equal(original.revision, 1);
    const firstAttempt = { expectedRevision: 3 };
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/status', firstAttempt)).phase, 'unstarted');
    await db.prepare(`CREATE TRIGGER fixture_registry_failure BEFORE UPDATE ON ethereum_reveal_deployments
      WHEN NEW.catalog_update_id IS NOT NULL BEGIN
        UPDATE ethereum_reveal_deployments SET revision=revision+1 WHERE deployment_id=OLD.deployment_id;
        SELECT RAISE(IGNORE); END`).run();
    await assert.rejects(request('operation/begin', firstAttempt), /registry transition needs retry/);
    assert.deepEqual(await registry(), { state: 'active', revision: 4, catalog_update_id: null, catalog_revision: 1 });
    await assert.rejects(request('operation/begin', firstAttempt), /Initial mixed claim lost/);
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/status')).phase, 'unstarted');
    await unlock();
    await restart();
    await request('operation/begin');
    assert.deepEqual(await registry(), { state: 'active', revision: 5, catalog_update_id: MIXED_MAINNET_BATCH_ID, catalog_revision: 1 });
    const draw = await request<string>('draw-fingerprint');
    await restart();
    await request('begin-reordered');
    assert.equal(await request('draw-fingerprint'), draw);
    let operation = await request<MixedAllocationMaintenanceResult>('operation/scan');
    assert.equal(operation.scanned, 100);
    await request('reorg');
    await assert.rejects(request('operation/scan'), /Ethereum changed while reading your items/);
    operation = await request('operation/refresh-scan');
    assert.equal(operation.scanned, 0);
    while (operation.phase === 'scanning') operation = await request('operation/scan');
    assert.equal(operation.candidates, 429);
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/stage')).staged, 8);
    assert.equal((await request('traits', { offset: 0 })).metadataStaged, 128);
    await restart();
    assert.equal((await request('traits', { offset: 0 })).metadataStaged, 128);
    const totalNew = release.definition.groups.reduce((sum, group) => sum + group.lastId - group.firstId + 1, 0);
    for (let offset = 128; offset < totalNew; offset += 128) {
      assert.equal((await request('traits', { offset })).metadataStaged, Math.min(offset + 128, totalNew));
    }
    let stage = await request('inventory');
    assert.ok(stage.generationSeeded > 0 && stage.generationSeeded < 111111);
    await restart();
    assert.equal((await request<Inventory>('stage-traffic')).revision, 1);
    while (stage.generationSeeded < 111111) {
      const prior = stage.generationSeeded;
      stage = await request('inventory');
      assert.ok(stage.generationSeeded > prior);
    }
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/stage')).phase, 'prepared');
    await restart();
    assert.equal(await request('draw-fingerprint'), draw);
    await request('reserve-raced-egg');
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/activate')).phase, 'activating');
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/activate')).activationChecked, 100);
    const firstCandidates = await request<string>('activation-draw');
    await request('reorg');
    await assert.rejects(request('operation/activate'), /Ethereum changed while reading your items/);
    const attemptedCandidates = await request<string>('activation-draw');
    assert.notEqual(attemptedCandidates, firstCandidates);
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/refresh-activation')).activationChecked, 0);
    assert.equal(await request('activation-draw'), attemptedCandidates);
    await restart();
    for (let pages = 1; pages <= 4; pages++) {
      assert.equal((await request<MixedAllocationMaintenanceResult>('operation/activate')).activationChecked, pages * 100);
    }
    const before = await request<Snapshot>('snapshot');
    assert.equal(before.ready, 0);
    await assert.rejects(request('too-few-minted'), /candidate|minted|owner|eligible/i);
    assert.deepEqual(await request('snapshot'), before);
    await assert.rejects(request('interrupt-activation'), /fixture activation interruption/);
    assert.deepEqual(await request('snapshot'), before);
    await request('redeem-selected');
    await restart();
    const refill = await request<MixedAllocationMaintenanceResult>('operation/activate');
    assert.equal(refill.phase, 'activating');
    assert.equal(refill.activationSelected, 423);
    assert.deepEqual(await request('snapshot'), before);
    await failTransition('NEW.catalog_revision>OLD.catalog_revision');
    await assert.rejects(request('operation/activate'), /fixture registry failure/);
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/status')).phase, 'publishing');
    assert.deepEqual(await registry(), { state: 'active', revision: 5, catalog_update_id: MIXED_MAINNET_BATCH_ID, catalog_revision: 1 });
    await unlock();
    await restart();
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/activate')).phase, 'publishing');
    assert.deepEqual(await registry(), { state: 'active', revision: 6, catalog_update_id: MIXED_MAINNET_BATCH_ID, catalog_revision: 2 });
    const activated = await request<Snapshot>('snapshot');
    assert.equal(activated.inventory.revision, 2);
    assert.equal(activated.ready, 424);
    assert.equal(activated.hatched, 0);
    assert.equal(activated.fingerprint, before.fingerprint);
    assert.equal(before.inventory.freeEggs - activated.inventory.freeEggs, 6162);
    assert.equal(activated.inventory.reserved, before.inventory.reserved);
    assert.equal(activated.inventory.frozen, before.inventory.frozen);
    await request('assert-allocation');
    await restart();
    await request('activate');
    assert.deepEqual(await request('snapshot'), activated);
    await assert.rejects(request('changed-activation-replay'), /replay changed/);
    assert.deepEqual(await request('snapshot'), activated);
    await request('crate-claim');
    await request('legacy-claim');
    const digest = personalMessageHash(ETHEREUM_OWNER_HATCHING_MESSAGE);
    const signature = signDigest(ownerKey, digest);
    const other = signDigest(`0x${'22'.repeat(32)}`, digest);
    const beforeUnauthorized = await request('snapshot');
    await assert.rejects(request('owner-claim', { kind: 'animated', signature: other }), /current token owner/);
    assert.deepEqual(await request('snapshot'), beforeUnauthorized);
    type Publication = { cratePublished: boolean; published: number; ready: number; hatched: number; conflicts: number };
    let publication = await request<Publication>('publish-page');
    for (let page = 0; page < 256 && (!publication.cratePublished || publication.published < 424); page++) publication = await request('publish-page');
    assert.deepEqual([publication.published, publication.ready, publication.hatched, publication.conflicts], [424, 424, 0, 0]);
    assert.ok(publication.cratePublished);
    await restart();
    await request('crate-metadata');
    for (let page = 0; page < Math.floor(424 / 16); page++) {
      operation = await request('operation/verify');
      assert.equal(operation.verificationInProgress, true);
    }
    const claim = await request<string>('owner-claim', { kind: 'animated', signature });
    assert.equal(await request('owner-claim', { kind: 'animated', signature }), claim);
    while ((await request<Publication>('publish-page')).published < 424) {}
    await restart();
    operation = await request('operation/verify');
    assert.equal(operation.verificationPasses, 1);
    assert.equal(operation.verificationInProgress, false);
    assert.equal(operation.phase, 'observing');
    await assert.rejects(request('operation/complete'), /scheduler interval/);
    await request('advance-clock');
    operation = await request('operation/verify');
    while (operation.verificationInProgress) operation = await request('operation/verify');
    assert.equal(operation.published, 424);
    assert.equal(operation.verificationPasses, 2);
    const painting = await request<string>('owner-claim', { kind: 'painting', signature });
    while ((await request<Publication>('publish-page')).published < 424) {}
    await restart();
    operation = await request('operation/complete');
    assert.equal(operation.complete, false);
    assert.equal(operation.verificationInProgress, true);
    assert.equal(operation.retrying, 0);
    assert.equal(await request('owner-claim', { kind: 'painting', signature }), painting);
    await restart();
    operation = await request('operation/verify');
    assert.equal(operation.verificationInProgress, false);
    assert.equal(operation.verificationPasses, 2);
    await failTransition('NEW.catalog_update_id IS NULL');
    await assert.rejects(async () => {
      for (let page = 0; page < 1000 && !operation.complete; page++) operation = await request('operation/complete');
    }, /fixture registry failure/);
    assert.deepEqual(await registry(), { state: 'active', revision: 6, catalog_update_id: MIXED_MAINNET_BATCH_ID, catalog_revision: 2 });
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/status')).complete, false);
    await unlock();
    await restart();
    operation = await request('operation/complete', { signature });
    assert.equal(operation.complete, true);
    assert.equal(operation.phase, 'complete');
    assert.equal(operation.verificationInProgress, true);
    assert.equal(operation.hatched, 3);
    assert.deepEqual(await registry(), { state: 'active', revision: 7, catalog_update_id: null, catalog_revision: 2 });
    await restart();
    assert.equal((await request<Publication>('publish-page')).published, 424);
    operation = await request('operation/verify', { expectedReads: 1 });
    assert.equal(operation.complete, true);
    assert.equal(operation.verificationInProgress, false);
    assert.equal(operation.verificationPasses, 2);
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/complete')).complete, true);
    const audit = await request<{ verification_passes: number }>('complete-audit');
    assert.equal(audit.verification_passes, 2);
    const final = await request<Snapshot>('snapshot');
    assert.deepEqual([final.ready, final.hatched], [421, 3]);
    await request('advance-clock');
    for (let offset = 0; offset < 424; offset += 16) {
      operation = await request('operation/verify', { expectedReads: Math.min(16, 424 - offset) });
      assert.equal(operation.verificationInProgress, offset + 16 < 424);
    }
    assert.equal(operation.verificationPasses, 3);
    await request('complete-audit');
    const next = await request<{ catalogVersion: string; manifestSha256: string }>('later-catalog');
    const laterDb = await runtime.getD1Database('OPS_DB');
    await laterDb.prepare("UPDATE ethereum_reveal_deployments SET revision=8,catalog_update_id='fixture-next',catalog_update_started_at_ms=8").run();
    await laterDb.prepare('UPDATE ethereum_reveal_deployments SET revision=9,catalog_revision=3,effective_catalog_version=?,effective_catalog_sha256=?')
      .bind(next.catalogVersion,next.manifestSha256).run();
    await restart();
    const laterRegistry = await registry();
    assert.equal((await request<MixedAllocationMaintenanceResult>('operation/status')).complete, true);
    do { operation = await request('operation/verify'); } while (operation.verificationInProgress);
    assert.equal(operation.verificationPasses, 4);
    assert.equal(operation.catalogUpdateId, 'fixture-next');
    await assert.rejects(request('operation/complete'), /registry owner, catalog, or revision changed/);
    assert.deepEqual(await registry(), laterRegistry);
    await request('seed', {}, 'limited');
    const enough = await request<Inventory>('near-capacity', {}, 'limited');
    assert.equal(enough.freeEggs, 6162);
    await request('capacity-before-begin', {}, 'limited');
    assert.deepEqual(await request('inventory-only', {}, 'limited'), enough);
    await request('operation/begin', {}, 'limited');
    for (let offset = 0; offset < totalNew; offset += 128) await request('traits', { offset }, 'limited');
    let seeded = 0;
    while (seeded < 111111) {
      const next = (await request('inventory', {}, 'limited')).generationSeeded;
      assert.ok(next > seeded);
      seeded = next;
    }
    await request('seal', {}, 'limited');
    await request('reserve-raced-egg', {}, 'limited');
    const limited = await request<Inventory>('inventory-only', {}, 'limited');
    assert.equal(limited.freeEggs, 6161);
    await assert.rejects(request('capacity-activate', {}, 'limited'), /free egg/i);
    assert.deepEqual(await request('inventory-only', {}, 'limited'), limited);
    await request('late-claim-after-free-slot-swap', {}, 'limited');
    let cancellation = await request<{ cancelled: boolean; remaining: number }>('cancel', {}, 'limited');
    while (cancellation.remaining) {
      const next = await request<typeof cancellation>('cancel', {}, 'limited');
      assert.ok(next.remaining < cancellation.remaining);
      cancellation = next;
    }
    assert.equal(cancellation.cancelled, true);
    assert.deepEqual(await request('inventory-only', {}, 'limited'), limited);
    return { runtime: 'local Miniflare with SQLite, D1 and R2', batchId: MIXED_MAINNET_BATCH_ID,
      ready: activated.ready, preassigned: release.summary.ownerCount, future: before.inventory.freeEggs - activated.inventory.freeEggs,
      supply: activated.inventory.free + activated.inventory.reserved + activated.inventory.frozen,
      published: publication.published, verificationPasses: audit.verification_passes };
  } finally { await runtime.dispose(); }
}
