import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs, { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { parseAssetCliArgs } from '../../../../scripts/ethereum-metadata/assetCli.ts';
import { archiveCatalogs, catalogArchivePath, readCatalogArchive } from '../../../../scripts/ethereum-metadata/catalogArchive.ts';
import { buildMixedReleasePackage } from '../../../../scripts/ethereum-metadata/mixedReleasePackage.ts';
import { withMetadataLock } from '../../../../scripts/ethereum-metadata/lock.ts';
import { catalogArchiveFixtures, releaseInput } from '../../../../scripts/shared/workerReleaseInputs.ts';
import { getInstalledMixedAllocation } from '../../../../shared/ethereum/installedMixedAllocation.ts';
import { validateOwnerHatchingCatalog } from '../../../../shared/ethereum/ownerHatchingCatalog.ts';
import { revealCatalogPackageHash } from '../../../../shared/ethereum/revealCatalogPackage.ts';
import { getRevealCatalog } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { validateRevealCollectionBlocks } from '../../../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationCounts, mixedAllocationHash } from '../../../../shared/ethereum/revealMixedAllocation.ts';
import { historicalCatalogInputs, type ArchiveVersion } from '../../../helpers/catalogArchiveInputs.ts';
import { mockMethod } from '../../../helpers/mockMethod.ts';

const version = '111k-v10';
const release = '111k-catalog-v10';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, release);
  await mkdir(directory);
  const file = (name: string) => join(directory, name);
  const source = await readCatalogArchive(releaseInput(release, 'source.json.gz'));
  const manifest = await readCatalogArchive(releaseInput(release, 'manifest.json.gz'));
  await writeFile(file('source.json'), source);
  await writeFile(file('manifest.json'), manifest);
  for (const name of ['original-input.json', 'supplied-input.json', 'verification.json']) await writeFile(file(name), JSON.stringify({ name }));
  await writeFile(file('definition.json'), JSON.stringify({ sourceSha256: hash('sha256', await readFile(file('original-input.json'))) }));
  const pack = () => archiveCatalogs(root, { catalogVersion: version });
  const check = () => archiveCatalogs(root, { check: true });
  return { root, directory, file, source, manifest, pack, check };
}

test('only a named catalog release can be compressed', () => {
  assert.deepEqual(parseAssetCliArgs(['archive', '--check']), { command: 'archive', check: true });
  assert.deepEqual(parseAssetCliArgs(['archive', '--catalog-version', version]), { command: 'archive', catalogVersion: version });
  for (const args of [[], ['--source', 'source.json', '--check'], ['--available-eggs', '1', '--catalog-version', version],
    ['--catalog-version', '../release']]) assert.throws(() => parseAssetCliArgs(['archive', ...args]));
});

test('archiving verifies the pair before replacement and leaves original exports and evidence alone', async t => {
  const { root, directory, file, source, manifest, pack, check } = await fixture(t);
  await assert.rejects(check, /Uncompressed/);
  assert.deepEqual(await readdir(root), [release]);
  await writeFile(file('manifest.json'), manifest.subarray(0, -1));
  await assert.rejects(pack, /checksum mismatch/);
  assert.ok((await readFile(file('source.json'))).equals(source));
  assert.ok(!(await readdir(directory)).some(name => name.endsWith('.gz')));
  await writeFile(file('manifest.json'), manifest);
  await pack();
  const packed = file('source.json.gz');
  const before = await stat(packed, { bigint: true });
  assert.deepEqual(await check(), { checked: 1 });
  await pack();
  assert.equal((await stat(packed, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.ok((await readCatalogArchive(packed)).equals(source));
  assert.ok((await readCatalogArchive(file('manifest.json.gz'))).equals(manifest));
  for (const name of ['original-input.json', 'supplied-input.json', 'verification.json']) {
    assert.equal(await readFile(file(name), 'utf8'), JSON.stringify({ name }));
  }
});

test('legacy root checks use the recorded input digest and never infer a missing batch receipt', async t => {
  const { file, pack, check } = await fixture(t);
  await pack();
  const original = await readFile(file('original-input.json'));
  await writeFile(file('original-input.json'), Buffer.concat([original, Buffer.from('\n')]));
  await assert.rejects(check, /Existing catalog input differs/);
  await writeFile(file('original-input.json'), original);
  await check();
  await writeFile(file('original-input.sha256'), hash('sha256', original) + '\n');
  await writeFile(file('batch-original-input.json'), '{}');
  await assert.rejects(check, /Catalog preflight checksum mismatch/);
});

const exportsByRevision = new Map<ArchiveVersion, { original: Buffer; supplied?: Buffer }>();

async function packageFixture(t: TestContext, revision: ArchiveVersion = 23) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = `111k-catalog-v${revision}` as const;
  const directory = join(root, archive);
  await mkdir(directory);
  const file = (name: string) => join(directory, name);
  for (const name of catalogArchiveFixtures[archive]) {
    await copyFile(releaseInput(archive, name), file(name));
  }
  let inputs = exportsByRevision.get(revision);
  if (!inputs) {
    const { original, supplied } = historicalCatalogInputs(revision, (await readCatalogArchive(file('source.json.gz'))).toString('utf8'));
    inputs = { original: zstdCompressSync(original), supplied: supplied ? zstdCompressSync(supplied) : undefined };
    exportsByRevision.set(revision, inputs);
  }
  await writeFile(file('original-input.json'), zstdDecompressSync(inputs.original));
  if (inputs.supplied) await writeFile(file('supplied-input.json'), zstdDecompressSync(inputs.supplied));
  const check = () => archiveCatalogs(root, { check: true });
  return { file, check };
}

test('packaged archives verify six supplied exports and reject missing, changed or excess exports', async t => {
  const { file, check } = await packageFixture(t);
  const receipt = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  const record = async (supplied: unknown[]) => {
    const preflight = JSON.stringify({ ...receipt, supplied });
    await writeFile(file('preflight.json'), preflight);
    await writeFile(file('verification.json'), JSON.stringify({ ...proof, preflightSha256: hash('sha256', preflight) }));
  };
  await rm(file('supplied-input.json'));
  await record([]);
  await assert.rejects(check, /Invalid supplied catalog inputs/);
  const families = ['paintings', '3d', 'animated', 'videos', 'relics', 'html'];
  const supplied = await Promise.all(families.map(async (family, index) => {
    const name = `supplied-input-${index + 1}.json`;
    const source = JSON.stringify({ [`${family}/1.${family === 'videos' ? 'webp' : 'png'}`]: [640, 480] });
    await writeFile(file(name), source);
    return { name, sha256: hash('sha256', source), families: [family], rows: 1 };
  }));
  await record(supplied);
  assert.deepEqual(await check(), { checked: 1 });
  await record([...supplied, { ...supplied[5], name: 'supplied-input-7.json' }]);
  await assert.rejects(check, /Invalid supplied catalog inputs/);
  await record(supplied);
  await writeFile(file('supplied-input-6.json'), '{}');
  await assert.rejects(check, /checksum mismatch.*supplied-input-6/);
  await rm(file('supplied-input-6.json'));
  await assert.rejects(check, /Missing catalog evidence.*supplied-input-6/);
});

test('pinned shared catalogs require both receipts once primary release files appear', async t => {
  const { file, check } = await packageFixture(t);
  await writeFile(file('original-input.sha256'), hash('sha256', await readFile(file('original-input.json'))) + '\n');
  await writeFile(file('supplied-input-2.json'), '{}');
  await assert.rejects(check, /Unexpected supplied catalog input/);
  await rm(file('supplied-input-2.json'));
  await rm(file('supplied-input.json'));
  await assert.rejects(check, /Missing catalog evidence.*supplied-input/);
  await rm(file('preflight.json'));
  await rm(file('verification.json'));
  assert.deepEqual(await check(), { checked: 1 });
  for (const name of ['supplied-input.json', 'supplied-input-1.json', 'README.md']) {
    await writeFile(file(name), '{}');
    await assert.rejects(check, /Catalog preflight checksum mismatch/);
    await rm(file(name));
  }
});

test('a pinned mainnet root must match the exact installed block bytes even with refreshed receipts', async t => {
  const { file, check } = await packageFixture(t);
  await writeFile(file('original-input.sha256'), hash('sha256', await readFile(file('original-input.json'))) + '\n');
  assert.deepEqual(await check(), { checked: 1 });
  const original = await readFile(file('collection-blocks.json'), 'utf8');
  const blocks = JSON.parse(original);
  blocks.ranges.painting.at(-1)[0]++;
  const receipt = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  for (const bytes of [original + '\n', JSON.stringify(blocks, null, 2) + '\n']) {
    await writeFile(file('collection-blocks.json'), bytes);
    const preflight = JSON.stringify({ ...receipt, collectionBlocksFileSha256: hash('sha256', bytes) }, null, 2) + '\n';
    await writeFile(file('preflight.json'), preflight);
    await writeFile(file('verification.json'), JSON.stringify({ ...proof, preflightSha256: hash('sha256', preflight) }));
    await assert.rejects(check, /Shared collection blocks differ/);
  }
});

test('packaged archives reject incomplete or contradictory publication, scheduler and health results', async t => {
  const { file, check } = await packageFixture(t);
  const path = file('verification.json');
  const proof = JSON.parse(await readFile(path, 'utf8'));
  const { publication, scheduler, publicHealth } = proof;
  const beforeDeadline = new Date(Date.parse(scheduler.observationDeadlineUtc) - 1).toISOString();
  const mismatch = /Incomplete or inconsistent catalog release results/;
  for (const change of [
    { slots: 111_110 }, { readyAtActivation: 0 }, { published: 0 }, { futureAllocations: 0 },
    { publiclyReadyAtVerification: 0 }, { hatchedAtVerification: -1 }, { verificationPasses: 2 },
    { conflicts: 1 }, { retrying: 1 }, { pendingEnrichment: 1 }, { failedEnrichment: 1 },
  ]) {
    await writeFile(path, JSON.stringify({ ...proof, publication: { ...publication, ...change } }));
    await assert.rejects(check, mismatch);
  }
  for (const change of [
    { ethereumReveal: 'failed' }, { worker: 'other' }, { workerVersionId: 'invalid' }, { jobCount: 0 },
    { jobCount: 1, commercePaused: false },
    { revealCompleted: 0 }, { scheduledUtc: beforeDeadline }, { observationDeadlineUtc: beforeDeadline },
    { scheduledUtc: 'invalid' }, { commercePaused: undefined },
  ]) {
    await writeFile(path, JSON.stringify({ ...proof, scheduler: { ...scheduler, ...change } }));
    await assert.rejects(check, mismatch);
  }
  for (const change of [
    { config: 'paused' }, { stats: 'paused' }, { readyListMatched: false }, { readyListCount: 0 },
    { batchReadyAtCheck: publication.publiclyReadyAtVerification - 1 }, { batchReadyAtCheck: publication.readyAtActivation + 1 },
  ]) {
    await writeFile(path, JSON.stringify({ ...proof, publicHealth: { ...publicHealth, ...change } }));
    await assert.rejects(check, mismatch);
  }
  for (const change of [{ cleanup: { remaining: 1 } }, { cleanup: undefined }, { verifiedUtc: beforeDeadline }, { publication: undefined }]) {
    await writeFile(path, JSON.stringify({ ...proof, ...change }));
    await assert.rejects(check, mismatch);
  }
  for (const change of [{ jobCount: 1, commercePaused: true }, { jobCount: 2, commercePaused: false }, { jobCount: 2, commercePaused: true }]) {
    await writeFile(path, JSON.stringify({ ...proof, scheduler: { ...scheduler, ...change },
      publicHealth: { ...publicHealth, batchReadyAtCheck: publication.publiclyReadyAtVerification + 1 } }));
    assert.deepEqual(await check(), { checked: 1 });
  }
});

test('pre-package mainnet verification must identify the installed target catalog', async t => {
  const { file, check } = await packageFixture(t, 22);
  const path = file('verification.json');
  const proof = JSON.parse(await readFile(path, 'utf8'));
  const previous = JSON.parse(await readFile(file('preflight.json'), 'utf8')).catalog.predecessor;
  for (const registry of [
    { ...proof.registry, catalogSha256: previous.manifestSha256 },
    { ...proof.registry, catalogVersion: previous.catalogVersion },
    undefined,
  ]) {
    await writeFile(path, JSON.stringify({ ...proof, registry }));
    await assert.rejects(check, /Catalog registry mismatch/);
  }
  await writeFile(path, JSON.stringify(proof));
  assert.deepEqual(await check(), { checked: 1 });
});

test('historical mainnet exports require both the supplied file and its recorded checksum', async t => {
  const earlier = await packageFixture(t, 14);
  assert.deepEqual(await earlier.check(), { checked: 1 });
  await writeFile(earlier.file('supplied-input-1.json'), '{}');
  await assert.rejects(earlier.check, /Unexpected supplied catalog input/);
  await rm(earlier.file('supplied-input-1.json'));
  await writeFile(earlier.file('supplied-input.json'), '{}');
  await assert.rejects(earlier.check, /supplied-input/);
  for (const revision of [15, 22] as const) {
    const { file, check } = await packageFixture(t, revision);
    const preflight = await readFile(file('preflight.json'));
    const receipt = JSON.parse(preflight.toString('utf8'));
    assert.deepEqual(await check(), { checked: 1 });
    delete receipt.suppliedInputSha256;
    await writeFile(file('preflight.json'), JSON.stringify(receipt));
    await assert.rejects(check, /supplied-input/);
    await rm(file('supplied-input.json'));
    await assert.rejects(check, /supplied-input/);
    await writeFile(file('preflight.json'), preflight);
    await assert.rejects(check, /Missing catalog evidence.*supplied-input/);
    await writeFile(file('supplied-input.json'), '{}');
    await assert.rejects(check, /checksum mismatch.*supplied-input/);
  }
});

test('the archive check rejects incomplete historical mainnet releases', async t => {
  const { file, check } = await packageFixture(t, 22);
  const path = file('verification.json');
  const proof = JSON.parse(await readFile(path, 'utf8'));
  for (const change of [
    { registry: { ...proof.registry, operationPointerCleared: false } },
    { publication: { ...proof.publication, failedEnrichment: 1 } },
    { scheduler: undefined }, { cleanup: undefined },
  ]) {
    await writeFile(path, JSON.stringify({ ...proof, ...change }));
    await assert.rejects(check, /Incomplete or inconsistent catalog release results/);
  }
  const { sourceSha256 } = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  await writeFile(file('preflight.json'), JSON.stringify({ sourceSha256 }));
  await rm(path);
  await assert.rejects(check, /Missing installed mainnet allocation/);
});

test('pre-package mainnet policies and publication counts must match their installed definition', async t => {
  const { file, check } = await packageFixture(t, 22);
  const path = file('preflight.json');
  const original = await readFile(path, 'utf8');
  const receipt = JSON.parse(original);
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  assert.deepEqual(await check(), { checked: 1 });
  receipt.policy.preassigned--;
  receipt.policy.future++;
  await writeFile(path, JSON.stringify(receipt));
  await assert.rejects(check, /Installed allocation counts differ/);
  await writeFile(path, original);
  proof.publication.published--;
  await writeFile(file('verification.json'), JSON.stringify(proof));
  await assert.rejects(check, /Installed allocation counts differ/);
});

for (const revision of [22, 23] as const) test(`v${revision} archived block history must match the installed allocation`, async t => {
  const { file, check } = await packageFixture(t, revision);
  const path = file('collection-blocks.json');
  const blocks = JSON.parse(await readFile(path, 'utf8'));
  const receipt = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  blocks.ranges.painting[0][1] = 'Changed historical block';
  validateRevealCollectionBlocks(blocks);
  const bytes = JSON.stringify(blocks, null, 2) + '\n';
  await writeFile(path, bytes);
  if (revision === 23) {
    await assert.rejects(check, /checksum mismatch.*collection-blocks/);
    receipt.collectionBlocksFileSha256 = hash('sha256', bytes);
    const preflight = JSON.stringify(receipt, null, 2) + '\n';
    await writeFile(file('preflight.json'), preflight);
    await writeFile(file('verification.json'), JSON.stringify({ ...proof, preflightSha256: hash('sha256', preflight) }));
  }
  await assert.rejects(check, /Archived collection blocks differ from the installed allocation/);
});

test('coordinated receipt edits cannot turn an installed mainnet allocation into a future-only release', async t => {
  const { file, check } = await packageFixture(t);
  const preflight = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  const { definition, targetCatalog } = getInstalledMixedAllocation(preflight.batchId);
  assert.ok(definition.version === 2 && mixedAllocationCounts(definition).readyCount > 0);
  Object.assign(proof.publication, { published: 0, readyAtActivation: 0, hatchedAtVerification: 0,
    publiclyReadyAtVerification: 0, futureAllocations: preflight.totalCount });
  proof.publicHealth.batchReadyAtCheck = 0;
  const save = async () => {
    const bytes = JSON.stringify(preflight, null, 2) + '\n';
    await writeFile(file('preflight.json'), bytes);
    await writeFile(file('verification.json'), JSON.stringify({ ...proof, preflightSha256: hash('sha256', bytes) }));
  };
  Object.assign(preflight, { readyCount: 0, futureCount: preflight.totalCount });
  await save();
  await assert.rejects(check, /Incomplete or inconsistent catalog release results/);
  preflight.preassignedCount = 0;
  await save();
  await assert.rejects(check, /Installed allocation counts differ/);

  const future = { ...definition, batchId: 'fixture-future-only', groups: definition.groups.map(group => ({ ...group, ownerCount: 0 })) };
  preflight.batchId = proof.batchId = future.batchId;
  await save();
  await assert.rejects(check, /Installed allocation identity differs/);
  preflight.batchId = proof.batchId = definition.batchId;
  const collectionBlocks: unknown = JSON.parse(await readFile('scripts/ethereum-metadata/reveal-assets/111k_devnet/collection-blocks.json', 'utf8'));
  const ownerSupplement: unknown = JSON.parse(await readFile('shared/ethereum/ownerHatchingCatalog.json', 'utf8'));
  validateRevealCollectionBlocks(collectionBlocks);
  validateOwnerHatchingCatalog(ownerSupplement);
  const predecessor = getRevealCatalog(future.predecessor.catalogVersion, future.predecessor.manifestSha256)!;
  const pkg = buildMixedReleasePackage({ definition: future, targetCatalog, predecessor, collectionBlocks, ownerSupplement });
  const definitionSha256 = mixedAllocationHash(future);
  const packageSha256 = revealCatalogPackageHash(pkg);
  preflight.definitionSha256 = proof.definitionSha256 = definitionSha256;
  preflight.promotionMedia.definitionSha256 = preflight.applyMedia.definitionSha256 = definitionSha256;
  preflight.packageSha256 = proof.packageSha256 = proof.scheduler.watchdog.packageSha256 = packageSha256;
  await save();
  await assert.rejects(check, /Installed allocation identity differs/);
  preflight.batchId = proof.batchId = future.batchId;
  await save();
  assert.deepEqual(await check(), { checked: 1 });
  preflight.totalCount++;
  preflight.futureCount++;
  proof.publication.futureAllocations++;
  await save();
  await assert.rejects(check, /Catalog additions differ/);
});

test('the pre-summary v23 package requires a complete matching verification and all reviewed exports', async t => {
  const { file, check } = await packageFixture(t);
  assert.deepEqual(await check(), { checked: 1 });
  const path = file('verification.json');
  const bytes = await readFile(path);
  const proof = JSON.parse(bytes.toString('utf8'));
  await rm(path);
  await assert.rejects(check, /Catalog preflight checksum mismatch/);
  for (const packageSha256 of [proof.packageSha256, undefined]) {
    await writeFile(path, JSON.stringify({ ...proof, preflightSha256: undefined, packageSha256 }));
    await assert.rejects(check, /Catalog preflight checksum mismatch/);
  }
  for (const changed of [{ deploymentId: 'other' }, { batchId: 'other' }, { chainId: 11155111 },
    { definitionSha256: 'a'.repeat(64) }, { packageSha256: 'b'.repeat(64) }, { packageSha256: undefined }]) {
    await writeFile(path, JSON.stringify({ ...proof, ...changed }));
    await assert.rejects(check, /Catalog release identity mismatch/);
  }
  for (const changed of [{ catalogVersion: '111k-v22' }, { catalogSha256: 'c'.repeat(64) }, { catalogRevision: 1 }]) {
    await writeFile(path, JSON.stringify({ ...proof, registry: { ...proof.registry, ...changed } }));
    await assert.rejects(check, /Catalog registry mismatch/);
  }
  await writeFile(path, JSON.stringify({ ...proof, scheduler: { watchdog: { ...proof.scheduler.watchdog, registryRevision: 1 } } }));
  await assert.rejects(check, /Catalog watchdog mismatch/);
  await writeFile(path, bytes);
  const batch = file('batch-' + proof.batchId);
  await mkdir(batch);
  for (const name of ['original-input.json', 'collection-blocks.json']) await copyFile(file(name), join(batch, name));
  for (const name of ['supplied-input.json', 'preflight.json', 'verification.json']) await fs.rename(file(name), join(batch, name));
  await writeFile(file('original-input.sha256'), hash('sha256', await readFile(file('original-input.json'))) + '\n');
  assert.deepEqual(await check(), { checked: 1 });
  const wrongBatch = file('batch-other');
  await fs.rename(batch, wrongBatch);
  await assert.rejects(check, /Catalog release identity mismatch/);
  await fs.rename(wrongBatch, batch);
  await writeFile(join(batch, 'supplied-input.json'), '{}');
  await assert.rejects(check, /checksum mismatch.*supplied-input/);
});

for (const [change, error] of [
  ['missing archive', /Missing catalog archive/],
  ['replaced archive', /checksum mismatch/],
  ['corrupt archive', { code: 'Z_DATA_ERROR' }],
  ['changed manifest', /Catalog file changed/],
] as const) {
  test(`archiving preserves both plain files after a ${change} during manifest publication`, async t => {
    const { root, file, source, manifest, pack, check } = await fixture(t);
    const archive = file('source.json.gz');
    const modified = Buffer.from('changed');
    const originalLink = fs.link;
    const publish = mockMethod(t, fs, 'link', async (temporary, destination) => {
      await originalLink(temporary, destination);
      if (destination !== file('manifest.json.gz')) return;
      if (change === 'missing archive') await rm(archive);
      if (change === 'replaced archive') await writeFile(archive, gzipSync(modified));
      if (change === 'corrupt archive') await writeFile(archive, modified);
      if (change === 'changed manifest') await writeFile(file('manifest.json'), modified);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(pack, error);
    } finally {
      publish.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok((await readFile(file('source.json'))).equals(source));
    assert.ok((await readFile(file('manifest.json'))).equals(change === 'changed manifest' ? modified : manifest));
    assert.deepEqual(await readdir(join(root, '.cache')), []);
    if (change === 'changed manifest') await writeFile(file('manifest.json'), manifest);
    else await rm(archive, { force: true });
    await pack();
    await check();
  });
}

test('archiving catches a source archive removed during the final verification pass', async t => {
  const { file, source, manifest, pack } = await fixture(t);
  const originalRead = fs.readFile;
  const reader = mockMethod(t, fs, 'readFile', async (path, options) => {
    const bytes = await originalRead(path, options);
    if (path === file('source.json.gz') && existsSync(file('manifest.json.gz'))) await rm(path);
    return bytes;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(pack, /Catalog file changed: .*source\.json\.gz/);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await readFile(file('source.json'))).equals(source));
  assert.ok((await readFile(file('manifest.json'))).equals(manifest));
});

test('retry removes only recognized archive leftovers after validating the release', async t => {
  const { file, manifest, pack, check } = await fixture(t);
  const partial = file(`source.json.gz.${randomUUID()}.tmp`);
  const unrelated = ['source.json.gz.notes.tmp', `original-input.json.gz.${randomUUID()}.tmp`, `manifest.json.gz.${randomUUID()}.tmp.bak`];
  for (const name of unrelated) await writeFile(file(name), name);
  await writeFile(partial, 'partial');
  await writeFile(file('manifest.json'), 'invalid');
  await assert.rejects(pack, /checksum mismatch/);
  assert.equal(await readFile(partial, 'utf8'), 'partial');
  await writeFile(file('manifest.json'), manifest);
  await pack();
  await assert.rejects(stat(partial), { code: 'ENOENT' });

  const published = file(`manifest.json.gz.${randomUUID()}.tmp`);
  await link(file('manifest.json.gz'), published);
  await assert.rejects(check, /Unfinished catalog archive/);
  assert.ok((await readCatalogArchive(file('manifest.json.gz'))).equals(manifest));
  assert.equal((await stat(published)).nlink, 2);
  await pack();
  await assert.rejects(stat(published), { code: 'ENOENT' });
  await check();
  for (const name of unrelated) assert.equal(await readFile(file(name), 'utf8'), name);
});

test('only the archive lock owner can clean staging files', async t => {
  const { root, pack, check } = await fixture(t);
  const staging = join(root, '.cache', version + '.archive');
  const partial = staging + '.source.json.gz.tmp';
  await withMetadataLock(staging + '.lock', async () => {
    await writeFile(partial, 'in use');
    await assert.rejects(pack, /Another metadata operation owns/);
    await assert.rejects(check, /Unfinished catalog archive/);
    assert.equal(await readFile(partial, 'utf8'), 'in use');
  });
  await pack();
  await check();
  assert.deepEqual(await readdir(join(root, '.cache')), []);
});

test('archive recovery refuses non-regular temporary files', async t => {
  const { file, pack, check } = await fixture(t);
  const temporary = file(`source.json.gz.${randomUUID()}.tmp`);
  await symlink(file('original-input.json'), temporary);
  await assert.rejects(check, /Expected a regular catalog file/);
  await assert.rejects(pack, /Expected a regular catalog file/);
  assert.equal(await readFile(temporary, 'utf8'), JSON.stringify({ name: 'original-input.json' }));
});

test('an interrupted archive resumes only when the existing gzip matches the pinned bytes', async t => {
  const { root, directory, file, source, pack, check } = await fixture(t);
  await assert.rejects(archiveCatalogs(root, { catalogVersion: '111k-v8' }), /No generated archive/);
  const packed = file('source.json.gz');
  assert.equal(catalogArchivePath(directory, 'source.json'), file('source.json'));
  await writeFile(packed, gzipSync('wrong'));
  assert.throws(() => catalogArchivePath(directory, 'source.json'), /Conflicting catalog files/);
  await assert.rejects(pack, /checksum mismatch/);
  assert.ok((await readFile(file('source.json'))).equals(source));
  await writeFile(packed, gzipSync(source));
  await pack();
  assert.equal(catalogArchivePath(directory, 'source.json'), packed);
  await check();
  await writeFile(packed, gzipSync('wrong'));
  await assert.rejects(check, /checksum mismatch/);
  await writeFile(packed, Buffer.from([31, 139]));
  await assert.rejects(check, { code: 'Z_BUF_ERROR' });
  await rm(packed);
  await assert.rejects(check, /Missing catalog archive/);
});

test('packaged media receipts must match the release even after refreshing the preflight checksum', async t => {
  const { file, check } = await packageFixture(t);
  const preflight = JSON.parse(await readFile(file('preflight.json'), 'utf8'));
  const proof = JSON.parse(await readFile(file('verification.json'), 'utf8'));
  const save = async (media: Record<string, unknown>) => {
    const bytes = JSON.stringify({ ...preflight, ...media }, null, 2) + '\n';
    await writeFile(file('preflight.json'), bytes);
    await writeFile(file('verification.json'), JSON.stringify({ ...proof, preflightSha256: hash('sha256', bytes) }));
  };
  const missing = { promotionMedia: undefined, applyMedia: undefined };
  for (const change of [
    missing, { promotionMedia: undefined }, { applyMedia: undefined },
    { applyMedia: { ...preflight.applyMedia, mediaObjects: preflight.applyMedia.mediaObjects - 1 } },
    { promotionMedia: { ...preflight.promotionMedia, traitSources: 0 } },
    { promotionMedia: { ...preflight.promotionMedia, definitionSha256: 'f'.repeat(64) } },
    { applyMedia: { ...preflight.applyMedia, checkedAt: 'invalid' } },
    { recheckedMedia: { ...preflight.applyMedia, mediaObjects: 0 } },
  ]) {
    await save(change);
    await assert.rejects(check, /media/i);
  }
  await save({ ...missing, recheckedMedia: preflight.applyMedia });
  assert.deepEqual(await check(), { checked: 1 });
});

for (const [revision, count, timestamp] of [
  [11, 'originalImages', 'checkedUtc'], [15, 'mediaObjects', 'checkedUtc'], [22, 'mediaObjects', 'checkedAt'],
] as const) {
  test(`v${revision} requires promotion and apply media receipts in their original files`, async t => {
    const { file, check } = await packageFixture(t, revision);
    for (const [name, key] of [['preflight.json', 'promotionMedia'], ['verification.json', 'applyMedia']]) {
      const original = await readFile(file(name), 'utf8');
      const record = JSON.parse(original);
      const media = record[key];
      const invalid = [undefined, { ...media, [count]: 0 }, { ...media, [timestamp]: 'invalid' },
        { ...media, traitSources: 0 }, { ...media, definitionSha256: 'a'.repeat(64) }];
      for (const value of invalid) {
        await writeFile(file(name), JSON.stringify({ ...record, [key]: value }));
        await assert.rejects(check, /media/i);
      }
      await writeFile(file(name), original);
    }
    assert.deepEqual(await check(), { checked: 1 });
  });
}
