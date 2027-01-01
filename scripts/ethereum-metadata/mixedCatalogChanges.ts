import assert from 'node:assert/strict';
import type { Mainnet111kArtistLookup } from '../../shared/ethereum/mainnet111kArtists.ts';
import {
  REVEAL_ARTWORK_CATEGORIES, REVEAL_ASSET_FAMILIES, revealCatalogAssetId, revealCatalogMedia, type RevealAssetCatalog,
} from '../../shared/ethereum/revealAssetCatalog.ts';
import { lookupRevealCollectionBlock, type RevealCollectionBlockLookup } from '../../shared/ethereum/revealCollectionBlocks.ts';

type Credit = { artists: readonly string[]; count: number };
type Block = { family: string; collectionBlock: string; added: number; credits?: Credit[] };

const ALL_SPRING = "All Spring, This Small Impossibility—To Paint the Sound of a Butterfly's Wings";

export function mixedMediaFormat(url: string, category?: string, collectionBlock?: string) {
  if (category === 'painting' && collectionBlock === ALL_SPRING) return 'jpeg';
  return url.split('.').at(-1)!;
}

function paintingAlternates(catalog: RevealAssetCatalog) {
  const { count, variants } = catalog.categories.paintings;
  return variants?.alt ? variants.alt.assetIds?.length ?? count : 0;
}

export function mixedCatalogChanges(predecessor: RevealAssetCatalog, target: RevealAssetCatalog,
  blocks: RevealCollectionBlockLookup, artists?: Mainnet111kArtistLookup) {
  const addedByFamily: Record<string, number> = {};
  const mediaFilesAdded: Record<string, number> = {};
  const additions: Block[] = [];
  function countMedia(format: string, count = 1) {
    mediaFilesAdded[format] = (mediaFilesAdded[format] ?? 0) + count;
  }
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    const family = REVEAL_ASSET_FAMILIES[category];
    const before = predecessor.categories[family]?.count ?? 0;
    const after = target.categories[family];
    if (!after && !before) continue;
    assert.ok(after && after.count >= before && blocks.counts[category] === after.count, 'Mixed release family counts changed.');
    addedByFamily[family] = after.count - before;
    const groups = new Map<string, { added: number; credits: Map<string, Credit> }>();
    for (let ordinal = before + 1; ordinal <= after.count; ordinal++) {
      const id = revealCatalogAssetId(after, ordinal);
      const collectionBlock = lookupRevealCollectionBlock(blocks, category, id);
      assert.ok(collectionBlock, 'Missing collection block for catalog addition.');
      const group = groups.get(collectionBlock) ?? { added: 0, credits: new Map<string, Credit>() };
      group.added++;
      groups.set(collectionBlock, group);
      if (artists) {
        const names = artists.get(collectionBlock, category, id);
        const key = JSON.stringify(names);
        const credit = group.credits.get(key) ?? { artists: names, count: 0 };
        credit.count++;
        group.credits.set(key, credit);
      }
      const media = revealCatalogMedia(target, category, id);
      countMedia(mixedMediaFormat(media.image, category, collectionBlock));
      if (media.animation_url) countMedia(mixedMediaFormat(media.animation_url));
    }
    for (const [collectionBlock, { added, credits }] of groups) {
      additions.push({ family, collectionBlock, added, ...(artists && { credits: [...credits.values()] }) });
    }
  }
  const paintingAlternatesAdded = paintingAlternates(target) - paintingAlternates(predecessor);
  if (paintingAlternatesAdded) countMedia(mixedMediaFormat(target.categories.paintings.variants!.alt.pathTemplate), paintingAlternatesAdded);
  return { addedByFamily, mediaFilesAdded, paintingAlternatesAdded, blocks: additions, ...(artists && { artistMappingSha256: artists.sha256 }) };
}
