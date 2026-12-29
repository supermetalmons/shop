import source from '../../../../scripts/ethereum-metadata/reveal-assets/111k_devnet/collection-blocks.json';
import { selectRevealCollectionBlocks, validateRevealCollectionBlocks } from '../../../../shared/ethereum/revealCollectionBlocks.js';
import type { RevealAssetCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.js';
import { getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.js';
import { mixedReleaseBlockHash } from '../../../../shared/ethereum/revealMixedAllocation.js';

export const bundledCollectionBlocks = (() => {
  const value: unknown = source;
  validateRevealCollectionBlocks(value);
  return value;
})();

export function revealCollectionBlocks(descriptor: RevealAssetCatalogDescriptor | null | undefined) {
  return selectRevealCollectionBlocks(bundledCollectionBlocks, descriptor);
}

const originBindings = new Map<string, Readonly<RevealAssetCatalogDescriptor & { collectionBlocksSha256: string }>>();

export function bundledRevealOrigin(version: string) {
  const cached = originBindings.get(version);
  if (cached) return cached;
  const descriptor = getRevealCatalogDescriptor(version);
  if (!descriptor) return;
  const binding = Object.freeze({ ...descriptor, collectionBlocksSha256: mixedReleaseBlockHash(bundledCollectionBlocks, descriptor) });
  originBindings.set(version, binding);
  return binding;
}
