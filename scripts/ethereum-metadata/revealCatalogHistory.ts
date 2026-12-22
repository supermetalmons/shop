import { computeRevealCatalogDescriptor, validateRevealAssetCatalog,
  type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from '../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalog } from '../../shared/ethereum/revealCatalogHistory.ts';

function compact(key: string, value: unknown): unknown {
  if (!Array.isArray(value) || value.length < 3) return value;
  if (key === 'assetIds' && value.every((id, i) => id === value[0] + i)) {
    return { first: value[0], count: value.length };
  }
  if (key === 'aspectRatioIndexById') {
    const runs: number[] = [];
    for (const index of value) {
      if (runs.at(-2) === index) runs[runs.length - 1]++;
      else runs.push(index, 1);
    }
    if (runs.length < value.length) return { runs };
  }
  return value;
}

export function encodeRevealCatalog(catalog: RevealAssetCatalog, descriptor: RevealAssetCatalogDescriptor) {
  const payload = JSON.stringify(catalog, compact);
  decodeRevealCatalog(payload, descriptor);
  return { ...descriptor, payload };
}

export function buildRevealCatalogHistory(ancestors: readonly unknown[]) {
  const versions = new Set<string>();
  return ancestors.map(catalog => {
    validateRevealAssetCatalog(catalog);
    if (versions.has(catalog.catalogVersion)) throw new Error('Duplicate reveal catalog ancestor.');
    versions.add(catalog.catalogVersion);
    return encodeRevealCatalog(catalog, computeRevealCatalogDescriptor(catalog));
  });
}
