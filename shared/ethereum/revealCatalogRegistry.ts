import currentDescriptor from './revealCatalog.json';
import currentEntry from './revealCatalogCurrent.json';
import history from './revealCatalogHistory.json';
import { decodeRevealCatalog, freezeRevealCatalogData } from './revealCatalogHistory.ts';
import { isRevealCatalogDescriptor, type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from './revealAssetCatalog.ts';
import type { EthereumRevealDeployment } from './revealDeployment.ts';

const HISTORY_CACHE_SIZE = 2;
type CompactCatalog = { descriptor: RevealAssetCatalogDescriptor; payload: string };
const entries = new Map<string, CompactCatalog>();
const cache = new Map<string, RevealAssetCatalog>();
let current: RevealAssetCatalog | undefined;

function register({ payload, ...descriptor }: RevealAssetCatalogDescriptor & { payload: string }): CompactCatalog {
  if (!isRevealCatalogDescriptor(descriptor) || typeof payload !== 'string' || !payload) {
    throw new Error('Invalid compact reveal catalog entry.');
  }
  const version = descriptor.catalogVersion;
  const existing = entries.get(version);
  if (existing && existing.descriptor.manifestSha256 !== descriptor.manifestSha256) {
    throw new Error('Conflicting supported reveal catalog identity.');
  }
  const entry = { descriptor: freezeRevealCatalogData(descriptor), payload };
  entries.set(version, entry);
  return entry;
}

for (const entry of history) register(entry);
const active = register(currentEntry);
if (!isRevealCatalogDescriptor(currentDescriptor) || active.descriptor.catalogVersion !== currentDescriptor.catalogVersion ||
  active.descriptor.manifestSha256 !== currentDescriptor.manifestSha256) {
  throw new Error('Current reveal catalog does not match its descriptor.');
}

function loadCatalog({ payload, descriptor }: CompactCatalog): RevealAssetCatalog {
  return freezeRevealCatalogData(decodeRevealCatalog(payload, descriptor));
}

export function getCurrentRevealCatalog(): RevealAssetCatalog {
  return current ??= loadCatalog(active);
}

export function getRevealCatalog(version: string, expectedHash?: string): RevealAssetCatalog | undefined {
  const entry = entries.get(version);
  if (!entry || expectedHash !== undefined && expectedHash !== entry.descriptor.manifestSha256) return undefined;
  if (entry === active) return getCurrentRevealCatalog();

  let catalog = cache.get(version);
  if (catalog) {
    cache.delete(version);
  } else {
    const oldest = cache.keys().next().value;
    if (cache.size >= HISTORY_CACHE_SIZE && oldest !== undefined) cache.delete(oldest);
    catalog = loadCatalog(entry);
  }
  cache.set(version, catalog);
  return catalog;
}

export function getRevealCatalogDescriptor(version: string): RevealAssetCatalogDescriptor | undefined {
  return entries.get(version)?.descriptor;
}

export function registeredRevealCatalog(row: EthereumRevealDeployment): RevealAssetCatalogDescriptor | undefined {
  const { effectiveCatalogVersion: catalogVersion, effectiveCatalogSha256: manifestSha256 } = row;
  if (catalogVersion && manifestSha256) return { catalogVersion, manifestSha256 };
  if (catalogVersion == null && manifestSha256 == null && !row.catalogRevision && !row.effectivePackageSha256) {
    return getRevealCatalogDescriptor(row.catalogVersion);
  }
}

export function getSupportedRevealCatalogVersions(): string[] {
  return [...entries.keys()].sort((first, second) => Number(first.slice(6)) - Number(second.slice(6)));
}
