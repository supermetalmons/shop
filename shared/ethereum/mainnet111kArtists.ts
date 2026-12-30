import { sha256Text } from '../sha256.ts';
import overrides from './mainnet111kArtistOverrides.json';
import source from './mainnet111kArtists.json';
import { getOwnerHatchingGrails } from './ownerHatchingCatalog.ts';
import type { EthereumArtworkAttribute, EthereumArtworkCategory } from './reveal.ts';
import type { RevealCollectionBlockCategory, RevealCollectionBlockLookup, RevealCollectionBlockRanges } from './revealCollectionBlocks.ts';

type ArtistMapping = {
  source: Record<string, readonly string[]>;
  overrides: Record<string, readonly (readonly [number, number, readonly string[]])[]>;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkedArtists(block: string, artists: unknown): readonly string[] {
  if (!block.trim() || block.trim() !== block || !Array.isArray(artists) || !artists.length ||
    artists.some(artist => typeof artist !== 'string' || !artist.trim() || artist.trim() !== artist) ||
    new Set(artists).size !== artists.length) throw new Error(`Invalid 111k mainnet artist credits for ${block}.`);
  return Object.freeze([...artists]);
}

export function createMainnet111kArtists(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 2 || !record(value.source) || !record(value.overrides)) {
    throw new Error('Invalid 111k mainnet artist mapping.');
  }
  const source = Object.fromEntries(Object.entries(value.source).map(([block, artists]) => [block, checkedArtists(block, artists)]));
  const overrides = Object.fromEntries(Object.entries(value.overrides).map(([block, entries]) => {
    if (!Object.hasOwn(source, block) || !Array.isArray(entries) || !entries.length) {
      throw new Error(`Invalid 111k mainnet artist override for ${block}.`);
    }
    let previous = 0;
    const ranges = entries.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 3 || !Number.isSafeInteger(entry[0]) || !Number.isSafeInteger(entry[1]) ||
        entry[0] <= previous || entry[1] < entry[0] || entry[1] > 111_111) {
        throw new Error(`Invalid 111k mainnet artist range for ${block}.`);
      }
      const [first, last, artists] = entry;
      previous = last;
      return Object.freeze([first, last, checkedArtists(block, artists)] as const);
    });
    return [block, Object.freeze(ranges)];
  }));
  const mapping: ArtistMapping = Object.freeze({ source: Object.freeze(source), overrides: Object.freeze(overrides) });

  function blockArtists(collectionBlock: string): readonly string[] {
    if (!Object.hasOwn(source, collectionBlock)) throw new Error(`Missing 111k mainnet artist credits for ${collectionBlock}.`);
    return source[collectionBlock];
  }

  function get(collectionBlock: string, category: EthereumArtworkCategory, assetId: number): readonly string[] {
    if (category === 'painting' && Object.hasOwn(overrides, collectionBlock)) {
      const ranges = mapping.overrides[collectionBlock];
      let low = 0;
      let high = ranges.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (ranges[middle][1] < assetId) low = middle + 1;
        else high = middle;
      }
      if (ranges[low]?.[0] <= assetId) return ranges[low][2];
    }
    return blockArtists(collectionBlock);
  }

  function validatePaintingOverrides(paintings: RevealCollectionBlockRanges['painting'], through = Infinity): void {
    for (const [block, ranges] of Object.entries(mapping.overrides)) {
      for (const [first, last] of ranges) {
        if (first > through) continue;
        const interval = paintings.find(([end]) => end >= first);
        if (!interval || interval[1] !== block || interval[0] < Math.min(last, through)) {
          throw new Error(`Artist override ${first}–${last} falls outside painting block ${block}.`);
        }
      }
    }
  }

  function requireCoverage(blocks: RevealCollectionBlockLookup | null,
    ownerArtworks: readonly { collectionBlock: string }[] = getOwnerHatchingGrails()): void {
    if (!blocks) throw new Error('Mainnet 111k artist coverage requires collection blocks.');
    for (const category of Object.keys(blocks.counts) as RevealCollectionBlockCategory[]) {
      let start = 1;
      for (const [end, block] of blocks.ranges[category] ?? []) {
        if (start > (blocks.counts[category] ?? 0)) break;
        blockArtists(block);
        start = end + 1;
      }
    }
    for (const grail of ownerArtworks) blockArtists(grail.collectionBlock);
    validatePaintingOverrides(blocks.ranges.painting, blocks.counts.painting);
  }

  return { mapping, sha256: sha256Text(JSON.stringify(mapping)), get, validatePaintingOverrides, requireCoverage };
}

export type Mainnet111kArtistLookup = ReturnType<typeof createMainnet111kArtists>;
export const mainnet111kArtists = createMainnet111kArtists({ source, overrides });
export const MAINNET_111K_ARTISTS_SHA256 = mainnet111kArtists.sha256;

export function isMainnet111kArtistDeployment(deployment: { chainId: number; dropId: string }): boolean {
  return deployment.chainId === 1 && deployment.dropId === '111k';
}

export const getMainnet111kArtists = mainnet111kArtists.get;
export const validateMainnet111kPaintingOverrides = mainnet111kArtists.validatePaintingOverrides;
export const requireMainnet111kArtistCoverage = mainnet111kArtists.requireCoverage;

export function withMainnet111kArtistTraits(attributes: readonly EthereumArtworkAttribute[], collectionBlock: string,
  artists: readonly string[]): EthereumArtworkAttribute[] {
  return [{ trait_type: 'collection block', value: collectionBlock },
    ...artists.map(value => ({ trait_type: 'artist', value })),
    ...attributes.filter(attribute => attribute.trait_type !== 'collection block' && attribute.trait_type !== 'artist')];
}
