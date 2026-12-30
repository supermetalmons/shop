import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRevealAssetCatalog, importRevealAssets } from '../../../../scripts/ethereum-metadata/assetImport.ts';
import { readCatalogArchive } from '../../../../scripts/ethereum-metadata/catalogArchive.ts';
import { importRevealCollectionBlocks } from '../../../../scripts/ethereum-metadata/collectionBlocks.ts';
import { parseAssetCliArgs } from '../../../../scripts/ethereum-metadata/assetCli.ts';
import { computeRevealCatalogDescriptor, revealCatalogMedia, validateRevealAssetCatalog } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalog } from '../../../../shared/ethereum/revealCatalogHistory.ts';

const assetDirectory = 'scripts/ethereum-metadata/reveal-assets/111k_devnet';
const descriptorPath = 'shared/ethereum/revealCatalog.json';
const currentPath = 'shared/ethereum/revealCatalogCurrent.json';
const checksumsPath = 'shared/ethereum/revealCatalogChecksums.json';
const historyPath = 'shared/ethereum/revealCatalogHistory.json';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sample = (): Record<string, unknown> => ({
  '3d/1.png': [2048, 2048],
  'animated/1.png': [932, 1006],
  'paintings/1.png': [1864, 2012],
  'paintings/alt/1.webp': [1297, 1400],
  'videos/1.mp4': [854, 480],
  'videos/1.webp': [854, 480],
});
const build = (source = JSON.stringify(sample())) => buildRevealAssetCatalog(source, {
  catalogVersion: '111k-v5', availableEggs: 111111,
});

async function snapshot(directory: string): Promise<Record<string, { sha256: string; mtime: string }>> {
  const files: Record<string, { sha256: string; mtime: string }> = {};
  async function visit(path: string, prefix: string) {
    let entries;
    try { entries = await readdir(path, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
      const relative = `${prefix}${entry.name}`;
      const filename = join(path, entry.name);
      if (entry.isDirectory()) await visit(filename, `${relative}/`);
      else files[relative] = { sha256: digest(await readFile(filename)), mtime: String((await stat(filename, { bigint: true })).mtimeNs) };
    }
  }
  await visit(directory, '');
  return files;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), '111k-asset-import-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const inputPath = join(directory, 'dimensions.json');
  const bytes = `${JSON.stringify(sample(), null, 2)}\n`;
  await writeFile(inputPath, bytes);
  const rootDirectory = join(directory, 'output');
  return { directory, rootDirectory, inputPath, bytes,
    options: { rootDirectory, sourcePath: inputPath, catalogVersion: '111k-v5', availableEggs: 111111 } };
}

function interruptImport(options: Parameters<typeof importRevealAssets>[0], destination: string) {
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (...args) => {
      await rename(...args);
      if (String(args[1]) === ${JSON.stringify(destination)}) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    const { importRevealAssets } = await import(${JSON.stringify(new URL('../../../../scripts/ethereum-metadata/assetImport.ts', import.meta.url).href)});
    await importRevealAssets(${JSON.stringify(options)});
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.signal, 'SIGKILL', `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
}

test('saved v10 source imports the five categories, partial painting alternatives and balanced egg supply', async () => {
  const source = await readCatalogArchive(new URL('../../../../releases/111k-catalog-v10/source.json.gz', import.meta.url));
  const catalog = buildRevealAssetCatalog(source, { catalogVersion: '111k-v10' });
  validateRevealAssetCatalog(catalog);
  assert.equal(catalog.version, 2);
  assert.equal(catalog.catalogVersion, '111k-v10');
  assert.equal(Object.keys(JSON.parse(source.toString('utf8'))).length, 147959);
  assert.deepEqual(catalog.source, { filename: '111k.json', sha256: digest(source) });
  assert.deepEqual(catalog.importSettings, { availableEggs: 76700, eggAspectRatio: [1, 1] });
  assert.deepEqual(Object.fromEntries(Object.entries(catalog.categories).map(([category, value]) => [category, value.count])), {
    eggs: 32190, paintings: 75442, videos: 58, '3d': 3000, animated: 421, receipts: 85556,
  });
  assert.equal(catalog.categories.eggs.availableCount! - catalog.categories.eggs.count, 44510);
  assert.equal(catalog.artworkCount, 111111);
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 1), {
    image: 'https://cdn.lil.org/nft/111k/paintings/1.png', aspectRatio: { width: 466, height: 503 },
  });
  assert.deepEqual(revealCatalogMedia(catalog, '3d', 3000), {
    image: 'https://cdn.lil.org/nft/111k/3d/3000.png', animation_url: 'https://cdn.lil.org/nft/111k/3d/3000.glb',
    aspectRatio: { width: 1, height: 1 },
  });
  assert.deepEqual(revealCatalogMedia(catalog, 'animated', 421), {
    image: 'https://cdn.lil.org/nft/111k/animated/421.png', animation_url: 'https://cdn.lil.org/nft/111k/animated/421.mp4',
    aspectRatio: { width: 466, height: 503 },
  });
  for (const id of [1, 40, 46, 58]) assert.deepEqual(revealCatalogMedia(catalog, 'video', id).aspectRatio, { width: 16, height: 9 });
  for (const id of [41, 42, 43, 44]) assert.deepEqual(revealCatalogMedia(catalog, 'video', id).aspectRatio, { width: 427, height: 240 });
  assert.deepEqual(revealCatalogMedia(catalog, 'video', 45).aspectRatio, { width: 54, height: 31 });
  assert.deepEqual(catalog.categories.receipts, { count: 85556, pathTemplate: 'placeholder.png', aspectRatio: [466, 503] });
  const alternateIds = catalog.categories.paintings.variants!.alt.assetIds!;
  assert.equal(alternateIds.length, 68980);
  assert.ok(alternateIds.every((id, index) => id === index + 1));
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 30991).aspectRatio, { width: 466, height: 503 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 40348).aspectRatio, { width: 1, height: 1 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 47128).aspectRatio, { width: 466, height: 503 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 52329).aspectRatio, { width: 466, height: 503 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 52330).aspectRatio, { width: 240, height: 259 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 56601).aspectRatio, { width: 604, height: 651 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 64156).aspectRatio, { width: 16, height: 11 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 68980).aspectRatio, { width: 1, height: 1 });
  assert.deepEqual(revealCatalogMedia(catalog, 'painting', 75442).aspectRatio, { width: 466, height: 503 });
  assert.deepEqual(buildRevealAssetCatalog(source, { catalogVersion: '111k-v10' }), catalog);
});

test('source ordering cannot change asset IDs or ratio palette ordering, and variants do not add artworks', () => {
  const entries = sample();
  entries['paintings/2.png'] = [932, 1111];
  entries['paintings/alt/2.webp'] = [932, 1111];
  const forward = build(JSON.stringify(entries));
  const reversed = build(JSON.stringify(Object.fromEntries(Object.entries(entries).reverse())));
  assert.deepEqual(forward.categories, reversed.categories);
  assert.notEqual(forward.source.sha256, reversed.source.sha256);
  assert.equal(forward.categories.paintings.count, 2);
  assert.equal(forward.categories.videos.count, 1);
  assert.equal(forward.categories.eggs.count, 111106);
  assert.deepEqual(forward.categories.paintings.aspectRatioPalette, [[466, 503], [932, 1111]]);
  assert.deepEqual(forward.categories.paintings.aspectRatioIndexById, [0, 1]);
  assert.deepEqual(forward.categories.paintings.variants?.alt.aspectRatioPalette, [[932, 1111], [1297, 1400]]);
  assert.deepEqual(forward.categories.paintings.variants?.alt.aspectRatioIndexById, [1, 0]);
});

test('a fresh import keeps deployed v10 available and excludes owner animations and relics from both snapshots', async t => {
  const { rootDirectory, inputPath } = await fixture(t);
  const release = new URL('../../../../releases/111k-catalog-v10/', import.meta.url);
  const original = await readFile(new URL('original-input.json', release), 'utf8');
  const normalized = (await readCatalogArchive(new URL('source.json.gz', release))).toString('utf8');
  const options = { rootDirectory, sourcePath: inputPath };
  await writeFile(inputPath, original);
  const v10 = await importRevealAssets({ ...options, catalogVersion: '111k-v10' });
  const { target } = JSON.parse(await readFile(new URL('definition.json', release), 'utf8'));
  assert.deepEqual(v10.descriptor, target);
  await importRevealCollectionBlocks(options);
  const newPath = `paintings/${v10.manifest.categories.paintings.count + 1}.png`;
  const source = { ...JSON.parse(original), [newPath]: [64, 64, 'fixture'] };
  const next = { ...options, catalogVersion: '111k-v11' };
  const before = await snapshot(rootDirectory);
  const existingPath = `paintings/${v10.manifest.categories.paintings.count}.png`;
  const [width, height, label] = source[existingPath];
  for (const [path, value, error] of [
    [existingPath, [width + 1, height, label], /Incompatible collection block catalog/],
    [existingPath, [width, height, 'changed label'], /Recorded collection block changed/],
    [existingPath, [width, height], /Collection block must be a nonempty string/],
    [newPath, [64, 64], /Collection block must be a nonempty string/],
  ] as const) {
    await writeFile(inputPath, JSON.stringify({ ...source, [path]: value }));
    await assert.rejects(importRevealAssets(next), error);
    assert.deepEqual(await snapshot(rootDirectory), before);
  }
  await writeFile(inputPath, JSON.stringify(source));
  const v11 = await importRevealAssets(next);
  await importRevealCollectionBlocks(options);
  const expected = JSON.stringify({ ...JSON.parse(normalized), [newPath]: source[newPath] }, null, 2) + '\n';
  assert.equal(v11.manifest.categories.animated.count, v10.manifest.categories.animated.count);
  assert.equal(v11.manifest.categories.eggs.count, v10.manifest.categories.eggs.count - 1);
  assert.equal(v11.manifest.source.sha256, digest(expected));
  for (const name of ['source.json', 'collection-blocks.source.json']) {
    assert.equal(digest(await readFile(join(rootDirectory, assetDirectory, name))), digest(expected));
  }
  assert.deepEqual(JSON.parse(await readFile(join(rootDirectory, checksumsPath), 'utf8')), [v10.descriptor]);
  const history = JSON.parse(await readFile(join(rootDirectory, historyPath), 'utf8'));
  assert.equal(history.length, 1);
  const { payload, ...binding } = history[0];
  assert.deepEqual(binding, v10.descriptor);
  assert.deepEqual(decodeRevealCatalog(payload, binding), v10.manifest);
  assert.equal((await importRevealAssets({ ...next, check: true })).status, 'checked');
  assert.deepEqual((await importRevealCollectionBlocks({ ...options, check: true })).catalogs, ['111k-v10', '111k-v11']);
  for (const path of [historyPath, checksumsPath]) await writeFile(join(rootDirectory, path), '[]\n');
  await assert.rejects(importRevealCollectionBlocks({ rootDirectory, check: true }), /previously bound reveal catalog is missing/);
});

test('legacy receipt catalog imports advance the revision without changing artwork allocation', async t => {
  const f = await fixture(t);
  const initial = await importRevealAssets(f.options);
  const legacy = structuredClone(initial.manifest);
  legacy.catalogVersion = '111k-v4';
  legacy.categories.receipts = { count: 85556, pathTemplate: 'receipts/{id}.webp',
    baseUrl: 'https://legacy.example/111k/', aspectRatio: [1, 1] };
  validateRevealAssetCatalog(legacy);
  await writeFile(join(f.rootDirectory, assetDirectory, 'manifest.json'), JSON.stringify(legacy));
  await writeFile(join(f.rootDirectory, descriptorPath), JSON.stringify({ manifestSha256: digest(JSON.stringify(legacy)),
    catalogVersion: legacy.catalogVersion }));
  const imported = await importRevealAssets(f.options);
  assert.equal(imported.status, 'updated');
  assert.equal(imported.manifest.catalogVersion, '111k-v5');
  assert.deepEqual(imported.manifest, initial.manifest);
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
  const [{ payload, ...descriptor }] = JSON.parse(await readFile(join(f.rootDirectory, historyPath), 'utf8'));
  assert.deepEqual(decodeRevealCatalog(payload, descriptor), legacy);
  legacy.catalogVersion = '111k-v5';
  assert.throws(() => validateRevealAssetCatalog(legacy), /invalid receipts media/);
});

test('egg balancing rejects insufficient availability and invalid catalog revisions', () => {
  const source = JSON.stringify(sample());
  for (const availableEggs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 111106]) {
    assert.throws(() => buildRevealAssetCatalog(source, { catalogVersion: '111k-v5', availableEggs }), /eggs|Egg allocation/);
  }
  assert.equal(buildRevealAssetCatalog(source, { catalogVersion: '111k-v5', availableEggs: 111107 }).categories.eggs.count, 111107);
  for (const catalogVersion of ['', 'v4', '111k-v0', '111k-v04', '111k-v5.5']) {
    assert.throws(() => buildRevealAssetCatalog(source, { catalogVersion, availableEggs: 111111 }), /Catalog version/);
  }
});

test('a complete non-egg inventory allocates zero eggs and excess artwork cannot overwrite it', async t => {
  const f = await fixture(t);
  const source = sample();
  for (let id = 2; id <= 111108; id++) source[`3d/${id}.png`] = [2048, 2048];
  await writeFile(f.inputPath, JSON.stringify(source));
  const imported = await importRevealAssets(f.options);
  assert.equal(imported.manifest.categories.eggs.count, 0);
  assert.equal(imported.manifest.categories['3d'].count, 111108);
  assert.throws(() => revealCatalogMedia(imported.manifest, 'egg', 1), /Invalid reveal asset/);
  const reference = JSON.parse(await readFile(join(f.rootDirectory, assetDirectory, 'egg.template.json'), 'utf8'));
  assert.equal(reference.name, 'Egg #{{assetId}}');
  assert.equal(reference.image, 'https://cdn.lil.org/nft/111k/eggs/{{assetId}}.png');
  const before = await snapshot(f.rootDirectory);
  source['3d/111109.png'] = [2048, 2048];
  await writeFile(f.inputPath, JSON.stringify(source));
  await assert.rejects(importRevealAssets({ ...f.options, catalogVersion: '111k-v6' }), /Egg allocation/);
  assert.deepEqual(await snapshot(f.rootDirectory), before);
});

test('source parsing rejects malformed dimensions, noncanonical paths, gaps and unmatched media', () => {
  for (const dimensions of [null, '932x1006', [], [1], [1, 2, 'block', 4], [0, 1], [-1, 1], [1.5, 2], ['1', 2], [Number.MAX_SAFE_INTEGER + 1, 2]]) {
    assert.throws(() => build(JSON.stringify({ ...sample(), '3d/1.png': dimensions })), /dimensions/);
  }
  for (const path of ['3d/01.png', '3d/0.png', '3d/9007199254740992.png', '3d/1.glb', '3d/1.PNG',
    'paintings/../1.png', '/paintings/1.png', 'https://cdn.lil.org/nft/111k/paintings/1.png', 'eggs/1.png']) {
    assert.throws(() => build(JSON.stringify({ ...sample(), [path]: [1, 1] })), /path|asset ID/i);
  }
  for (const source of ['[]', 'null', '{}', '{broken', '{"3d/1.png":[1,1],"3d/1.png":[2,2]}']) assert.throws(() => build(source));
  const gap = { ...sample(), '3d/3.png': [1, 1] };
  assert.throws(() => build(JSON.stringify(gap)), /contiguous/);
  assert.throws(() => build(JSON.stringify({ ...sample(), 'paintings/alt/2.webp': [1, 1] })), /alternate IDs/);
  assert.throws(() => build(JSON.stringify({ ...sample(), 'videos/2.mp4': [1, 1] })), /paired/);
  assert.throws(() => build(JSON.stringify({ ...sample(), 'videos/1.webp': [1280, 720] })), /dimensions must match/);
});

test('the first HTML import counts posters once and adds a reproducible reference template', async t => {
  const f = await fixture(t);
  const old = await importRevealAssets(f.options);
  assert.equal(old.manifest.categories.html, undefined);
  assert.throws(() => revealCatalogMedia(old.manifest, 'html', 1), /asset ID/);
  await writeFile(f.inputPath, JSON.stringify({ ...sample(), 'html/1.png': [960, 640], 'html/2.html': [128, 128], 'html/2.png': [128, 128] }));
  const { manifest } = await importRevealAssets({ ...f.options, catalogVersion: '111k-v6' });
  assert.equal(manifest.categories.html?.count, 2);
  assert.equal(manifest.categories.eggs.count, old.manifest.categories.eggs.count - 2);
  assert.deepEqual(revealCatalogMedia(manifest, 'html', 1), {
    image: 'https://cdn.lil.org/nft/111k/html/1.png', animation_url: 'https://cdn.lil.org/nft/111k/html/1.html',
    aspectRatio: { width: 3, height: 2 },
  });
  const reference = JSON.parse(await readFile(join(f.rootDirectory, assetDirectory, 'html.template.json'), 'utf8'));
  assert.equal(reference.category, 'html');
  assert.equal(reference.image, 'https://cdn.lil.org/nft/111k/html/{{assetId}}.png');
  assert.equal(reference.animation_url, 'https://cdn.lil.org/nft/111k/html/{{assetId}}.html');
  assert.deepEqual((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).changedFiles, []);
  const [prior] = JSON.parse(await readFile(join(f.rootDirectory, historyPath), 'utf8'));
  assert.deepEqual(decodeRevealCatalog(prior.payload, old.descriptor), old.manifest);
});

test('HTML imports require canonical matching docs and posters on the specific media CDN', () => {
  const poster = { 'html/1.png': [300, 200, 'demo'] };
  for (const invalid of [
    { 'html/1.html': [300, 200] }, { 'html/2.png': [300, 200] }, { 'html/01.png': [300, 200] },
    { ...poster, 'html/1.htm': [300, 200, 'demo'] }, { ...poster, 'html/1.html': [300, 200, 'other'] },
    { ...poster, 'html/1.html': [301, 200, 'demo'] }, { ...poster, 'html/2.html': [300, 200, 'demo'] },
  ]) assert.throws(() => build(JSON.stringify({ ...sample(), ...invalid })), /poster|contiguous|Unsupported/);
  const catalog = build(JSON.stringify({ ...sample(), ...poster }));
  const baseUrl = 'https://other.example/nft/111k/';
  assert.throws(() => validateRevealAssetCatalog({ ...catalog, baseUrl }), /html media/);
  for (const change of [{ baseUrl }, { pathTemplate: 'html/{id}.js' }, { imagePathTemplate: 'html/{id}.html' }]) {
    const copy = structuredClone(catalog);
    Object.assign(copy.categories.html!, change);
    assert.throws(() => validateRevealAssetCatalog(copy), /html media/);
  }
});

test('first collection-block promotion validates legacy media and companion labels before writing', async t => {
  const source = Object.fromEntries(Object.entries(sample()).map(([path, dimensions]) =>
    [path, [...dimensions as number[], ` ${path.split('/')[0]} Block `]]));
  const rich = build(JSON.stringify(source));
  assert.deepEqual(rich.categories, build().categories);
  assert.notEqual(rich.source.sha256, build().source.sha256);
  for (const label of [null, 3, '', '  ', [], {}]) {
    assert.throws(() => build(JSON.stringify({ ...source, '3d/1.png': [2048, 2048, label] })), /collection block/);
  }
  for (const [path, tuple] of [['paintings/alt/1.webp', [1297, 1400]], ['videos/1.webp', [854, 480, 'other']]] as const) {
    assert.throws(() => build(JSON.stringify({ ...source, [path]: tuple })), /collection blocks must match/);
  }
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const legacy = await snapshot(f.rootDirectory);
  const next = { ...f.options, catalogVersion: '111k-v6' };
  for (const changed of [
    { ...sample(), 'paintings/1.png': [800, 600] },
    { ...source, 'paintings/1.png': [800, 600, source['paintings/1.png'][2]] },
  ]) {
    await writeFile(f.inputPath, JSON.stringify(changed));
    await assert.rejects(importRevealAssets(next), /Incompatible collection block catalog: 111k-v5/);
    assert.deepEqual(await snapshot(f.rootDirectory), legacy);
  }
  await writeFile(f.inputPath, f.bytes);
  await importRevealAssets(next);
  const bytes = `${JSON.stringify(source, null, 2)}\n`;
  await writeFile(f.inputPath, bytes);
  assert.deepEqual((await importRevealCollectionBlocks(next)).catalogs, ['111k-v5', '111k-v6']);
  const before = await snapshot(f.rootDirectory);
  assert.equal(await readFile(join(f.rootDirectory, assetDirectory, 'source.json'), 'utf8'), f.bytes);
  assert.equal(await readFile(join(f.rootDirectory, assetDirectory, 'collection-blocks.source.json'), 'utf8'), bytes);
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
  assert.deepEqual(await snapshot(f.rootDirectory), before);
});

test('import writes a complete reproducible bundle and check mode never rewrites it', async t => {
  const f = await fixture(t);
  const result = await importRevealAssets(f.options);
  assert.equal(result.status, 'updated');
  assert.equal(result.changedFiles.length, 11);
  const files = await snapshot(f.rootDirectory);
  assert.deepEqual(Object.keys(files).sort(), [
    '3d.template.json', 'animated.template.json', 'egg.template.json', 'manifest.json', 'painting.template.json', 'source.json', 'video.template.json',
  ].map(name => `${assetDirectory}/${name}`).concat(descriptorPath, currentPath, historyPath, checksumsPath).sort());
  const { payload, ...binding } = JSON.parse(await readFile(join(f.rootDirectory, currentPath), 'utf8'));
  assert.deepEqual(binding, result.descriptor);
  assert.deepEqual(decodeRevealCatalog(payload, binding), result.manifest);
  assert.equal(await readFile(join(f.rootDirectory, historyPath), 'utf8'), '[]\n');
  assert.equal(await readFile(join(f.rootDirectory, checksumsPath), 'utf8'), '[]\n');
  assert.equal(await readFile(join(f.rootDirectory, assetDirectory, 'source.json'), 'utf8'), f.bytes);
  assert.deepEqual(JSON.parse(await readFile(join(f.rootDirectory, descriptorPath), 'utf8')), result.descriptor);
  assert.equal(result.descriptor.manifestSha256, digest(JSON.stringify(result.manifest)));
  assert.equal((await importRevealAssets(f.options)).status, 'unchanged');
  const checked = await importRevealAssets({ rootDirectory: f.rootDirectory, check: true });
  assert.equal(checked.status, 'checked');
  assert.deepEqual(checked.changedFiles, []);
  assert.deepEqual(await snapshot(f.rootDirectory), files);
  const reference = JSON.parse(await readFile(join(f.rootDirectory, assetDirectory, 'video.template.json'), 'utf8'));
  assert.equal(reference.image, 'https://cdn.lil.org/nft/111k/videos/{{assetId}}.webp');
  assert.equal(reference.animation_url, 'https://cdn.lil.org/nft/111k/videos/{{assetId}}.mp4');
  assert.deepEqual(reference.aspectRatio, { width: 427, height: 240 });
});

test('import can repair the compact current catalog without touching history at the same revision', async t => {
  const { rootDirectory, options } = await fixture(t);
  await importRevealAssets(options);
  const current = await importRevealAssets({ ...options, catalogVersion: '111k-v6' });
  const path = join(rootDirectory, currentPath);
  const expected = await readFile(path, 'utf8');
  const original = await snapshot(rootDirectory);
  delete original[currentPath];
  for (const stale of [null, expected.trim(), expected.replace(current.descriptor.manifestSha256, '0'.repeat(64)), '[]\n']) {
    if (stale === null) await rm(path);
    else await writeFile(path, stale);
    const before = await snapshot(rootDirectory);
    await assert.rejects(importRevealAssets({ rootDirectory, check: true }), { message: `Reveal asset outputs are stale: ${currentPath}` });
    assert.deepEqual(await snapshot(rootDirectory), before);
    const repaired = await importRevealAssets({ rootDirectory });
    assert.deepEqual(repaired.descriptor, current.descriptor);
    assert.deepEqual(repaired.changedFiles, [currentPath]);
    assert.equal(await readFile(path, 'utf8'), expected);
    const after = await snapshot(rootDirectory);
    delete after[currentPath];
    assert.deepEqual(after, original);
  }
  assert.equal((await importRevealAssets({ rootDirectory, check: true })).status, 'checked');
});

test('upgrades append the exact compact predecessor and its checksum without replacing older versions', async t => {
  const { rootDirectory, options } = await fixture(t);
  const history: unknown[] = [];
  const checksums: unknown[] = [];
  for (const catalogVersion of ['111k-v5', '111k-v6', '111k-v8']) {
    const current = await importRevealAssets({ ...options, catalogVersion });
    assert.deepEqual(JSON.parse(await readFile(join(rootDirectory, historyPath), 'utf8')), history);
    assert.deepEqual(JSON.parse(await readFile(join(rootDirectory, checksumsPath), 'utf8')), checksums);
    history.push(JSON.parse(await readFile(join(rootDirectory, currentPath), 'utf8')));
    checksums.push(current.descriptor);
  }
});

test('check, import and upgrade reject incomplete, reordered or altered history without writing', async t => {
  const { rootDirectory, options } = await fixture(t);
  const first = await importRevealAssets(options);
  const second = await importRevealAssets({ ...options, catalogVersion: '111k-v6' });
  const current = await importRevealAssets({ ...options, catalogVersion: '111k-v7' });
  const history = JSON.parse(await readFile(join(rootDirectory, historyPath), 'utf8'));
  const [v5, v6] = history;
  const v7 = JSON.parse(await readFile(join(rootDirectory, currentPath), 'utf8'));
  const checksums = [first.descriptor, second.descriptor];
  const changed = { ...first.manifest, baseUrl: 'https://other.example/' };
  const altered = { ...computeRevealCatalogDescriptor(changed), payload: JSON.stringify(changed) };
  async function replace(path: string, value: unknown) {
    const file = join(rootDirectory, path);
    if (value === null) await rm(file, { force: true });
    else await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  }
  for (const [reason, entries, pins] of [
    ['missing history', null, checksums],
    ['missing checksums', history, null],
    ['both missing', null, null],
    ['invalid history', {}, checksums],
    ['invalid checksums', history, {}],
    ['missing history newline', JSON.stringify(history, null, 2), checksums],
    ['missing checksums newline', history, JSON.stringify(checksums, null, 2)],
    ['noncanonical history', JSON.stringify(history) + '\n', checksums],
    ['noncanonical checksums', history, JSON.stringify(checksums) + '\n'],
    ['noncanonical payload', [{ ...v5, payload: v5.payload + ' ' }, v6], checksums],
    ['missing entry', [v5], checksums],
    ['missing pin', history, [first.descriptor]],
    ['wrong order', [v6, v5], [second.descriptor, first.descriptor]],
    ['duplicate', [v5, v5], [first.descriptor, first.descriptor]],
    ['current version', [v5, v7], [first.descriptor, current.descriptor]],
    ['changed payload', [{ ...v5, payload: altered.payload }, v6], checksums],
    ['changed payload and embedded hash', [altered, v6], checksums],
    ['changed embedded hash', [{ ...v5, manifestSha256: '0'.repeat(64) }, v6], checksums],
    ['changed pin', history, [{ ...first.descriptor, manifestSha256: '0'.repeat(64) }, second.descriptor]],
  ] as const) {
    await replace(historyPath, entries);
    await replace(checksumsPath, pins);
    const before = await snapshot(rootDirectory);
    for (const request of [{ check: true }, {}, { catalogVersion: '111k-v8' }]) {
      await assert.rejects(importRevealAssets({ rootDirectory, ...request }), /catalog history|checksum/i, reason);
      assert.deepEqual(await snapshot(rootDirectory), before, reason);
    }
  }
});

test('interrupted compact history publication rolls back with the manifest and checksum pins', async t => {
  const { rootDirectory, options } = await fixture(t);
  const first = await importRevealAssets(options);
  const next = { ...options, catalogVersion: '111k-v6' };
  const path = join(rootDirectory, historyPath);
  interruptImport(next, path);
  const interrupted = await readFile(path, 'utf8');
  assert.equal(JSON.parse(interrupted)[0].manifestSha256, first.descriptor.manifestSha256);
  await assert.rejects(importRevealAssets({ rootDirectory, check: true }), /Interrupted asset import/);
  const recovered = await importRevealAssets({ rootDirectory });
  assert.equal(recovered.status, 'unchanged');
  assert.deepEqual(recovered.descriptor, first.descriptor);
  assert.equal(await readFile(path, 'utf8'), '[]\n');
  assert.equal(await readFile(join(rootDirectory, checksumsPath), 'utf8'), '[]\n');
  await importRevealAssets(next);
  assert.equal(await readFile(path, 'utf8'), interrupted);
  assert.deepEqual(JSON.parse(await readFile(join(rootDirectory, checksumsPath), 'utf8')), [first.descriptor]);
  assert.equal((await importRevealAssets({ rootDirectory, check: true })).status, 'checked');
});

test('check mode on a fresh destination and malformed source leave all outputs untouched', async t => {
  const f = await fixture(t);
  await assert.rejects(importRevealAssets({ ...f.options, check: true }), /stale/);
  assert.deepEqual(await snapshot(f.rootDirectory), {});
  await importRevealAssets(f.options);
  const before = await snapshot(f.rootDirectory);
  for (const source of [JSON.stringify({ ...sample(), '3d/1.png': [0, 1] }),
    JSON.stringify({ ...sample(), '3d/3.png': [1, 1] }),
    JSON.stringify({ ...sample(), 'videos/2.webp': [1, 1] }), '[]']) {
    await writeFile(f.inputPath, source);
    await assert.rejects(importRevealAssets({ ...f.options, catalogVersion: '111k-v6' }));
    assert.deepEqual(await snapshot(f.rootDirectory), before);
  }
});

test('source changes require a new catalog revision and older versions cannot overwrite it', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const before = await snapshot(f.rootDirectory);
  const changed = { ...sample(), '3d/2.png': [2048, 1024] };
  await writeFile(f.inputPath, JSON.stringify(changed));
  await assert.rejects(importRevealAssets(f.options), /higher catalog version/);
  assert.deepEqual(await snapshot(f.rootDirectory), before);
  const next = await importRevealAssets({ ...f.options, catalogVersion: '111k-v6' });
  assert.equal(next.manifest.catalogVersion, '111k-v6');
  assert.deepEqual(revealCatalogMedia(next.manifest, '3d', 2).aspectRatio, { width: 2, height: 1 });
  const after = await snapshot(f.rootDirectory);
  await assert.rejects(importRevealAssets(f.options), /cannot decrease/);
  assert.deepEqual(await snapshot(f.rootDirectory), after);
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
});

test('interrupted imports and interrupted recovery roll back before retrying, while check mode never writes', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  await writeFile(f.inputPath, JSON.stringify({ ...sample(), '3d/2.png': [2048, 1024] }));
  const options = { ...f.options, catalogVersion: '111k-v6' };
  const manifestPath = join(f.rootDirectory, assetDirectory, 'manifest.json');
  interruptImport(options, manifestPath);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).catalogVersion, '111k-v6');
  assert.equal(JSON.parse(await readFile(join(f.rootDirectory, descriptorPath), 'utf8')).catalogVersion, '111k-v5');
  const interrupted = await snapshot(f.rootDirectory);
  await assert.rejects(importRevealAssets({ ...options, check: true }), /Interrupted asset import/);
  assert.deepEqual(await snapshot(f.rootDirectory), interrupted);
  interruptImport(options, manifestPath);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).catalogVersion, '111k-v5');
  const retried = await importRevealAssets(options);
  assert.equal(retried.manifest.catalogVersion, '111k-v6');
  assert.deepEqual(revealCatalogMedia(retried.manifest, '3d', 2).aspectRatio, { width: 2, height: 1 });
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
  await assert.rejects(readFile(join(f.rootDirectory, '.cache/111k-assets/recovery.json')), { code: 'ENOENT' });
});

test('asset imports resume the original named-path recovery journal without rewriting it during check', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const nextSource = `${JSON.stringify(sample())}\n`;
  const nextCatalog = buildRevealAssetCatalog(nextSource, { catalogVersion: '111k-v6', availableEggs: 111111 });
  const nextDescriptor = { catalogVersion: '111k-v6', manifestSha256: digest(JSON.stringify(nextCatalog)) };
  const files = [`${assetDirectory}/source.json`, `${assetDirectory}/manifest.json`, descriptorPath];
  const next = [nextSource, `${JSON.stringify(nextCatalog, null, 2)}\n`, `${JSON.stringify(nextDescriptor, null, 2)}\n`];
  const previous = await Promise.all(files.map(file => readFile(join(f.rootDirectory, file))));
  const journal = files.map((file, index) => ({ file, previous: previous[index].toString('base64'), nextSha256: digest(next[index]) }));
  const stateDirectory = join(f.rootDirectory, '.cache/111k-assets');
  const journalPath = join(stateDirectory, 'recovery.json');
  await mkdir(stateDirectory, { recursive: true });
  await writeFile(journalPath, JSON.stringify(journal));
  await writeFile(join(f.rootDirectory, files[0]), next[0]);
  await writeFile(join(f.rootDirectory, files[1]), next[1]);
  await writeFile(f.inputPath, nextSource);
  const interrupted = await snapshot(f.rootDirectory);
  const options = { ...f.options, catalogVersion: '111k-v6' };
  await assert.rejects(importRevealAssets({ ...options, check: true }), /Interrupted asset import/);
  assert.deepEqual(await snapshot(f.rootDirectory), interrupted);
  const retried = await importRevealAssets(options);
  assert.deepEqual(retried.manifest, nextCatalog);
  assert.deepEqual(retried.descriptor, nextDescriptor);
  assert.equal(await readFile(join(f.rootDirectory, files[0]), 'utf8'), nextSource);
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
  await assert.rejects(readFile(journalPath), { code: 'ENOENT' });
});

test('recovery preserves intervening edits and allows a higher revision after they are restored', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  await writeFile(f.inputPath, JSON.stringify({ ...sample(), '3d/2.png': [2048, 1024] }));
  const manifestPath = join(f.rootDirectory, assetDirectory, 'manifest.json');
  interruptImport({ ...f.options, catalogVersion: '111k-v6' }, manifestPath);
  const interruptedManifest = await readFile(manifestPath);
  await writeFile(manifestPath, 'manual edit');
  const before = Object.fromEntries(Object.entries(await snapshot(f.rootDirectory))
    .filter(([path]) => !path.startsWith('.111k-assets.lock/')));
  await assert.rejects(importRevealAssets({ ...f.options, catalogVersion: '111k-v6' }), /changed since interrupted import/);
  assert.deepEqual(await snapshot(f.rootDirectory), before);
  await writeFile(manifestPath, interruptedManifest);
  const retried = await importRevealAssets({ ...f.options, catalogVersion: '111k-v6' });
  assert.equal(retried.manifest.catalogVersion, '111k-v6');
  assert.equal((await importRevealAssets({ rootDirectory: f.rootDirectory, check: true })).status, 'checked');
});

test('check detects changes to saved source, catalog, descriptor or reference metadata without writing', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const mutations: Array<[string, (bytes: string) => string]> = [
    [`${assetDirectory}/source.json`, bytes => `${bytes}\n`],
    [`${assetDirectory}/manifest.json`, bytes => JSON.stringify({ ...JSON.parse(bytes), baseUrl: 'https://wrong.example/' })],
    [descriptorPath, bytes => JSON.stringify({ ...JSON.parse(bytes), manifestSha256: '0'.repeat(64) })],
    [`${assetDirectory}/painting.template.json`, bytes => bytes.replace('paintings/', 'wrong/')],
  ];
  for (const [relative, change] of mutations) {
    const path = join(f.rootDirectory, relative);
    const original = await readFile(path, 'utf8');
    await writeFile(path, change(original));
    const before = await snapshot(f.rootDirectory);
    await assert.rejects(importRevealAssets({ rootDirectory: f.rootDirectory, check: true }), /stale|higher catalog version|descriptor/i);
    assert.deepEqual(await snapshot(f.rootDirectory), before);
    await writeFile(path, original);
  }
});

test('malformed saved descriptors fail before any output is changed', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const path = join(f.rootDirectory, descriptorPath);
  for (const descriptor of [null, [], {}, { catalogVersion: '111k-v5' },
    { catalogVersion: 'invalid', manifestSha256: '0'.repeat(64) },
    { catalogVersion: '111k-v5', manifestSha256: 'not-a-hash' },
    { catalogVersion: '111k-v5', manifestSha256: '0'.repeat(64), extra: true }]) {
    await writeFile(path, JSON.stringify(descriptor));
    const before = await snapshot(f.rootDirectory);
    await assert.rejects(importRevealAssets({ ...f.options, check: true }), /descriptor|Catalog version/i);
    assert.deepEqual(await snapshot(f.rootDirectory), before);
  }
});

test('a higher requested revision cannot bypass an inconsistent saved catalog and descriptor', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const mutations: Array<[string, (value: Record<string, unknown>) => Record<string, unknown>]> = [
    [`${assetDirectory}/manifest.json`, value => ({ ...value, catalogVersion: '111k-v8' })],
    [`${assetDirectory}/manifest.json`, value => ({ ...value, baseUrl: 'https://changed.example/' })],
    [descriptorPath, value => ({ ...value, catalogVersion: '111k-v8' })],
    [descriptorPath, value => ({ ...value, manifestSha256: '0'.repeat(64) })],
  ];
  for (const [relative, change] of mutations) {
    const path = join(f.rootDirectory, relative);
    const original = await readFile(path, 'utf8');
    await writeFile(path, JSON.stringify(change(JSON.parse(original))));
    const before = await snapshot(f.rootDirectory);
    await assert.rejects(importRevealAssets({ ...f.options, catalogVersion: '111k-v9' }), /stale|inconsistent|checksum/i);
    assert.deepEqual(await snapshot(f.rootDirectory), before);
    await writeFile(path, original);
  }
});

test('baseline artwork template changes require a revision and retain only the selected type', async t => {
  const f = await fixture(t);
  await importRevealAssets(f.options);
  const templatePath = join(f.directory, 'artwork.json');
  await writeFile(templatePath, JSON.stringify({ name: '{{tokenId}}', description: 'Shared description', image: 'https://example.com/placeholder.png',
    attributes: [{ trait_type: 'type', value: 'painting' }, { trait_type: 'series', value: '111K' }] }));
  const before = await snapshot(f.rootDirectory);
  await assert.rejects(importRevealAssets({ ...f.options, artworkTemplatePath: templatePath }), /higher catalog version/);
  assert.deepEqual(await snapshot(f.rootDirectory), before);
  await importRevealAssets({ ...f.options, artworkTemplatePath: templatePath, catalogVersion: '111k-v6' });
  for (const category of ['egg', 'painting', 'video', '3d', 'animated']) {
    const reference = JSON.parse(await readFile(join(f.rootDirectory, assetDirectory, `${category}.template.json`), 'utf8'));
    assert.equal(reference.name, category === 'egg' ? 'Egg #{{assetId}}' : '{{tokenId}}');
    assert.equal(reference.description, category === 'egg' ? 'a unrevealed gan egg. what will hatch from it?' : 'Shared description');
    assert.deepEqual(reference.attributes, [{ trait_type: 'series', value: '111K' }, { trait_type: 'type', value: category }]);
  }
});

test('shared validation binds the descriptor to catalog bytes and rejects malformed ratios and counts', () => {
  const catalog = build();
  const descriptor = { catalogVersion: catalog.catalogVersion, manifestSha256: digest(JSON.stringify(catalog)) };
  validateRevealAssetCatalog(catalog, descriptor);
  for (const invalid of [null, [], {}, { ...descriptor, catalogVersion: '111k-v3' },
    { ...descriptor, manifestSha256: '0'.repeat(64) }, { ...descriptor, extra: true }]) {
    assert.throws(() => validateRevealAssetCatalog(catalog, invalid), /Invalid reveal asset catalog/);
  }
  const changed = structuredClone(catalog);
  changed.categories.eggs.count--;
  assert.throws(() => validateRevealAssetCatalog(changed), /counts must total/);
  changed.categories.eggs.count++;
  changed.baseUrl = 'http://cdn.lil.org/nft/111k/';
  assert.throws(() => validateRevealAssetCatalog(changed), /Invalid reveal asset catalog/);
  changed.baseUrl = catalog.baseUrl;
  changed.categories.paintings.aspectRatioIndexById = [99];
  assert.throws(() => validateRevealAssetCatalog(changed), /Invalid reveal asset catalog/);
});

test('asset CLI accepts explicit imports and rejects ambiguous or malformed options', () => {
  assert.deepEqual(parseAssetCliArgs(['import', '--source', 'input.json', '--catalog-version', '111k-v5', '--available-eggs', '76700', '--check']), {
    sourcePath: resolve('input.json'), catalogVersion: '111k-v5', availableEggs: 76700, check: true,
  });
  assert.deepEqual(parseAssetCliArgs(['import', '--check']), { check: true });
  assert.deepEqual(parseAssetCliArgs(['export-history']), { command: 'export-history' });
  assert.deepEqual(parseAssetCliArgs(['export-history', '--catalog-version', '111k-v5']), { command: 'export-history', catalogVersion: '111k-v5' });
  for (const args of [['--source', 'input.json'], ['--check'], ['--available-eggs', '76700']]) {
    assert.throws(() => parseAssetCliArgs(['export-history', ...args]), /only accepts --catalog-version/);
  }
  assert.equal(parseAssetCliArgs(['--help']), null);
  for (const args of [[], ['generate'], ['import', 'extra'], ['import', '--source', ' '], ['import', '--catalog-version', '111k-v0'],
    ['import', '--available-eggs', '0'], ['import', '--available-eggs', '1.5'], ['import', '--available-eggs', '9007199254740992'], ['import', '--unknown']]) {
    assert.throws(() => parseAssetCliArgs(args));
  }
});
