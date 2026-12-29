import { mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import type { RevealAssetCatalogDescriptor } from '../../shared/ethereum/revealAssetCatalog.ts';
import { revealCatalogPackageHash, validateRevealCatalogPackage, type RevealCatalogPackage } from '../../shared/ethereum/revealCatalogPackage.ts';
import { selectRevealCollectionBlocks, type RevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationHash, mixedReleaseBlockData } from '../../shared/ethereum/revealMixedAllocation.ts';
import type { PreparedMixedRelease } from './mixedAllocation.ts';
import { encodeRevealCatalog } from './revealCatalogHistory.ts';

export type MixedPackageInput = Pick<PreparedMixedRelease,
  'definition' | 'predecessor' | 'predecessorArtists' | 'targetCatalog' | 'collectionBlocks' | 'ownerSupplement'>;

export function packagedCollectionBlocks(blocks: RevealCollectionBlocks, target: RevealAssetCatalogDescriptor,
  source: RevealCollectionBlocks['source']): RevealCollectionBlocks {
  const { binding, ranges } = mixedReleaseBlockData(blocks, target);
  return { version: 1, source, catalogs: [binding], ranges };
}

export function buildMixedReleasePackage(release: MixedPackageInput): RevealCatalogPackage {
  const { definition, collectionBlocks, predecessor, targetCatalog } = release;
  if (definition.version !== 2 || mixedAllocationHash(release.ownerSupplement) !== definition.ownerSupplementSha256) {
    throw new Error('A catalog package requires a v2 mixed release with its reviewed owner supplement.');
  }
  const previous = selectRevealCollectionBlocks(collectionBlocks, definition.predecessor);
  if (!previous) throw new Error('Missing mixed release collection blocks.');
  const pkg: RevealCatalogPackage = {
    version: 1, definition, catalog: encodeRevealCatalog(targetCatalog, definition.target),
    collectionBlocks: packagedCollectionBlocks(collectionBlocks, definition.target, targetCatalog.source),
    artists: mainnet111kArtists.mapping,
  };
  validateRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg), {
    targetCatalog: predecessor, blocks: previous, artists: release.predecessorArtists ?? mainnet111kArtists,
  });
  return pkg;
}
