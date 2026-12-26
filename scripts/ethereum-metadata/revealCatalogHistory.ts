import { join } from 'node:path';
import { computeRevealCatalogDescriptor, isRevealCatalogDescriptor, validateRevealAssetCatalog,
  type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from '../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalog } from '../../shared/ethereum/revealCatalogHistory.ts';
import { validateRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { readOptionalFile } from '../shared/recoverableFileSet.ts';

export const ASSET_DIRECTORY = 'scripts/ethereum-metadata/reveal-assets/111k_devnet';
export const HISTORY_PATH = 'shared/ethereum/revealCatalogHistory.json';
export const CHECKSUMS_PATH = 'shared/ethereum/revealCatalogChecksums.json';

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

export async function readRevealCatalogHistory(root: string, current: RevealAssetCatalogDescriptor | undefined) {
  const [historyBytes, checksumBytes, blockBytes] = await Promise.all([
    readOptionalFile(join(root, HISTORY_PATH)), readOptionalFile(join(root, CHECKSUMS_PATH)),
    readOptionalFile(join(root, ASSET_DIRECTORY, 'collection-blocks.json')),
  ]);
  const history: ReturnType<typeof encodeRevealCatalog>[] = [];
  const checksums: RevealAssetCatalogDescriptor[] = [];
  const ancestors: RevealAssetCatalog[] = [];
  const result = { historyBytes, checksumBytes, history, checksums, ancestors };
  if (!current && !historyBytes && !checksumBytes && !blockBytes) return result;
  if (!current || !historyBytes || !checksumBytes) {
    throw new Error('Missing reveal catalog history, checksums or current descriptor. Restore the reviewed files together.');
  }
  const entries: unknown = JSON.parse(historyBytes.toString('utf8'));
  const pins: unknown = JSON.parse(checksumBytes.toString('utf8'));
  if (!Array.isArray(entries) || !Array.isArray(pins) || entries.length !== pins.length) {
    throw new Error('Reveal catalog history does not match its checksums.');
  }
  const currentRevision = Number(current.catalogVersion.slice(6));
  let previous = 0;
  for (const [index, pin] of pins.entries()) {
    const payload = entries[index]?.payload;
    if (!isRevealCatalogDescriptor(pin) || typeof payload !== 'string') throw new Error('Invalid reveal catalog history entry.');
    const { catalogVersion, manifestSha256 } = pin;
    const revision = Number(catalogVersion.slice(6));
    if (revision <= previous || revision >= currentRevision) {
      throw new Error(`Reveal catalog history must be strictly increasing and precede ${current.catalogVersion}.`);
    }
    previous = revision;
    const catalog = decodeRevealCatalog(payload, pin);
    ancestors.push(catalog);
    checksums.push({ catalogVersion, manifestSha256 });
    history.push({ catalogVersion, manifestSha256, payload: JSON.stringify(catalog, compact) });
  }
  if (!historyBytes.equals(Buffer.from(JSON.stringify(history, null, 2) + '\n')) ||
    !checksumBytes.equals(Buffer.from(JSON.stringify(checksums, null, 2) + '\n'))) {
    throw new Error('Noncanonical reveal catalog history or mismatched checksums. Restore the reviewed files together.');
  }
  if (blockBytes) {
    const blocks: unknown = JSON.parse(blockBytes.toString('utf8'));
    validateRevealCollectionBlocks(blocks);
    const installed = new Map([...checksums, current].map(entry => [entry.catalogVersion, entry.manifestSha256]));
    for (const { catalogVersion, manifestSha256 } of blocks.catalogs) {
      if (!installed.has(catalogVersion)) throw new Error(`A previously bound reveal catalog is missing: ${catalogVersion}.`);
      if (installed.get(catalogVersion) !== manifestSha256) throw new Error(`Collection block catalog identity changed: ${catalogVersion}.`);
    }
  }
  return result;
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
