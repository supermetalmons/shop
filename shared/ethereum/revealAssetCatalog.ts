import { sha256Text } from '../sha256.ts';
import type { EthereumArtworkCategory } from './reveal.ts';

export type RevealAssetRatio = readonly [number, number];
export type RevealAssetRatios =
  | { aspectRatio: RevealAssetRatio; aspectRatioPalette?: never; aspectRatioIndexById?: never }
  | { aspectRatio?: never; aspectRatioPalette: readonly RevealAssetRatio[]; aspectRatioIndexById: readonly number[] };
export type RevealAssetVariant = RevealAssetRatios & { pathTemplate: string; assetIds?: readonly number[] };
export type RevealAssetCategory = RevealAssetRatios & {
  count: number;
  assetIds?: readonly number[];
  gifAssetIds?: readonly number[];
  pathTemplate: string;
  imagePathTemplate?: string;
  baseUrl?: string;
  availableCount?: number;
  variants?: { alt: RevealAssetVariant };
};
export type RevealAssetCatalog = {
  version: 2;
  catalogVersion: string;
  dropId: string;
  baseUrl: string;
  artworkCount: number;
  source: { filename: '111k.json'; sha256: string };
  importSettings: { availableEggs: number; eggAspectRatio: RevealAssetRatio };
  categories: Record<'eggs' | 'paintings' | 'videos' | '3d' | 'animated' | 'receipts', RevealAssetCategory> & { html?: RevealAssetCategory };
};
export type RevealAssetCatalogDescriptor = { catalogVersion: string; manifestSha256: string };

export function sameRevealCatalog(value: RevealAssetCatalogDescriptor | null | undefined, expected: RevealAssetCatalogDescriptor) {
  return value?.catalogVersion === expected.catalogVersion && value.manifestSha256 === expected.manifestSha256;
}

export const REVEAL_ARTWORK_CATEGORIES = ['painting', 'video', '3d', 'animated', 'html'] as const;
export const REVEAL_ASSET_FAMILIES = { egg: 'eggs', painting: 'paintings', video: 'videos', '3d': '3d', animated: 'animated', html: 'html' } as const;
const ALL_CATEGORIES = ['egg', ...REVEAL_ARTWORK_CATEGORIES] as const;
const LEGACY_CATEGORIES = ALL_CATEGORIES.filter(category => category !== 'html');

export function revealCatalogCategories(catalog: RevealAssetCatalog): readonly EthereumArtworkCategory[] {
  return catalog.categories.html ? ALL_CATEGORIES : LEGACY_CATEGORIES;
}

const MEDIA_PATHS = {
  eggs: ['eggs/{id}.png'],
  paintings: ['paintings/{id}.png'],
  videos: ['videos/{id}.mp4', 'videos/{id}.webp'],
  '3d': ['3d/{id}.glb', '3d/{id}.png'],
  animated: ['animated/{id}.mp4', 'animated/{id}.png'],
  html: ['html/{id}.html', 'html/{id}.png'],
  receipts: ['placeholder.png'],
} as const;
const CATALOG_VERSION = /^111k-v[1-9]\d{0,8}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function invalid(reason: string): never { throw new Error(`Invalid reveal asset catalog: ${reason}.`); }

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function ratio(value: unknown): value is RevealAssetRatio {
  if (!Array.isArray(value) || value.length !== 2 || !count(value[0]) || value[0] < 1 || !count(value[1]) || value[1] < 1) return false;
  let [first, second] = value as [number, number];
  while (second !== 0) [first, second] = [second, first % second];
  return first === 1;
}

function validateRatios(value: Record<string, unknown>, length: number): void {
  if (value.aspectRatio !== undefined) {
    if (!ratio(value.aspectRatio) || value.aspectRatioPalette !== undefined || value.aspectRatioIndexById !== undefined) {
      invalid('ambiguous or invalid aspect ratios');
    }
    return;
  }
  const palette = value.aspectRatioPalette;
  const indexes = value.aspectRatioIndexById;
  if (!Array.isArray(palette) || !palette.length || !Array.isArray(indexes) || indexes.length !== length) {
    invalid('invalid aspect ratio palette or indexes');
  }
  for (let index = 0; index < palette.length; index++) {
    if (!ratio(palette[index])) invalid('invalid aspect ratio palette');
    if (index === 0) continue;
    const previous = palette[index - 1];
    const current = palette[index];
    if (previous[0] > current[0] || previous[0] === current[0] && previous[1] >= current[1]) {
      invalid('aspect ratio palette must be sorted and distinct');
    }
  }
  for (const index of indexes) {
    if (!count(index) || index >= palette.length) invalid('invalid aspect ratio index');
  }
}

function baseUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('https://') || !value.endsWith('/') ||
    /[\u0000-\u0020\u007f\\%]/.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && url.href === value && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function isRevealCatalogDescriptor(value: unknown): value is RevealAssetCatalogDescriptor {
  return record(value) && Object.keys(value).length === 2 && keys(value, ['catalogVersion', 'manifestSha256']) &&
    typeof value.catalogVersion === 'string' && CATALOG_VERSION.test(value.catalogVersion) &&
    typeof value.manifestSha256 === 'string' && SHA256.test(value.manifestSha256);
}

export function validateRevealAssetCatalog(value: unknown, descriptor?: unknown): asserts value is RevealAssetCatalog {
  if (!record(value) || !keys(value, ['version', 'catalogVersion', 'dropId', 'baseUrl', 'artworkCount', 'source', 'importSettings', 'categories']) ||
    value.version !== 2 || typeof value.catalogVersion !== 'string' || !CATALOG_VERSION.test(value.catalogVersion) ||
    value.dropId !== '111k_devnet' || value.artworkCount !== 111_111 || !baseUrl(value.baseUrl)) invalid('invalid identity');
  if (!record(value.source) || !keys(value.source, ['filename', 'sha256']) || value.source.filename !== '111k.json' ||
    typeof value.source.sha256 !== 'string' || !SHA256.test(value.source.sha256)) invalid('invalid source');
  if (!record(value.importSettings) || !keys(value.importSettings, ['availableEggs', 'eggAspectRatio']) ||
    !count(value.importSettings.availableEggs) || !ratio(value.importSettings.eggAspectRatio)) invalid('invalid import settings');
  if (!record(value.categories) || !keys(value.categories, Object.keys(MEDIA_PATHS))) {
    invalid('invalid categories');
  }
  let total = 0;
  for (const [name, paths] of Object.entries(MEDIA_PATHS)) {
    if (name === 'html' && !Object.hasOwn(value.categories, name)) continue;
    const category = value.categories[name];
    if (!record(category) || !keys(category, ['count', 'assetIds', 'gifAssetIds', 'pathTemplate', 'imagePathTemplate', 'baseUrl', 'availableCount', 'variants',
      'aspectRatio', 'aspectRatioPalette', 'aspectRatioIndexById']) || !count(category.count) ||
      category.pathTemplate !== paths[0] && !(name === 'receipts' && Number(value.catalogVersion.slice(6)) <= 4 &&
        category.pathTemplate === 'receipts/{id}.webp') || category.imagePathTemplate !== paths[1] ||
      category.baseUrl !== undefined && !baseUrl(category.baseUrl)) invalid(`invalid ${name} media`);
    if (name === 'html' && (!category.count || category.baseUrl !== undefined || value.baseUrl !== 'https://cdn.lil.org/nft/111k/')) {
      invalid('invalid html media');
    }
    const primaryIds = category.assetIds;
    const gifIds = category.gifAssetIds;
    if (primaryIds !== undefined && (name !== 'animated' || !Array.isArray(primaryIds) || primaryIds.length !== category.count ||
      primaryIds.some((id, index) => !count(id) || id < 1 || id > 111_111 || index > 0 && id <= primaryIds[index - 1]))) invalid('invalid primary asset IDs');
    if (gifIds !== undefined && (name !== 'animated' || !Array.isArray(gifIds) || !gifIds.length || gifIds.some((id, index) =>
      !count(id) || !revealCatalogAssetOrdinal(category as RevealAssetCategory, id) || index > 0 && id <= gifIds[index - 1]))) invalid('invalid GIF asset IDs');
    validateRatios(category, category.count);
    if (name !== 'receipts') total += category.count;
    if (name === 'eggs') {
      if (category.availableCount !== value.importSettings.availableEggs || category.count > value.importSettings.availableEggs ||
        !ratio(category.aspectRatio) || category.aspectRatio[0] !== value.importSettings.eggAspectRatio[0] ||
        category.aspectRatio[1] !== value.importSettings.eggAspectRatio[1]) invalid('invalid egg allocation');
    } else if (category.availableCount !== undefined) invalid('unexpected available count');
    if (category.variants !== undefined) {
      if (name !== 'paintings' || !record(category.variants) || !keys(category.variants, ['alt']) ||
        !record(category.variants.alt) || !keys(category.variants.alt, ['pathTemplate', 'assetIds', 'aspectRatio', 'aspectRatioPalette', 'aspectRatioIndexById']) ||
        category.variants.alt.pathTemplate !== 'paintings/alt/{id}.webp') invalid('invalid artwork variant');
      const ids = category.variants.alt.assetIds;
      const categoryCount = category.count;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.some((id, index) =>
        !count(id) || id < 1 || id > categoryCount || index > 0 && id <= ids[index - 1]))) invalid('invalid variant asset IDs');
      validateRatios(category.variants.alt, ids === undefined ? category.count : (ids as number[]).length);
    }
  }
  if (total !== value.artworkCount) invalid('artwork counts must total 111111');
  if (descriptor !== undefined && (!isRevealCatalogDescriptor(descriptor) || descriptor.catalogVersion !== value.catalogVersion ||
    sha256Text(JSON.stringify(value)) !== descriptor.manifestSha256)) {
    invalid('catalog descriptor checksum mismatch');
  }
}

export function computeRevealCatalogDescriptor(catalog: RevealAssetCatalog): RevealAssetCatalogDescriptor {
  validateRevealAssetCatalog(catalog);
  return { catalogVersion: catalog.catalogVersion,
    manifestSha256: sha256Text(JSON.stringify(catalog)) };
}

export function revealCatalogAssetId(definition: Pick<RevealAssetCategory, 'count' | 'assetIds'> | undefined, ordinal: number): number {
  if (!definition || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > definition.count) return 0;
  return definition.assetIds?.[ordinal - 1] ?? ordinal;
}

export function revealCatalogAssetOrdinal(definition: Pick<RevealAssetCategory, 'count' | 'assetIds'> | undefined, assetId: number): number {
  if (!definition || !Number.isSafeInteger(assetId) || assetId < 1) return 0;
  const ids = definition.assetIds;
  if (!ids) return assetId <= definition.count ? assetId : 0;
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ids[middle] < assetId) low = middle + 1;
    else high = middle;
  }
  return ids[low] === assetId ? low + 1 : 0;
}

export const DRIFELLA_V_BLOCK = 'Drifella V: Alien Triptych Frame Card';

export function revealCatalogMedia(catalog: RevealAssetCatalog, category: EthereumArtworkCategory, assetId: number, collectionBlock?: string | null): {
  image: string; animation_url?: string; aspectRatio: { width: number; height: number };
} {
  if (!Object.hasOwn(REVEAL_ASSET_FAMILIES, category)) invalid('unknown artwork category');
  const definition = catalog.categories[REVEAL_ASSET_FAMILIES[category]];
  const ordinal = revealCatalogAssetOrdinal(definition, assetId);
  if (!definition || !ordinal) invalid('invalid asset ID');
  const pair = definition.aspectRatio ?? definition.aspectRatioPalette[definition.aspectRatioIndexById[ordinal - 1]];
  const isGif = definition.gifAssetIds && revealCatalogAssetOrdinal({ count: definition.gifAssetIds.length, assetIds: definition.gifAssetIds }, assetId) > 0;
  const original = category === 'html' && collectionBlock === DRIFELLA_V_BLOCK ? 'html/clean/{id}.html'
    : isGif ? definition.pathTemplate.replace(/\.mp4$/, '.gif') : definition.pathTemplate;
  const url = (path: string) => `${definition.baseUrl ?? catalog.baseUrl}${path.replace('{id}', String(assetId))}`;
  return {
    image: url(definition.imagePathTemplate ?? definition.pathTemplate),
    ...(definition.imagePathTemplate ? { animation_url: url(original) } : {}),
    aspectRatio: { width: pair[0], height: pair[1] },
  };
}
