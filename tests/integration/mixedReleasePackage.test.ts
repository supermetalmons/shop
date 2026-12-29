import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMixedReleasePackage } from '../../scripts/ethereum-metadata/mixedReleasePackage.ts';
import { requireInstalledMixedPackage } from '../../scripts/ethereum-metadata/mixedMedia.ts';
import { encodeRevealCatalog } from '../../scripts/ethereum-metadata/revealCatalogHistory.ts';
import installedBlocks from '../../scripts/ethereum-metadata/reveal-assets/111k_devnet/collection-blocks.json';
import { getInstalledMixedAllocation } from '../../shared/ethereum/installedMixedAllocation.ts';
import { createMainnet111kArtists, mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import { MIXED_MAINNET_BATCH_ID } from '../../shared/ethereum/mixedAllocation20261117.ts';
import releases from '../../shared/ethereum/mixedAllocationReleases.json';
import installedSupplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { validateOwnerHatchingCatalog } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { computeRevealCatalogDescriptor, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalogPackage, requireRevealCatalogHistory, revealCatalogPackageHash, validateRevealCatalogPackage,
  type RevealCatalogPackage } from '../../shared/ethereum/revealCatalogPackage.ts';
import { getRevealCatalog, getSupportedRevealCatalogVersions } from '../../shared/ethereum/revealCatalogRegistry.ts';
import { selectRevealCollectionBlocks, validateRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationHash, mixedReleaseBlockHash } from '../../shared/ethereum/revealMixedAllocation.ts';

const collectionBlocks: unknown = installedBlocks;
const ownerSupplement: unknown = installedSupplement;
validateRevealCollectionBlocks(collectionBlocks);
validateOwnerHatchingCatalog(ownerSupplement);
const { definition, targetCatalog } = getInstalledMixedAllocation(releases.find(row => row.target.catalogVersion === '111k-v22')!.batchId);
const predecessor = getRevealCatalog(definition.predecessor.catalogVersion)!;
const previous = { targetCatalog: predecessor, blocks: selectRevealCollectionBlocks(collectionBlocks, definition.predecessor)!, artists: mainnet111kArtists };
const base = buildMixedReleasePackage({ definition, targetCatalog, predecessor, collectionBlocks, ownerSupplement });

function validate(pkg: RevealCatalogPackage) {
  return validateRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg), previous);
}

function replaceTarget(pkg: RevealCatalogPackage, catalog: RevealAssetCatalog) {
  const descriptor = computeRevealCatalogDescriptor(catalog);
  pkg.definition.target = descriptor;
  pkg.catalog = encodeRevealCatalog(catalog, descriptor);
  Object.assign(pkg.collectionBlocks.catalogs[0], descriptor);
  pkg.definition.collectionBlocksSha256 = mixedReleaseBlockHash(pkg.collectionBlocks, descriptor);
}

test('standalone apply can preflight the installed catalog only when it matches the approved package', () => {
  const other = structuredClone(base);
  other.artists.source['Another collection'] = ['new artist'];
  assert.doesNotThrow(() => requireInstalledMixedPackage(definition, targetCatalog, revealCatalogPackageHash(base)));
  assert.throws(() => requireInstalledMixedPackage(definition, targetCatalog, revealCatalogPackageHash(other)), /run --bundle/);
});

test('every installed catalog resolves and every v2 mixed release round-trips with only its own block binding', () => {
  const legacy = getInstalledMixedAllocation(MIXED_MAINNET_BATCH_ID);
  assert.equal(legacy.definition.version, 1);
  assert.equal(legacy.targetCatalog.catalogVersion, '111k-v10');
  for (const version of getSupportedRevealCatalogVersions()) {
    const catalog = getRevealCatalog(version)!;
    const descriptor = computeRevealCatalogDescriptor(catalog);
    assert.ok(selectRevealCollectionBlocks(collectionBlocks, descriptor), version);
  }
  for (const row of releases) {
    const { definition, targetCatalog } = getInstalledMixedAllocation(row.batchId);
    const predecessor = getRevealCatalog(definition.predecessor.catalogVersion, definition.predecessor.manifestSha256)!;
    const pkg = buildMixedReleasePackage({ definition, targetCatalog, predecessor, collectionBlocks, ownerSupplement });
    const serialized = JSON.stringify(pkg);
    const decoded = decodeRevealCatalogPackage(JSON.parse(serialized), revealCatalogPackageHash(pkg));
    assert.equal(JSON.stringify(decoded.pkg), serialized);
    assert.equal(decoded.pkg.collectionBlocks.catalogs.length, 1);
    assert.deepEqual(decoded.targetCatalog, targetCatalog);
    assert.deepEqual(decoded.definition, row);
    assert.equal(decoded.artists.sha256, mainnet111kArtists.sha256);
  }
});

test('a new catalog and credits can be staged before promotion and followed by a same-catalog batch', () => {
  const pkg = structuredClone(base);
  const version = '111k-v999999999';
  assert.equal(getRevealCatalog(version), undefined);
  replaceTarget(pkg, { ...targetCatalog, catalogVersion: version });
  pkg.artists.source.PreFellas = ['new artist'];
  const staged = validate(pkg);
  assert.deepEqual(staged.artists.get('PreFellas', 'painting', 85_000), ['new artist']);
  assert.deepEqual(mainnet111kArtists.get('PreFellas', 'painting', 85_000), ['parker ito']);
  assert.equal(getRevealCatalog(version), undefined);

  const next = structuredClone(staged.pkg);
  next.definition = { ...next.definition, batchId: 'another-batch', groups: [], ordinaryCount: 1, predecessor: next.definition.target };
  const repeated = validateRevealCatalogPackage(next, revealCatalogPackageHash(next), staged);
  assert.deepEqual(repeated.targetCatalog, staged.targetCatalog);
  assert.equal(repeated.artists.sha256, staged.artists.sha256);
  assert.notEqual(revealCatalogPackageHash(next), revealCatalogPackageHash(pkg));
  next.artists.source.PreFellas = ['other artist'];
  assert.throws(() => validateRevealCatalogPackage(next, revealCatalogPackageHash(next), staged), /existing artist credits/);
});

test('local package review checks earlier credits and overrides against the frozen predecessor', () => {
  const mapping = structuredClone(mainnet111kArtists.mapping);
  delete mapping.source.PreFellas;
  const build = () => buildMixedReleasePackage({ definition, targetCatalog, predecessor, collectionBlocks,
    ownerSupplement, predecessorArtists: createMainnet111kArtists(mapping) });
  assert.deepEqual(build(), base);
  mapping.source.Cows = ['corrected predecessor credit'];
  assert.throws(build, /changes existing artist credits/);
  mapping.source.Cows = mainnet111kArtists.mapping.source.Cows;
  mapping.overrides['driflady bodies'] = [[76_299, 76_786, ['corrected predecessor override']]];
  assert.throws(build, /changes existing artist credits/);
});

test('an ordinary batch on the same catalog preserves the previous package’s corrected credits', () => {
  const repeated = { ...base.definition, batchId: 'ordinary-follow-up', predecessor: base.definition.target,
    groups: [], ordinaryCount: 1 };
  const mapping = structuredClone(mainnet111kArtists.mapping);
  const build = () => buildMixedReleasePackage({ definition: repeated, targetCatalog, predecessor: targetCatalog,
    collectionBlocks, ownerSupplement, predecessorArtists: createMainnet111kArtists(mapping) });
  assert.doesNotThrow(build);
  mapping.source.PreFellas = ['corrected predecessor credit'];
  assert.throws(build, /changes existing artist credits/);
});

test('package shape and checksum bind its exact bytes and omit additional private data', () => {
  const digest = revealCatalogPackageHash(base);
  const changed = structuredClone(base);
  changed.definition.batchId = 'other-batch';
  assert.throws(() => decodeRevealCatalogPackage(changed, digest), /checksum/);
  const extra = { ...base, assignments: [] };
  assert.throws(() => decodeRevealCatalogPackage(extra, revealCatalogPackageHash(extra)), /Invalid reveal catalog package/);
  const reordered = { artists: base.artists, ...Object.fromEntries(Object.entries(base).filter(([key]) => key !== 'artists')) };
  assert.throws(() => decodeRevealCatalogPackage(reordered, revealCatalogPackageHash(reordered)), /Noncanonical/);
  assert.throws(() => revealCatalogPackageHash({ ...base, data: '界'.repeat(500_000) }), /size/);
  assert.throws(() => revealCatalogPackageHash('x'.repeat(1_500_001)), /size/);
  changed.catalog.payload = changed.catalog.payload.replace('111k-v22', '111k-v23');
  assert.throws(() => validate(changed), /checksum/);
});

test('new packages require a current supplement and scoped v2 definition while historical prefixes remain readable', () => {
  const pkg = structuredClone(base);
  pkg.definition.ownerSupplementSha256 = '0'.repeat(64);
  assert.throws(() => validate(pkg), /owner supplement/);
  pkg.definition.ownerSupplementSha256 = mixedAllocationHash({ ...ownerSupplement, batches: ownerSupplement.batches.slice(0, 1) });
  assert.ok(decodeRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg)));
  assert.throws(() => validate(pkg), /current owner supplement/);
  pkg.definition.ownerSupplementSha256 = definition.ownerSupplementSha256;
  pkg.definition.batchId = MIXED_MAINNET_BATCH_ID;
  assert.throws(() => validate(pkg), /identity/);
  pkg.definition.batchId = base.definition.batchId;
  pkg.definition.chainId = 11155111;
  assert.throws(() => validate(pkg), /metadata base URI/);
  pkg.definition.metadataBaseUri = 'https://cdn.mons.shop/111k-sepolia/';
  pkg.artists = { source: {}, overrides: {} };
  assert.equal(validate(pkg).definition.chainId, 11155111);
});

test('changing a manifest or group remains invalid even after recomputing outer digests', () => {
  const pkg = structuredClone(base);
  const catalog = structuredClone(targetCatalog);
  catalog.categories.animated.gifAssetIds = catalog.categories.animated.gifAssetIds!.slice(1);
  replaceTarget(pkg, catalog);
  assert.throws(() => validate(pkg), /existing artwork media/);
  const omitted = structuredClone(base);
  omitted.definition.groups[0].firstId++;
  assert.throws(() => validate(omitted), /cover every new artwork/);
  const wrongPredecessor = structuredClone(base);
  wrongPredecessor.definition.predecessor.manifestSha256 = 'a'.repeat(64);
  assert.throws(() => validate(wrongPredecessor), /descriptor checksum/);
});

test('block bindings must cover the target exactly and preserve all previous labels', () => {
  const pkg = structuredClone(base);
  const binding = pkg.collectionBlocks.catalogs[0];
  binding.counts.painting--;
  pkg.definition.collectionBlocksSha256 = mixedReleaseBlockHash(pkg.collectionBlocks, pkg.definition.target);
  assert.throws(() => validate(pkg), /collection blocks/);
  binding.counts.painting++;
  const ranges = pkg.collectionBlocks.ranges;
  ranges.painting = ranges.painting.map(([end, label], i) => [end, i === 0 ? 'replacement block' : label]);
  pkg.artists.source['replacement block'] = ['an artist'];
  pkg.definition.collectionBlocksSha256 = mixedReleaseBlockHash(pkg.collectionBlocks, pkg.definition.target);
  assert.throws(() => validate(pkg), /existing collection blocks/);
});

test('mainnet packages enforce historical credits, painting overrides and new coverage', () => {
  const pkg = structuredClone(base);
  delete pkg.artists.source.PreFellas;
  assert.throws(() => validate(pkg), /Missing 111k mainnet artist credits/);
  const old = structuredClone(base);
  old.artists.source.Cows = ['different artist'];
  assert.throws(() => validate(old), /existing artist credits/);
  const override = structuredClone(base);
  override.artists.overrides['driflady bodies'] = [[76_299, 76_786, ['replacement artist']]];
  assert.throws(() => validate(override), /existing artist credits/);
  override.artists.overrides['driflady bodies'] = [[1, 76_786, ['replacement artist']]];
  assert.throws(() => validate(override), /outside painting block/);
  assert.throws(() => createMainnet111kArtists({ source: { block: ['same', 'same'] }, overrides: {} }), /artist credits/);
  assert.throws(() => createMainnet111kArtists({ source: { block: ['test'] }, overrides: { block: [[3, 1, ['a']]] } }), /artist range/);
  assert.throws(() => createMainnet111kArtists({ source: {}, overrides: [], misc: [] }), /artist mapping/);
});

test('a staged historical package keeps the old owner credits without acquiring later owner blocks', () => {
  const pkg = structuredClone(base);
  pkg.definition.ownerSupplementSha256 = mixedAllocationHash({ ...ownerSupplement, batches: ownerSupplement.batches.slice(0, 1) });
  delete pkg.artists.source['GAN videos'];
  const read = () => decodeRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg));
  const historical = read();
  assert.deepEqual(historical.ownerBlocks, [{ collectionBlock: 'DROWEE' }]);
  assert.doesNotThrow(() => requireRevealCatalogHistory(previous, historical));
  assert.throws(() => validate(pkg), /current owner supplement/);
  pkg.artists.source.DROWEE = ['different artist'];
  assert.throws(() => requireRevealCatalogHistory(previous, read()), /existing artist credits/);
  delete pkg.artists.source.DROWEE;
  assert.throws(read, /Missing 111k mainnet artist credits for DROWEE/);
});
