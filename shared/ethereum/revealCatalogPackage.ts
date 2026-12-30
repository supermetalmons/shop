import { sha256Text } from '../sha256.ts';
import { createMainnet111kArtists, type Mainnet111kArtistLookup } from './mainnet111kArtists.ts';
import { MIXED_MAINNET_BATCH_ID } from './mixedAllocation20261117.ts';
import supplement from './ownerHatchingCatalog.json';
import { ownerHatchingCatalogSha256 } from './ownerHatchingCatalog.ts';
import { REVEAL_ARTWORK_CATEGORIES, REVEAL_ASSET_FAMILIES, type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from './revealAssetCatalog.ts';
import { decodeRevealCatalog } from './revealCatalogHistory.ts';
import { selectRevealCollectionBlocks, validateRevealCollectionBlocks,
  type RevealCollectionBlockLookup, type RevealCollectionBlocks } from './revealCollectionBlocks.ts';
import { mixedAllocationHash, mixedOwnerBatches, mixedReleaseBlockData, validateMixedAllocationDefinition, validateMixedAllocationRelease,
  type MixedAllocationDefinition } from './revealMixedAllocation.ts';

const MAX_PACKAGE_BYTES = 1_500_000;

export type RevealCatalogPackage = {
  version: 1;
  definition: Extract<MixedAllocationDefinition, { version: 2 }>;
  catalog: RevealAssetCatalogDescriptor & { payload: string };
  collectionBlocks: RevealCollectionBlocks;
  artists: Mainnet111kArtistLookup['mapping'];
};

type CatalogSupport = {
  targetCatalog: RevealAssetCatalog;
  blocks: RevealCollectionBlockLookup;
  artists: Mainnet111kArtistLookup;
};

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function revealCatalogPackageHash(value: unknown): string {
  const json = JSON.stringify(value);
  if (!json || json.length > MAX_PACKAGE_BYTES || new TextEncoder().encode(json).length > MAX_PACKAGE_BYTES) {
    throw new Error('Invalid reveal catalog package size.');
  }
  return sha256Text(json);
}

export function decodeRevealCatalogPackage(value: unknown, expectedSha256: string) {
  if (!fields(value, ['version', 'definition', 'catalog', 'collectionBlocks', 'artists']) || value.version !== 1 ||
    !fields(value.catalog, ['catalogVersion', 'manifestSha256', 'payload']) || typeof value.catalog.payload !== 'string') {
    throw new Error('Invalid reveal catalog package.');
  }
  if (revealCatalogPackageHash(value) !== expectedSha256) throw new Error('Reveal catalog package checksum mismatch.');
  const { definition, collectionBlocks } = value;
  validateMixedAllocationDefinition(definition);
  const owners = mixedOwnerBatches(supplement, definition.ownerSupplementSha256);
  if (definition.version !== 2 || definition.batchId === MIXED_MAINNET_BATCH_ID || !owners ||
    value.catalog.catalogVersion !== definition.target.catalogVersion || value.catalog.manifestSha256 !== definition.target.manifestSha256) {
    throw new Error('Reveal catalog package identity or owner supplement mismatch.');
  }
  const targetCatalog = decodeRevealCatalog(value.catalog.payload, definition.target);
  validateRevealCollectionBlocks(collectionBlocks);
  const data = mixedReleaseBlockData(collectionBlocks, definition.target);
  const blocks = selectRevealCollectionBlocks(collectionBlocks, definition.target);
  if (!blocks || collectionBlocks.catalogs.length !== 1 || collectionBlocks.source.sha256 !== targetCatalog.source.sha256 ||
    mixedAllocationHash(data) !== definition.collectionBlocksSha256 || JSON.stringify(data.ranges) !== JSON.stringify(blocks.ranges) ||
    JSON.stringify(blocks.animatedAssetIds) !== JSON.stringify(targetCatalog.categories.animated.assetIds) ||
    REVEAL_ARTWORK_CATEGORIES.some(category => blocks.counts[category] !== targetCatalog.categories[REVEAL_ASSET_FAMILIES[category]]?.count)) {
    throw new Error('Reveal catalog package collection blocks differ from the target.');
  }
  const artists = createMainnet111kArtists(value.artists);
  const ownerBlocks = [...new Set(owners.flatMap(batch => batch.artworks.map(art => art.collectionBlock)))].map(collectionBlock => ({ collectionBlock }));
  if (definition.chainId === 1) artists.requireCoverage(blocks, ownerBlocks);
  const pkg: RevealCatalogPackage = { version: 1, definition, catalog: { ...definition.target, payload: value.catalog.payload },
    collectionBlocks, artists: artists.mapping };
  if (JSON.stringify(pkg) !== JSON.stringify(value)) throw new Error('Noncanonical reveal catalog package.');
  return { pkg, definition, targetCatalog, blocks, artists, ownerBlocks };
}

export function requireRevealCatalogHistory(previous: Pick<CatalogSupport, 'blocks' | 'artists'>, next: ReturnType<typeof decodeRevealCatalogPackage>): void {
  const checkArtists = next.definition.chainId === 1 && previous.artists.sha256 !== next.artists.sha256;
  const overridden = new Set([...Object.keys(previous.artists.mapping.overrides), ...Object.keys(next.artists.mapping.overrides)]);
  function checkCredit(before: readonly string[], after: readonly string[]) {
    if (before.length !== after.length || before.some((name, i) => name !== after[i])) {
      throw new Error('Reveal catalog package changes existing artist credits.');
    }
  }
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    const count = previous.blocks.counts[category];
    if (!count) continue;
    let start = 1;
    for (const [index, [end, block]] of (previous.blocks.ranges[category] ?? []).entries()) {
      if (start > count) break;
      const range = next.blocks.ranges[category]?.[index];
      if (!range || range[1] !== block || Math.min(range[0], count) !== Math.min(end, count)) {
        throw new Error('Reveal catalog package changes existing collection blocks.');
      }
      if (checkArtists) {
        const last = category === 'painting' && overridden.has(block) ? Math.min(end, count) : start;
        for (let id = start; id <= last; id++) {
          checkCredit(previous.artists.get(block, category, id), next.artists.get(block, category, id));
        }
      }
      start = end + 1;
    }
  }
  if (!checkArtists) return;
  const prior = previous.artists.mapping.source;
  for (const { collectionBlock } of next.ownerBlocks) {
    if (Object.hasOwn(prior, collectionBlock)) checkCredit(prior[collectionBlock], next.artists.mapping.source[collectionBlock]);
  }
}

export function validateRevealCatalogPackage(value: unknown, expectedSha256: string, predecessor: CatalogSupport) {
  const release = decodeRevealCatalogPackage(value, expectedSha256);
  if (release.definition.ownerSupplementSha256 !== ownerHatchingCatalogSha256) {
    throw new Error('A new reveal catalog package requires the current owner supplement.');
  }
  validateMixedAllocationRelease(release.definition, predecessor.targetCatalog, release.targetCatalog, release.pkg.collectionBlocks, supplement);
  requireRevealCatalogHistory(predecessor, release);
  return release;
}
