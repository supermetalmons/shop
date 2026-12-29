import { mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import { revealCatalogPackageHash, validateRevealCatalogPackage, type RevealCatalogPackage } from '../../shared/ethereum/revealCatalogPackage.ts';
import { selectRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationHash, mixedReleaseBlockData } from '../../shared/ethereum/revealMixedAllocation.ts';
import type { PreparedMixedRelease } from './mixedAllocation.ts';
import { encodeRevealCatalog } from './revealCatalogHistory.ts';

export function buildMixedReleasePackage(release: Pick<PreparedMixedRelease,
  'definition' | 'predecessor' | 'targetCatalog' | 'collectionBlocks' | 'ownerSupplement'>): RevealCatalogPackage {
  const { definition, collectionBlocks, predecessor, targetCatalog } = release;
  if (definition.version !== 2 || mixedAllocationHash(release.ownerSupplement) !== definition.ownerSupplementSha256) {
    throw new Error('A catalog package requires a v2 mixed release with its reviewed owner supplement.');
  }
  const previous = selectRevealCollectionBlocks(collectionBlocks, definition.predecessor);
  if (!previous) throw new Error('Missing mixed release collection blocks.');
  const { binding, ranges } = mixedReleaseBlockData(collectionBlocks, definition.target);
  const pkg: RevealCatalogPackage = {
    version: 1, definition, catalog: encodeRevealCatalog(targetCatalog, definition.target),
    collectionBlocks: { version: 1, source: targetCatalog.source, catalogs: [binding], ranges },
    artists: mainnet111kArtists.mapping,
  };
  validateRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg), { targetCatalog: predecessor, blocks: previous, artists: mainnet111kArtists });
  return pkg;
}
