import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REVEAL_ARTWORK_CATEGORIES, isRevealCatalogDescriptor, revealCatalogCategories, revealCatalogMedia, validateRevealAssetCatalog,
  type RevealAssetCatalog, type RevealAssetCatalogDescriptor, type RevealAssetCategory, type RevealAssetRatio,
} from '../../shared/ethereum/revealAssetCatalog.ts';
import { withMetadataLock } from './lock.ts';
import { readCatalogArchive } from './catalogArchive.ts';
import { getOwnerHatchingGrail } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { ordinaryRevealCatalogSource } from './ownerHatchingCatalog.ts';
import { ASSET_DIRECTORY, CHECKSUMS_PATH, HISTORY_PATH, encodeRevealCatalog, readRevealCatalogHistory } from './revealCatalogHistory.ts';
import { createRecoverableFileSet, readOptionalFile as readOptional, type FileSetRecoveryEntry } from '../shared/recoverableFileSet.ts';

const ROOT_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));
const ARTWORK_TEMPLATE = fileURLToPath(new URL('./templates/artwork.json', import.meta.url));
const DESCRIPTOR_PATH = 'shared/ethereum/revealCatalog.json';
const CURRENT_PATH = 'shared/ethereum/revealCatalogCurrent.json';
const ARTWORK_COUNT = 111_111;
const DEFAULT_AVAILABLE_EGGS = 76_700;
const REFERENCE_CATEGORIES = ['egg', ...REVEAL_ARTWORK_CATEGORIES];
const OUTPUT_PATHS = ['source.json', 'manifest.json', ...REFERENCE_CATEGORIES.map(category => `${category}.template.json`)]
  .map(name => join(ASSET_DIRECTORY, name)).concat(DESCRIPTOR_PATH, CURRENT_PATH, CHECKSUMS_PATH, HISTORY_PATH);
const MIXED_SUPPORT_PATHS = [join(ASSET_DIRECTORY, 'collection-blocks.source.json'), join(ASSET_DIRECTORY, 'collection-blocks.json'),
  'shared/ethereum/mixedAllocationReleases.json', 'shared/ethereum/ownerHatchingCatalog.json'];
const IMPORT_STATE_DIRECTORY = '.cache/111k-assets';
const SOURCE_GROUPS = ['3d', 'animated', 'paintings', 'paintings/alt', 'videos/mp4', 'videos/webp', 'html'] as const;
type SourceGroup = typeof SOURCE_GROUPS[number];
type SourceDimensions = Map<number, RevealAssetRatio>;

export type BuildRevealAssetCatalogOptions = {
  catalogVersion: string;
  availableEggs?: number;
};

export type RevealAssetImportOptions = {
  rootDirectory?: string;
  sourcePath?: string;
  catalogVersion?: string;
  availableEggs?: number;
  artworkTemplatePath?: string;
  check?: boolean;
  mixedSupport?: {
    descriptor: RevealAssetCatalogDescriptor;
    collectionBlocks: import('../../shared/ethereum/revealCollectionBlocks.ts').RevealCollectionBlocks;
    registry: string;
    ownerSupplement?: string;
  };
};

export type RevealAssetImportResult = {
  manifest: RevealAssetCatalog;
  descriptor: RevealAssetCatalogDescriptor;
  status: 'updated' | 'unchanged' | 'checked';
  changedFiles: string[];
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function revision(version: unknown): number {
  if (typeof version !== 'string' || !/^111k-v[1-9][0-9]{0,8}$/.test(version)) {
    throw new Error('Catalog version must be 111k-v followed by a positive integer');
  }
  const value = Number(version.slice(6));
  if (!Number.isSafeInteger(value)) throw new Error('Catalog version exceeds the safe integer range');
  return value;
}

function reducedRatio([width, height]: RevealAssetRatio): RevealAssetRatio {
  let a = width;
  let b = height;
  while (b !== 0) [a, b] = [b, a % b];
  return [width / a, height / a];
}

function sourceGroups(source: string): Record<SourceGroup, SourceDimensions> {
  const value: unknown = JSON.parse(source);
  if (!record(value)) throw new Error('Asset source must be an object mapping paths to dimensions');
  const keys = [...source.matchAll(/("(?:\\.|[^"\\])*")\s*:/g)].map(match => JSON.parse(match[1]) as string);
  if (new Set(keys).size !== keys.length) throw new Error('Asset source contains duplicate paths');
  const groups = Object.fromEntries(SOURCE_GROUPS.map(group => [group, new Map<number, RevealAssetRatio>()])) as
    Record<SourceGroup, SourceDimensions>;
  for (const [path, dimensions] of Object.entries(value)) {
    const match = /^(3d|animated|paintings|html)\/([1-9][0-9]*)\.png$|^(paintings\/alt)\/([1-9][0-9]*)\.webp$|^(videos)\/([1-9][0-9]*)\.(mp4|webp)$/.exec(path);
    const html = /^html\/[1-9]\d*\.html$/.test(path);
    if (html) {
      const poster = value[path.replace(/\.html$/, '.png')];
      if (!Array.isArray(poster) || !Array.isArray(dimensions) || poster.length !== dimensions.length ||
        poster.some((item, i) => item !== dimensions[i])) throw new Error('HTML artwork must have a matching PNG poster.');
      continue;
    }
    const animation = /^animated\/([1-9][0-9]*)\.(gif|mp4)$/.exec(path);
    if (animation) {
      const poster = value[`animated/${animation[1]}.png`];
      const other = value[`animated/${animation[1]}.${animation[2] === 'gif' ? 'mp4' : 'gif'}`];
      if (other || !Array.isArray(poster) || !Array.isArray(dimensions) || dimensions.length !== poster.length ||
        !dimensions.slice(0, 2).every(value => Number.isSafeInteger(value) && value > 0) ||
        !poster.slice(0, 2).every(value => Number.isSafeInteger(value) && value > 0) ||
        dimensions[0] * poster[1] !== dimensions[1] * poster[0] ||
        dimensions[2] !== poster[2]) throw new Error('Animated media must have one matching poster and companion.');
      continue;
    }
    if (!match) throw new Error(`Unsupported asset source path: ${path}`);
    const group = (match[1] ?? match[3] ?? `videos/${match[7]}`) as SourceGroup;
    const rawId = match[2] ?? match[4] ?? match[6];
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || String(id) !== rawId) throw new Error(`Invalid asset ID: ${path}`);
    if (!Array.isArray(dimensions) || dimensions.length !== 2 && dimensions.length !== 3 ||
      dimensions.slice(0, 2).some(dimension => !Number.isSafeInteger(dimension) || dimension <= 0)) {
      throw new Error(`Asset dimensions must be positive safe integers: ${path}`);
    }
    if (dimensions.length === 3 && (typeof dimensions[2] !== 'string' || !dimensions[2].trim())) {
      throw new Error(`Asset collection block must be a nonempty string: ${path}`);
    }
    groups[group].set(id, [dimensions[0], dimensions[1]]);
  }
  for (const group of SOURCE_GROUPS) {
    if (group === 'paintings/alt' || group === 'html' && !groups.html.size) continue;
    const ids = [...groups[group].keys()].sort((a, b) => a - b);
    let expected = 0;
    if (ids.length === 0 || ids.some(id => {
      expected++;
      if (group === 'animated') {
        while (expected < id && getOwnerHatchingGrail('animated', expected)) expected++;
        if (getOwnerHatchingGrail('animated', id)) return true;
      }
      return id !== expected;
    })) {
      throw new Error(`Asset IDs must be contiguous from 1 with no gaps: ${group}`);
    }
  }
  if ([...groups['paintings/alt'].keys()].some(id => !groups.paintings.has(id))) {
    throw new Error('Painting alternate IDs must belong to primary painting IDs');
  }
  for (const id of groups['paintings/alt'].keys()) {
    if ((value[`paintings/alt/${id}.webp`] as unknown[])[2] !== (value[`paintings/${id}.png`] as unknown[])[2]) {
      throw new Error(`Painting primary and alternate collection blocks must match: ${id}`);
    }
  }
  if (groups['videos/mp4'].size !== groups['videos/webp'].size) {
    throw new Error('Video MP4 and WEBP IDs must be paired');
  }
  for (const [id, dimensions] of groups['videos/mp4']) {
    const poster = groups['videos/webp'].get(id)!;
    if (dimensions[0] !== poster[0] || dimensions[1] !== poster[1]) {
      throw new Error(`Video MP4 and WEBP dimensions must match: ${id}`);
    }
    if ((value[`videos/${id}.mp4`] as unknown[])[2] !== (value[`videos/${id}.webp`] as unknown[])[2]) {
      throw new Error(`Video MP4 and WEBP collection blocks must match: ${id}`);
    }
  }
  return groups;
}

function palette(dimensions: SourceDimensions, ids = [...dimensions.keys()].sort((a, b) => a - b)): {
  aspectRatioPalette: RevealAssetRatio[];
  aspectRatioIndexById: number[];
} {
  const ratios = ids.map(id => reducedRatio(dimensions.get(id)!));
  const unique = new Map(ratios.map(ratio => [ratio.join(':'), ratio]));
  const aspectRatioPalette = [...unique.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const indexes = new Map(aspectRatioPalette.map((ratio, index) => [ratio.join(':'), index]));
  return { aspectRatioPalette, aspectRatioIndexById: ratios.map(ratio => indexes.get(ratio.join(':'))!) };
}

function mediaCategory(dimensions: SourceDimensions, pathTemplate: string, imagePathTemplate?: string): RevealAssetCategory {
  return { count: dimensions.size, pathTemplate, ...(imagePathTemplate ? { imagePathTemplate } : {}), ...palette(dimensions) };
}

export function buildRevealAssetCatalog(
  sourceBytes: string | Uint8Array, options: BuildRevealAssetCatalogOptions,
): RevealAssetCatalog {
  revision(options.catalogVersion);
  const availableEggs = options.availableEggs ?? DEFAULT_AVAILABLE_EGGS;
  if (!Number.isSafeInteger(availableEggs) || availableEggs < 1) {
    throw new Error('Available eggs must be a positive safe integer');
  }
  const groups = sourceGroups(Buffer.from(sourceBytes).toString('utf8'));
  const eggCount = ARTWORK_COUNT - groups['3d'].size - groups.animated.size - groups.paintings.size - groups['videos/mp4'].size - groups.html.size;
  if (eggCount < 0 || eggCount > availableEggs) {
    throw new Error(`Egg allocation ${eggCount} must be nonnegative and cannot exceed ${availableEggs} available eggs`);
  }
  const animatedIds = [...groups.animated.keys()].sort((a, b) => a - b);
  const gifAssetIds = Object.keys(JSON.parse(Buffer.from(sourceBytes).toString('utf8'))).flatMap(path => {
    const match = /^animated\/([1-9][0-9]*)\.gif$/.exec(path);
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
  const manifest: RevealAssetCatalog = {
    version: 2,
    catalogVersion: options.catalogVersion,
    dropId: '111k_devnet',
    baseUrl: 'https://cdn.lil.org/nft/111k/',
    artworkCount: ARTWORK_COUNT,
    source: { filename: '111k.json', sha256: sha256(sourceBytes) },
    importSettings: { availableEggs, eggAspectRatio: [1, 1] },
    categories: {
      eggs: { count: eggCount, availableCount: availableEggs, pathTemplate: 'eggs/{id}.png', aspectRatio: [1, 1] },
      paintings: {
        ...mediaCategory(groups.paintings, 'paintings/{id}.png'),
        ...(groups['paintings/alt'].size ? { variants: { alt: { pathTemplate: 'paintings/alt/{id}.webp',
          ...(groups['paintings/alt'].size === groups.paintings.size ? {} : {
            assetIds: [...groups['paintings/alt'].keys()].sort((a, b) => a - b) }),
          ...palette(groups['paintings/alt']) } } } : {}),
      },
      videos: mediaCategory(groups['videos/mp4'], 'videos/{id}.mp4', 'videos/{id}.webp'),
      '3d': mediaCategory(groups['3d'], '3d/{id}.glb', '3d/{id}.png'),
      animated: {         ...mediaCategory(groups.animated, 'animated/{id}.mp4', 'animated/{id}.png'),
        ...(animatedIds.at(-1) === animatedIds.length ? {} : { assetIds: animatedIds }), ...(gifAssetIds.length ? { gifAssetIds } : {})       },
      ...(groups.html.size && { html: mediaCategory(groups.html, 'html/{id}.html', 'html/{id}.png') }),
      receipts: { count: 85_556, pathTemplate: 'placeholder.png', aspectRatio: [466, 503] },
    },
  };
  validateRevealAssetCatalog(manifest);
  return manifest;
}

export function referenceAssetUrl(url: string): string {
  const result = url.replace(/\/1(?=\.[^/]+$)/, '/{{assetId}}');
  if (result === url) throw new Error('Unable to create asset URL placeholder');
  return result;
}

function referenceTemplates(manifest: RevealAssetCatalog, template: unknown, htmlBlock?: string): Record<string, string> {
  if (!record(template) || typeof template.name !== 'string' || typeof template.description !== 'string' ||
    typeof template.image !== 'string' || !Array.isArray(template.attributes) ||
    template.attributes.some(attribute => !record(attribute) || typeof attribute.trait_type !== 'string' ||
      (typeof attribute.value !== 'string' && (typeof attribute.value !== 'number' || !Number.isFinite(attribute.value))))) {
    throw new Error('Invalid baseline artwork metadata template');
  }
  const attributes = template.attributes;
  return Object.fromEntries(revealCatalogCategories(manifest).map(category => {
    const referenceCatalog = category === 'egg' && manifest.categories.eggs.count === 0
      ? { ...manifest, categories: { ...manifest.categories,
        eggs: { ...manifest.categories.eggs, count: manifest.categories.eggs.availableCount! } } }
      : manifest;
    const media = revealCatalogMedia(referenceCatalog, category, 1, category === 'html' ? htmlBlock : undefined);
    const metadata: Record<string, unknown> = {
      ...template,
      name: category === 'egg' ? 'Egg #{{assetId}}' : '{{tokenId}}',
      description: category === 'egg' ? 'a unrevealed gan egg. what will hatch from it?' : template.description,
      image: referenceAssetUrl(media.image),
      aspectRatio: media.aspectRatio,
      attributes: [...attributes.filter(attribute => (attribute as Record<string, unknown>).trait_type !== 'type'),
        { trait_type: 'type', value: category }],
      category,
      revealStatus: 'revealed',
    };
    delete metadata.animation_url;
    if (media.animation_url) metadata.animation_url = referenceAssetUrl(media.animation_url);
    const source = `${JSON.stringify(metadata, null, 2)}\n`;
    if (/\{\{|\}\}/.test(source.replaceAll('{{tokenId}}', '1').replaceAll('{{assetId}}', '1'))) {
      throw new Error(`Unresolved reference metadata placeholder: ${category}`);
    }
    return [`${category}.template.json`, source];
  }));
}

function assetFileSet(rootDirectory: string) {
  const recoveryPaths = new Set([...OUTPUT_PATHS, ...MIXED_SUPPORT_PATHS]);
  return createRecoverableFileSet({
    stateDirectory: join(rootDirectory, IMPORT_STATE_DIRECTORY),
    staging: 'directory',
    decodeJournal(journal): FileSetRecoveryEntry[] {
      if (!Array.isArray(journal) || !journal.length || journal.length > recoveryPaths.size) {
        throw new Error('Invalid asset import recovery journal');
      }
      const paths = new Set<string>();
      return journal.map((entry: unknown) => {
        if (!record(entry) || typeof entry.file !== 'string' || !recoveryPaths.has(entry.file) || paths.has(entry.file) ||
          entry.previous !== null && typeof entry.previous !== 'string' ||
          typeof entry.nextSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.nextSha256)) {
          throw new Error('Invalid asset import recovery entry');
        }
        paths.add(entry.file);
        const previous = entry.previous === null ? null : Buffer.from(entry.previous as string, 'base64');
        if (previous && previous.toString('base64') !== entry.previous) throw new Error('Invalid asset import recovery bytes');
        return { path: join(rootDirectory, entry.file), previous, nextSha256: entry.nextSha256 };
      });
    },
    encodeJournal: entries => entries.map(entry => ({ file: relative(rootDirectory, entry.path),
      previous: entry.previous?.toString('base64') ?? null, nextSha256: entry.nextSha256 })),
    conflictMessage: (path, phase) => phase === 'write'
      ? `Asset output changed during import: ${relative(rootDirectory, path)}`
      : `Asset output changed since interrupted import: ${relative(rootDirectory, path)}`,
  });
}

async function requireCompletedImport(root: string) {
  if (await readOptional(join(root, IMPORT_STATE_DIRECTORY, 'recovery.json'))) {
    throw new Error('Interrupted asset import: rerun import without --check to recover');
  }
}

export async function exportRevealCatalogHistory(catalogVersion?: string, rootDirectory = ROOT_DIRECTORY) {
  await requireCompletedImport(rootDirectory);
  const current: unknown = JSON.parse(await readFile(join(rootDirectory, DESCRIPTOR_PATH), 'utf8'));
  if (!isRevealCatalogDescriptor(current)) throw new Error('Invalid saved reveal catalog descriptor');
  const { ancestors } = await readRevealCatalogHistory(rootDirectory, current);
  if (!catalogVersion) return ancestors;
  const catalog = ancestors.find(entry => entry.catalogVersion === catalogVersion);
  if (!catalog) throw new Error(`Unknown historical catalog: ${catalogVersion}`);
  return catalog;
}

export async function importRevealAssets(options: RevealAssetImportOptions = {}): Promise<RevealAssetImportResult> {
  const rootDirectory = resolve(options.rootDirectory ?? ROOT_DIRECTORY);
  if (options.check) {
    await requireCompletedImport(rootDirectory);
    return runImport(rootDirectory, options);
  }
  return withRevealAssetImportLock(rootDirectory, importAssets => importAssets(options));
}

export async function withRevealAssetImportLock<T>(root: string,
  work: (importAssets: (options?: Omit<RevealAssetImportOptions, 'rootDirectory'>) => Promise<RevealAssetImportResult>) => Promise<T>,
): Promise<T> {
  const rootDirectory = resolve(root);
  return withMetadataLock(join(rootDirectory, '.111k-assets.lock'), async () => {
    await assetFileSet(rootDirectory).recover();
    return work((options = {}) => runImport(rootDirectory, options));
  });
}

function savedCatalog(manifestBytes: Buffer | null, descriptorBytes: Buffer | null, currentBytes: Buffer | null) {
  if (!manifestBytes && !descriptorBytes && !currentBytes) return;
  const descriptor: unknown = descriptorBytes && JSON.parse(descriptorBytes.toString('utf8'));
  if (!isRevealCatalogDescriptor(descriptor)) throw new Error('Invalid saved reveal catalog descriptor');
  const manifest: unknown = manifestBytes && JSON.parse(manifestBytes.toString('utf8'));
  try { validateRevealAssetCatalog(manifest, descriptor); }
  catch (error) {
    throw new Error('Saved reveal asset catalog is stale or inconsistent with its descriptor', { cause: error });
  }
  const { catalogVersion, manifestSha256 } = descriptor;
  return { manifest, descriptor: { catalogVersion, manifestSha256 } };
}

async function runImport(rootDirectory: string, options: RevealAssetImportOptions): Promise<RevealAssetImportResult> {
  const assetDirectory = join(rootDirectory, ASSET_DIRECTORY);
  const manifestPath = join(assetDirectory, 'manifest.json');
  const descriptorPath = join(rootDirectory, DESCRIPTOR_PATH);
  const currentPath = join(rootDirectory, CURRENT_PATH);
  const [existingManifestBytes, existingDescriptorBytes, currentBytes, inputBytes, templateBytes] = await Promise.all([
    readOptional(manifestPath),
    readOptional(descriptorPath),
    readOptional(currentPath),
    readCatalogArchive(options.sourcePath ? resolve(options.sourcePath) : join(assetDirectory, 'source.json')),
    readFile(options.artworkTemplatePath ? resolve(options.artworkTemplatePath) : ARTWORK_TEMPLATE),
  ]);
  const existing = savedCatalog(existingManifestBytes, existingDescriptorBytes, currentBytes);
  const priorVersion = existing?.descriptor.catalogVersion;
  const catalogVersion = options.catalogVersion ?? priorVersion;
  const nextRevision = revision(catalogVersion);
  if (priorVersion !== undefined && nextRevision < revision(priorVersion)) {
    throw new Error(`Catalog version cannot decrease below ${priorVersion}`);
  }
  const sourceBytes = options.sourcePath || priorVersion !== catalogVersion
    ? Buffer.from(ordinaryRevealCatalogSource(inputBytes.toString('utf8'))) : inputBytes;
  const manifest = buildRevealAssetCatalog(sourceBytes, {
    catalogVersion: catalogVersion as string,
    availableEggs: options.availableEggs ?? existing?.manifest.importSettings.availableEggs,
  });
  const descriptor: RevealAssetCatalogDescriptor = {
    catalogVersion: manifest.catalogVersion,
    manifestSha256: sha256(JSON.stringify(manifest)),
  };
  validateRevealAssetCatalog(manifest, descriptor);
  const { ancestors, history, checksums, historyBytes, checksumBytes } = await readRevealCatalogHistory(rootDirectory, existing?.descriptor);
  let htmlBlock = manifest.categories.html && (JSON.parse(sourceBytes.toString('utf8'))['html/1.png']?.[2]
    ?? options.mixedSupport?.collectionBlocks.ranges.html?.[0]?.[1]);
  if (manifest.categories.html && !htmlBlock && existing) {
    const { recordedHtmlBlock } = await import('./collectionBlocks.ts');
    htmlBlock = await recordedHtmlBlock(rootDirectory, [...ancestors, existing.manifest]);
  }
  const templates = referenceTemplates(manifest, JSON.parse(templateBytes.toString('utf8')), htmlBlock);
  const files = [
    { path: join(assetDirectory, 'source.json'), bytes: sourceBytes },
    { path: manifestPath, bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
    ...Object.entries(templates).map(([name, source]) => ({ path: join(assetDirectory, name), bytes: Buffer.from(source) })),
    { path: descriptorPath, bytes: Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`) },
  ];
  const outputs: { path: string; bytes: Buffer; previous: Buffer | null }[] = (await Promise.all(files.map(async file => ({     ...file,
    previous: file.path === manifestPath ? existingManifestBytes :
      file.path === descriptorPath ? existingDescriptorBytes : await readOptional(file.path),
  }))))
    .filter(file => !file.previous?.equals(file.bytes));
  if (outputs.length > 0 && priorVersion === catalogVersion) {
    throw new Error(`Changed or stale catalog ${catalogVersion} requires a higher catalog version: ${outputs.map(output => relative(rootDirectory, output.path)).join(', ')}`);
  }
  const upgrading = existing && priorVersion !== catalogVersion;
  if (upgrading) {
    ancestors.push(existing.manifest);
    history.push(encodeRevealCatalog(existing.manifest, existing.descriptor));
    checksums.push(existing.descriptor);
  }
  const nextCurrentBytes = Buffer.from(JSON.stringify(encodeRevealCatalog(manifest, descriptor), null, 2) + '\n');
  if (!currentBytes?.equals(nextCurrentBytes)) outputs.push({ path: currentPath, previous: currentBytes, bytes: nextCurrentBytes });
  if (upgrading || !priorVersion) {
    outputs.push(
      { path: join(rootDirectory, CHECKSUMS_PATH), previous: checksumBytes, bytes: Buffer.from(JSON.stringify(checksums, null, 2) + '\n') },
      { path: join(rootDirectory, HISTORY_PATH), previous: historyBytes, bytes: Buffer.from(JSON.stringify(history, null, 2) + '\n') },
    );
  }
  if (upgrading) {
    const { validateCollectionBlockUpgrade } = await import('./collectionBlocks.ts');
    await validateCollectionBlockUpgrade(rootDirectory, sourceBytes, manifest, ancestors);
  }
  if (options.mixedSupport) {
    const support = options.mixedSupport;
    if (descriptor.catalogVersion !== support.descriptor.catalogVersion || descriptor.manifestSha256 !== support.descriptor.manifestSha256) {
      throw new Error('Installed catalog differs from reviewed release.');
    }
    const { previewMixedCollectionBlocks } = await import('./collectionBlocks.ts');
    const checked = await previewMixedCollectionBlocks(rootDirectory, sourceBytes, manifest, ancestors, support.collectionBlocks);
    const entries = [checked.source, Buffer.from(JSON.stringify(checked.artifact, null, 2) + '\n'), Buffer.from(support.registry),
      support.ownerSupplement === undefined ? null : Buffer.from(support.ownerSupplement)];
    for (const [index, bytes] of entries.entries()) {
      if (bytes === null) continue;
      const path = join(rootDirectory, MIXED_SUPPORT_PATHS[index]);
      const previous = await readOptional(path);
      if (!previous?.equals(bytes)) outputs.push({ path, previous, bytes });
    }
  }
  const changedFiles = outputs.map(output => relative(rootDirectory, output.path));
  if (options.check) {
    if (outputs.length > 0) throw new Error(`Reveal asset outputs are stale: ${changedFiles.join(', ')}`);
    return { manifest, descriptor, status: 'checked', changedFiles };
  }
  if (outputs.length === 0) return { manifest, descriptor, status: 'unchanged', changedFiles };
  await assetFileSet(rootDirectory).write(outputs);
  return { manifest, descriptor, status: 'updated', changedFiles };
}
