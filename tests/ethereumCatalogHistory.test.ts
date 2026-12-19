import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { computeRevealCatalogDescriptor } from '../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalog } from '../shared/ethereum/revealCatalogHistory.ts';
import { getRevealCatalog, getRevealCatalogDescriptor, getSupportedRevealCatalogVersions } from '../shared/ethereum/revealCatalogRegistry.ts';
import current from '../shared/ethereum/revealCatalog.json';
import history from '../shared/ethereum/revealCatalogHistory.json';

test('every historical catalog reproduces its exact manifest and descriptor', async () => {
  const ancestors = JSON.parse(await readFile('shared/ethereum/revealCatalogAncestors.json', 'utf8'));
  const versions = ancestors.map((catalog: { catalogVersion: string }) => catalog.catalogVersion);
  assert.deepEqual(getSupportedRevealCatalogVersions(), [...versions, current.catalogVersion]);
  assert.ok(JSON.stringify(history).length < JSON.stringify(ancestors).length);
  for (const ancestor of ancestors) {
    const descriptor = computeRevealCatalogDescriptor(ancestor);
    const { catalogVersion, manifestSha256 } = descriptor;
    assert.deepEqual(getRevealCatalogDescriptor(catalogVersion), descriptor);
    const catalog = getRevealCatalog(catalogVersion, manifestSha256)!;
    assert.ok(JSON.stringify(catalog) === JSON.stringify(ancestor), catalogVersion);
    assert.ok(Object.isFrozen(catalog) && Object.isFrozen(catalog.categories.paintings.aspectRatioIndexById));
    assert.ok(Object.isFrozen(getRevealCatalogDescriptor(catalogVersion)));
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

test('the runtime registry bundles compact history and excludes full ancestor manifests', async () => {
  const { metafile } = await build({ entryPoints: ['shared/ethereum/revealCatalogRegistry.ts'],
    bundle: true, write: false, metafile: true, platform: 'neutral', format: 'esm' });
  assert.ok('shared/ethereum/revealCatalogHistory.json' in metafile.inputs);
  assert.ok(!('shared/ethereum/revealCatalogAncestors.json' in metafile.inputs));
});
