import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRevealAssetCatalog } from '../../scripts/ethereum-metadata/assetImport.ts';
import { buildRevealCollectionBlocks } from '../../scripts/ethereum-metadata/collectionBlocks.ts';
import { runMixedRelease } from '../../scripts/ethereum-metadata/mixedReleaseRun.ts';
import { preflightFrozenMixedMedia, prepareMixedPackage, stageMixedRelease } from '../../scripts/ethereum-metadata/stageMixedRelease.ts';
import { mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import type { StageMixedReleaseRequest } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import ownerSupplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { computeRevealCatalogDescriptor } from '../../shared/ethereum/revealAssetCatalog.ts';
import { revealCatalogPackageHash, type RevealCatalogPackage } from '../../shared/ethereum/revealCatalogPackage.ts';
import { mixedAllocationHash, mixedReleaseBlockHash } from '../../shared/ethereum/revealMixedAllocation.ts';
import { discoverMixedArtifacts } from '../../scripts/shared/ethereumMixedReleaseArtifacts.ts';
import { externalMixedBundles } from '../../scripts/shared/ethereumMixedReleaseLocations.ts';

const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

async function fixture(t: TestContext) {
  const bundle = await mkdtemp(join(tmpdir(), 'test-mixed-package-'));
  t.after(() => rm(bundle, { recursive: true, force: true }));
  const originals = {
    '3d/1.png': [1, 1, 'DrOps3 Knives'], 'paintings/1.png': [1, 1, 'little swag'], 'animated/1.png': [1, 1, 'gifworks'],
    'videos/1.mp4': [16, 9, 'film clips'], 'videos/1.webp': [16, 9, 'film clips'],
  };
  const source = pretty({ ...originals, 'paintings/2.png': [1, 1, 'Cows'] });
  const predecessor = buildRevealAssetCatalog(pretty(originals), { catalogVersion: '111k-v5', availableEggs: 111_111 });
  const catalog = buildRevealAssetCatalog(source, { catalogVersion: '111k-v6', availableEggs: 111_111 });
  const target = computeRevealCatalogDescriptor(catalog);
  const blocks = buildRevealCollectionBlocks({ source, frozenSource: source, catalog, ancestors: [predecessor] });
  const definition: RevealCatalogPackage['definition'] = {
    version: 2, deploymentId: 'test-frozen', batchId: 'test-frozen-batch', chainId: 1, contractAddress: '0x' + '1'.repeat(40),
    metadataBaseUri: 'https://cdn.mons.shop/111k/test-frozen/', deploymentBlock: 10, originCatalogVersion: predecessor.catalogVersion,
    predecessor: computeRevealCatalogDescriptor(predecessor), target, sourceSha256: catalog.source.sha256,
    ownerSupplementSha256: mixedAllocationHash(ownerSupplement), collectionBlocksSha256: mixedReleaseBlockHash(blocks, target),
    groups: [{ category: 'painting', collectionBlock: 'Cows', firstId: 2, lastId: 2, ownerCount: 1 }], ordinaryCount: 0,
  };
  for (const [name, data] of Object.entries({
    definition, predecessor, manifest: catalog, 'owner-supplement': ownerSupplement, 'collection-blocks': blocks,
  })) await writeFile(join(bundle, name + '.json'), pretty(data));
  for (const name of ['source.json', 'original-input.json']) await writeFile(join(bundle, name), source);
  const candidate = { bundle, definition, definitionSha256: mixedAllocationHash(definition) };
  const { packageSha256 } = await prepareMixedPackage(candidate);
  const path = join(bundle, 'catalog-package.json');
  const frozen = await readFile(path, 'utf8');
  return { path, frozen, candidate, approved: { ...candidate, packageSha256, expectedRevision: 7 } };
}

async function preparedSepolia(t: TestContext, location: string) {
  const { candidate } = await fixture(t);
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'prepared-sepolia-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'checkout');
  const bundle = join(location === 'local' ? join(root, '.operations') : dir, 'prepared');
  await mkdir(join(root, '.operations'), { recursive: true, mode: 0o700 });
  await cp(candidate.bundle, bundle, { recursive: true });
  await rm(join(bundle, 'catalog-package.json'));
  const { deploymentId, contractAddress, batchId, deploymentBlock, originCatalogVersion, target } = candidate.definition;
  const old = { deploymentId, contractAddress, chainId: 11155111, metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/test-frozen/' };
  const definition = { ...candidate.definition, ...old, predecessor: target, groups: [], ordinaryCount: 1 };
  const policy = { ...old, batchId, deploymentBlock, originCatalogVersion, predecessor: target,
    targetVersion: target.catalogVersion, quotas: [], ordinaryCount: 1 };
  const policyFile = join(dir, 'policy.json');
  const input = join(dir, 'export.json');
  const prior = join(bundle, 'source.json');
  const source = await readFile(prior, 'utf8');
  await cp(join(bundle, 'manifest.json'), join(bundle, 'predecessor.json'));
  await writeFile(join(bundle, 'definition.json'), pretty(definition));
  const rehearse = t.mock.fn(async () => ({ batchId, runtime: 'fixture', ready: 1, preassigned: 0, future: 0,
    supply: 111_111, published: 1, verificationPasses: 2 }));
  const control = { registry: async () => ({ ...old, deploymentBlock, catalogVersion: originCatalogVersion, dropId: '111k_devnet',
    effectiveCatalogVersion: target.catalogVersion, effectiveCatalogSha256: target.manifestSha256,
    revision: 9, catalogRevision: 3, state: 'active' as const, lastError: null, templateJson: '{}', templateSha256: 'a'.repeat(64),
    createdAtMs: 1, updatedAtMs: 3, provisionedAtMs: 2, activatedAtMs: 3 }) };
  const predecessor = async () => ({ ...old, ...target, expectedRevision: 9, catalogRevision: 3,
    collectionBlocksSha256: definition.collectionBlocksSha256,
    artistsJson: JSON.stringify(mainnet111kArtists.mapping), artistsSha256: mainnet111kArtists.sha256 });
  return { dir, bundle, root, old, definition, policy, policyFile, input, source, prior, rehearse, dependencies: { root, rehearse, control, predecessor } };
}

test('the release runner rejects a mainnet candidate that would undo a live artist correction before staging', async t => {
  const { candidate } = await fixture(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mixed-review-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, '.operations', 'review');
  await mkdir(join(root, '.operations'), { mode: 0o700 });
  await cp(candidate.bundle, bundle, { recursive: true });
  await rm(join(bundle, 'catalog-package.json'));
  const { deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, predecessor, originCatalogVersion } = candidate.definition;
  const corrected = structuredClone(mainnet111kArtists.mapping);
  corrected.source['little swag'] = ['live correction'];
  const blocks = JSON.parse(await readFile(join(bundle, 'collection-blocks.json'), 'utf8'));
  await assert.rejects(runMixedRelease(['--bundle', bundle], {
    root,
    control: { registry: async () => ({ deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, dropId: '111k',
      catalogVersion: originCatalogVersion, effectiveCatalogVersion: predecessor.catalogVersion, effectiveCatalogSha256: predecessor.manifestSha256,
      revision: 5, catalogRevision: 1, state: 'active', lastError: null, templateJson: '{}', templateSha256: 'a'.repeat(64),
      createdAtMs: 1, updatedAtMs: 3, provisionedAtMs: 2, activatedAtMs: 3 }) },
    predecessor: async request => ({ ...request, ...predecessor, chainId, contractAddress, catalogRevision: 1,
      collectionBlocksSha256: mixedReleaseBlockHash(blocks, predecessor),
      artistsJson: JSON.stringify(corrected), artistsSha256: mixedAllocationHash(corrected) }),
  }), /changes existing artist credits/);
  await assert.rejects(stat(join(bundle, 'catalog-package.json')), { code: 'ENOENT' });
  const journal = JSON.parse(await readFile(join(bundle + '.run', 'journal.json'), 'utf8'));
  assert.ok(journal.predecessorSupportSha256);
  assert.equal(journal.review, undefined);
});

test('an interrupted first freeze cannot replace family exports and a custom template with the assembled input', async t => {
  const { dir, bundle, root, policy, policyFile, input, source, prior, rehearse, dependencies } = await preparedSepolia(t, 'external');
  const family = (name: string) => pretty(Object.fromEntries(Object.entries(JSON.parse(source)).filter(([key]) => key.startsWith(name + '/'))));
  const videos = join(dir, 'videos.json'), template = join(dir, 'template.json');
  const originals = [family('paintings'), family('videos'), pretty({ name: 'custom template' })];
  await writeFile(policyFile, pretty(policy));
  await Promise.all([input, videos, template].map((file, i) => writeFile(file, originals[i])));
  const args = ['--bundle', bundle, '--policy', policyFile, '--source', input, '--source', videos, '--predecessor-source', prior, '--template-file', template];
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(bundle + '.run')}) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { runMixedRelease } = await import('./scripts/ethereum-metadata/mixedReleaseRun.ts');
    await runMixedRelease(${JSON.stringify(args)}, { root: ${JSON.stringify(root)}, rehearse: () => process.exit(1) });
  `], { timeout: 15000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const scratch = join(dir, (await readdir(dir)).find(name => name.startsWith('prepared.run.tmp-'))!);
  const copies = (path: string) => Promise.all(['source-2.json', 'source-3.json', 'template-file-5.json'].map(name => readFile(join(path, name), 'utf8')));
  const bare = ['--bundle', bundle];
  const reordered = args.map(arg => arg === input ? videos : arg === videos ? input : arg);
  for (const retry of [bare, [...bare, '--write'], bare, args.slice(0, -2), reordered]) {
    await assert.rejects(runMixedRelease(retry, dependencies), /original input/i);
    assert.deepEqual(await copies(scratch), originals);
  }
  await writeFile(template, originals[2] + '\n');
  await assert.rejects(runMixedRelease(args, dependencies), /original input/i);
  assert.deepEqual(await copies(scratch), originals);
  assert.equal(rehearse.mock.callCount(), 0);
  await writeFile(template, originals[2]);
  assert.equal((await runMixedRelease(args, dependencies)).phase, 'review');
  assert.deepEqual(await copies(bundle + '.run'), originals);
  await assert.rejects(stat(scratch), { code: 'ENOENT' });
  assert.equal((await runMixedRelease(bare, dependencies)).phase, 'review');
  assert.equal(rehearse.mock.callCount(), 1);
});

for (const location of ['local', 'external']) test(`a rejected first run preserves the ${location} prepared bundle for retry and retirement`, async t => {
  const { bundle, root, old, definition, policy, policyFile, input, source, prior, rehearse, dependencies } = await preparedSepolia(t, location);
  const { deploymentId, batchId } = definition;
  const before = await discoverMixedArtifacts(root, old, []);
  assert.equal(before.files.size, location === 'local' ? 7 : 0);
  const run = () => runMixedRelease(['--bundle', bundle, '--policy', policyFile, '--source', input, '--predecessor-source', prior], dependencies);
  for (const [batch, bytes] of [['wrong-batch', source], [batchId, pretty({ ...JSON.parse(source), 'paintings/2.png': [2, 2, 'Cows'] })]]) {
    await writeFile(policyFile, pretty({ ...policy, batchId: batch }));
    await writeFile(input, bytes);
    await assert.rejects(run(), /Frozen mixed release differs/);
    await assert.rejects(stat(bundle + '.run'), { code: 'ENOENT' });
    assert.deepEqual(externalMixedBundles(root, deploymentId), []);
    assert.deepEqual(await discoverMixedArtifacts(root, old, []), before);
    assert.equal(rehearse.mock.callCount(), 0);
  }
  await writeFile(policyFile, pretty(policy));
  await writeFile(input, source);
  const review = await run();
  assert.equal(review.phase, 'review');
  assert.equal(review.definitionSha256, mixedAllocationHash(definition));
  assert.equal(rehearse.mock.callCount(), 1);
  assert.deepEqual(externalMixedBundles(root, deploymentId).map(row => row.bundle), location === 'external' ? [bundle] : []);
  assert.ok((await discoverMixedArtifacts(root, old, [])).files.has(join(bundle, 'definition.json')));
});

test('retirement finds a standalone Sepolia prepare and leaves the original export and mainnet bundle alone', async t => {
  const { candidate } = await fixture(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'test-mixed-discovery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const operations = join(root, '.operations');
  const bundle = join(operations, 'prior', 'draft');
  await mkdir(operations, { mode: 0o700 });
  await cp(candidate.bundle, bundle, { recursive: true });
  await cp(candidate.bundle, join(operations, 'mainnet'), { recursive: true });
  const old = { chainId: 11155111, deploymentId: 'test-old', contractAddress: '0x' + '3'.repeat(40),
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/test-old/' };
  await writeFile(join(bundle, 'definition.json'), pretty({ ...candidate.definition, ...old }));
  await rm(join(bundle, 'catalog-package.json'));
  await writeFile(join(bundle, 'supplied.json'), 'unrelated input');
  const { files } = await discoverMixedArtifacts(root, old, []);
  assert.equal(files.size, 7);
  assert.ok(files.has(join(bundle, 'definition.json')));
  assert.ok(!files.has(join(bundle, 'supplied.json')));
  assert.ok(!files.has(join(operations, 'mainnet/definition.json')));
  await writeFile(join(bundle, 'original-input.json'), '{}');
  await assert.rejects(discoverMixedArtifacts(root, old, []), /Frozen mixed source/);
});

test('reviewed promotion, live checks and staging retain frozen credits after the installed artist map changes', async t => {
  const { path, frozen, candidate, approved } = await fixture(t);
  const current = structuredClone(mainnet111kArtists.mapping);
  current.source['Another collection'] = ['new artist'];
  t.mock.property(mainnet111kArtists, 'mapping', current);
  t.mock.property(mainnet111kArtists, 'sha256', mixedAllocationHash(current));
  await assert.rejects(prepareMixedPackage(candidate), /conflicts with the frozen operation/);
  const lookup = t.mock.method(mainnet111kArtists, 'get', () => { throw new Error('Used the mutable artist map'); });
  const coverage = t.mock.method(mainnet111kArtists, 'requireCoverage', () => { throw new Error('Checked the mutable artist map'); });
  assert.deepEqual(await prepareMixedPackage(approved), { packageSha256: approved.packageSha256 });
  const media = await preflightFrozenMixedMedia(approved, async (_url, init) => new Headers(init?.headers).has('range')
    ? new Response('image', { status: 206, headers: { 'access-control-allow-origin': '*', 'content-type': 'image/png' } })
    : Response.json({ 'collection block': 'Cows', attributes: [] }));
  assert.equal(media.traitSources, 1);
  assert.equal(media.mediaObjects, 1);
  assert.equal(coverage.mock.callCount(), 0);
  assert.equal(lookup.mock.callCount(), 0);
  let attempts = 0;
  const send = async ({ pkg, ...receipt }: StageMixedReleaseRequest) => {
    assert.equal(pretty(pkg), frozen);
    if (++attempts === 1) throw new Error('Lost reply');
    return receipt;
  };
  await assert.rejects(stageMixedRelease(approved, send), /Lost reply/);
  assert.deepEqual(await stageMixedRelease(approved, send), { packageSha256: approved.packageSha256 });
  assert.equal(await readFile(path, 'utf8'), frozen);
});

test('retries reject altered, missing and mismatched packages before any media reads or staging', async t => {
  const { path, frozen, approved } = await fixture(t);
  const send = t.mock.fn(async () => assert.fail('Unexpected staging'));
  const fetcher = t.mock.fn(async () => assert.fail('Unexpected media request'));
  const reject = async (input: typeof approved, message: RegExp) => {
    await assert.rejects(prepareMixedPackage(input), message);
    await assert.rejects(preflightFrozenMixedMedia(input, fetcher), message);
    await assert.rejects(stageMixedRelease(input, send), message);
  };
  await reject({ ...approved, packageSha256: '0'.repeat(64) }, /checksum mismatch/);
  await reject({ ...approved, definitionSha256: '0'.repeat(64) }, /definition changed/);
  await writeFile(path, frozen + '\n');
  await reject(approved, /bytes changed/);
  const edited = JSON.parse(frozen);
  edited.artists.source.Cows = ['unreviewed'];
  await writeFile(path, pretty(edited));
  await reject(approved, /checksum mismatch/);
  await writeFile(path, frozen);
  const definition = { ...approved.definition, batchId: 'different-batch' };
  await writeFile(join(approved.bundle, 'definition.json'), pretty(definition));
  await reject({ ...approved, definition, definitionSha256: mixedAllocationHash(definition) }, /Frozen package definition/);
  await writeFile(join(approved.bundle, 'definition.json'), pretty(approved.definition));
  await rm(path);
  await reject(approved, /ENOENT/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal(fetcher.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

test('the frozen package is rejected when its companion files no longer reproduce the prepared release', async t => {
  const { approved } = await fixture(t);
  const send = t.mock.fn(async () => assert.fail('Unexpected staging'));
  for (const name of ['manifest', 'predecessor', 'collection-blocks', 'owner-supplement', 'source', 'original-input']) {
    const path = join(approved.bundle, name + '.json');
    const bytes = await readFile(path);
    await writeFile(path, '{}');
    await assert.rejects(prepareMixedPackage(approved));
    await assert.rejects(stageMixedRelease(approved, send));
    await writeFile(path, bytes);
  }
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(await prepareMixedPackage(approved), { packageSha256: approved.packageSha256 });
});

test('a frozen mainnet package preflights its own supplement after more owner blocks are installed', async t => {
  const { path, frozen, candidate } = await fixture(t);
  const pkg: RevealCatalogPackage = JSON.parse(frozen);
  const historical = { ...ownerSupplement, batches: ownerSupplement.batches.slice(0, 1) };
  pkg.definition.ownerSupplementSha256 = mixedAllocationHash(historical);
  delete pkg.artists.source['GAN videos'];
  await writeFile(join(candidate.bundle, 'owner-supplement.json'), pretty(historical));
  await writeFile(join(candidate.bundle, 'definition.json'), pretty(pkg.definition));
  await writeFile(path, pretty(pkg));
  const reviewed = { bundle: candidate.bundle, definition: pkg.definition, definitionSha256: mixedAllocationHash(pkg.definition) };
  const approved = { ...reviewed, packageSha256: revealCatalogPackageHash(pkg) };
  await assert.rejects(prepareMixedPackage(reviewed), /current owner supplement/);
  assert.deepEqual(await prepareMixedPackage(approved), { packageSha256: approved.packageSha256 });
  const fetcher = t.mock.fn(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => new Headers(init?.headers).has('range')
    ? new Response('image', { status: 206, headers: { 'access-control-allow-origin': '*', 'content-type': 'image/png' } })
    : Response.json({ 'collection block': 'Cows', attributes: [] }));
  const receipt = await preflightFrozenMixedMedia(approved, fetcher);
  assert.equal(receipt.definitionSha256, approved.definitionSha256);
  assert.equal(receipt.traitSources, 1);
  assert.equal(receipt.mediaObjects, 1);
  const calls = fetcher.mock.callCount();
  delete pkg.artists.source.DROWEE;
  await writeFile(path, pretty(pkg));
  await assert.rejects(preflightFrozenMixedMedia({ ...approved, packageSha256: revealCatalogPackageHash(pkg) }, fetcher),
    /Missing 111k mainnet artist credits for DROWEE/);
  assert.equal(fetcher.mock.callCount(), calls);
});
