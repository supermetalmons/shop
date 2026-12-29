import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runMixedRelease } from '../../scripts/ethereum-metadata/mixedReleaseRun.ts';
import { buildMixedReleasePackage } from '../../scripts/ethereum-metadata/mixedReleasePackage.ts';
import { bundledCollectionBlocks } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { getRevealCatalog } from '../../shared/ethereum/revealCatalogRegistry.ts';
import { mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import ownerSupplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { validateOwnerHatchingCatalog } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { mixedBundleFiles } from '../../scripts/ethereum-metadata/mixedReleaseRunJournal.ts';
import { mixedAllocationControlMain } from '../../scripts/ops/ethereumMixedAllocationControl.ts';
import { discoverMixedArtifacts } from '../../scripts/shared/ethereumMixedReleaseArtifacts.ts';
import { externalMixedBundles } from '../../scripts/shared/ethereumMixedReleaseLocations.ts';
import { getInstalledMixedAllocation } from '../../shared/ethereum/installedMixedAllocation.ts';
import type { MixedAllocationMaintenanceResult } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import type { EthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { mixedAllocationCounts, mixedAllocationHash, mixedReleaseBlockHash } from '../../shared/ethereum/revealMixedAllocation.ts';

type Dependencies = NonNullable<Parameters<typeof runMixedRelease>[1]>;

async function fixture(t: TestContext, sepolia = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'test-mixed-run-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const locationRoot = join(dir, 'repository');
  await mkdir(locationRoot);
  const bundle = join(dir, 'bundle');
  const path = join(dir, 'application.json');
  const { definition: mainnet, targetCatalog } = getInstalledMixedAllocation('mainnet-mixed-v11-20261119');
  assert.ok(mainnet.version === 2);
  const definition = sepolia ? { ...mainnet, deploymentId: 'test', chainId: 11155111,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/test/' } : mainnet;
  const { batchId, deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock } = definition;
  const counts = mixedAllocationCounts(definition);
  const { readyCount, futureCount, preassignedCount, totalCount } = counts;
  const definitionSha256 = mixedAllocationHash(definition);
  const predecessor = getRevealCatalog(definition.predecessor.catalogVersion)!;
  const owners: unknown = ownerSupplement;
  validateOwnerHatchingCatalog(owners);
  const pkg = buildMixedReleasePackage({ definition, predecessor, targetCatalog, collectionBlocks: bundledCollectionBlocks, ownerSupplement: owners });
  const packageSha256 = mixedAllocationHash(pkg);
  const approval = ['--expected-revision', '9', '--definition-sha256', definitionSha256, '--package-sha256', packageSha256];
  const resume = ['--bundle', bundle, '--write', ...(sepolia ? [] : ['--deployment-id', deploymentId])];
  const approve = [...resume, ...approval];
  const prepare = ['--bundle', bundle];
  const supplied = ['policy', 'source', 'source', 'gif-receipt'];
  for (const [index, kind] of supplied.entries()) {
    const source = join(dir, String(index));
    await writeFile(source, kind === 'policy' ? JSON.stringify({ batchId, deploymentId, chainId, contractAddress, metadataBaseUri }) : kind + '-' + index);
    prepare.push('--' + kind, source);
  }
  const registry: EthereumRevealDeployment = {
    deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, dropId: sepolia ? '111k_devnet' : '111k',
    catalogVersion: definition.originCatalogVersion, templateJson: '{}', templateSha256: 'a'.repeat(64), state: 'active',
    revision: 9, createdAtMs: 1, updatedAtMs: 3, activatedAtMs: 3, provisionedAtMs: 2, lastError: null,
    effectiveCatalogVersion: definition.predecessor.catalogVersion, effectiveCatalogSha256: definition.predecessor.manifestSha256,
    catalogRevision: 3, catalogUpdateId: null,
  };
  const progress: MixedAllocationMaintenanceResult = {
    deploymentId, batchId, phase: 'unstarted', readyCount, grailCount: preassignedCount, candidates: readyCount, scanned: readyCount,
    total: readyCount, staged: totalCount, generationSeeded: 111111, futureCount, activationChecked: readyCount, activationSelected: readyCount,
    published: readyCount, hatched: 0, retrying: 0, conflicts: 0, pendingEnrichment: 0, failedEnrichment: 0, verificationPasses: 0,
    verificationInProgress: false, observationUntilMs: 10, retryAfterMs: 1, complete: false, registryRevision: 9, catalogRevision: 3,
    catalogUpdateId: null, targetVersion: definition.target.catalogVersion, targetSha256: definition.target.manifestSha256, sourceSha256: definition.sourceSha256,
  };
  const steps: string[] = [];
  let expectedRevision = 9;
  const media = { definitionSha256, mediaObjects: totalCount, traitSources: totalCount, checkedAt: new Date().toISOString() };
  const stop = new Set<string>();
  function step(name: string) {
    steps.push(name);
    if (stop.delete(name)) throw new Error('Interrupted at ' + name);
  }
  function advanceIdleRevision() {
    assert.equal(progress.phase, 'unstarted');
    progress.registryRevision = registry.revision = ++expectedRevision;
  }
  const dependencies: Dependencies = {
    root: locationRoot,
    files: async (command, args) => {
      step(command);
      if (command === 'prepare') {
        const paths = args.flatMap((arg, index) => arg === '--source' ? [args[index + 1]] : []);
        assert.deepEqual(await Promise.all(paths.map(file => readFile(file, 'utf8'))), ['source-1', 'source-2']);
        assert.equal(await readFile(args[args.indexOf('--gif-receipt') + 1], 'utf8'), 'gif-receipt-3');
        await mkdir(bundle, { recursive: true });
        await writeFile(join(bundle, 'definition.json'), JSON.stringify(definition));
        await writeFile(join(bundle, 'catalog-package.json'), JSON.stringify(pkg, null, 2) + '\n', { mode: 0o600 });
        await writeFile(join(bundle, 'predecessor.json'), JSON.stringify(predecessor));
        await writeFile(join(bundle, 'collection-blocks.json'), JSON.stringify(bundledCollectionBlocks));
        for (const name of ['manifest', 'owner-supplement', 'source', 'original-input']) {
          await writeFile(join(bundle, name + '.json'), JSON.stringify({ name }), { mode: 0o600 });
        }
      } else if (command === 'promote') {
        assert.ok(args.includes('--write') && args.includes(definitionSha256));
        assert.equal(args[args.indexOf('--package-sha256') + 1], packageSha256);
        assert.equal(await readFile(args[args.indexOf('--template-file') + 1], 'utf8'), registry.templateJson);
      }
      return { definitionSha256, catalog: definition.target, sourceSha256: definition.sourceSha256, ...counts, mediaPreflight: media };
    },
    predecessor: async request => {
      step('predecessor');
      assert.deepEqual(request, { deploymentId, expectedRevision: registry.revision });
      return { ...request, chainId, contractAddress, catalogRevision: registry.catalogRevision!, ...definition.predecessor,
        collectionBlocksSha256: mixedReleaseBlockHash(bundledCollectionBlocks, definition.predecessor),
        artistsJson: JSON.stringify(mainnet111kArtists.mapping), artistsSha256: mainnet111kArtists.sha256 };
    },
    rehearse: async () => {
      step('rehearse');
      return { batchId, runtime: 'fixture', ready: readyCount, preassigned: preassignedCount, published: readyCount,
        future: futureCount, supply: 111111, verificationPasses: 2 };
    },
    prepare: async candidate => {
      assert.equal(candidate.packageSha256, steps.includes('package') ? packageSha256 : undefined);
      step('package');
      return { packageSha256 };
    },
    check: () => step('check'),
    availability: async (release, revision) => {
      assert.deepEqual(release, definition);
      assert.equal(revision, 3);
      step('availability');
      return 0;
    },
    stage: async candidate => {
      step('stage');
      assert.deepEqual(candidate, { bundle, definition, definitionSha256, expectedRevision, packageSha256 });
      return { packageSha256 };
    },
    control: {
      registry: async () => { step('registry'); return registry; },
      storefront: async () => { step('storefront'); return { ...registry, enabled: true }; },
      defaultJournalPath: path,
      installed: () => ({ definition, targetCatalog }),
      onProgress: () => {},
      preflight: async () => { step('preflight'); return media; },
      sleep: async () => {},
      transport: async request => {
        assert.equal(request.expectedRevision, expectedRevision);
        assert.equal(request.definitionSha256, definitionSha256);
        assert.equal(request.packageSha256, packageSha256);
        if (request.action === 'begin') {
          if (stop.has('initial-claim')) {
            advanceIdleRevision();
            step('initial-claim');
          }
          registry.revision = expectedRevision + 2;
          registry.catalogUpdateId = batchId;
          registry.effectiveCatalogVersion = definition.target.catalogVersion;
          registry.effectiveCatalogSha256 = definition.target.manifestSha256;
          registry.catalogRevision = 4;
          Object.assign(progress, { phase: 'publishing', registryRevision: registry.revision, catalogRevision: 4, catalogUpdateId: batchId });
        }
        if (request.action === 'verify') Object.assign(progress, { phase: 'observing', verificationPasses: 2 });
        if (request.action === 'complete') {
          registry.revision = expectedRevision + 3;
          registry.catalogUpdateId = null;
          Object.assign(progress, { phase: 'complete', complete: true, registryRevision: registry.revision, catalogUpdateId: null, remainingCleanup: 0 });
        }
        step('rpc-' + request.action);
        return { ...progress, privateAssignments: 'never emit' };
      },
    },
    finalize: async input => {
      step('finalize');
      assert.equal(input.expectedRevision, expectedRevision);
      assert.equal(input.sourceCatalogRevision, 3);
      assert.equal(input.packageSha256, packageSha256);
      assert.deepEqual(input.sources, [1, 2].map(index => ({
        path: join(bundle + '.run', 'source-' + (index + 1) + '.json'), sha256: hash('sha256', 'source-' + index),
      })));
      assert.deepEqual(input.applyMedia, media);
      assert.deepEqual(input.promotionMedia, media);
      assert.deepEqual(input.status, progress);
      return { directory: dir, definitionSha256, verifiedUtc: new Date().toISOString() };
    },
  };
  const run = (args: string[]) => runMixedRelease(args, dependencies);
  return { run, prepare, approve, resume, steps, stop, bundle, path, dir, dependencies, definitionSha256, packageSha256, progress, registry,
    advanceIdleRevision, locationRoot };
}

test('freeze the active predecessor, rehearse locally and resume publication on the original journal', async t => {
  const f = await fixture(t);
  const review = await f.run(f.prepare);
  assert.deepEqual(externalMixedBundles(f.locationRoot, review.deploymentId), []);
  assert.deepEqual(f.steps, ['prepare', 'registry', 'predecessor', 'rehearse', 'package']);
  assert.equal(review.phase, 'review');
  assert.ok('catalogChanges' in review && review.catalogChanges);
  assert.equal(review.catalogChanges.addedByFamily.paintings, 14);
  assert.equal(review.catalogChanges.artistMappingSha256, mainnet111kArtists.sha256);
  assert.doesNotMatch(JSON.stringify(review), /artistsJson|tokenId|assetId/);
  assert.equal(review.definitionSha256, f.definitionSha256);
  const path = join(f.bundle + '.run', 'journal.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await rm(join(f.dir, '1'));
  f.stop.add('rpc-begin');
  f.stop.add('finalize');
  await assert.rejects(f.run(f.approve), /Interrupted at rpc-begin/);
  const original = await readFile(f.path, 'utf8');
  assert.equal(JSON.parse(original).expectedRevision, 9);
  assert.equal(JSON.parse(original).packageSha256, f.packageSha256);
  const args = ['status', '--batch-id', review.batchId, '--deployment-id', review.deploymentId, '--journal', f.path];
  await assert.rejects(mixedAllocationControlMain([...args, '--package-sha256', '1'.repeat(64)], f.dependencies.control), /original journal revision/);
  assert.equal((await mixedAllocationControlMain(args, f.dependencies.control)).phase, 'publishing');
  await assert.rejects(f.run([...f.resume, '--expected-revision', '11']), /original deployment/);
  await assert.rejects(f.run([...f.resume, '--journal', join(f.dir, 'new')]), /original deployment/);
  await assert.rejects(f.run(f.resume), /Interrupted at finalize/);
  const done = await f.run(f.resume);
  assert.equal(done.phase, 'complete');
  assert.equal(done.packageSha256, f.packageSha256);
  const before = f.steps.slice();
  assert.deepEqual(await f.run(f.resume), done);
  assert.deepEqual(f.steps, before);
  assert.equal(await readFile(f.path, 'utf8'), original);
  assert.doesNotMatch(await readFile(path, 'utf8') + JSON.stringify(done), /privateAssignments|never emit/);
  for (const step of ['promote', 'check', 'stage', 'preflight', 'availability', 'rpc-begin', 'rpc-complete']) {
    assert.equal(f.steps.filter(entry => entry === step).length, 1, step);
  }
});

test('a fresh review needs matching active catalog support and never substitutes the checkout on a failed read', async t => {
  const f = await fixture(t);
  const read = f.dependencies.predecessor!;
  for (const changed of [{ deploymentId: 'another' }, { expectedRevision: 8 }, { catalogRevision: 2 }, { chainId: 11155111 },
    { contractAddress: '0x' + '2'.repeat(40) }, { catalogVersion: '111k-v9' }, { manifestSha256: '3'.repeat(64) },
    { collectionBlocksSha256: '4'.repeat(64) }, { artistsSha256: '5'.repeat(64) }]) {
    f.dependencies.predecessor = async request => ({ ...await read(request), ...changed });
    await assert.rejects(f.run(f.prepare), /predecessor/i);
  }
  f.dependencies.predecessor = async () => { throw new Error('Offline'); };
  await assert.rejects(f.run(f.prepare), /Offline/);
  assert.ok(!f.steps.includes('rehearse'));
  await assert.rejects(stat(join(f.bundle, 'predecessor-support.json')), { code: 'ENOENT' });
  f.dependencies.predecessor = read;
  assert.equal((await f.run(f.prepare)).phase, 'review');
});

test('an interrupted predecessor freeze can pin the original bytes after an idle registry revision change', async t => {
  const f = await fixture(t);
  f.stop.add('rehearse');
  await assert.rejects(f.run(f.prepare), /Interrupted at rehearse/);
  const path = join(f.bundle, 'predecessor-support.json');
  const journal = join(f.bundle + '.run', 'journal.json');
  const original = await readFile(path);
  const state = JSON.parse(await readFile(journal, 'utf8'));
  assert.equal(state.predecessorSupportSha256, hash('sha256', original));
  delete state.predecessorSupportSha256;
  await writeFile(journal, JSON.stringify(state, null, 2) + '\n');
  const resume = () => f.run(['--bundle', f.bundle]);
  f.advanceIdleRevision();
  const read = f.dependencies.predecessor!;
  const changed = structuredClone(mainnet111kArtists.mapping);
  changed.source['little swag'] = ['updated credit'];
  f.dependencies.predecessor = async request => ({ ...await read(request),
    artistsSha256: mixedAllocationHash(changed), artistsJson: JSON.stringify(changed) });
  await assert.rejects(resume, /conflicts with the frozen operation/);
  f.dependencies.predecessor = read;
  f.registry.catalogRevision = 4;
  await assert.rejects(resume, /conflicts with the frozen operation/);
  f.registry.catalogRevision = 3;
  assert.deepEqual(await readFile(path), original);
  await writeFile(path, JSON.stringify({ ...JSON.parse(original.toString()), expectedRevision: 11 }, null, 2) + '\n');
  await assert.rejects(resume, /revision/);
  await writeFile(path, '{}');
  await assert.rejects(resume, /predecessor/);
  assert.deepEqual(JSON.parse(await readFile(journal, 'utf8')), state);
  await writeFile(path, original);
  f.stop.add('rehearse');
  await assert.rejects(resume, /Interrupted at rehearse/);
  assert.deepEqual(await readFile(path), original);
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).predecessorSupportSha256, hash('sha256', original));
  f.dependencies.predecessor = async () => { throw new Error('Unexpected live read'); };
  f.dependencies.control!.registry = async () => { throw new Error('Unexpected registry read'); };
  assert.equal((await resume()).phase, 'review');
});

test('saved predecessor is pinned during rehearsal, reused offline and checked again before promotion', async t => {
  const f = await fixture(t);
  const read = f.dependencies.predecessor!;
  f.stop.add('rehearse');
  await assert.rejects(f.run(f.prepare), /Interrupted at rehearse/);
  f.dependencies.predecessor = async () => { throw new Error('Unexpected live read'); };
  const path = join(f.bundle, 'predecessor-support.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const original = await readFile(path);
  await writeFile(path, '{}');
  await assert.rejects(f.run(f.prepare), /Frozen predecessor changed/);
  await writeFile(path, original);
  const review = await f.run(f.prepare);
  assert.deepEqual(await f.run(['--bundle', f.bundle]), review);
  await rm(path);
  await assert.rejects(f.run(f.approve), /missing or invalid/);
  await writeFile(path, original, { mode: 0o600 });
  const correction = structuredClone(mainnet111kArtists.mapping);
  correction.source['little swag'] = ['corrected artist'];
  f.dependencies.predecessor = async request => ({ ...await read(request),
    artistsJson: JSON.stringify(correction), artistsSha256: mixedAllocationHash(correction) });
  await assert.rejects(f.run(f.approve), /changes existing artist credits/);
  assert.ok(!f.steps.includes('promote'));
  assert.equal(JSON.parse(await readFile(join(f.bundle + '.run', 'journal.json'), 'utf8')).approval, undefined);
  f.dependencies.predecessor = read;
  assert.equal((await f.run(f.approve)).phase, 'complete');
});

test('approval binds both digests, explicit mainnet selection, original revision, and exact supplied bytes', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(f.approve), /without --write/);
  await f.run(f.prepare);
  for (const args of [f.resume, f.approve.slice(0,-2), f.approve.map(arg => arg === f.packageSha256 ? '0'.repeat(64) : arg),
    f.approve.map(arg => arg === f.definitionSha256 ? '0'.repeat(64) : arg), f.approve.map(arg => arg === 'mainnet-v1' ? 'other' : arg)]) {
    await assert.rejects(f.run(args), /reviewed/);
  }
  await assert.rejects(f.run(f.approve.filter(arg => !['--deployment-id','mainnet-v1'].includes(arg))), /explicit --deployment-id/);
  await assert.rejects(f.run([...f.approve, '--write']), /Invalid mixed run/);
  assert.equal(f.steps.filter(step => step === 'registry').length, 1);
  await assert.rejects(f.run(f.approve.map(arg => arg === '9' ? '10' : arg)), /original mixed operation/);
  f.dependencies.prepare = async () => ({ packageSha256: '9'.repeat(64) });
  await assert.rejects(f.run(f.approve), /package changed/);
  await writeFile(join(f.dir, '1'), 'revision');
  await assert.rejects(f.run(f.prepare), /inputs differ/);
  await writeFile(join(f.bundle + '.run', 'source-2.json'), 'edited');
  await assert.rejects(f.run(f.approve), /inputs differ/);
  assert.ok(!f.steps.includes('promote'));
});

const malformedExport = Buffer.from('{"paintings/1.png":[512,512,"Café"]}', 'latin1');

test('a malformed UTF-8 source leaves the bundle available for a corrected review', async t => {
  const f = await fixture(t);
  const source = join(f.dir, '2');
  await writeFile(source, malformedExport);
  await assert.rejects(f.run(f.prepare), /UTF-8/);
  assert.deepEqual(f.steps, []);
  assert.deepEqual(await readFile(source), malformedExport);
  await assert.rejects(stat(f.bundle + '.run'), { code: 'ENOENT' });
  await writeFile(source, 'source-2');
  assert.equal((await f.run(f.prepare)).phase, 'review');
});

test('an approved run rejects malformed frozen source bytes even with matching legacy digests', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  f.stop.add('preflight');
  await assert.rejects(f.run(f.approve), /Interrupted at preflight/);
  const before = f.steps.slice();
  const path = join(f.bundle + '.run', 'journal.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(join(f.bundle + '.run', 'source-2.json'), malformedExport);
  state.inputs[1].sha256 = hash('sha256', malformedExport);
  const files = await Promise.all(mixedBundleFiles.map(async name => [name, hash('sha256', await readFile(join(f.bundle, name)))]));
  state.review.bundleSha256 = mixedAllocationHash([state.inputs, files]);
  await writeFile(path, JSON.stringify(state));
  await assert.rejects(f.run(f.resume), /UTF-8/);
  assert.deepEqual(f.steps, before);
});

test('an interrupted archive resumes locally from an approved verification while a later catalog is active', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  f.dependencies.finalize = async input => {
    assert.equal(input.status?.phase, 'complete');
    await writeFile(input.journal + '.verified.json', '{}', { mode: 0o600 });
    throw new Error('Index write interrupted');
  };
  await assert.rejects(f.run(f.approve), /Index write interrupted/);
  const before = f.steps.slice();
  f.registry.catalogRevision = 5;
  f.registry.revision = 15;
  f.registry.effectivePackageSha256 = '1'.repeat(64);
  f.dependencies.control!.registry = async () => { throw new Error('Unexpected live lookup'); };
  f.dependencies.control!.installed = () => { throw new Error('Offline archive replay must not consult the installed batch'); };
  f.dependencies.finalize = async input => {
    assert.equal(input.status, undefined);
    assert.equal(input.journal, f.path);
    assert.equal(input.expectedRevision, 9);
    assert.equal(input.sourceCatalogRevision, 3);
    assert.equal(input.packageSha256, f.packageSha256);
    assert.equal(input.promotionMedia?.definitionSha256, f.definitionSha256);
    assert.equal(input.applyMedia?.definitionSha256, f.definitionSha256);
    return { directory: f.dir, definitionSha256: f.definitionSha256, verifiedUtc: new Date().toISOString() };
  };
  await assert.rejects(f.run([...f.resume, '--expected-revision', '15']), /original journal/);
  await assert.rejects(f.run(f.resume.filter(arg => !['--deployment-id','mainnet-v1'].includes(arg))), /explicit --deployment-id/);
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.deepEqual(f.steps, before);
});

test('an interrupted external run is discoverable from its frozen inputs before preparation', async t => {
  const f = await fixture(t, true);
  f.stop.add('prepare');
  await assert.rejects(f.run(f.prepare), /Interrupted at prepare/);
  const cleanup = await discoverMixedArtifacts(f.locationRoot, f.registry, []);
  assert.equal(cleanup.evidence.length, 1);
  assert.equal(cleanup.files.size, 5);
  assert.ok(cleanup.files.has(join(f.bundle + '.run', 'source-2.json')));
  for (const original of ['0','1','2','3']) assert.ok(!cleanup.files.has(join(f.dir, original)));
});

test('one Sepolia pointer covers retries and cleanup uses the application batch even for retry.journal.json', async t => {
  const f = await fixture(t, true);
  const review = await f.run(f.prepare);
  const list = () => externalMixedBundles(f.locationRoot, review.deploymentId);
  const registered = list();
  assert.equal(registered.length, 1);
  assert.equal(registered[0].bundle, f.bundle);
  f.stop.add('initial-claim');
  await assert.rejects(f.run(f.approve), /Interrupted at initial-claim/);
  const journal = join(f.locationRoot, '.operations', review.deploymentId, 'retry.journal.json');
  const retry = [...f.approve.map(arg => arg === '9' ? '10' : arg), '--journal', journal];
  assert.equal((await f.run(retry)).phase, 'complete');
  assert.deepEqual(list(), registered);
  await rm(join(f.locationRoot, '.operations', 'mixed-locations'), { recursive: true });
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.deepEqual(list(), registered);
  const cleanup = await discoverMixedArtifacts(await realpath(f.locationRoot), f.registry, []);
  assert.deepEqual(cleanup.evidence, registered.map(row => row.file));
  for (const path of [f.path, journal, join(f.bundle, 'definition.json'), join(f.bundle, 'predecessor-support.json'), join(f.bundle + '.run', 'source-2.json')]) {
    assert.ok(cleanup.files.has(await realpath(path)));
  }
  for (const original of ['0', '1', '2', '3']) assert.ok(!cleanup.files.has(join(f.dir, original)));
});

test('moving a checkout preserves offline replay and retirement of both custom journals', async t => {
  const f = await fixture(t, true);
  const review = await f.run(f.prepare);
  const first = join('.operations', 'custom', 'first.json');
  const retry = join('.operations', 'custom', 'retry.json');
  f.stop.add('initial-claim');
  await assert.rejects(f.run([...f.approve, '--journal', join(f.locationRoot, first)]), /Interrupted at initial-claim/);
  f.dependencies.finalize = async input => {
    const watchdog = { ...review.catalog, deploymentId: review.deploymentId, packageSha256: f.packageSha256, catalogRevision: 4 };
    const proof = JSON.stringify({ watchdog, catalogRevision: 4 });
    await writeFile(input.journal + '.verified.json', proof);
    await writeFile(input.journal + '.acknowledged.json', JSON.stringify({ ...watchdog, batchId: review.batchId,
      expectedRevision: 10, checkpointSha256: hash('sha256', proof) }));
    throw new Error('Archive interrupted');
  };
  const approve = f.approve.map(arg => arg === '9' ? '10' : arg);
  await assert.rejects(f.run([...approve, '--journal', join(f.locationRoot, retry)]), /Archive interrupted/);
  const saved = JSON.parse(await readFile(join(f.bundle + '.run', 'journal.json'), 'utf8'));
  assert.deepEqual(saved.priorJournals, [first]);
  assert.equal(saved.approval.journal, retry);
  const moved = join(f.dir, 'moved');
  await rename(f.locationRoot, moved);
  f.dependencies.root = moved;
  f.dependencies.control!.registry = async () => { throw new Error('Unexpected live lookup'); };
  f.dependencies.finalize = async input => {
    assert.equal(input.status, undefined);
    assert.equal(input.journal, join(moved, retry));
    return { directory: join(moved, 'releases', 'archive'), definitionSha256: f.definitionSha256, verifiedUtc: new Date().toISOString() };
  };
  assert.equal((await f.run([...f.resume, '--journal', join(moved, retry)])).phase, 'complete');
  const cleanup = await discoverMixedArtifacts(moved, f.registry, []);
  for (const file of [first, retry, retry + '.verified.json', retry + '.acknowledged.json']) {
    assert.ok(cleanup.files.has(join(moved, file)), file);
  }
  await rename(moved, f.locationRoot);
  f.dependencies.root = f.locationRoot;
  assert.equal((await f.run(f.resume)).directory, join(f.locationRoot, 'releases', 'archive'));
});

test('relative application journal paths must stay inside the checkout’s operations directory', async t => {
  const f = await fixture(t, true);
  await f.run(f.prepare);
  f.stop.add('stage');
  await assert.rejects(f.run(f.approve), /Interrupted at stage/);
  const path = join(f.bundle + '.run', 'journal.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  for (const journal of ['outside.json', '.operations/../outside.json']) {
    state.approval.journal = journal;
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(f.run(f.resume), /Invalid relative mixed release path/);
    await assert.rejects(discoverMixedArtifacts(f.locationRoot, f.registry, []), /Invalid relative mixed release path/);
  }
});

test('Sepolia enforces the active storefront and never advances past failed checks, staging or cleanup', async t => {
  const f = await fixture(t, true);
  await f.run(f.prepare);
  const storefront = f.dependencies.control!.storefront!;
  f.dependencies.control!.storefront = async () => ({ ...await storefront(), contractAddress: '0x' + '1'.repeat(40) });
  await assert.rejects(f.run(f.approve), /active Sepolia/);
  assert.ok(!f.steps.includes('promote'));
  f.dependencies.control!.storefront = storefront;
  f.stop.add('check');
  await assert.rejects(f.run(f.approve), /Interrupted at check/);
  assert.ok(!f.steps.includes('stage'));
  const prepare = f.dependencies.prepare;
  f.dependencies.prepare = async () => ({ packageSha256: '9'.repeat(64) });
  await assert.rejects(f.run(f.resume), /package changed/);
  f.dependencies.prepare = prepare;
  const stage = f.dependencies.stage;
  f.dependencies.stage = async () => ({ packageSha256: '1'.repeat(64) });
  await assert.rejects(f.run(f.resume), /Staged package differs/);
  assert.ok(!f.steps.includes('rpc-status'));
  f.dependencies.stage = stage;
  f.stop.add('availability');
  await assert.rejects(f.run(f.resume), /Interrupted at availability/);
  assert.ok(!f.steps.includes('rpc-begin'));
  f.stop.add('rpc-complete');
  await assert.rejects(f.run(f.resume), /Interrupted at rpc-complete/);
  f.progress.remainingCleanup = 2;
  await assert.rejects(f.run(f.resume), /Incomplete mixed publication/);
  assert.ok(!f.steps.includes('finalize'));
  f.progress.remainingCleanup = 0;
  assert.equal((await f.run(f.resume)).phase, 'complete');
});

test('standalone package pin rejects malformed or duplicate digests before RPC', async () => {
  for (const pins of [['bad'], ['1'.repeat(63)], ['1'.repeat(64), '2'.repeat(64)]]) {
    await assert.rejects(mixedAllocationControlMain(['status', '--batch-id', 'unused',
      ...pins.flatMap(pin => ['--package-sha256', pin])]), /Usage/);
  }
});

test('a lost initial claim requires new explicit approval and proof that the predecessor is idle and unchanged', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  f.stop.add('initial-claim');
  await assert.rejects(f.run(f.approve), /Interrupted at initial-claim/);
  const original = await readFile(f.path, 'utf8');
  const journal = join(f.dir, 'retry.json');
  const retry = [...f.approve.map(arg => arg === '9' ? '10' : arg), '--journal', journal];
  await assert.rejects(f.run([...f.resume, '--expected-revision', '10', '--journal', journal]), /both reviewed digests/);
  await assert.rejects(f.run([...retry.slice(0,-1), f.path]), /fresh journal/);
  f.registry.catalogRevision = 4;
  await assert.rejects(f.run(retry), /same idle predecessor/);
  f.registry.catalogRevision = 3;
  f.progress.phase = 'prepared';
  await assert.rejects(f.run(retry), /confirmed unstarted/);
  f.progress.phase = 'unstarted';
  assert.equal((await f.run(retry)).phase, 'complete');
  assert.equal(await readFile(f.path, 'utf8'), original);
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).expectedRevision, 10);
  assert.equal(f.steps.filter(step => step === 'stage').length, 1);
  assert.equal(f.steps.filter(step => step === 'preflight').length, 2);
});

test('a crashed rehearsal resumes from private copies after its lock is stale, while a live owner blocks retries', async t => {
  const f = await fixture(t);
  f.stop.add('rehearse');
  await assert.rejects(f.run(f.prepare), /Interrupted at rehearse/);
  await rm(join(f.dir, '0'));
  const lock = f.bundle + '.run.lock';
  const id = 'a'.repeat(36);
  await mkdir(lock);
  const marker = (pid: number) => writeFile(join(lock, id + '.json'), JSON.stringify({ id, pid, host: hostname() }));
  await marker(process.pid);
  const resume = ['--bundle', f.bundle];
  await assert.rejects(f.run(resume), /Another metadata operation/);
  await marker(2_000_000_000);
  assert.equal((await f.run(resume)).phase, 'review');
  assert.equal(f.steps.filter(step => step === 'rehearse').length, 2);
  assert.equal(f.steps.filter(step => step === 'registry').length, 1);
});

test('a fresh runner previews an interrupted promotion offline and restores its descriptor only on write', async t => {
  const f = await fixture(t);
  const review = await f.run(f.prepare);
  assert.ok('catalogChanges' in review && review.catalogChanges);
  f.stop.add('promote');
  await assert.rejects(f.run(f.approve), /Interrupted at promote/);
  const file = 'shared/ethereum/revealCatalog.json';
  const previous = await readFile(file);
  const interrupted = JSON.stringify({ catalogVersion: '111k-v999999999', manifestSha256: 'a'.repeat(64) });
  const recovery = join(f.locationRoot, '.cache/111k-assets');
  await mkdir(recovery, { recursive: true });
  await mkdir(join(f.locationRoot, 'shared/ethereum'), { recursive: true });
  await writeFile(join(f.locationRoot, file), interrupted);
  await writeFile(join(recovery, 'recovery.json'), JSON.stringify([
    { file, previous: previous.toString('base64'), nextSha256: hash('sha256', interrupted) },
  ]));
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { join } from 'node:path';
    const [root, ...args] = process.argv.slice(1);
    const file = ${JSON.stringify(file)};
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/' + file)) return next(url, context);
      return { shortCircuit: true, format: 'module', source: 'export default ' + readFileSync(join(root, file), 'utf8') };
    } });
    const { runMixedRelease } = await import('./scripts/ethereum-metadata/mixedReleaseRun.ts');
    const offline = async () => assert.fail('Unexpected remote read during preview');
    const preview = await runMixedRelease(['--bundle', args[1]], {
      root, control: { registry: offline, storefront: offline }, predecessor: offline,
    });
    assert.equal(preview.phase, 'approved');
    assert.deepEqual(preview.catalogChanges, ${JSON.stringify(review.catalogChanges)});
    assert.equal(readFileSync(join(root, file), 'utf8'), ${JSON.stringify(interrupted)});
    const stop = new Error('Reached package validation');
    await assert.rejects(runMixedRelease(args, { root, prepare: async () => { throw stop; } }), error => error === stop);
    await import('./shared/ethereum/revealCatalogRegistry.ts');
  `, f.locationRoot, ...f.resume], { timeout: 15_000 });
  assert.deepEqual(await readFile(join(f.locationRoot, file)), previous);
});

for (const interrupt of ['promote', 'stage', 'preflight']) {
  test('a new approved revision recovers an interrupted ' + interrupt + ' before the application journal exists', async t => {
    const f = await fixture(t);
    await f.run(f.prepare);
    f.stop.add(interrupt);
    await assert.rejects(f.run(f.approve), new RegExp('Interrupted at ' + interrupt));
    await assert.rejects(stat(f.path), { code: 'ENOENT' });
    f.advanceIdleRevision();
    const path = join(f.dir, 'retry.json');
    const retry = [...f.approve.map(arg => arg === '9' ? '10' : arg), '--journal', path];
    await assert.rejects(f.run([...retry.slice(0,-1), f.path]), /fresh journal/);
    await assert.rejects(f.run([...f.resume, '--expected-revision', '10', '--journal', path]), /both reviewed digests/);
    f.registry.catalogRevision = 4;
    await assert.rejects(f.run(retry), /same idle predecessor/);
    f.registry.catalogRevision = 3;
    if (interrupt === 'preflight') {
      f.progress.phase = 'scanning';
      await assert.rejects(f.run(retry), /confirmed unstarted/);
      f.progress.phase = 'unstarted';
    }
    if (interrupt === 'promote') {
      const file = 'shared/ethereum/revealCatalogCurrent.json';
      const recovery = join(f.locationRoot, '.cache/111k-assets');
      await mkdir(recovery, { recursive: true });
      await mkdir(join(f.locationRoot, 'shared/ethereum'), { recursive: true });
      await writeFile(join(f.locationRoot, file), 'interrupted');
      await writeFile(join(recovery, 'recovery.json'), JSON.stringify([
        { file, previous: Buffer.from('prior').toString('base64'), nextSha256: hash('sha256', 'interrupted') },
      ]));
      f.dependencies.prepare = async () => {
        assert.equal(await readFile(join(f.locationRoot, file), 'utf8'), 'prior');
        return { packageSha256: f.packageSha256 };
      };
    }
    const start = f.steps.length;
    assert.equal((await f.run(retry)).phase, 'complete');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).expectedRevision, 10);
    await assert.rejects(stat(f.path), { code: 'ENOENT' });
    const history = JSON.parse(await readFile(join(f.bundle + '.run', 'journal.json'), 'utf8'));
    assert.deepEqual(history.priorJournals, [f.path]);
    const steps = f.steps.slice(start);
    if (interrupt === 'preflight') {
      assert.ok(!steps.includes('stage'));
      assert.equal(steps.filter(name => name === 'rpc-status').length, 2);
    } else {
      assert.ok(steps.includes('stage') && steps.indexOf('stage') < steps.indexOf('rpc-status'));
    }
  });
}

async function pinSharedInput(f: Awaited<ReturnType<typeof fixture>>) {
  const root = join(f.locationRoot, 'releases', f.progress.targetVersion.replace('111k-', '111k-catalog-'));
  const input = await readFile(join(f.bundle, 'original-input.json'));
  const pkg = JSON.parse(await readFile(join(f.bundle, 'catalog-package.json'), 'utf8'));
  const inputPath = join(root, 'original-input.json');
  await mkdir(root, { recursive: true });
  await writeFile(inputPath, input);
  await writeFile(join(root, 'original-input.sha256'), hash('sha256', input) + '\n');
  return { input, inputPath, blocksPath: join(root, 'collection-blocks.json'), blocks: JSON.stringify(pkg.collectionBlocks, null, 2) + '\n' };
}

test('a staged mainnet retry checks shared root blocks against the frozen package before claiming', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  f.stop.add('preflight');
  await assert.rejects(f.run(f.approve), /Interrupted at preflight/);
  const { blocksPath, blocks } = await pinSharedInput(f);
  await assert.rejects(f.run(f.resume), /Shared collection blocks differ/);
  await writeFile(blocksPath, '{}');
  await assert.rejects(f.run(f.resume), /Shared collection blocks differ/);
  assert.ok(!f.steps.includes('rpc-begin'));
  await writeFile(blocksPath, blocks);
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.equal(f.steps.filter(step => step === 'stage').length, 1);
});

test('mainnet rechecks shared files before the first and each subsequent activation request', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  const { input, inputPath, blocksPath, blocks } = await pinSharedInput(f);
  await writeFile(blocksPath, blocks);
  const control = f.dependencies.control!;
  const transport = control.transport!;
  let attempts = 0;
  control.transport = async request => {
    if (request.action === 'begin') {
      f.registry.catalogUpdateId = request.batchId;
      f.registry.revision++;
      Object.assign(f.progress, { phase: 'prepared', registryRevision: f.registry.revision, catalogUpdateId: request.batchId });
      await writeFile(blocksPath, blocks + '\n');
      return { ...f.progress };
    }
    if (request.action === 'activate') {
      if (++attempts === 1) {
        f.progress.phase = 'activating';
        await writeFile(inputPath, '{}');
        return { ...f.progress };
      }
      return transport({ ...request, action: 'begin' });
    }
    return transport(request);
  };
  await assert.rejects(f.run(f.approve), /Shared collection blocks differ/);
  assert.equal(attempts, 0);
  await writeFile(blocksPath, blocks);
  await assert.rejects(f.run(f.resume), /Existing catalog input differs from its recorded checksum/);
  assert.equal(attempts, 1);
  assert.ok(!f.steps.includes('finalize'));
  await writeFile(inputPath, input);
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.equal(attempts, 2);
  assert.equal(f.steps.filter(step => step === 'stage').length, 1);
});

test('a staged retry validates the approved package and each prepared file before it can activate', async t => {
  const f = await fixture(t, true);
  await f.run(f.prepare);
  const control = f.dependencies.control!;
  const original = control.transport!;
  let activated = false;
  control.transport = async request => {
    if (request.action === 'begin') {
      f.registry.revision++;
      f.registry.catalogUpdateId = request.batchId;
      Object.assign(f.progress, { phase: 'prepared', registryRevision: f.registry.revision, catalogUpdateId: request.batchId });
      throw new Error('Interrupted after preparation');
    }
    if (request.action === 'activate') {
      activated = true;
      return original({ ...request, action: 'begin' });
    }
    return original(request);
  };
  await assert.rejects(f.run(f.approve), /Interrupted after preparation/);
  const journal = join(f.bundle + '.run', 'journal.json');
  const saved = await readFile(journal, 'utf8');
  const before = f.steps.slice();
  for (const name of ['catalog-package', 'manifest', 'predecessor', 'collection-blocks', 'owner-supplement', 'source', 'original-input']) {
    const path = join(f.bundle, name + '.json');
    const bytes = await readFile(path, 'utf8');
    await rm(path);
    await assert.rejects(f.run(f.resume), /missing or invalid/);
    await writeFile(path, bytes + '\n', { mode: 0o600 });
    await assert.rejects(f.run(f.resume), /prepared files changed/);
    await writeFile(path, bytes);
    assert.deepEqual(f.steps, before);
    assert.equal(await readFile(journal, 'utf8'), saved);
  }
  const prepare = f.dependencies.prepare;
  f.dependencies.prepare = async () => { throw new Error('Frozen release validation failed'); };
  await assert.rejects(f.run(f.resume), /Frozen release validation failed/);
  assert.deepEqual(f.steps, before);
  assert.equal(activated, false);
  f.dependencies.prepare = prepare;
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.equal(activated, true);
  assert.equal(f.steps.filter(step => step === 'stage').length, 1);
});

test('damage during live preparation stops activation even within the same process', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  const original = f.dependencies.control!.transport!;
  f.dependencies.control!.transport = async request => {
    if (request.action === 'begin') {
      await writeFile(join(f.bundle, 'catalog-package.json'), '{}');
      return { ...f.progress, phase: 'prepared' };
    }
    assert.notEqual(request.action, 'activate');
    return original(request);
  };
  await assert.rejects(f.run(f.approve), /prepared files changed/);
  assert.ok(!f.steps.includes('finalize'));
});

for (const phase of ['prepared', 'activating'] as const) {
  test('an activation timeout with identical ' + phase + ' progress still revalidates the bundle before retrying', async t => {
    const f = await fixture(t);
    await f.run(f.prepare);
    const file = join(f.bundle, 'catalog-package.json');
    const original = await readFile(file);
    const control = f.dependencies.control!;
    const transport = control.transport!;
    let attempts = 0;
    let notices = 0;
    control.onProgress = result => { if (result.phase === phase) notices++; };
    control.transport = async request => {
      if (request.action === 'begin') {
        f.registry.catalogUpdateId = request.batchId;
        f.registry.revision++;
        Object.assign(f.progress, { phase, registryRevision: f.registry.revision, catalogUpdateId: request.batchId });
        return { ...f.progress };
      }
      if (request.action === 'activate') {
        if (++attempts === 1) throw new Error('Activation timed out');
        return transport({ ...request, action: 'begin' });
      }
      return transport(request);
    };
    control.sleep = async ms => { if (ms === 1_000) await writeFile(file, '{}'); };
    await assert.rejects(f.run(f.approve), /prepared files changed/);
    assert.equal(notices, 1);
    assert.equal(attempts, 1);
    assert.ok(!f.steps.includes('finalize'));
    await writeFile(file, original);
    assert.equal((await f.run(f.resume)).phase, 'complete');
    assert.equal(attempts, 2);
  });
}

test('an export changed during publication blocks archival until its original bytes are restored', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  const file = join(f.bundle + '.run', 'source-3.json');
  const original = await readFile(file);
  const transport = f.dependencies.control!.transport!;
  f.dependencies.control!.transport = async request => {
    if (request.action === 'verify') await writeFile(file, original.toString('utf8') + '\n');
    return transport(request);
  };
  await assert.rejects(f.run(f.approve), /inputs differ/);
  assert.ok(f.progress.complete);
  assert.ok(!f.steps.includes('finalize'));
  await writeFile(file, original);
  assert.equal((await f.run(f.resume)).phase, 'complete');
  assert.equal(f.steps.filter(step => step === 'rpc-begin').length, 1);
});

for (const interrupt of ['check', 'preflight']) {
  test('a checkout reset after ' + interrupt + ' cannot stage or apply from another installation', async t => {
    const f = await fixture(t);
    await f.run(f.prepare);
    f.stop.add(interrupt);
    await assert.rejects(f.run(f.approve), new RegExp('Interrupted at ' + interrupt));
    const control = f.dependencies.control!;
    const installed = control.installed!;
    const original = installed();
    const before = f.steps.slice();
    const journal = join(f.bundle + '.run', 'journal.json');
    const saved = await readFile(journal, 'utf8');
    for (const replacement of [
      () => { throw new Error('Missing catalog'); },
      () => ({ ...original, definition: { ...original.definition, sourceSha256: 'd'.repeat(64) } }),
      () => ({ ...original, targetCatalog: { ...original.targetCatalog, catalogVersion: '111k-v12' } }),
      () => ({ ...original, targetCatalog: { ...original.targetCatalog,
        source: { ...original.targetCatalog.source, sha256: 'e'.repeat(64) } } }),
    ]) {
      control.installed = replacement;
      await assert.rejects(f.run(f.resume), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Missing or conflicting local mixed release/);
        assert.ok(error.message.includes('promote --bundle') && error.message.includes(f.bundle));
        assert.ok(error.message.includes(f.definitionSha256) && error.message.includes(f.packageSha256));
        assert.ok(error.message.includes('--template-file') && error.message.includes('check:ethereum-assets'));
        return true;
      });
      assert.deepEqual(f.steps, before);
      assert.equal(await readFile(journal, 'utf8'), saved);
    }
    control.installed = installed;
    assert.equal((await f.run(f.resume)).phase, 'complete');
    assert.equal(f.steps.filter(step => step === 'stage').length, 1);
    assert.equal(f.steps.filter(step => step === 'promote').length, 1);
    const done = f.steps.slice();
    control.installed = () => { throw new Error('Completed receipt must not be restaged'); };
    assert.equal((await f.run(f.resume)).phase, 'complete');
    assert.deepEqual(f.steps, done);
  });
}

test('a review with a missing digest cannot be approved or silently regenerated', async t => {
  const f = await fixture(t);
  await f.run(f.prepare);
  const path = join(f.bundle + '.run', 'journal.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  delete saved.review.bundleSha256;
  await writeFile(path, JSON.stringify(saved));
  await assert.rejects(f.run(f.approve), /bundleSha256/);
  assert.equal(f.steps.filter(step => step === 'registry').length, 1);
});
