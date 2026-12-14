import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import overrides from './mainnet111kArtistOverrides.json';
import source from './mainnet111kArtists.json';
import { getOwnerHatchingGrails } from './ownerHatchingCatalog.ts';
import type { EthereumArtworkAttribute, EthereumArtworkCategory } from './reveal.ts';
import type { RevealCollectionBlockCategory, RevealCollectionBlockLookup, RevealCollectionBlockRanges } from './revealCollectionBlocks.ts';

function checkedArtists(block: string, artists: unknown): readonly string[] {
  if (!block.trim() || block.trim() !== block || !Array.isArray(artists) || !artists.length ||
    artists.some(artist => typeof artist !== 'string' || !artist.trim() || artist.trim() !== artist) ||
    new Set(artists).size !== artists.length) throw new Error(`Invalid 111k mainnet artist credits for ${block}.`);
  return Object.freeze(artists);
}

const credits = new Map(Object.entries(source).map(([block, artists]) => [block, checkedArtists(block, artists)]));
const paintingRanges = new Map<string, { first: number; last: number; artists: readonly string[] }[]>();
for (const [block, entries] of Object.entries(overrides)) {
  if (!credits.has(block) || !entries.length) throw new Error(`Invalid 111k mainnet artist override for ${block}.`);
  let previous = 0;
  paintingRanges.set(block, entries.map(entry => {
    const [first, last, artists] = entry;
    if (entry.length !== 3 || typeof first !== 'number' || typeof last !== 'number' ||
      !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first <= previous || last < first) {
      throw new Error(`Invalid 111k mainnet artist range for ${block}.`);
    }
    previous = last;
    return { first, last, artists: checkedArtists(block, artists) };
  }));
}

export const MAINNET_111K_ARTISTS_SHA256 = bytesToHex(sha256(JSON.stringify({ source, overrides })));

export function isMainnet111kArtistDeployment(deployment: { chainId: number; dropId: string }): boolean {
  return deployment.chainId === 1 && deployment.dropId === '111k';
}

function blockArtists(collectionBlock: string): readonly string[] {
  const artists = credits.get(collectionBlock);
  if (!artists) throw new Error(`Missing 111k mainnet artist credits for ${collectionBlock}.`);
  return artists;
}

export function getMainnet111kArtists(collectionBlock: string, category: EthereumArtworkCategory, assetId: number): readonly string[] {
  if (category !== 'painting') return blockArtists(collectionBlock);
  return paintingRanges.get(collectionBlock)?.find(range => range.first <= assetId && assetId <= range.last)?.artists
    ?? blockArtists(collectionBlock);
}

export function validateMainnet111kPaintingOverrides(paintings: RevealCollectionBlockRanges['painting'], through = Infinity): void {
  for (const [block, ranges] of paintingRanges) {
    for (const { first, last } of ranges) {
      if (first > through) continue;
      const interval = paintings.find(([end]) => end >= first);
      if (!interval || interval[1] !== block || interval[0] < Math.min(last, through)) {
        throw new Error(`Artist override ${first}–${last} falls outside painting block ${block}.`);
      }
    }
  }
}

export function requireMainnet111kArtistCoverage(blocks: RevealCollectionBlockLookup | null): void {
  if (!blocks) throw new Error('Mainnet 111k artist coverage requires collection blocks.');
  for (const category of Object.keys(blocks.counts) as RevealCollectionBlockCategory[]) {
    let start = 1;
    for (const [end, block] of blocks.ranges[category]) {
      if (start > blocks.counts[category]) break;
      blockArtists(block);
      start = end + 1;
    }
  }
  for (const grail of getOwnerHatchingGrails()) blockArtists(grail.collectionBlock);
  validateMainnet111kPaintingOverrides(blocks.ranges.painting, blocks.counts.painting);
}

export function withMainnet111kArtistTraits(attributes: readonly EthereumArtworkAttribute[], collectionBlock: string,
  artists: readonly string[]): EthereumArtworkAttribute[] {
  return [{ trait_type: 'collection block', value: collectionBlock },
    ...artists.map(value => ({ trait_type: 'artist', value })),
    ...attributes.filter(attribute => attribute.trait_type !== 'collection block' && attribute.trait_type !== 'artist')];
}
