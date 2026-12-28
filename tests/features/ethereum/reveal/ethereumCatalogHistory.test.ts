import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { globSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { readCatalogArchive } from '../../../../scripts/ethereum-metadata/catalogArchive.ts';
import { computeRevealCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalog } from '../../../../shared/ethereum/revealCatalogHistory.ts';
import { getCurrentRevealCatalog, getRevealCatalog, getRevealCatalogDescriptor, getSupportedRevealCatalogVersions } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import current from '../../../../shared/ethereum/revealCatalog.json';
import checksums from '../../../../shared/ethereum/revealCatalogChecksums.json';
import currentEntry from '../../../../shared/ethereum/revealCatalogCurrent.json';
import history from '../../../../shared/ethereum/revealCatalogHistory.json';

const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

test('the compact current catalog reproduces the reviewed manifest and stays frozen', async () => {
  const manifest = JSON.parse(await readFile('scripts/ethereum-metadata/reveal-assets/111k_devnet/manifest.json', 'utf8'));
  const catalog = getCurrentRevealCatalog();
  assert.deepEqual(catalog, manifest);
  assert.deepEqual(computeRevealCatalogDescriptor(catalog), current);
  assert.equal(getRevealCatalog(current.catalogVersion, current.manifestSha256), catalog);
  assert.ok(Object.isFrozen(catalog) && Object.isFrozen(catalog.categories.paintings.aspectRatioIndexById));
  assert.ok(JSON.stringify(currentEntry).length < JSON.stringify(manifest).length);
});

test('version lookups skip decoding while the first current read verifies the payload', async () => {
  const altered = JSON.parse(currentEntry.payload);
  altered.source.sha256 = '0'.repeat(64);
  const { outputFiles } = await build({
    entryPoints: ['shared/ethereum/revealCatalogRegistry.ts'], bundle: true, write: false, platform: 'neutral', format: 'esm',
    plugins: [{ name: 'invalid-current-catalog', setup(plugin) {
      plugin.onLoad({ filter: /\/revealCatalogCurrent\.json$/ }, () => ({
        loader: 'json', contents: JSON.stringify({ ...currentEntry, payload: JSON.stringify(altered) }),
      }));
    } }],
  });
  const registry = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  assert.deepEqual(registry.getRevealCatalogDescriptor(current.catalogVersion), current);
  assert.equal(registry.getRevealCatalog(current.catalogVersion, '0'.repeat(64)), undefined);
  assert.ok(registry.getRevealCatalog(history[0].catalogVersion));
  assert.throws(() => registry.getCurrentRevealCatalog(), /descriptor checksum mismatch/);
  assert.throws(() => registry.getRevealCatalog(current.catalogVersion), /descriptor checksum mismatch/);
});

test('every historical catalog reproduces its independently pinned manifest checksum', () => {
  const versions = checksums.map(entry => entry.catalogVersion);
  assert.deepEqual(getSupportedRevealCatalogVersions(), [...versions, current.catalogVersion]);
  assert.deepEqual(history.map(({ payload: _, ...descriptor }) => descriptor), checksums);
  for (const descriptor of checksums) {
    const { catalogVersion, manifestSha256 } = descriptor;
    assert.deepEqual(getRevealCatalogDescriptor(catalogVersion), descriptor);
    const catalog = getRevealCatalog(catalogVersion, manifestSha256)!;
    assert.equal(hash('sha256', JSON.stringify(catalog)), manifestSha256, catalogVersion);
    assert.ok(Object.isFrozen(catalog) && Object.isFrozen(catalog.categories.paintings.aspectRatioIndexById));
    assert.ok(Object.isFrozen(getRevealCatalogDescriptor(catalogVersion)));
  }
});

test('compressed release archives reproduce the frozen source checksums and exact manifest bytes', async () => {
  const paths = globSync('releases/111k-catalog-v*/{source,manifest}.json.gz');
  assert.ok(paths.some(path => basename(path) === 'manifest.json.gz'));
  assert.ok(paths.some(path => basename(path) === 'source.json.gz'));
  for (const path of paths) {
    const bytes = await readCatalogArchive(path);
    const catalog = getRevealCatalog(basename(dirname(path)).replace('111k-catalog-', '111k-'));
    assert.ok(catalog, path);
    if (basename(path) === 'source.json.gz') assert.equal(hash('sha256', bytes), catalog.source.sha256, path);
    else assert.ok(bytes.equals(Buffer.from(pretty(catalog))), path);
  }
});

test('export-history reproduces the original v5–v18 archive and exports individual manifests', () => {
  const catalogs = checksums.map(({ catalogVersion }) => getRevealCatalog(catalogVersion)!);
  assert.equal(hash('sha256', pretty(catalogs.slice(0, 14))), '79215e96d3784d97700eca6a03bb7acf2b8adb47b2b99d639a40e8c0ec690cd8');
  for (const [args, expected] of [[[], pretty(catalogs)], [['--catalog-version', '111k-v5'], pretty(catalogs[0])]] as const) {
    const bytes = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/ethereum-metadata/assetCli.ts', 'export-history', ...args],
      { maxBuffer: Buffer.byteLength(expected) });
    assert.equal(hash('sha256', bytes), hash('sha256', expected));
  }
});

test('only the two most recently read ancestors stay cached, independent of the active catalog', () => {
  const head = getRevealCatalog(current.catalogVersion, current.manifestSha256);
  const first = getRevealCatalog('111k-v5');
  const second = getRevealCatalog('111k-v6');
  assert.ok(head && first && second);
  assert.equal(getRevealCatalog('111k-v7', '0'.repeat(64)), undefined);
  assert.equal(getRevealCatalog('111k-v6', '0'.repeat(64)), undefined);
  assert.equal(getRevealCatalog(current.catalogVersion, '0'.repeat(64)), undefined);
  assert.equal(getRevealCatalog('unknown'), undefined);
  assert.ok(getRevealCatalogDescriptor('111k-v7'));
  assert.ok(getRevealCatalog('111k-v5') === first);
  assert.ok(getRevealCatalog('111k-v7'));
  assert.ok(getRevealCatalog('111k-v5') === first);
  const reloaded = getRevealCatalog('111k-v6')!;
  assert.ok(reloaded !== second);
  assert.deepEqual(reloaded, second);
  assert.ok(getRevealCatalog(current.catalogVersion) === head);
});

test('invalid ranges, truncated runs and altered payloads cannot produce a catalog', () => {
  const { payload, ...descriptor } = history[0];
  const changed = JSON.parse(payload);
  changed.source.sha256 = '0'.repeat(64);
  assert.throws(() => decodeRevealCatalog(JSON.stringify(changed), descriptor), /descriptor checksum mismatch/);
  for (const count of [-1, 0, 1.5, 111_112]) {
    const encoded = JSON.stringify({ assetIds: { first: 1, count } });
    assert.throws(() => decodeRevealCatalog(encoded, descriptor), /Invalid catalog asset range/);
  }
  for (const runs of [[1], [0, 0], [1, -1], [2, 1.5], [0, 1, 1, 111_111]]) {
    const encoded = JSON.stringify({ aspectRatioIndexById: { runs } });
    assert.throws(() => decodeRevealCatalog(encoded, descriptor), /Invalid catalog aspect ratio run/);
  }
});
