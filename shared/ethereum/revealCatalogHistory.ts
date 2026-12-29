import { validateRevealAssetCatalog, type RevealAssetCatalog, type RevealAssetCatalogDescriptor } from './revealAssetCatalog.ts';

const MAX_ENTRIES = 111_111;

export function freezeRevealCatalogData<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Array.isArray(value) ? value : Object.values(value)) freezeRevealCatalogData(child);
    Object.freeze(value);
  }
  return value;
}

function expand(key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (key === 'assetIds' && 'first' in value && 'count' in value) {
    const { first, count } = value;
    if (typeof first !== 'number' || !Number.isSafeInteger(first) || first < 1 ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > MAX_ENTRIES) {
      throw new Error('Invalid catalog asset range.');
    }
    return Array.from({ length: count }, (_, index) => first + index);
  }
  if (key === 'aspectRatioIndexById' && 'runs' in value && Array.isArray(value.runs)) {
    const indexes: number[] = [];
    for (let i = 0; i < value.runs.length; i += 2) {
      const index = value.runs[i];
      const count = value.runs[i + 1];
      if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(count) || count < 1 ||
        count > MAX_ENTRIES - indexes.length) throw new Error('Invalid catalog aspect ratio run.');
      for (let j = 0; j < count; j++) indexes.push(index);
    }
    return indexes;
  }
  return value;
}

export function decodeRevealCatalog(payload: string, descriptor: RevealAssetCatalogDescriptor): RevealAssetCatalog {
  const catalog: unknown = JSON.parse(payload, expand);
  validateRevealAssetCatalog(catalog, descriptor);
  return catalog;
}
