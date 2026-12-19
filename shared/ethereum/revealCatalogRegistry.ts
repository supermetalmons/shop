import currentCatalog from '../../scripts/ethereum-metadata/reveal-assets/111k_devnet/manifest.json';
import currentDescriptor from './revealCatalog.json';
import history from './revealCatalogHistory.json';
import { decodeRevealCatalog } from './revealCatalogHistory.ts';
import { isRevealCatalogDescriptor, validateRevealAssetCatalog,
  type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from './revealAssetCatalog.ts';

const HISTORY_CACHE_SIZE = 2;
const descriptors = new Map<string, RevealAssetCatalogDescriptor>();
const payloads = new Map<string, string>();
const cache = new Map<string, RevealAssetCatalog>();

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Array.isArray(value) ? value : Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

validateRevealAssetCatalog(currentCatalog, currentDescriptor);
const current = freeze(currentCatalog);
descriptors.set(current.catalogVersion, freeze(currentDescriptor));
for (const { payload, ...descriptor } of history) {
  if (!isRevealCatalogDescriptor(descriptor) || typeof payload !== 'string' || !payload) {
    throw new Error('Invalid reveal catalog history entry.');
  }
  const version = descriptor.catalogVersion;
  const existing = descriptors.get(version);
  if (existing && existing.manifestSha256 !== descriptor.manifestSha256) {
    throw new Error('Conflicting supported reveal catalog identity.');
  }
  descriptors.set(version, freeze(descriptor));
  payloads.set(version, payload);
}

export function getRevealCatalog(version: string, expectedHash?: string): RevealAssetCatalog | undefined {
  const descriptor = descriptors.get(version);
  if (!descriptor || expectedHash !== undefined && expectedHash !== descriptor.manifestSha256) return undefined;
  if (version === current.catalogVersion) return current;

  let catalog = cache.get(version);
  if (catalog) {
    cache.delete(version);
  } else {
    const oldest = cache.keys().next().value;
    if (cache.size >= HISTORY_CACHE_SIZE && oldest !== undefined) cache.delete(oldest);
    catalog = freeze(decodeRevealCatalog(payloads.get(version)!, descriptor));
  }
  cache.set(version, catalog);
  return catalog;
}

export function getRevealCatalogDescriptor(version: string): RevealAssetCatalogDescriptor | undefined {
  return descriptors.get(version);
}

export function getSupportedRevealCatalogVersions(): string[] {
  return [...descriptors.keys()].sort((first, second) => Number(first.slice(6)) - Number(second.slice(6)));
}
