import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runCheckoutGit } from '../../../scripts/shared/checkoutGit.ts';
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
    'releases/111k-catalog-v6/predecessor-source.json', 'releases/111k-catalog-v6/source.json',
    'releases/111k-catalog-v17/original-input.json', 'releases/111k-catalog-v17/source.json.gz',
    'releases/111k-catalog-v18/original-input.json', 'releases/111k-catalog-v18/preflight.json',
    'releases/111k-catalog-v7/batch.json', 'releases/111k-catalog-v9/original-input.json', 'releases/111k-catalog-v9/source.json.gz',
    'releases/111k-catalog-v10/source.json.gz', 'releases/111k-catalog-v10/manifest.json.gz',
    'releases/111k-catalog-v10/definition.json', 'releases/111k-catalog-v10/predecessor-owner-supplement.json',
    'releases/111k-catalog-v123/README.md', 'releases/111k-catalog-v123/verification.json', 'releases/README.md',
    'releases/mi-note-cards/inventory.json', 'releases/dmx-sale-mainnet-v2/deployment.json',
    'public/releases/111k-catalog-v123/source.json',
  ];
  const evidence = ['releases/111k-catalog-v10/preflight/evidence.json', 'releases/111k-catalog-v123/source.json',
    'releases/111k-catalog-v123/source.json.gz', 'releases/111k-catalog-v123/manifest.json.gz', 'releases/unrelated/deployment.json'];
  for (const path of [...required, ...evidence]) write(root, path);
  runCheckoutGit(root, ['add', '-f', 'releases/111k-catalog-v7/batch.json', evidence[0]]);
  using snapshot = snapshotReleaseSource(root);
  for (const path of required) assert.equal(readFileSync(join(snapshot.path, path), 'utf8'), path);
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
