import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parseAssetCliArgs } from '../../../../scripts/ethereum-metadata/assetCli.ts';
import { archiveCatalogs, catalogArchivePath, readCatalogArchive } from '../../../../scripts/ethereum-metadata/catalogArchive.ts';
import { withMetadataLock } from '../../../../scripts/ethereum-metadata/lock.ts';
import { mockMethod } from '../../../helpers/mockMethod.ts';

const version = '111k-v10';
const release = '111k-catalog-v10';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, release);
  await mkdir(directory);
  const file = (name: string) => join(directory, name);
  const source = await readCatalogArchive(join('releases', release, 'source.json.gz'));
  const manifest = await readCatalogArchive(join('releases', release, 'manifest.json.gz'));
  await writeFile(file('source.json'), source);
  await writeFile(file('manifest.json'), manifest);
  for (const name of ['original-input.json', 'supplied-input.json', 'verification.json']) await writeFile(file(name), name);
  const pack = () => archiveCatalogs(root, { catalogVersion: version });
  const check = () => archiveCatalogs(root, { check: true });
  return { root, directory, file, source, manifest, pack, check };
}

test('only a named catalog release can be compressed', () => {
  assert.deepEqual(parseAssetCliArgs(['archive', '--check']), { command: 'archive', check: true });
  assert.deepEqual(parseAssetCliArgs(['archive', '--catalog-version', version]), { command: 'archive', catalogVersion: version });
  for (const args of [[], ['--source', 'source.json', '--check'], ['--available-eggs', '1', '--catalog-version', version],
    ['--catalog-version', '../release']]) assert.throws(() => parseAssetCliArgs(['archive', ...args]));
});

test('archiving verifies the pair before replacement and leaves original exports and evidence alone', async t => {
  const { root, directory, file, source, manifest, pack, check } = await fixture(t);
  await assert.rejects(check, /Uncompressed/);
  assert.deepEqual(await readdir(root), [release]);
  await writeFile(file('manifest.json'), manifest.subarray(0, -1));
  await assert.rejects(pack, /checksum mismatch/);
  assert.ok((await readFile(file('source.json'))).equals(source));
  assert.ok(!(await readdir(directory)).some(name => name.endsWith('.gz')));
  await writeFile(file('manifest.json'), manifest);
  await pack();
  const packed = file('source.json.gz');
  const before = await stat(packed, { bigint: true });
  assert.deepEqual(await check(), { checked: 1 });
  await pack();
  assert.equal((await stat(packed, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.ok((await readCatalogArchive(packed)).equals(source));
  assert.ok((await readCatalogArchive(file('manifest.json.gz'))).equals(manifest));
  for (const name of ['original-input.json', 'supplied-input.json', 'verification.json']) {
    assert.equal(await readFile(file(name), 'utf8'), name);
  }
});

for (const [change, error] of [
  ['missing archive', /Missing catalog archive/],
  ['replaced archive', /checksum mismatch/],
  ['corrupt archive', { code: 'Z_DATA_ERROR' }],
  ['changed manifest', /Catalog file changed/],
] as const) {
  test(`archiving preserves both plain files after a ${change} during manifest publication`, async t => {
    const { root, file, source, manifest, pack, check } = await fixture(t);
    const archive = file('source.json.gz');
    const modified = Buffer.from('changed');
    const originalLink = fs.link;
    const publish = mockMethod(t, fs, 'link', async (temporary, destination) => {
      await originalLink(temporary, destination);
      if (destination !== file('manifest.json.gz')) return;
      if (change === 'missing archive') await rm(archive);
      if (change === 'replaced archive') await writeFile(archive, gzipSync(modified));
      if (change === 'corrupt archive') await writeFile(archive, modified);
      if (change === 'changed manifest') await writeFile(file('manifest.json'), modified);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(pack, error);
    } finally {
      publish.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok((await readFile(file('source.json'))).equals(source));
    assert.ok((await readFile(file('manifest.json'))).equals(change === 'changed manifest' ? modified : manifest));
    assert.deepEqual(await readdir(join(root, '.cache')), []);
    if (change === 'changed manifest') await writeFile(file('manifest.json'), manifest);
    else await rm(archive, { force: true });
    await pack();
    await check();
  });
}

test('archiving catches a source archive removed during the final verification pass', async t => {
  const { file, source, manifest, pack } = await fixture(t);
  const originalRead = fs.readFile;
  const reader = mockMethod(t, fs, 'readFile', async (path, options) => {
    const bytes = await originalRead(path, options);
    if (path === file('source.json.gz') && existsSync(file('manifest.json.gz'))) await rm(path);
    return bytes;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(pack, /Catalog file changed: .*source\.json\.gz/);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await readFile(file('source.json'))).equals(source));
  assert.ok((await readFile(file('manifest.json'))).equals(manifest));
});

test('retry removes only recognized archive leftovers after validating the release', async t => {
  const { file, manifest, pack, check } = await fixture(t);
  const partial = file(`source.json.gz.${randomUUID()}.tmp`);
  const unrelated = ['source.json.gz.notes.tmp', `original-input.json.gz.${randomUUID()}.tmp`, `manifest.json.gz.${randomUUID()}.tmp.bak`];
  for (const name of unrelated) await writeFile(file(name), name);
  await writeFile(partial, 'partial');
  await writeFile(file('manifest.json'), 'invalid');
  await assert.rejects(pack, /checksum mismatch/);
  assert.equal(await readFile(partial, 'utf8'), 'partial');
  await writeFile(file('manifest.json'), manifest);
  await pack();
  await assert.rejects(stat(partial), { code: 'ENOENT' });

  const published = file(`manifest.json.gz.${randomUUID()}.tmp`);
  await link(file('manifest.json.gz'), published);
  await assert.rejects(check, /Unfinished catalog archive/);
  assert.ok((await readCatalogArchive(file('manifest.json.gz'))).equals(manifest));
  assert.equal((await stat(published)).nlink, 2);
  await pack();
  await assert.rejects(stat(published), { code: 'ENOENT' });
  await check();
  for (const name of unrelated) assert.equal(await readFile(file(name), 'utf8'), name);
});

test('only the archive lock owner can clean staging files', async t => {
  const { root, pack, check } = await fixture(t);
  const staging = join(root, '.cache', version + '.archive');
  const partial = staging + '.source.json.gz.tmp';
  await withMetadataLock(staging + '.lock', async () => {
    await writeFile(partial, 'in use');
    await assert.rejects(pack, /Another metadata operation owns/);
    await assert.rejects(check, /Unfinished catalog archive/);
    assert.equal(await readFile(partial, 'utf8'), 'in use');
  });
  await pack();
  await check();
  assert.deepEqual(await readdir(join(root, '.cache')), []);
});

test('archive recovery refuses non-regular temporary files', async t => {
  const { file, pack, check } = await fixture(t);
  const temporary = file(`source.json.gz.${randomUUID()}.tmp`);
  await symlink(file('original-input.json'), temporary);
  await assert.rejects(check, /Expected a regular catalog file/);
  await assert.rejects(pack, /Expected a regular catalog file/);
  assert.equal(await readFile(temporary, 'utf8'), 'original-input.json');
});

test('an interrupted archive resumes only when the existing gzip matches the pinned bytes', async t => {
  const { root, directory, file, source, pack, check } = await fixture(t);
  await assert.rejects(archiveCatalogs(root, { catalogVersion: '111k-v8' }), /No generated archive/);
  const packed = file('source.json.gz');
  assert.equal(catalogArchivePath(directory, 'source.json'), file('source.json'));
  await writeFile(packed, gzipSync('wrong'));
  assert.throws(() => catalogArchivePath(directory, 'source.json'), /Conflicting catalog files/);
  await assert.rejects(pack, /checksum mismatch/);
  assert.ok((await readFile(file('source.json'))).equals(source));
  await writeFile(packed, gzipSync(source));
  await pack();
  assert.equal(catalogArchivePath(directory, 'source.json'), packed);
  await check();
  await writeFile(packed, gzipSync('wrong'));
  await assert.rejects(check, /checksum mismatch/);
  await writeFile(packed, Buffer.from([31, 139]));
  await assert.rejects(check, { code: 'Z_BUF_ERROR' });
  await rm(packed);
  await assert.rejects(check, /Missing catalog archive/);
});
