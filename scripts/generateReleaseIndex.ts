import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { syncParentDirectory, writeDurableFile, type DurableFileIo } from './shared/durableFile.ts';

const prefix = '| 111K mainnet artwork catalog | ';
const firstVerifiedVersion = 11;
const firstGeneratedCaption = 16;

function countLabel(count: number, noun: string, description: string) {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid release caption count.');
  return count ? `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'} ${description}` : '';
}

function completedCatalogs(releases: string) {
  const catalogs = new Map<number, string>();
  for (const entry of readdirSync(releases, { withFileTypes: true })) {
    const version = Number(/^111k-catalog-v([1-9]\d*)$/.exec(entry.name)?.[1]);
    if (!entry.isDirectory() || !Number.isSafeInteger(version) || version < firstVerifiedVersion) continue;
    const verification = join(releases, entry.name, 'verification.json');
    if (!existsSync(verification)) continue;
    const { chainId, verifiedUtc, registry, publication } = JSON.parse(readFileSync(verification, 'utf8'));
    if (chainId !== 1 || !verifiedUtc || registry?.state !== 'active' || registry.operationPointerCleared !== true) continue;

    const target = `${entry.name}/README.md`;
    if (registry.catalogVersion !== `111k-v${version}` || !existsSync(join(releases, target))) {
      throw new Error(`Missing or mismatched release page for ${entry.name}.`);
    }
    const counts = [
      countLabel(publication?.publiclyReadyAtVerification, 'egg', 'ready for holder claims'),
      countLabel(publication?.hatchedAtVerification, 'egg', 'hatched'),
      countLabel(publication?.futureAllocations, 'artwork', 'for future reveals'),
    ].filter(Boolean);
    const caption = counts.length ? `v${version} with ${new Intl.ListFormat('en-US').format(counts)}` : `v${version}`;
    catalogs.set(version, `[${caption}](${target})`);
  }
  return catalogs;
}

function updatedIndex(source: string, catalogs: Map<number, string>) {
  const rows = source.split(/(\r?\n)/);
  const matches = rows.filter(row => row.startsWith(prefix));
  if (matches.length !== 1 || !matches[0].endsWith(' |')) throw new Error('Expected one 111K mainnet catalog row.');
  const seen = new Set<number>();
  const parts = matches[0].slice(prefix.length, -2).split(/, (?=\[)/).filter(Boolean).map(link => {
    const version = Number(/^\[v(\d+)\b[^\]]*\]\((?:\.\/)?111k-catalog-v\1\/README\.md\)$/.exec(link)?.[1]);
    if (!version) {
      if (/\((?:\.\/)?111k-catalog-v/.test(link)) throw new Error('Malformed 111K catalog link.');
      return link;
    }
    if (seen.has(version)) throw new Error(`Duplicate mainnet catalog v${version}.`);
    if (version >= firstVerifiedVersion && !catalogs.has(version)) throw new Error(`Unverified mainnet catalog v${version}.`);
    seen.add(version);
    if (version < firstGeneratedCaption) catalogs.set(version, link);
    return version;
  });

  const slots = [...seen].sort((a, b) => b - a);
  const sorted = [...catalogs].sort(([a], [b]) => b - a);
  const links: string[] = [];
  let slot = 0;
  let next = 0;
  for (const part of parts) {
    if (typeof part === 'string') {
      links.push(part);
      continue;
    }
    const version = slots[slot++];
    while (next < sorted.length && sorted[next][0] >= version) links.push(sorted[next++][1]);
  }
  for (; next < sorted.length; next++) links.push(sorted[next][1]);
  rows[rows.indexOf(matches[0])] = prefix + links.join(', ') + ' |';
  return rows.join('');
}

export function updateReleaseIndex(root: string, mode: '--check' | '--write', io: Partial<DurableFileIo> = {}) {
  const releases = join(root, 'releases');
  const index = join(releases, 'README.md');
  const current = readFileSync(index, 'utf8');
  const updated = updatedIndex(current, completedCatalogs(releases));
  if (current === updated) {
    if (mode === '--write') syncParentDirectory(index, io);
    return;
  }
  if (mode === '--check') throw new Error('Release index is stale. Run npm run generate:release-index.');
  writeDurableFile({ filePath: index, source: updated, mode: 'replace', permissions: statSync(index).mode & 0o777,
    verificationMessage: 'Could not verify the release index.' }, io);
}

if (import.meta.main) {
  const [mode, ...extra] = process.argv.slice(2);
  if ((mode !== '--check' && mode !== '--write') || extra.length) throw new Error('Usage: generateReleaseIndex.ts --check|--write');
  updateReleaseIndex(resolve(import.meta.dirname, '..'), mode);
}
