import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readCatalogOriginal } from '../../../scripts/ethereum-metadata/catalogArchive.ts';
import { runCheckoutGit } from '../../../scripts/shared/checkoutGit.ts';
import { catalogArchiveFixtures, releaseInput, releaseInputs } from '../../../scripts/shared/workerReleaseInputs.ts';
import { checkReleaseImports, snapshotReleaseSource } from '../../../scripts/shared/workerReleaseSource.mjs';

function write(root: string, path: string, value = path) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

function fixture(root: string) {
  runCheckoutGit(root, ['init', '--quiet']);
  write(root, '.gitignore', '.cache/\n/releases/111k-*/batch.json\n/public/\n');
}

test('an import check observes both recovery journals without rewriting them', () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), 'paired-imports-'));
  checkReleaseImports(checkout.path);
  for (const operation of ['111k-assets', '111k-collection-blocks']) {
    const journal = `.cache/${operation}/recovery.json`;
    write(checkout.path, journal, '{}');
    assert.throws(() => checkReleaseImports(checkout.path), /Resume the interrupted/);
    assert.equal(readFileSync(join(checkout.path, journal), 'utf8'), '{}');
    rmSync(join(checkout.path, journal));
  }
});

test('paired snapshots isolate release history while retaining catalog fixtures and index inputs', () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), 'paired-inputs-'));
  const root = checkout.path;
  fixture(root);
  const required = [
    ...releaseInputs,
    'releases/111k-catalog-v123/README.md', 'releases/111k-catalog-v123/verification.json', 'releases/README.md',
    'public/releases/111k-catalog-v123/source.json',
  ];
  const evidence = ['releases/111k-catalog-v10/preflight/evidence.json', 'releases/111k-catalog-v123/source.json',
    'releases/111k-catalog-v6/source.json', 'releases/111k-catalog-v7/batch.json', 'releases/111k-catalog-v7/source.json',
    'releases/111k-catalog-v7/predecessor-source.json', 'releases/111k-catalog-v9/original-input.json',
    ...Object.keys(catalogArchiveFixtures).flatMap(archive =>
      ['original-input.json', 'supplied-input.json'].map(name => `releases/${archive}/${name}`)),
    'releases/111k-catalog-v18/supplied-input.json',
    'releases/111k-catalog-v123/source.json.gz', 'releases/111k-catalog-v123/manifest.json.gz', 'releases/unrelated/deployment.json'];
  for (const path of [...required, ...evidence]) write(root, path);
  runCheckoutGit(root, ['add', '-f', 'releases/111k-catalog-v7/batch.json', evidence[0]]);
  using snapshot = snapshotReleaseSource(root);
  for (const path of required) assert.equal(readFileSync(join(snapshot.path, path), 'utf8'), path);
  assert.ok(existsSync(join(snapshot.path, releaseInput('111k-mainnet-v1', 'deployment-closed.json'))), '111K mainnet verifier input');
  for (const name of ['source.json.gz', 'manifest.json.gz']) {
    assert.ok(existsSync(join(snapshot.path, 'releases/111k-catalog-v18', name)), name);
  }
  for (const path of evidence) {
    assert.equal(existsSync(join(snapshot.path, path)), false);
    assert.equal(readFileSync(join(root, path), 'utf8'), path);
  }
  write(root, evidence[0], 'updated');
  rmSync(join(root, evidence[1]));
  write(root, 'releases/111k-catalog-v124/source.json');
  snapshot.verify();
  write(snapshot.path, 'releases/111k-catalog-v124/batch.json');
  assert.throws(() => snapshot.verify(), /Source changed .*111k-catalog-v124\/batch\.json/);
});

test('catalog originals in the paired snapshot retain the records needed to verify their checksums', async () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), 'paired-catalogs-'));
  fixture(checkout.path);
  const catalogs = new Set([...releaseInputs].filter(path => path.endsWith('/original-input.json')).map(dirname));
  for (const path of releaseInputs) {
    if (catalogs.has(dirname(path))) cpSync(path, join(checkout.path, path));
  }
  using snapshot = snapshotReleaseSource(checkout.path);
  for (const directory of catalogs) assert.ok(await readCatalogOriginal(join(snapshot.path, directory)), directory);
});

test('paired verification still catches new, modified and removed declared release inputs', () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), 'paired-changes-'));
  const root = checkout.path;
  fixture(root);
  const path = 'releases/111k-catalog-v10/definition.json';
  using before = snapshotReleaseSource(root);
  write(root, path);
  assert.throws(() => before.verify(), /Source changed .*definition\.json/);
  using changed = snapshotReleaseSource(root);
  write(root, path, 'changed');
  assert.throws(() => changed.verify(), /Source changed .*definition\.json/);
  using removed = snapshotReleaseSource(root);
  rmSync(join(root, path));
  assert.throws(() => removed.verify(), /Source changed .*definition\.json/);
});
