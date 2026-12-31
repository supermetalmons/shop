import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRevealCollectionBlocks, importRevealCollectionBlocks } from '../../../../scripts/ethereum-metadata/collectionBlocks.ts';
import { buildRevealAssetCatalog, exportRevealCatalogHistory, importRevealAssets } from '../../../../scripts/ethereum-metadata/assetImport.ts';
import { encodeRevealCatalog } from '../../../../scripts/ethereum-metadata/revealCatalogHistory.ts';
import { parseAssetCliArgs } from '../../../../scripts/ethereum-metadata/assetCli.ts';
import currentDescriptor from '../../../../shared/ethereum/revealCatalog.json';
import { computeRevealCatalogDescriptor, REVEAL_ARTWORK_CATEGORIES, REVEAL_ASSET_FAMILIES } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { lookupRevealCollectionBlock, selectRevealCollectionBlocks, validateRevealCollectionBlocks,
  type RevealCollectionBlockLookup } from '../../../../shared/ethereum/revealCollectionBlocks.ts';

const ASSETS = 'scripts/ethereum-metadata/reveal-assets/111k_devnet';
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sample = (): Record<string, [number, number, string]> => ({
  '3d/1.png': [2048, 2048, 'Knives'], '3d/2.png': [2048, 2048, 'Guns'],
  'animated/1.png': [932, 1006, 'gifworks'],
  'paintings/1.png': [1864, 2012, ' First block '], 'paintings/2.png': [1864, 2012, ' First block '],
  'paintings/3.png': [1864, 2012, 'second'], 'paintings/4.png': [1864, 2012, ' First block '],
  'paintings/alt/1.webp': [932, 1006, ' First block '],
  'videos/1.mp4': [854, 480, 'film clips'], 'videos/1.webp': [854, 480, 'film clips'],
});
const dimensions = (source = sample()) => Object.fromEntries(Object.entries(source).map(([path, value]) => [path, value.slice(0, 2)]));
const catalog = (source: object, catalogVersion = '111k-v5') => buildRevealAssetCatalog(JSON.stringify(source), { catalogVersion, availableEggs: 111111 });
const build = (source = sample()) => buildRevealCollectionBlocks({ source: JSON.stringify(source),
  frozenSource: JSON.stringify(dimensions()), catalog: catalog(dimensions()) });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), '111k-collection-blocks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rootDirectory = join(directory, 'repo');
  const sourcePath = join(directory, '111k.json');
  await writeFile(sourcePath, JSON.stringify(dimensions()));
  await importRevealAssets({ rootDirectory, sourcePath, catalogVersion: '111k-v5', availableEggs: 111111 });
  await writeFile(sourcePath, JSON.stringify(sample()));
  return { rootDirectory, sourcePath };
}

async function snapshot(directory: string): Promise<Record<string, { sha256: string; mtime: string }>> {
  const result: Record<string, { sha256: string; mtime: string }> = {};
  async function walk(path: string, prefix = '') {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(path, entry.name), `${prefix}${entry.name}/`);
      else {
        const file = join(path, entry.name);
        result[`${prefix}${entry.name}`] = { sha256: digest(await readFile(file)), mtime: String((await stat(file, { bigint: true })).mtimeNs) };
      }
    }
  }
  await walk(directory);
  return result;
}

test('collection block generation preserves labels and deterministically compresses adjacent ranges', () => {
  const first = build();
  assert.deepEqual(build(), first);
  assert.deepEqual(first.ranges.painting, [[2, ' First block '], [3, 'second'], [4, ' First block ']]);
  assert.deepEqual(first.ranges['3d'], [[1, 'Knives'], [2, 'Guns']]);
  assert.deepEqual(first.ranges.video, [[1, 'film clips']]);
  assert.deepEqual(first.ranges.animated, [[1, 'gifworks']]);
  assert.equal(first.source.sha256, digest(JSON.stringify(sample())));
  const lookup = selectRevealCollectionBlocks(first, first.catalogs[0]);
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    let previousEnd = 0;
    for (const [end, label] of first.ranges[category] ?? []) {
      assert.equal(lookupRevealCollectionBlock(lookup, category, previousEnd + 1), label);
      assert.equal(lookupRevealCollectionBlock(lookup, category, end), label);
      previousEnd = end;
    }
    assert.equal(lookupRevealCollectionBlock(lookup, category, previousEnd + 1), null);
  }
});

function assertSourceLabels(source: ReturnType<typeof sample>, lookup: RevealCollectionBlockLookup) {
  const rows = Object.entries(source);
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    const family = REVEAL_ASSET_FAMILIES[category];
    const extension = category === 'video' ? 'mp4' : 'png';
    const primaryPath = new RegExp(`^${family}/([1-9]\\d*)\\.${extension}$`);
    let count = 0;
    for (const [path, entry] of rows) {
      const match = primaryPath.exec(path);
      if (!match) continue;
      assert.equal(lookupRevealCollectionBlock(lookup, category, Number(match[1])), entry[2]);
      count++;
    }
    assert.equal(lookup.counts[category] ?? 0, count, category);
  }
}

test('the saved manifest reproduces all collection blocks and every real range boundary', async () => {
  const source = JSON.parse(await readFile(new URL(`../../../../${ASSETS}/collection-blocks.source.json`, import.meta.url), 'utf8'));
  const value: unknown = JSON.parse(await readFile(new URL(`../../../../${ASSETS}/collection-blocks.json`, import.meta.url), 'utf8'));
  validateRevealCollectionBlocks(value);
  const lookup = selectRevealCollectionBlocks(value, currentDescriptor);
  assert.ok(lookup);
  assertSourceLabels(source, lookup);
});

test('the first HTML catalog counts each poster once across block boundaries and preserves older lookups', () => {
  const previous = build();
  const rows = sample();
  rows['html/1.png'] = [800, 600, 'First'];
  rows['html/2.png'] = [800, 600, 'First'];
  rows['html/2.html'] = rows['html/2.png'];
  rows['html/3.png'] = [600, 800, 'Second'];
  const source = JSON.stringify(rows);
  const next = catalog(rows, '111k-v6');
  const blocks = buildRevealCollectionBlocks({ source, frozenSource: source, catalog: next, previous });
  const lookup = selectRevealCollectionBlocks(blocks, computeRevealCatalogDescriptor(next));
  assert.ok(lookup);
  assertSourceLabels(rows, lookup);
  assert.deepEqual(blocks.ranges.html, [[2, 'First'], [3, 'Second']]);
  assert.equal(lookupRevealCollectionBlock(lookup, 'html', 4), null);
  const prior = selectRevealCollectionBlocks(blocks, previous.catalogs[0]);
  assert.ok(prior);
  assert.equal(lookupRevealCollectionBlock(prior, 'html', 1), null);
});

test('separate HTML labels update the reference page without changing the frozen source or custom template fields', async t => {
  const directory = await mkdtemp(join(tmpdir(), '111k-html-labels-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rootDirectory = join(directory, 'repo');
  const sourcePath = join(directory, 'dimensions.json');
  const labels = join(directory, 'labels.json');
  const artworkTemplatePath = join(directory, 'template.json');
  const rows = sample();
  rows['html/1.png'] = [2000, 2800, 'Drifella V: Alien Triptych Frame Card'];
  rows['html/2.png'] = [800, 600, 'Interactive'];
  await writeFile(sourcePath, JSON.stringify(dimensions(rows)));
  await writeFile(labels, JSON.stringify(rows));
  await writeFile(artworkTemplatePath, JSON.stringify({ name: '{{tokenId}}', description: 'Custom description', image: 'placeholder',
    attributes: [{ trait_type: 'series', value: 'custom' }] }));
  const assets = { rootDirectory, sourcePath, artworkTemplatePath, catalogVersion: '111k-v5', availableEggs: 111111 };
  const blocks = { rootDirectory, sourcePath: labels };
  const template = join(rootDirectory, ASSETS, 'html.template.json');
  await importRevealAssets(assets);
  const initial = await snapshot(rootDirectory);
  const original = JSON.parse(await readFile(template, 'utf8'));
  assert.equal(original.animation_url, 'https://cdn.lil.org/nft/111k/html/{{assetId}}.html');
  await assert.rejects(importRevealCollectionBlocks({ ...blocks, check: true }), /html\.template\.json/);
  assert.deepEqual(await snapshot(rootDirectory), initial);
  interruptBlockImport(blocks, template);
  const interrupted = await snapshot(rootDirectory);
  await assert.rejects(importRevealAssets({ ...assets, check: true }), /interrupted collection block/);
  await assert.rejects(importRevealCollectionBlocks({ ...blocks, check: true }), /Interrupted/);
  assert.deepEqual(await snapshot(rootDirectory), interrupted);
  const result = await importRevealCollectionBlocks(blocks);
  assert.ok(result.changedFiles.includes(join(ASSETS, 'html.template.json')));
  const expected = { ...original, animation_url: 'https://cdn.lil.org/nft/111k/html/clean/{{assetId}}.html' };
  assert.deepEqual(JSON.parse(await readFile(template, 'utf8')), expected);
  const complete = await snapshot(rootDirectory);
  for (const [name, state] of Object.entries(initial)) if (!name.endsWith('html.template.json')) assert.deepEqual(complete[name], state);
  assert.equal((await importRevealAssets({ ...assets, check: true })).status, 'checked');
  assert.equal((await importRevealCollectionBlocks({ rootDirectory, check: true })).status, 'checked');
  assert.equal((await importRevealAssets(assets)).status, 'unchanged');
  assert.deepEqual(await snapshot(rootDirectory), complete);
  rows['html/3.png'] = [512, 512, 'Interactive'];
  await writeFile(sourcePath, JSON.stringify(dimensions(rows)));
  await writeFile(labels, JSON.stringify(rows));
  const upgraded = { ...assets, catalogVersion: '111k-v6' };
  await importRevealAssets(upgraded);
  assert.deepEqual(JSON.parse(await readFile(template, 'utf8')), expected);
  await importRevealCollectionBlocks(blocks);
  assert.equal((await importRevealAssets({ ...upgraded, check: true })).status, 'checked');
});

test('generation rejects incomplete, malformed and conflicting labels or changed dimensions', () => {
  const mutations: Array<(source: Record<string, unknown>) => void> = [
    source => { source['3d/1.png'] = [2048, 2048]; },
    source => { source['3d/1.png'] = [2048, 2048, ' ']; },
    source => { source['3d/1.png'] = [2048, 2048, 8]; },
    source => { source['3d/1.png'] = [4096, 4096, 'Knives']; },
    source => { delete source['3d/2.png']; },
    source => { source['paintings/alt/1.webp'] = [932, 1006, 'Wrong']; },
    source => { source['videos/1.webp'] = [854, 480, 'Wrong']; },
  ];
  for (const mutate of mutations) {
    const source = sample();
    mutate(source);
    assert.throws(() => build(source), /collection block|Collection block|source|Source|dimensions|media/);
  }
});

test('catalog bindings retain earlier versions and labels across append-only additions', () => {
  const previous = build();
  const source = sample();
  source['paintings/5.png'] = [1864, 2012, 'new block'];
  const nextCatalog = catalog(source, '111k-v6');
  const next = buildRevealCollectionBlocks({ source: JSON.stringify(source), frozenSource: JSON.stringify(source), catalog: nextCatalog, previous });
  assert.deepEqual(next.catalogs.map(value => value.catalogVersion), ['111k-v5', '111k-v6']);
  assert.deepEqual(next.catalogs[0], previous.catalogs[0]);
  assert.equal(lookupRevealCollectionBlock(selectRevealCollectionBlocks(next, previous.catalogs[0]), 'painting', 5), null);
  assert.equal(lookupRevealCollectionBlock(selectRevealCollectionBlocks(next, computeRevealCatalogDescriptor(nextCatalog)), 'painting', 5), 'new block');
  source['3d/1.png'][2] = 'changed';
  assert.throws(() => buildRevealCollectionBlocks({ source: JSON.stringify(source), frozenSource: JSON.stringify(source),
    catalog: catalog(source, '111k-v6'), previous }), /Recorded collection block changed/);
});

test('generation rejects conflicting identities and incompatible ancestor media', () => {
  const previous = build();
  const changedCatalog = catalog(sample());
  assert.throws(() => buildRevealCollectionBlocks({ source: JSON.stringify(sample()), frozenSource: JSON.stringify(sample()),
    catalog: changedCatalog, previous }), /catalog identity changed/);
  const ancestorSource = dimensions();
  ancestorSource['3d/1.png'] = [2048, 1024];
  assert.throws(() => buildRevealCollectionBlocks({ source: JSON.stringify(sample()), frozenSource: JSON.stringify(dimensions()),
    catalog: catalog(dimensions()), ancestors: [catalog(ancestorSource, '111k-v4')] }), /Incompatible collection block catalog/);
});

test('import saves an independent source, leaves frozen assets intact, and check is read-only', async t => {
  const options = await fixture(t);
  const before = await snapshot(options.rootDirectory);
  assert.equal((await importRevealCollectionBlocks(options)).status, 'updated');
  const after = await snapshot(options.rootDirectory);
  for (const [path, value] of Object.entries(before)) assert.deepEqual(after[path], value, path);
  assert.equal(await readFile(join(options.rootDirectory, ASSETS, 'collection-blocks.source.json'), 'utf8'), JSON.stringify(sample()));
  await rm(options.sourcePath);
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory, check: true })).status, 'checked');
  assert.deepEqual(await snapshot(options.rootDirectory), after);
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory })).status, 'unchanged');
});

test('check rejects a promoted catalog until its collection block binding is regenerated', async t => {
  const options = await fixture(t);
  await importRevealCollectionBlocks(options);
  await writeFile(options.sourcePath, JSON.stringify(dimensions()));
  await importRevealAssets({ ...options, catalogVersion: '111k-v6', availableEggs: 111111 });
  const before = await snapshot(options.rootDirectory);
  await assert.rejects(importRevealCollectionBlocks({ rootDirectory: options.rootDirectory, check: true }), /outputs are stale/);
  assert.deepEqual(await snapshot(options.rootDirectory), before);
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory })).status, 'updated');
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory, check: true })).status, 'checked');
});

test('imports and exports accept skipped versions and pending block updates but reject a rollback of both history files', async t => {
  const options = await fixture(t);
  const { rootDirectory } = options;
  const v7 = await importRevealAssets({ ...options, catalogVersion: '111k-v7' });
  assert.deepEqual((await importRevealCollectionBlocks(options)).catalogs, ['111k-v5', '111k-v7']);
  const history = join(rootDirectory, 'shared/ethereum/revealCatalogHistory.json');
  const checksums = join(rootDirectory, 'shared/ethereum/revealCatalogChecksums.json');
  const savedHistory = await readFile(history);
  const savedChecksums = await readFile(checksums);

  await importRevealAssets({ ...options, catalogVersion: '111k-v9' });
  assert.equal((await importRevealAssets({ rootDirectory, check: true })).status, 'checked');
  assert.equal((await importRevealAssets({ rootDirectory })).status, 'unchanged');
  assert.deepEqual(await exportRevealCatalogHistory('111k-v7', rootDirectory), v7.manifest);
  assert.deepEqual((await importRevealCollectionBlocks(options)).catalogs, ['111k-v5', '111k-v7', '111k-v9']);

  await writeFile(history, savedHistory);
  await writeFile(checksums, savedChecksums);
  const before = await snapshot(rootDirectory);
  for (const version of [undefined, '111k-v5']) {
    await assert.rejects(exportRevealCatalogHistory(version, rootDirectory), /previously bound reveal catalog is missing: 111k-v7/);
  }
  for (const check of [true, false]) {
    await assert.rejects(importRevealAssets({ rootDirectory, check }), /previously bound reveal catalog is missing: 111k-v7/);
    assert.deepEqual(await snapshot(rootDirectory), before);
  }
});

test('imports and exports reject a changed historical catalog and matching checksum after its collection blocks are bound', async t => {
  const options = await fixture(t);
  const { rootDirectory } = options;
  await importRevealAssets({ ...options, catalogVersion: '111k-v6' });
  await importRevealCollectionBlocks(options);
  const changed = catalog(dimensions());
  changed.source.sha256 = 'f'.repeat(64);
  const descriptor = computeRevealCatalogDescriptor(changed);
  const replacement = encodeRevealCatalog(changed, descriptor);
  await writeFile(join(rootDirectory, 'shared/ethereum/revealCatalogHistory.json'), JSON.stringify([replacement], null, 2) + '\n');
  await writeFile(join(rootDirectory, 'shared/ethereum/revealCatalogChecksums.json'), JSON.stringify([descriptor], null, 2) + '\n');
  const before = await snapshot(rootDirectory);
  await assert.rejects(exportRevealCatalogHistory(undefined, rootDirectory), /catalog identity changed: 111k-v5/);
  for (const check of [true, false]) {
    await assert.rejects(importRevealAssets({ rootDirectory, check }), /catalog identity changed: 111k-v5/);
    assert.deepEqual(await snapshot(rootDirectory), before);
  }
});

test('first collection block import checks historical identities even when a replacement payload matches its own digest', async t => {
  const options = await fixture(t);
  await importRevealAssets({ ...options, catalogVersion: '111k-v6' });
  const changed = catalog(dimensions());
  changed.source.sha256 = 'f'.repeat(64);
  const replacement = encodeRevealCatalog(changed, computeRevealCatalogDescriptor(changed));
  await writeFile(join(options.rootDirectory, 'shared/ethereum/revealCatalogHistory.json'), JSON.stringify([replacement], null, 2) + '\n');
  const before = await snapshot(options.rootDirectory);
  for (const check of [true, false]) {
    await assert.rejects(importRevealCollectionBlocks({ ...options, check }), /catalog descriptor checksum mismatch/);
    assert.deepEqual(await snapshot(options.rootDirectory), before);
  }
});

function interruptBlockImport(options: { rootDirectory: string; sourcePath: string }, destination: string) {
  const script = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
    const rename=fs.rename; fs.rename=async (...args)=>{await rename(...args);if(String(args[1])===${JSON.stringify(destination)})process.kill(process.pid,'SIGKILL');};
    syncBuiltinESMExports();const {importRevealCollectionBlocks}=await import(${JSON.stringify(new URL('../../../../scripts/ethereum-metadata/collectionBlocks.ts', import.meta.url).href)});
    await importRevealCollectionBlocks(${JSON.stringify(options)});`;
  const processResult = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(processResult.signal, 'SIGKILL', processResult.stderr);
}

test('collection block import recovers a partially committed pair without changing frozen assets', async t => {
  const options = await fixture(t);
  interruptBlockImport(options, join(options.rootDirectory, ASSETS, 'collection-blocks.source.json'));
  const interrupted = await snapshot(options.rootDirectory);
  await assert.rejects(importRevealCollectionBlocks({ ...options, check: true }), /Interrupted/);
  assert.deepEqual(await snapshot(options.rootDirectory), interrupted);
  assert.equal((await importRevealCollectionBlocks(options)).status, 'updated');
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory, check: true })).status, 'checked');
});

test('collection blocks resume the original ordered journal and preserve intervening edits before rollback', async t => {
  const options = await fixture(t);
  const frozen = await snapshot(options.rootDirectory);
  await importRevealCollectionBlocks(options);
  const sourcePath = join(options.rootDirectory, ASSETS, 'collection-blocks.source.json');
  const artifactPath = join(options.rootDirectory, ASSETS, 'collection-blocks.json');
  const previousSource = await readFile(sourcePath);
  const previousArtifact = await readFile(artifactPath);
  const nextSource = `${JSON.stringify(sample(), null, 2)}\n`;
  const nextArtifact = `${JSON.stringify(buildRevealCollectionBlocks({ source: nextSource,
    frozenSource: JSON.stringify(dimensions()), catalog: catalog(dimensions()), previous: JSON.parse(previousArtifact.toString('utf8')) }), null, 2)}\n`;
  const journal = [
    { previous: previousSource.toString('base64'), nextSha256: digest(nextSource) },
    { previous: previousArtifact.toString('base64'), nextSha256: digest(nextArtifact) },
  ];
  const stateDirectory = join(options.rootDirectory, '.cache/111k-collection-blocks');
  const journalPath = join(stateDirectory, 'recovery.json');
  await mkdir(stateDirectory, { recursive: true });
  await writeFile(journalPath, JSON.stringify(journal));
  await writeFile(sourcePath, nextSource);
  await writeFile(options.sourcePath, nextSource);
  const interrupted = await snapshot(options.rootDirectory);
  await assert.rejects(importRevealCollectionBlocks({ ...options, check: true }), /Interrupted/);
  assert.deepEqual(await snapshot(options.rootDirectory), interrupted);
  await writeFile(artifactPath, 'intervening edit');
  const conflicted = await snapshot(options.rootDirectory);
  await assert.rejects(importRevealCollectionBlocks(options), /output changed after interruption/);
  assert.deepEqual(await snapshot(options.rootDirectory), conflicted);
  await writeFile(artifactPath, previousArtifact);
  assert.equal((await importRevealCollectionBlocks(options)).status, 'updated');
  assert.equal(await readFile(sourcePath, 'utf8'), nextSource);
  assert.equal(await readFile(artifactPath, 'utf8'), nextArtifact);
  assert.equal((await importRevealCollectionBlocks({ rootDirectory: options.rootDirectory, check: true })).status, 'checked');
  const after = await snapshot(options.rootDirectory);
  for (const [path, value] of Object.entries(frozen)) assert.deepEqual(after[path], value, path);
  await assert.rejects(readFile(journalPath), { code: 'ENOENT' });
});

test('collection-blocks CLI accepts its own source/check options and rejects allocation changes', () => {
  assert.deepEqual(parseAssetCliArgs(['collection-blocks', '--source', 'manifest.json', '--check']), {
    command: 'collection-blocks', sourcePath: resolve('manifest.json'), check: true,
  });
  assert.deepEqual(parseAssetCliArgs(['collection-blocks']), { command: 'collection-blocks' });
  for (const option of ['--catalog-version', '--available-eggs']) {
    assert.throws(() => parseAssetCliArgs(['collection-blocks', option, option === '--catalog-version' ? '111k-v8' : '111111']), /allocation options/);
  }
});
