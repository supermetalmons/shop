import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { bundledCollectionBlocks } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import ownerSupplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { validateRevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { getRevealCatalog } from '../../shared/ethereum/revealCatalogRegistry.ts';
import { mixedOwnerBatches, mixedReleaseBlockHash } from '../../shared/ethereum/revealMixedAllocation.ts';
import { syncDirectory, syncParentDirectory, writeDurableFile, type DurableFileIo } from '../shared/durableFile.ts';
import { sha256 } from './catalog.ts';
import { archiveReviewedCatalog, checkPinnedCatalogBlocks, readCatalogArchive, readCatalogOriginal } from './catalogArchive.ts';
import type { PreparedMixedRelease } from './mixedAllocation.ts';
import { readArtworkSource } from './ownerHatchingCatalog.ts';

type CatalogInput = Pick<PreparedMixedRelease, 'definition' | 'originalSource'>;
type ArchiveInput = Pick<PreparedMixedRelease, 'targetCatalog' | 'normalizedSource' | 'originalSource'> & {
  definition: Extract<PreparedMixedRelease['definition'], { version: 2 }>;
  legacyMainnetReplay?: boolean;
};
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export async function writeOnce(path: string, source: string, io: Partial<DurableFileIo> = {}) {
  const existing = stat(path);
  if (existing) {
    assert.ok(existing.isFile() && (await readFile(path)).equals(Buffer.from(source)), 'Existing release evidence differs.');
    syncParentDirectory(path, io);
    return;
  }
  writeDurableFile({ filePath: path, mode: 'create', permissions: 0o644, source, verificationMessage: 'Release evidence write failed.' }, io);
}

async function ensureArchive(releases: string, release: ArchiveInput, blocks: string) {
  const { catalogVersion } = release.definition.target;
  const name = catalogVersion.replace('111k-', '111k-catalog-');
  const path = join(releases, name);
  const existing = stat(path);
  if (!existing) {
    const temporary = await mkdtemp(join(releases, '.cache', 'mixed-'));
    try {
      const staged = join(temporary, name);
      await mkdir(staged);
      await writeOnce(join(staged, 'source.json'), release.normalizedSource);
      await writeOnce(join(staged, 'manifest.json'), pretty(release.targetCatalog));
      await writeOnce(join(staged, 'original-input.json'), release.originalSource);
      await writeOnce(join(staged, 'original-input.sha256'), release.definition.sourceSha256 + '\n');
      await writeOnce(join(staged, 'collection-blocks.json'), blocks);
      await archiveReviewedCatalog(temporary, release.targetCatalog, false);
      await rename(staged, path);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  } else if (release.legacyMainnetReplay && existing.isDirectory() &&
    !['original-input.sha256', 'preflight.json', 'verification.json', 'batch-original-input.json'].some(file => stat(join(path, file)))) {
    const expected = { 'original-input.json': release.originalSource, 'collection-blocks.json': blocks,
      'source.json.gz': release.normalizedSource, 'manifest.json.gz': pretty(release.targetCatalog) };
    for (const [file, source] of Object.entries(expected)) {
      const archived = join(path, file);
      assert.ok(stat(archived)?.isFile() && (await readCatalogArchive(archived)).equals(Buffer.from(source)),
        `Interrupted mainnet archive differs from the verified release: ${file}`);
    }
    await writeOnce(join(path, 'original-input.sha256'), release.definition.sourceSha256 + '\n');
  }
  await archiveReviewedCatalog(releases, release.targetCatalog, true);
  return path;
}

async function ensureHistoricalBatch(releases: string, release: ArchiveInput, directory: string, version: number) {
  const catalog = release.targetCatalog;
  const source = version === 5 ? join(releases, '111k-catalog-v6/predecessor-source.json')
    : join(releases, '111k-catalog-v' + version, version === 9 ? 'source.json.gz' : 'source.json');
  assert.ok(stat(source)?.isFile() &&
    (await readCatalogArchive(source)).equals(Buffer.from(release.normalizedSource)),
  'Historical source or manifest differs from the reviewed catalog.');
  const temporary = await mkdtemp(join(releases, '.cache', 'mixed-'));
  try {
    for (const [name, data] of [['source.json.gz', release.normalizedSource], ['manifest.json.gz', pretty(catalog)]]) {
      const destination = join(directory, name);
      if (!stat(destination)) {
        const staged = join(temporary, name);
        await writeFile(staged, gzipSync(data, { level: 9 }), { flag: 'wx', flush: true });
        assert.ok((await readCatalogArchive(staged)).equals(Buffer.from(data)), 'Historical archive round trip failed.');
        await link(staged, destination);
        syncDirectory(directory);
      }
      assert.ok(stat(destination)?.isFile() && (await readCatalogArchive(destination)).equals(Buffer.from(data)),
        'Existing historical batch archive differs.');
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

function compatibleInputs(original: string, release: CatalogInput) {
  const saved = readArtworkSource(original);
  const reviewed = readArtworkSource(release.originalSource);
  const batches = mixedOwnerBatches(ownerSupplement, release.definition.ownerSupplementSha256);
  if (!batches) return false;
  for (const batch of batches) {
    for (const { assetId, animationExtension, width, height, collectionBlock } of batch.artworks) {
      const path = `animated/${assetId}.${animationExtension}`;
      const before = saved[path], after = reviewed[path];
      if (before && after && (before[0] !== after[0] || before[1] !== after[1])) return false;
      for (const source of [saved, reviewed]) {
        if (!source[path]) continue;
        const poster = source[`animated/${assetId}.png`];
        const [w, h, label] = source[path];
        if (!poster || poster[0] !== width || poster[1] !== height || poster[2] !== collectionBlock ||
          BigInt(w) * BigInt(height) !== BigInt(h) * BigInt(width) || label !== undefined && label !== collectionBlock) return false;
        delete source[path];
      }
    }
  }
  return release.definition.predecessor.catalogVersion === release.definition.target.catalogVersion || isDeepStrictEqual(saved, reviewed);
}

export async function checkSharedCatalogInput(releases: string, release: CatalogInput, expectedBlocks: () => string | Promise<string>) {
  const version = release.definition.target.catalogVersion;
  const directory = join(releases, version.replace('111k-', '111k-catalog-'));
  const original = await readCatalogOriginal(directory);
  if (original === undefined) {
    assert.ok(Number(version.slice(6)) < 10 || !stat(directory), `Missing original input for ${version}.`);
    return false;
  }
  await checkPinnedCatalogBlocks(directory, expectedBlocks);
  if (original === release.originalSource) return false;
  assert.ok(compatibleInputs(original, release), 'Existing catalog input differs from the reviewed release.');
  return true;
}

async function ownsPrimary(archive: string, definition: ArchiveInput['definition']) {
  let owner: { batchId: string; deploymentId: string } | undefined;
  for (const name of ['preflight.json', 'verification.json']) {
    const path = join(archive, name);
    const info = stat(path);
    if (!info) continue;
    assert.ok(info.isFile(), 'Invalid primary release evidence.');
    const row = JSON.parse(await readFile(path, 'utf8'));
    assert.ok(typeof row?.batchId === 'string' && row.batchId && typeof row.deploymentId === 'string' && row.deploymentId &&
      (!owner || owner.batchId === row.batchId && owner.deploymentId === row.deploymentId), 'Existing release evidence differs.');
    owner = row;
  }
  if (!owner) return !stat(join(archive, 'README.md')) && !stat(join(archive, 'definition.json'));
  return owner.batchId === definition.batchId && owner.deploymentId === definition.deploymentId;
}

export async function prepareEvidenceArchive(releases: string, release: ArchiveInput, blocks: string) {
  const { batchId, target, predecessor, chainId } = release.definition;
  validateRevealAssetCatalog(release.targetCatalog, target);
  assert.ok(sha256(release.normalizedSource) === release.targetCatalog.source.sha256, 'Reviewed catalog source changed.');
  const installed = getRevealCatalog(target.catalogVersion);
  if (installed) validateRevealAssetCatalog(installed, target);
  if (installed || bundledCollectionBlocks.catalogs.some(entry => entry.catalogVersion === target.catalogVersion)) {
    assert.ok(mixedReleaseBlockHash(bundledCollectionBlocks, target) === release.definition.collectionBlocksSha256,
      'Installed collection blocks differ from the reviewed catalog.');
  }
  const version = Number(target.catalogVersion.slice(6));
  const historical = version < 10;
  const archive = historical ? join(releases, '111k-catalog-v' + version) : await ensureArchive(releases, release, blocks);
  if (version === 5 && !stat(archive)) await mkdir(archive);
  assert.ok(stat(archive)?.isDirectory(), 'Invalid mixed release archive.');
  syncDirectory(releases);
  const distinctInput = await checkSharedCatalogInput(releases, release, () => blocks);
  const batchDirectory = join(archive, 'batch-' + batchId);
  const primary = !historical && chainId === 1 && target.catalogVersion !== predecessor.catalogVersion &&
    !stat(batchDirectory) && await ownsPrimary(archive, release.definition);
  const directory = primary ? archive : batchDirectory;
  if (!stat(directory)) await mkdir(directory);
  assert.ok(stat(directory)?.isDirectory(), 'Invalid mixed release directory.');
  if (!primary) syncDirectory(archive);
  if (historical) await ensureHistoricalBatch(releases, release, directory, version);
  const inputName = primary && distinctInput ? 'batch-original-input.json' : 'original-input.json';
  if (!primary) await writeOnce(join(directory, inputName), release.originalSource);
  await writeOnce(join(directory, 'collection-blocks.json'), blocks);
  return { directory, primary, prefix: primary || historical ? '' : '../', inputName };
}
