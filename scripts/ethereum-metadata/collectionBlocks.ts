import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRevealAssetCatalog, referenceAssetUrl, withRevealAssetImportLock } from './assetImport.ts';
import { readCatalogArchive } from './catalogArchive.ts';
import { ASSET_DIRECTORY as ASSETS, readRevealCatalogHistory } from './revealCatalogHistory.ts';
import { ordinaryRevealCatalogSource } from './ownerHatchingCatalog.ts';
import { createRecoverableFileSet, readOptionalFile as optional, type FileSetRecoveryEntry } from '../shared/recoverableFileSet.ts';
import { computeRevealCatalogDescriptor, revealCatalogAssetId, revealCatalogMedia, validateRevealAssetCatalog,
  REVEAL_ARTWORK_CATEGORIES as CATEGORIES, REVEAL_ASSET_FAMILIES, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { lookupRevealCollectionBlock, selectRevealCollectionBlocks, validateRevealCollectionBlocks,
  type RevealCollectionBlockRanges, type RevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILES = ['collection-blocks.source.json', 'collection-blocks.json'] as const;
const RECOVERY_FILES = [...FILES, 'html.template.json'];
const STATE = '.cache/111k-collection-blocks';
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Source = Record<string, [number, number, string?]>;

export type RevealCollectionBlocksImportOptions = { rootDirectory?: string; sourcePath?: string; check?: boolean };

function sourceEntries(bytes: string | Uint8Array): Source {
  return JSON.parse(Buffer.from(bytes).toString('utf8')) as Source;
}

function validateSourceLabels(source: Source): void {
  for (const [path, value] of Object.entries(source)) {
    if (value.length !== 3 || typeof value[2] !== 'string' || !value[2].trim()) {
      throw new Error(`Collection block must be a nonempty string: ${path}`);
    }
    const primary = path.startsWith('paintings/alt/') ? path.replace('paintings/alt/', 'paintings/').replace(/\.webp$/, '.png')
      : path.startsWith('videos/') && path.endsWith('.webp') ? path.replace(/\.webp$/, '.mp4') : path;
    if (source[primary]?.[2] !== value[2]) throw new Error(`Collection block companions must match: ${path}`);
  }
}

function compatible(catalog: RevealAssetCatalog, current: RevealAssetCatalog): boolean {
  return CATEGORIES.every(category => {
    const family = REVEAL_ASSET_FAMILIES[category];
    const before = catalog.categories[family], after = current.categories[family];
    if (!before) return true;
    if (!after || before.count > after.count) return false;
    for (let ordinal = 1; ordinal <= before.count; ordinal++) {
      const id = revealCatalogAssetId(before, ordinal);
      if (id !== revealCatalogAssetId(after, ordinal)) return false;
      if (JSON.stringify(revealCatalogMedia(catalog, category, id)) !==
        JSON.stringify(revealCatalogMedia(current, category, id))) return false;
    }
    return true;
  });
}

function catalogBindings(source: Source, current: RevealAssetCatalog, ancestors: readonly RevealAssetCatalog[], previous?: RevealCollectionBlocks) {
  const catalogs = new Map<string, RevealCollectionBlocks['catalogs'][number]>();
  if (previous) {
    validateRevealCollectionBlocks(previous);
    for (const binding of previous.catalogs) {
      catalogs.set(binding.catalogVersion, binding);
      const before = selectRevealCollectionBlocks(previous, binding);
      for (const category of CATEGORIES) {
        const family = current.categories[REVEAL_ASSET_FAMILIES[category]];
        const count = binding.counts[category] ?? 0;
        if (!count) continue;
        if (!family) throw new Error(`Recorded collection block changed: ${category}`);
        for (let ordinal = 1; ordinal <= count; ordinal++) {
          const id = category === 'animated' ? binding.animatedAssetIds?.[ordinal - 1] ?? ordinal : ordinal;
          const path = (family.imagePathTemplate ?? family.pathTemplate).replace('{id}', String(id));
          const entry = source[path];
          if (!entry || entry[2] !== undefined && entry[2] !== lookupRevealCollectionBlock(before, category, id)) {
            throw new Error(`Recorded collection block changed: ${category}/${id}`);
          }
        }
      }
    }
  }
  for (const catalog of [...ancestors, current]) {
    validateRevealAssetCatalog(catalog);
    if (!compatible(catalog, current)) throw new Error(`Incompatible collection block catalog: ${catalog.catalogVersion}`);
    const descriptor = computeRevealCatalogDescriptor(catalog);
    const existing = catalogs.get(descriptor.catalogVersion);
    if (existing && existing.manifestSha256 !== descriptor.manifestSha256) {
      throw new Error(`Collection block catalog identity changed: ${descriptor.catalogVersion}`);
    }
    catalogs.set(descriptor.catalogVersion, { ...descriptor,
      ...(catalog.categories.animated.assetIds ? { animatedAssetIds: catalog.categories.animated.assetIds } : {}),
      counts: Object.fromEntries(CATEGORIES.filter(category => catalog.categories[REVEAL_ASSET_FAMILIES[category]])
        .map(category => [category, catalog.categories[REVEAL_ASSET_FAMILIES[category]]!.count])) as
        RevealCollectionBlocks['catalogs'][number]['counts'] });
  }
  return [...catalogs.values()].sort((first, second) => Number(first.catalogVersion.slice(6)) - Number(second.catalogVersion.slice(6)));
}

export function buildRevealCollectionBlocks(input: {
  source: string | Uint8Array; frozenSource: string | Uint8Array; catalog: RevealAssetCatalog;
  ancestors?: readonly RevealAssetCatalog[]; previous?: RevealCollectionBlocks;
}): RevealCollectionBlocks {
  validateRevealAssetCatalog(input.catalog);
  const { catalogVersion, importSettings } = input.catalog;
  const generated = buildRevealAssetCatalog(input.source, { catalogVersion, availableEggs: importSettings.availableEggs });
  const frozen = buildRevealAssetCatalog(input.frozenSource, { catalogVersion, availableEggs: importSettings.availableEggs });
  if (JSON.stringify(frozen) !== JSON.stringify(input.catalog)) throw new Error('Frozen asset source does not reproduce its catalog.');
  if (JSON.stringify(generated.categories) !== JSON.stringify(input.catalog.categories)) {
    throw new Error('Collection block source must cover the current catalog media exactly.');
  }
  const source = sourceEntries(input.source);
  const original = sourceEntries(input.frozenSource);
  if (Object.keys(source).length !== Object.keys(original).length || Object.entries(original).some(([path, value]) =>
    !source[path] || value[0] !== source[path][0] || value[1] !== source[path][1] ||
    value[2] !== undefined && value[2] !== source[path][2])) {
    throw new Error('Collection block source cannot change existing paths, dimensions, or recorded labels.');
  }
  validateSourceLabels(source);
  const ranges: RevealCollectionBlockRanges = { painting: [], video: [], '3d': [], animated: [] };
  for (const category of CATEGORIES) {
    const family = REVEAL_ASSET_FAMILIES[category];
    const definition = input.catalog.categories[family];
    if (!definition) continue;
    const entries: Array<[number, string]> = [];
    ranges[category] = entries;
    for (let ordinal = 1; ordinal <= definition.count; ordinal++) {
      const id = revealCatalogAssetId(definition, ordinal);
      const path = (definition.imagePathTemplate ?? definition.pathTemplate).replace('{id}', String(id));
      const label = source[path]?.[2];
      if (!label) throw new Error(`Missing collection block: ${path}`);
      const previous = entries.at(-1);
      if (previous?.[1] === label) previous[0] = ordinal;
      else entries.push([ordinal, label]);
    }
  }
  const result: RevealCollectionBlocks = { version: 1, source: { filename: '111k.json', sha256: sha256(input.source) },
    catalogs: catalogBindings(source, input.catalog, input.ancestors ?? [], input.previous), ranges };
  validateRevealCollectionBlocks(result);
  return result;
}

function collectionBlockFileSet(root: string) {
  return createRecoverableFileSet({
    stateDirectory: join(root, STATE),
    staging: 'flat',
    restoreUnchanged: true,
    decodeJournal(entries): FileSetRecoveryEntry[] {
      if (!Array.isArray(entries) || entries.length !== FILES.length && entries.length !== RECOVERY_FILES.length) {
        throw new Error('Invalid collection block recovery journal.');
      }
      return entries.map((entry: unknown, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          !('previous' in entry) || entry.previous !== null && typeof entry.previous !== 'string' ||
          !('nextSha256' in entry) || typeof entry.nextSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.nextSha256) ||
          typeof entry.previous === 'string' && Buffer.from(entry.previous, 'base64').toString('base64') !== entry.previous) {
          throw new Error('Invalid collection block recovery entry.');
        }
        return { path: join(root, ASSETS, RECOVERY_FILES[index]),
          previous: entry.previous === null ? null : Buffer.from(entry.previous as string, 'base64'), nextSha256: entry.nextSha256 };
      });
    },
    encodeJournal: entries => entries.map(entry => ({ previous: entry.previous?.toString('base64') ?? null, nextSha256: entry.nextSha256 })),
    conflictMessage: (path, phase) => phase === 'write'
      ? `Collection block output changed during import: ${basename(path)}`
      : `Collection block output changed after interruption: ${basename(path)}`,
  });
}

async function savedCollectionBlocks(directory: string, catalogs: readonly RevealAssetCatalog[]) {
  const [savedSource, savedArtifact] = await Promise.all(FILES.map(name => optional(join(directory, name))));
  if (Boolean(savedSource) !== Boolean(savedArtifact)) throw new Error('Collection block source and artifact must both exist or both be absent.');
  let previous: RevealCollectionBlocks | undefined;
  if (savedArtifact) {
    const value: unknown = JSON.parse(savedArtifact.toString('utf8'));
    validateRevealCollectionBlocks(value);
    if (value.source.sha256 !== sha256(savedSource!)) throw new Error('Saved collection block source checksum mismatch.');
    const supported = new Set(catalogs.map(entry => entry.catalogVersion));
    if (value.catalogs.some(binding => !supported.has(binding.catalogVersion))) {
      throw new Error('A previously bound reveal catalog is missing from the installed catalogs.');
    }
    previous = value;
  }
  return { previous, savedSource, savedArtifact };
}

export async function recordedHtmlBlock(root: string, catalogs: readonly RevealAssetCatalog[]) {
  if (await optional(join(root, STATE, 'recovery.json'))) throw new Error('Resume interrupted collection block import before reading HTML labels.');
  const { previous } = await savedCollectionBlocks(join(root, ASSETS), catalogs);
  return previous?.ranges.html?.[0]?.[1];
}

export async function previewMixedCollectionBlocks(root: string, source: Buffer, catalog: RevealAssetCatalog,
  ancestors: readonly RevealAssetCatalog[], expected: RevealCollectionBlocks) {
  if (await optional(join(root, STATE, 'recovery.json'))) throw new Error('Resume interrupted collection block import before mixed promotion.');
  const { previous, savedSource } = await savedCollectionBlocks(join(root, ASSETS), [catalog, ...ancestors]);
  const labeled = savedSource && previous?.source.sha256 === expected.source.sha256 ? savedSource : source;
  const artifact = buildRevealCollectionBlocks({ source: labeled, frozenSource: source, catalog, ancestors, previous });
  if (JSON.stringify(expected) !== JSON.stringify(artifact)) throw new Error('Installed collection block history differs from the reviewed release.');
  return { source: labeled, artifact };
}

export async function validateCollectionBlockUpgrade(root: string, source: Uint8Array, catalog: RevealAssetCatalog, ancestors: readonly RevealAssetCatalog[]) {
  if (await optional(join(root, STATE, 'recovery.json'))) throw new Error('Resume the interrupted collection block import before advancing the catalog.');
  const { previous } = await savedCollectionBlocks(join(root, ASSETS), [catalog, ...ancestors]);
  const entries = sourceEntries(source);
  if (Object.values(entries).some(entry => entry.length === 3)) validateSourceLabels(entries);
  catalogBindings(entries, catalog, ancestors, previous);
}

async function runImport(root: string, options: RevealCollectionBlocksImportOptions) {
  const directory = join(root, ASSETS);
  const [frozenSource, catalogBytes, descriptorBytes] = await Promise.all([
    readFile(join(directory, 'source.json')), readFile(join(directory, 'manifest.json')),
    readFile(join(root, 'shared/ethereum/revealCatalog.json')),
  ]);
  const catalog: unknown = JSON.parse(catalogBytes.toString('utf8'));
  const descriptor = JSON.parse(descriptorBytes.toString('utf8'));
  validateRevealAssetCatalog(catalog, descriptor);
  const { ancestors } = await readRevealCatalogHistory(root, descriptor);
  const { previous, savedSource, savedArtifact } = await savedCollectionBlocks(directory, [catalog, ...ancestors]);
  const source = options.sourcePath
    ? Buffer.from(ordinaryRevealCatalogSource((await readCatalogArchive(resolve(options.sourcePath))).toString('utf8')))
    : savedSource;
  if (!source) throw new Error('Collection block source is missing; supply --source with the complete three-value manifest.');
  const artifact = buildRevealCollectionBlocks({ source, frozenSource, catalog, ancestors, previous });
  const next = [source, Buffer.from(`${JSON.stringify(artifact, null, 2)}\n`)];
  const old = [savedSource, savedArtifact];
  const outputs = FILES.map((file, index) => ({ path: join(directory, file), bytes: next[index], previous: old[index] }));
  if (catalog.categories.html) {
    const path = join(directory, 'html.template.json');
    const previous = await readFile(path);
    const reference = JSON.parse(previous.toString('utf8'));
    const page = (label?: string) => referenceAssetUrl(revealCatalogMedia(catalog, 'html', 1, label).animation_url!);
    const animation_url = page(artifact.ranges.html![0][1]);
    if (reference.animation_url !== animation_url) {
      if (reference.animation_url !== page()) throw new Error('Unexpected HTML reference page in html.template.json.');
      outputs.push({ path, previous, bytes: Buffer.from(`${JSON.stringify({ ...reference, animation_url }, null, 2)}\n`) });
    }
  }
  const changedFiles = outputs.filter(file => !file.previous?.equals(file.bytes)).map(file => relative(root, file.path));
  if (options.check && changedFiles.length) throw new Error(`Collection block outputs are stale: ${changedFiles.join(', ')}`);
  if (!options.check && changedFiles.length) await collectionBlockFileSet(root).write(outputs);
  return { status: options.check ? 'checked' as const : changedFiles.length ? 'updated' as const : 'unchanged' as const,
    sourceSha256: artifact.source.sha256, catalogs: artifact.catalogs.map(({ catalogVersion }) => catalogVersion),
    rangeCount: Object.values(artifact.ranges).reduce((count, ranges) => count + ranges.length, 0), changedFiles };
}

export async function importRevealCollectionBlocks(options: RevealCollectionBlocksImportOptions = {}) {
  const root = resolve(options.rootDirectory ?? ROOT);
  if (options.check) {
    if (await optional(join(root, STATE, 'recovery.json')) || await optional(join(root, '.cache/111k-assets/recovery.json'))) {
      throw new Error('Interrupted asset or collection block import: rerun its command without --check to recover.');
    }
    return runImport(root, options);
  }
  return withRevealAssetImportLock(root, async () => { await collectionBlockFileSet(root).recover(); return runImport(root, options); });
}
