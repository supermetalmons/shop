import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { link, open, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { computeRevealCatalogDescriptor, isRevealCatalogDescriptor, sameRevealCatalog,
  validateRevealAssetCatalog, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { selectRevealCollectionBlocks, validateRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationCounts, mixedAllocationHash, mixedReleaseBlockHash, validateMixedAllocationDefinition,
  type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { sameRevealWatchdog } from '../../shared/scheduledJobs.ts';
import { syncDirectory } from '../shared/durableFile.ts';
import { MIXED_SOURCE_FAMILIES } from '../shared/ethereumMixedSourceFamilies.ts';
import { withMetadataLock } from './lock.ts';
import { mixedCatalogChanges } from './mixedCatalogChanges.ts';
import { historicalMediaChecks, mediaReceipts } from './mixedMediaReceipts.ts';

const archiveTemporary = /^(source\.json|manifest\.json)\.gz\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;

export async function readCatalogArchive(path: string | URL): Promise<Buffer> {
  const bytes = await readFile(path);
  return String(path).endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes;
}

function fileStat(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Expected a regular catalog file: ${path}`);
  return stat;
}

async function originalInputChecksum(directory: string) {
  const pin = join(directory, 'original-input.sha256');
  if (fileStat(pin)) return readFile(pin, 'utf8');
  if (fileStat(join(directory, 'batch-original-input.json'))) return;
  const name = basename(directory);
  const record = join(directory, name === '111k-catalog-v9' ? 'source-normalization.json'
    : name === '111k-catalog-v10' ? 'definition.json' : 'preflight.json');
  if (!fileStat(record)) return;
  const receipt = JSON.parse(await readFile(record, 'utf8'));
  if (receipt.catalogChanges) return;
  const digest = name === '111k-catalog-v9' ? receipt.originalSha256 : receipt.sourceSha256;
  if (typeof digest === 'string') return digest + '\n';
}

export async function readCatalogOriginal(directory: string) {
  const path = join(directory, 'original-input.json');
  if (!fileStat(path)) {
    assert.ok(!fileStat(join(directory, 'original-input.sha256')), `Missing original input: ${path}`);
    return;
  }
  const checksum = await originalInputChecksum(directory);
  const bytes = await readFile(path);
  assert.ok(checksum === hash('sha256', bytes) + '\n', `Existing catalog input differs from its recorded checksum: ${path}`);
  return bytes.toString('utf8');
}

export async function checkPinnedCatalogBlocks(directory: string, expected: () => string | Promise<string>) {
  if (!fileStat(join(directory, 'original-input.sha256'))) return;
  const path = join(directory, 'collection-blocks.json');
  assert.ok(fileStat(path) && (await readFile(path)).equals(Buffer.from(await expected())),
    `Shared collection blocks differ from the catalog package: ${path}`);
}

export function catalogArchivePath(directory: string, name: 'source.json' | 'manifest.json') {
  const plain = join(directory, name);
  if (!fileStat(plain + '.gz')) return plain;
  if (fileStat(plain)) throw new Error(`Conflicting catalog files: ${plain} and ${plain}.gz`);
  return plain + '.gz';
}

async function verify(path: string, digest: string) {
  const bytes = await readCatalogArchive(path);
  if (hash('sha256', bytes) !== digest) throw new Error(`Catalog archive checksum mismatch: ${path}`);
  return bytes;
}

async function pack(path: string, bytes: Buffer, temporary: string) {
  const archive = path + '.gz';
  if (!fileStat(archive)) {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(gzipSync(bytes, { level: 9 }));
      await handle.sync();
      await link(temporary, archive);
    } finally {
      await handle.close();
      await unlink(temporary);
    }
  }
  if (!(await readCatalogArchive(archive)).equals(bytes)) throw new Error(`Archive round trip failed: ${archive}`);
}

export async function archiveReviewedCatalog(releases: string, catalog: RevealAssetCatalog, check: boolean) {
  validateRevealAssetCatalog(catalog);
  const version = catalog.catalogVersion;
  if (Number(version.slice(6)) < 9) throw new Error(`No generated archive for ${version}.`);
  const directory = join(releases, version.replace('111k-', '111k-catalog-'));
  if (!lstatSync(directory).isDirectory() || await readCatalogOriginal(directory) === undefined) {
    throw new Error(`Missing original input for ${version}.`);
  }
  const cache = join(releases, '.cache');
  const existing = lstatSync(cache, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error(`Expected a catalog cache directory: ${cache}`);
  const expected = new Map([['source.json', catalog.source.sha256]]);
  if (version !== '111k-v9') expected.set('manifest.json', hash('sha256', JSON.stringify(catalog, null, 2) + '\n'));
  const staging = join(cache, version + '.archive');
  const run = () => archiveFiles(directory, staging, expected, check);
  return check ? run() : withMetadataLock(staging + '.lock', run);
}

async function archiveFiles(directory: string, staging: string, expected: Map<string, string>, check: boolean) {
  const temporary = (name: string) => `${staging}.${name}.gz.tmp`;
  const candidates = [...expected.keys()].map(temporary);
  for (const entry of await readdir(directory)) {
    const name = archiveTemporary.exec(entry)?.[1];
    if (name && expected.has(name)) candidates.push(join(directory, entry));
  }
  const leftovers = candidates.filter(fileStat);
  if (check && leftovers.length) throw new Error(`Unfinished catalog archive: ${leftovers[0]}`);
  const pending = [];
  for (const [name, digest] of expected) {
    const path = join(directory, name);
    const plain = fileStat(path);
    const packed = fileStat(path + '.gz');
    if (check && plain) throw new Error(`Uncompressed release artifact: ${path}`);
    if (plain) pending.push({ path, bytes: await verify(path, digest), temporary: temporary(name) });
    if (packed) await verify(path + '.gz', digest);
    else if (!plain) throw new Error(`Missing catalog archive: ${path}.gz`);
  }
  if (check || (!pending.length && !leftovers.length)) return;
  for (const path of leftovers) await unlink(path);
  for (const { path, bytes, temporary } of pending) await pack(path, bytes, temporary);
  syncDirectory(directory);
  syncDirectory(dirname(staging));
  if (!pending.length) return;
  const verified = [];
  for (const { path, bytes } of pending) {
    const stat = fileStat(path);
    if (!stat || !(await readFile(path)).equals(bytes)) throw new Error(`Catalog file changed: ${path}`);
    verified.push({ path, stat });
  }
  for (const [name, digest] of expected) {
    const path = join(directory, name + '.gz');
    const stat = fileStat(path);
    if (!stat) throw new Error(`Missing catalog archive: ${path}`);
    await verify(path, digest);
    verified.push({ path, stat });
  }
  for (const { path, stat } of verified) {
    const current = fileStat(path);
    if (!current || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) {
      throw new Error(`Catalog file changed: ${path}`);
    }
  }
  for (const { path } of pending) unlinkSync(path);
  syncDirectory(directory);
}

async function readCatalogReceipts(directory: string, batch: boolean) {
  const preflight = join(directory, 'preflight.json');
  const verification = join(directory, 'verification.json');
  const proof = fileStat(verification) && JSON.parse(await readFile(verification, 'utf8'));
  const bytes = fileStat(preflight) && await readFile(preflight);
  const receipt = bytes && JSON.parse(bytes.toString('utf8'));
  const distinctInput = !batch && !!fileStat(join(directory, 'batch-original-input.json'));
  const files = await readdir(directory);
  const suppliedFiles = files.filter(name => name.startsWith('supplied-input') && name.endsWith('.json'));
  const primary = files.includes('original-input.sha256') && (suppliedFiles.length > 0 ||
    ['README.md', 'preflight.json', 'verification.json'].some(name => files.includes(name)));
  const packaged = batch || distinctInput || primary ||
    ['packageSha256', 'supplied', 'collectionBlocksFileSha256', 'catalogChanges'].some(key => Object.hasOwn(receipt ?? {}, key)) ||
    Object.hasOwn(proof ?? {}, 'packageSha256') || Object.hasOwn(proof ?? {}, 'preflightSha256');
  if (!packaged) return { receipt, proof, preflight, packaged, distinctInput, suppliedFiles };
  assert.ok(bytes && receipt && hash('sha256', bytes) === proof?.preflightSha256, `Catalog preflight checksum mismatch: ${preflight}`);
  if (Array.isArray(receipt.supplied)) {
    const listed = new Set(receipt.supplied.map((input: { name: string }) => input?.name));
    for (const name of suppliedFiles) assert.ok(listed.has(name), `Unexpected supplied catalog input: ${join(directory, name)}`);
  }
  const { batchId, deploymentId, chainId, definitionSha256, packageSha256, target, originalRevision, sourceCatalogRevision } = receipt;
  const { registry, scheduler } = proof;
  assert.ok([batchId, deploymentId].every(id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) &&
    [definitionSha256, packageSha256, receipt.sourceSha256, receipt.collectionBlocksFileSha256]
      .every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) &&
    (chainId === 1 || chainId === 11155111) && (batch ? basename(directory) === 'batch-' + batchId : chainId === 1) &&
    proof.batchId === batchId && proof.deploymentId === deploymentId && proof.chainId === chainId &&
    proof.definitionSha256 === definitionSha256 && proof.packageSha256 === packageSha256,
  `Catalog release identity mismatch: ${verification}`);
  assert.ok(isRevealCatalogDescriptor(target) && isRevealCatalogDescriptor(receipt.predecessor) &&
    basename(batch ? dirname(directory) : directory) === target.catalogVersion.replace('111k-', '111k-catalog-') &&
    registry?.state === 'active' && registry.operationPointerCleared === true && registry.catalogVersion === target.catalogVersion &&
    registry.catalogSha256 === target.manifestSha256 && Number.isSafeInteger(originalRevision) && originalRevision > 0 &&
    registry.originalRevision === originalRevision && Number.isSafeInteger(registry.revision) && registry.revision >= originalRevision + 3 &&
    Number.isSafeInteger(sourceCatalogRevision) && sourceCatalogRevision >= 0 && registry.catalogRevision === sourceCatalogRevision + 1,
  `Catalog registry mismatch: ${verification}`);
  assert.ok(scheduler?.watchdog && sameRevealWatchdog(scheduler.watchdog, { ...target, deploymentId, packageSha256,
    registryRevision: registry.revision, catalogRevision: registry.catalogRevision }), `Catalog watchdog mismatch: ${verification}`);
  const { requireArchivedCompletion } = await import('./mixedReleaseCompletion.ts');
  requireArchivedCompletion(receipt, proof, verification);
  return { receipt, proof, preflight, packaged, distinctInput };
}

async function installedAllocations() {
  const entries: unknown = JSON.parse(await readFile(new URL('../../shared/ethereum/mixedAllocationReleases.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(entries), 'Invalid installed mixed release registry.');
  type Definition = Extract<MixedAllocationDefinition, { version: 2 }>;
  const batches = new Map<string, { definition: Definition; digest: string; counts: ReturnType<typeof mixedAllocationCounts> }>();
  const digests = new Set<string>();
  for (const entry of entries) {
    validateMixedAllocationDefinition(entry);
    assert.ok(entry.version === 2 && !batches.has(entry.batchId), 'Invalid or duplicate installed mixed release.');
    const digest = mixedAllocationHash(entry);
    batches.set(entry.batchId, { definition: entry, digest, counts: mixedAllocationCounts(entry) });
    digests.add(digest);
  }
  return { batches, digests };
}

function checkInstalledAllocation(installed: Awaited<ReturnType<typeof installedAllocations>>,
  { receipt, proof, preflight, packaged }: Awaited<ReturnType<typeof readCatalogReceipts>>) {
  const allocation = installed.batches.get(receipt?.batchId) ?? installed.batches.get(proof?.batchId);
  if (!allocation && !installed.digests.has(receipt?.definitionSha256) && !installed.digests.has(proof?.definitionSha256)) return;
  const catalog = packaged ? receipt : receipt?.catalog;
  const identityError = `Installed allocation identity differs: ${preflight}`;
  assert.ok(allocation && receipt && proof, identityError);
  const { definition, digest, counts } = allocation;
  assert.ok(receipt.batchId === definition.batchId && proof.batchId === definition.batchId &&
    receipt.definitionSha256 === digest && proof.definitionSha256 === digest &&
    (receipt.chainId ?? proof.chainId) === definition.chainId && proof.chainId === definition.chainId &&
    receipt.deploymentId === definition.deploymentId && proof.deploymentId === definition.deploymentId &&
    receipt.sourceSha256 === definition.sourceSha256 && sameRevealCatalog(catalog?.target, definition.target) &&
    sameRevealCatalog(catalog?.predecessor, definition.predecessor), identityError);
  if (!packaged) {
    assert.ok(proof.registry?.catalogVersion === definition.target.catalogVersion &&
      proof.registry.catalogSha256 === definition.target.manifestSha256,
    `Catalog registry mismatch: ${join(dirname(preflight), 'verification.json')}`);
  }
  const countsMatch = packaged ? Object.entries(counts).every(([key, value]) => receipt[key] === value)
    : receipt.policy?.preassigned === counts.preassignedCount && receipt.policy?.ordinary === counts.ordinaryCount &&
      receipt.policy?.future === counts.futureCount && proof.publication?.readyAtActivation === counts.readyCount &&
      proof.publication?.published === counts.readyCount && proof.publication?.futureAllocations === counts.futureCount;
  assert.ok(countsMatch, `Installed allocation counts differ: ${preflight}`);
  return allocation;
}

async function verifyCatalogChanges(directory: string, target: RevealAssetCatalog,
  installed: Awaited<ReturnType<typeof installedAllocations>>, batch = false) {
  const records = await readCatalogReceipts(directory, batch);
  const allocation = checkInstalledAllocation(installed, records);
  const definition = allocation?.definition;
  const { receipt, preflight, packaged, distinctInput } = records;
  const revision = Number(target.catalogVersion.slice(6));
  const required = (name: string) => {
    const path = join(directory, name);
    assert.ok(fileStat(path), `Missing catalog evidence: ${path}`);
    return path;
  };
  const checked = (name: string, digest: string) => verify(required(name), digest);
  if (!batch) {
    await checkPinnedCatalogBlocks(directory, async () => {
      const { packagedCollectionBlocks } = await import('./mixedReleasePackage.ts');
      const collections: unknown = JSON.parse(await readFile(new URL('./reveal-assets/111k_devnet/collection-blocks.json', import.meta.url), 'utf8'));
      validateRevealCollectionBlocks(collections);
      const blocks = packagedCollectionBlocks(collections, computeRevealCatalogDescriptor(target), target.source);
      return JSON.stringify(blocks, null, 2) + '\n';
    });
  } else if (revision < 10) {
    await checked('source.json.gz', target.source.sha256);
    await checked('manifest.json.gz', hash('sha256', JSON.stringify(target, null, 2) + '\n'));
  }
  if (!packaged) {
    if (receipt?.sourceSha256) await checked('original-input.json', receipt.sourceSha256);
    if (receipt && revision >= 11 && revision <= 22) {
      assert.ok(allocation?.definition.chainId === 1, `Missing installed mainnet allocation: ${preflight}`);
      for (const name of records.suppliedFiles) {
        assert.equal(name, 'supplied-input.json', `Unexpected supplied catalog input: ${join(directory, name)}`);
      }
      if (revision >= 15 || records.suppliedFiles.length) {
        assert.ok(typeof receipt.suppliedInputSha256 === 'string', `Missing supplied-input.json checksum: ${preflight}`);
      }
      const { requireHistoricalMainnetCompletion } = await import('./mixedReleaseCompletion.ts');
      requireHistoricalMainnetCompletion(allocation.counts, records.proof, join(directory, 'verification.json'));
    }
    if (receipt?.suppliedInputSha256 !== undefined) await checked('supplied-input.json', receipt.suppliedInputSha256);
    if (!definition) return;
  } else {
    await checked(distinctInput ? 'batch-original-input.json' : 'original-input.json', receipt.sourceSha256);
    assert.ok(Array.isArray(receipt.supplied) && receipt.supplied.length > 0 && receipt.supplied.length <= MIXED_SOURCE_FAMILIES.length,
      'Invalid supplied catalog inputs.');
    for (const [index, supplied] of receipt.supplied.entries()) {
      const name: string = receipt.supplied.length === 1 ? 'supplied-input.json' : `supplied-input-${index + 1}.json`;
      assert.equal(supplied.name, name, 'Unexpected supplied catalog input.');
      await checked(name, supplied.sha256);
    }
  }
  const catalog = definition ?? receipt;
  validateRevealAssetCatalog(target, catalog.target);
  const { getRevealCatalog } = await import('../../shared/ethereum/revealCatalogRegistry.ts');
  const before = getRevealCatalog(catalog.predecessor.catalogVersion, catalog.predecessor.manifestSha256);
  const totalCount = allocation?.counts.totalCount ?? receipt.totalCount;
  assert.ok(before && before.categories.eggs.count - target.categories.eggs.count === totalCount,
    `Catalog additions differ from the preflight count: ${preflight}`);
  const path = required('collection-blocks.json');
  const data = packaged ? await verify(path, receipt.collectionBlocksFileSha256) : await readFile(path);
  const collections: unknown = JSON.parse(data.toString('utf8'));
  validateRevealCollectionBlocks(collections);
  if (definition) {
    assert.ok(mixedReleaseBlockHash(collections, definition.target) === definition.collectionBlocksSha256,
      `Archived collection blocks differ from the installed allocation: ${path}`);
  }
  const blocks = selectRevealCollectionBlocks(collections, catalog.target);
  assert.ok(blocks && collections.source.sha256 === target.source.sha256, `Missing or mismatched catalog change history: ${path}`);
  const changes: ReturnType<typeof mixedCatalogChanges> | undefined = packaged ? receipt.catalogChanges : undefined;
  const artists = changes && receipt.chainId === 1 ? (await import('../../shared/ethereum/mainnet111kArtists.ts')).mainnet111kArtists : undefined;
  const historicalCredits = artists && changes?.artistMappingSha256 !== artists.sha256;
  const expected = mixedCatalogChanges(before, target, blocks, historicalCredits ? undefined : artists);
  const checks = packaged ? receipt : historicalMediaChecks(revision,
    receipt.promotionMedia, records.proof.applyMedia, receipt.definitionSha256);
  mediaReceipts(checks, expected, totalCount, receipt.definitionSha256);
  if (!changes) return;
  const { artistMappingSha256, ...summary } = changes;
  if (historicalCredits) {
    assert.match(artistMappingSha256 ?? '', /^[a-f0-9]{64}$/);
    const additions = changes.blocks.map(({ credits, ...block }) => {
      assert.equal(credits?.reduce((sum, credit) => sum + credit.count, 0), block.added);
      return block;
    });
    assert.deepEqual({ ...summary, blocks: additions }, expected, `Catalog changes differ: ${preflight}`);
  } else {
    assert.deepEqual(changes, expected, `Catalog changes differ: ${preflight}`);
  }
}

export async function archiveCatalogs(releases: string, options: { catalogVersion?: string; check?: boolean }) {
  if (!options.check && !options.catalogVersion) throw new Error('Specify --catalog-version to compress one release.');
  const versions = options.catalogVersion ? [options.catalogVersion] : (await readdir(releases))
    .flatMap(name => {
      const revision = /^111k-catalog-v([1-9]\d*)$/.exec(name)?.[1];
      return revision && Number(revision) >= 5 ? ['111k-v' + revision] : [];
    });
  const { getRevealCatalog } = await import('../../shared/ethereum/revealCatalogRegistry.ts');
  const installed = options.check ? await installedAllocations() : undefined;
  let checked = 0;
  for (const version of versions) {
    const catalog = getRevealCatalog(version);
    if (!catalog) throw new Error(`No generated archive for ${version}.`);
    const revision = Number(version.slice(6));
    if (!options.check || revision >= 9) await archiveReviewedCatalog(releases, catalog, !!options.check);
    if (installed) {
      const directory = join(releases, version.replace('111k-', '111k-catalog-'));
      assert.ok(lstatSync(directory).isDirectory(), `Expected a catalog directory: ${directory}`);
      const batches = (await readdir(directory)).filter(name => /^batch-[a-z0-9][a-z0-9-]*$/.test(name));
      if (revision >= 9) await verifyCatalogChanges(directory, catalog, installed);
      else if (!batches.length) continue;
      for (const name of batches) {
        const batch = join(directory, name);
        assert.ok(lstatSync(batch).isDirectory(), `Expected a catalog batch directory: ${batch}`);
        await verifyCatalogChanges(batch, catalog, installed, true);
      }
    }
    checked++;
  }
  if (!checked) throw new Error('No generated catalog archives found.');
  return { checked };
}
