import { hash } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { link, open, readFile, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { validateRevealAssetCatalog, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { syncDirectory } from '../shared/durableFile.ts';
import { withMetadataLock } from './lock.ts';

const archiveTemporary = /^(source\.json|manifest\.json)\.gz\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;

export async function readCatalogArchive(path: string | URL): Promise<Buffer> {
  const bytes = await readFile(path);
  return String(path).endsWith('.gz') ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes;
}

function fileStat(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Expected a regular catalog file: ${path}`);
  return stat;
}

export function catalogArchivePath(directory: string, name: 'source.json' | 'manifest.json') {
  const plain = join(directory, name);
  if (!fileStat(plain + '.gz')) return plain;
  if (fileStat(plain)) throw new Error(`Conflicting catalog files: ${plain} and ${plain}.gz`);
  return plain + '.gz';
}

async function verify(path: string, digest: string) {
  const bytes = await readCatalogArchive(path);
  if (hash('sha256', bytes) !== digest) throw new Error(`Catalog archive checksum mismatch: ${path}`);
  return bytes;
}

async function pack(path: string, bytes: Buffer, temporary: string) {
  const archive = path + '.gz';
  if (!fileStat(archive)) {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(gzipSync(bytes, { level: 9 }));
      await handle.sync();
      await link(temporary, archive);
    } finally {
      await handle.close();
      await unlink(temporary);
    }
  }
  if (!(await readCatalogArchive(archive)).equals(bytes)) throw new Error(`Archive round trip failed: ${archive}`);
}

export async function archiveReviewedCatalog(releases: string, catalog: RevealAssetCatalog, check: boolean) {
  validateRevealAssetCatalog(catalog);
  const version = catalog.catalogVersion;
  if (Number(version.slice(6)) < 9) throw new Error(`No generated archive for ${version}.`);
  const directory = join(releases, version.replace('111k-', '111k-catalog-'));
  if (!lstatSync(directory).isDirectory() || !fileStat(join(directory, 'original-input.json'))) {
    throw new Error(`Missing original input for ${version}.`);
  }
  const cache = join(releases, '.cache');
  const existing = lstatSync(cache, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error(`Expected a catalog cache directory: ${cache}`);
  const expected = new Map([['source.json', catalog.source.sha256]]);
  if (version !== '111k-v9') expected.set('manifest.json', hash('sha256', JSON.stringify(catalog, null, 2) + '\n'));
  const staging = join(cache, version + '.archive');
  const run = () => archiveFiles(directory, staging, expected, check);
  return check ? run() : withMetadataLock(staging + '.lock', run);
}

async function archiveFiles(directory: string, staging: string, expected: Map<string, string>, check: boolean) {
  const temporary = (name: string) => `${staging}.${name}.gz.tmp`;
  const candidates = [...expected.keys()].map(temporary);
  for (const entry of await readdir(directory)) {
    const name = archiveTemporary.exec(entry)?.[1];
    if (name && expected.has(name)) candidates.push(join(directory, entry));
  }
  const leftovers = candidates.filter(fileStat);
  if (check && leftovers.length) throw new Error(`Unfinished catalog archive: ${leftovers[0]}`);
  const pending = [];
  for (const [name, digest] of expected) {
    const path = join(directory, name);
    const plain = fileStat(path);
    const packed = fileStat(path + '.gz');
    if (check && plain) throw new Error(`Uncompressed release artifact: ${path}`);
    if (plain) pending.push({ path, bytes: await verify(path, digest), temporary: temporary(name) });
    if (packed) await verify(path + '.gz', digest);
    else if (!plain) throw new Error(`Missing catalog archive: ${path}.gz`);
  }
  if (check || (!pending.length && !leftovers.length)) return;
  for (const path of leftovers) await unlink(path);
  for (const { path, bytes, temporary } of pending) await pack(path, bytes, temporary);
  syncDirectory(directory);
  syncDirectory(dirname(staging));
  if (!pending.length) return;
  const verified = [];
  for (const { path, bytes } of pending) {
    const stat = fileStat(path);
    if (!stat || !(await readFile(path)).equals(bytes)) throw new Error(`Catalog file changed: ${path}`);
    verified.push({ path, stat });
  }
  for (const [name, digest] of expected) {
    const path = join(directory, name + '.gz');
    const stat = fileStat(path);
    if (!stat) throw new Error(`Missing catalog archive: ${path}`);
    await verify(path, digest);
    verified.push({ path, stat });
  }
  for (const { path, stat } of verified) {
    const current = fileStat(path);
    if (!current || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) {
      throw new Error(`Catalog file changed: ${path}`);
    }
  }
  for (const { path } of pending) unlinkSync(path);
  syncDirectory(directory);
}

export async function archiveCatalogs(releases: string, options: { catalogVersion?: string; check?: boolean }) {
  if (!options.check && !options.catalogVersion) throw new Error('Specify --catalog-version to compress one release.');
  const versions = options.catalogVersion ? [options.catalogVersion] : (await readdir(releases))
    .flatMap(name => {
      const revision = /^111k-catalog-v([1-9]\d*)$/.exec(name)?.[1];
      return revision && Number(revision) >= 9 ? ['111k-v' + revision] : [];
    });
  if (!versions.length) throw new Error('No generated catalog archives found.');
  const { getRevealCatalog } = await import('../../shared/ethereum/revealCatalogRegistry.ts');
  for (const version of versions) {
    const catalog = getRevealCatalog(version);
    if (!catalog) throw new Error(`No generated archive for ${version}.`);
    await archiveReviewedCatalog(releases, catalog, !!options.check);
  }
  return { checked: versions.length };
}
