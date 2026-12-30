import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { MIXED_SOURCE_FAMILIES } from '../shared/ethereumMixedSourceFamilies.ts';
import { sha256 } from './catalog.ts';
import { ordinaryRevealCatalogSource, readArtworkSource, type ArtworkSource } from './ownerHatchingCatalog.ts';

const familyOf = (path: string) => path.split('/', 1)[0];
export const optionalOriginal = /^(?:animated\/[1-9]\d*\.(?:gif|mp4)|html\/[1-9]\d*\.html)$/;
const gifReceipt = z.object({
  collection: z.literal('animated'), kind: z.literal('animated-gif'),
  blocks: z.array(z.object({
    name: z.string().min(1),
    items: z.array(z.object({
      id: z.int().positive(), dimensions: z.tuple([z.int().positive(), z.int().positive()]),
    })).min(1),
  })).min(1),
});

function mergeFamilies(previous: ArtworkSource, sources: ArtworkSource[]): ArtworkSource {
  const supplied = new Map<string, ArtworkSource>();
  for (const source of sources) {
    const names = new Set(Object.keys(source).map(familyOf));
    const [name] = names;
    if (names.size !== 1 || !MIXED_SOURCE_FAMILIES.includes(name)) {
      throw new Error('Supply one complete 111k export or one file per artwork family.');
    }
    if (supplied.has(name)) throw new Error('Duplicate artwork family: ' + name);
    supplied.set(name, source);
  }
  for (const [path, entry] of Object.entries(previous)) {
    const source = supplied.get(familyOf(path));
    if (!source || (!Object.hasOwn(source, path) && optionalOriginal.test(path))) continue;
    const updated = source[path];
    if (!updated || entry.some((value, i) => updated[i] !== value)) throw new Error('Family export changed or removed ' + path);
  }
  const merged = { ...previous };
  for (const name of MIXED_SOURCE_FAMILIES) Object.assign(merged, supplied.get(name));
  return merged;
}

function formatSource(entries: ArtworkSource): string {
  const rows = Object.entries(entries).map(([path, tuple]) =>
    '  ' + JSON.stringify(path) + ': [' + tuple.map(value => JSON.stringify(value)).join(', ') + ']');
  return '{\n' + rows.join(',\n') + '\n}\n';
}

function matchesReplay(entries: ArtworkSource, saved: ArtworkSource): boolean {
  let matched = 0;
  for (const path of Object.keys(saved)) {
    if (Object.hasOwn(entries, path)) {
      if (!isDeepStrictEqual(entries[path], saved[path])) return false;
      matched++;
      continue;
    }
    const page = /^html\/([1-9]\d*)\.html$/.exec(path);
    if (!page || !isDeepStrictEqual(entries[`html/${page[1]}.png`], saved[path])) return false;
  }
  return matched === Object.keys(entries).length;
}

type ReadSource = () => Promise<string | undefined>;

export async function assembleMixedSource(
  inputs: string[], base: RevealAssetCatalog, readOriginal: ReadSource, receipts: string[] = [], readReplay?: ReadSource,
): Promise<string> {
  if (!inputs.length) throw new Error('Missing artwork export.');
  const sources = inputs.map(readArtworkSource);
  const full = sources.length === 1 && new Set(Object.keys(sources[0]).map(familyOf)).size > 1;
  const bytes = await readReplay?.();
  const saved = bytes === undefined ? undefined : { bytes, rows: readArtworkSource(bytes) };
  const { count, gifAssetIds = [] } = base.categories.animated;
  const hasKnownGifs = full && !receipts.length && gifAssetIds.every(id => Object.hasOwn(sources[0], `animated/${id}.gif`));
  if (hasKnownGifs && saved && matchesReplay(sources[0], saved.rows)) return saved.bytes;
  if (hasKnownGifs && gifAssetIds.length === count && !base.categories.html) return inputs[0];

  const original = await readOriginal();
  if (original === undefined) {
    if (hasKnownGifs) return inputs[0];
    throw new Error(`Missing complete input for ${base.catalogVersion}. Restore its archive or supply a complete --source.`);
  }
  if (sha256(ordinaryRevealCatalogSource(original)) !== base.source.sha256) {
    throw new Error('Archived input does not match ' + base.catalogVersion + '.');
  }
  const previous = readArtworkSource(original);
  const merged = full ? sources[0] : mergeFamilies(previous, sources);
  if (full) {
    let restored = false;
    for (const path of Object.keys(previous)) {
      if (!optionalOriginal.test(path) || Object.hasOwn(merged, path)) continue;
      merged[path] = previous[path];
      restored = true;
    }
    if (!restored && !receipts.length) return inputs[0];
  }

  const gifs = new Set<number>();
  for (const receipt of receipts) {
    for (const block of gifReceipt.parse(JSON.parse(receipt)).blocks) {
      for (const { id, dimensions } of block.items) {
        const poster = `animated/${id}.png`;
        if (Object.hasOwn(previous, poster) || gifs.has(id) || Object.hasOwn(merged, `animated/${id}.gif`) ||
          Object.hasOwn(merged, `animated/${id}.mp4`) || !isDeepStrictEqual(merged[poster], [...dimensions, block.name])) {
          throw new Error('GIF receipt must match a new poster without another original: ' + poster);
        }
        gifs.add(id);
      }
    }
  }
  for (const id of [...gifs].sort((a, b) => a - b)) merged[`animated/${id}.gif`] = merged[`animated/${id}.png`];
  if (saved && matchesReplay(merged, saved.rows)) return saved.bytes;
  return isDeepStrictEqual(merged, previous) ? original : formatSource(merged);
}
