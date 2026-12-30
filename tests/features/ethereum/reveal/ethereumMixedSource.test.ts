import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRevealAssetCatalog } from '../../../../scripts/ethereum-metadata/assetImport.ts';
import { assembleMixedSource } from '../../../../scripts/ethereum-metadata/mixedSource.ts';
import { ordinaryRevealCatalogSource, readArtworkSource } from '../../../../scripts/ethereum-metadata/ownerHatchingCatalog.ts';
import { revealCatalogMedia } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { revealCatalogAdditions } from '../../../../shared/ethereum/revealCatalogUpdate.ts';

const row = [320, 240, 'old'];
const next = [512, 512, 'new'];
const paintings = { 'paintings/1.png': row, 'paintings/alt/1.webp': row };
const models = { '3d/1.png': row };
const posters = { 'animated/1.png': row };
const videos = { 'videos/1.mp4': row, 'videos/1.webp': row };
const previous = { ...paintings, ...models, ...videos, ...posters, 'animated/1.gif': row };
const original = JSON.stringify(previous);
const catalog = (bytes: string, version: number) => buildRevealAssetCatalog(ordinaryRevealCatalogSource(bytes), {
  catalogVersion: '111k-v' + version, availableEggs: 111_111,
});
const base = catalog(original, 20);
const assemble = (inputs: object[], receipts: object[] = []) => assembleMixedSource(
  inputs.map(input => JSON.stringify(input)), base, async () => original, receipts.map(receipt => JSON.stringify(receipt)),
);
const receipt = (id: number, name = 'new', dimensions = [512, 512]) => ({
  collection: 'animated', kind: 'animated-gif', blocks: [{ name, items: [{ id, dimensions }] }],
});

test('single exports extend only their own family and preserve all other media', async () => {
  for (const [input, category] of [
    [{ ...paintings, 'paintings/2.png': next }, 'painting'],
    [{ ...models, '3d/2.png': next }, '3d'],
    [{ ...posters, 'animated/2.png': next }, 'animated'],
    [{ ...videos, 'videos/2.mp4': next, 'videos/2.webp': next }, 'video'],
  ] as const) {
    const merged = await assemble([input]);
    assert.deepEqual(readArtworkSource(merged), { ...previous, ...input });
    assert.deepEqual(revealCatalogAdditions(base, catalog(merged, 21)), [{ category, assetId: 2 }]);
  }
});

test('all six separate exports preserve relics and recorded animation originals when adding HTML', async () => {
  const relics = { 'relics/1.png': [1944, 2736] };
  const html = { 'html/1.png': next };
  const inputs = [paintings, models, posters, videos, relics, html];
  const merged = await assemble(inputs);
  assert.deepEqual(readArtworkSource(merged), { ...previous, ...relics, ...html });
  assert.equal(await assemble(inputs.toReversed()), merged);
  assert.deepEqual(revealCatalogAdditions(base, catalog(merged, 21)), [{ category: 'html', assetId: 1 }]);
  await assert.rejects(assemble([...inputs, html]), /Duplicate artwork family/);
});

test('HTML-only and combined exports preserve recorded documents when later exports supply just the posters', async () => {
  const first = { 'html/1.png': row, 'html/1.html': row };
  const before = await assemble([first]);
  const current = catalog(before, 21);
  assert.deepEqual(revealCatalogAdditions(base, current), [{ category: 'html', assetId: 1 }]);
  const posters = { 'html/1.png': row, 'html/2.png': next };
  for (const input of [posters, { ...previous, ...posters }]) {
    const bytes = await assembleMixedSource([JSON.stringify(input)], current, async () => before);
    assert.deepEqual(readArtworkSource(bytes), { ...previous, ...first, ...posters });
    assert.deepEqual(revealCatalogAdditions(current, catalog(bytes, 22)), [{ category: 'html', assetId: 2 }]);
  }
  const changed = { ...posters, 'html/1.html': next };
  await assert.rejects(assembleMixedSource([JSON.stringify(changed)], current, async () => before), /changed or removed/);
  await assert.rejects(assemble([first, posters]), /Duplicate artwork family/);
  assert.throws(() => revealCatalogAdditions(current, catalog(original, 22)), /existing artwork changed/);
});

test('poster-only HTML exports replay the exact bytes of a target that first recorded the pages', async () => {
  const html = { 'html/1.png': row, 'html/2.png': next };
  const pages = { 'html/1.html': row, 'html/2.html': next };
  const saved = JSON.stringify({ ...pages, ...previous, ...html }, null, 4) + '\n';
  const replay = (input: object, archive = saved) => assembleMixedSource(
    [JSON.stringify(input)], base, async () => original, [], async () => archive,
  );
  for (const input of [html, { ...previous, ...html }, { ...paintings, ...models, ...videos, ...posters, ...html }]) {
    assert.equal(await replay(input), saved);
  }
  for (const family of [html, { ...previous, ...html }]) {
    for (const update of [
      { 'html/2.png': [512, 512, 'renamed'] }, { 'html/2.png': [1024, 1024, 'new'] },
      { 'html/2.html': row }, { 'html/3.png': next },
    ]) assert.notEqual(await replay({ ...family, ...update }), saved);
  }
  const missingPoster = { 'html/1.png': row };
  assert.notEqual(await replay(missingPoster), saved);
  const mismatched = JSON.stringify({ ...previous, ...html, 'html/1.html': next });
  assert.notEqual(await replay(html, mismatched), mismatched);
  const withGif = JSON.stringify({ ...previous, ...html, ...pages, 'animated/2.png': next, 'animated/2.gif': next });
  assert.notEqual(await replay({ ...previous, ...html, 'animated/2.png': next }, withGif), withGif);
});

test('poster-only exports retain recorded MP4 dimensions without inventing implicit MP4 rows', async () => {
  const mp4 = [640, 480, 'old'];
  const animated = { ...posters, 'animated/2.png': row };
  const combined = { ...paintings, ...models, ...videos, ...animated };
  const before = JSON.stringify({ ...combined, 'animated/1.mp4': mp4 });
  const current = catalog(before, 21);
  const poster = { 'animated/3.png': next };
  for (const input of [animated, combined]) {
    const bytes = await assembleMixedSource([JSON.stringify({ ...input, ...poster })], current, async () => before);
    assert.deepEqual(readArtworkSource(bytes), { ...JSON.parse(before), ...poster });
    const target = catalog(bytes, 22);
    assert.deepEqual(revealCatalogAdditions(current, target), [{ category: 'animated', assetId: 3 }]);
    assert.match(revealCatalogMedia(target, 'animated', 1).animation_url!, /\.mp4$/);
  }
});

test('combined input restores only omitted animation originals and keeps complete input bytes intact', async () => {
  const before = await assemble([{ ...posters, 'animated/2.png': next, 'animated/2.mp4': next }]);
  const current = catalog(before, 21);
  const more = { ...previous, 'animated/2.png': next, 'paintings/2.png': next };
  const complete = { ...more, 'animated/2.mp4': next };
  const merged = await assembleMixedSource([JSON.stringify(more)], current, async () => before);
  assert.deepEqual(readArtworkSource(merged), complete);
  const intact = JSON.stringify(complete, null, 4) + '\n';
  assert.equal(await assembleMixedSource([intact], current, async () => before), intact);
  assert.equal(await assembleMixedSource([intact], current, async () => assert.fail('unexpected archive read'), [],
    async () => intact), intact);
});

test('animation omissions cannot change formats, edit MP4 rows or remove required posters or video pairs', async () => {
  const recorded = { ...posters, 'animated/2.png': next, 'animated/2.mp4': next };
  const before = await assemble([recorded]);
  const current = catalog(before, 21);
  const merge = (input: object) => assembleMixedSource([JSON.stringify(input)], current, async () => before);
  await assert.rejects(merge({ ...recorded, 'animated/2.mp4': [256, 256, 'new'] }), /changed or removed/);
  await assert.rejects(merge({ ...recorded, 'animated/2.mp4': [512, 512, 'renamed'] }), /changed or removed/);
  await assert.rejects(merge(posters), /changed or removed/);
  await assert.rejects(merge({ 'videos/1.webp': row }), /changed or removed/);
  const conflicting = await merge({ ...posters, 'animated/2.png': next, 'animated/2.gif': next });
  assert.throws(() => catalog(conflicting, 22), /one matching poster and companion/);
});

test('a family can supply a missing block label without changing existing dimensions or labels', async () => {
  const unlabeled = JSON.stringify({ ...previous, '3d/1.png': [320, 240] });
  const current = catalog(unlabeled, 20);
  const merge = (entry: unknown[]) => assembleMixedSource(
    [JSON.stringify({ '3d/1.png': entry, '3d/2.png': next })], current, async () => unlabeled,
  );
  const merged = await merge(row);
  assert.deepEqual(readArtworkSource(merged), { ...previous, '3d/2.png': next });
  assert.deepEqual(revealCatalogAdditions(current, catalog(merged, 21)), [{ category: '3d', assetId: 2 }]);
  await assert.rejects(merge([321, 240, 'old']), /changed or removed/);
  await assert.rejects(assemble([{ '3d/1.png': [320, 240, 'renamed'] }]), /changed or removed/);
  await assert.rejects(assemble([{ '3d/1.png': [320, 240] }]), /changed or removed/);
});

test('multiple families and GIF receipts merge in a stable order and count companions only once', async () => {
  const inputs = [{ ...paintings, 'paintings/2.png': next }, { ...models, '3d/2.png': next },
    { ...posters, 'animated/2.png': next, 'animated/3.png': next, 'animated/4.png': next }];
  const receipts = [receipt(2), receipt(4)];
  const merged = await assemble(inputs, receipts);
  assert.equal(await assemble(inputs.toReversed(), receipts.toReversed()), merged);
  const result = catalog(merged, 21);
  assert.equal(revealCatalogAdditions(base, result).length, 5);
  assert.deepEqual(result.categories.animated.gifAssetIds, [1, 2, 4]);
  assert.match(revealCatalogMedia(result, 'animated', 3).animation_url!, /\.mp4$/);
  assert.match(revealCatalogMedia(result, '3d', 2).animation_url!, /\.glb$/);
});

test('combined exports restore historical GIFs and complete frozen inputs retain their exact bytes', async () => {
  const combined = { ...paintings, ...models, ...videos, ...posters, 'animated/2.png': next };
  const merged = await assemble([combined], [receipt(2)]);
  assert.deepEqual(readArtworkSource(merged), { ...previous, ...combined, 'animated/2.gif': next });
  const frozen = JSON.stringify(JSON.parse(merged), null, 4) + '\n';
  assert.equal(await assembleMixedSource([frozen], base, async () => assert.fail('unexpected archive read')), frozen);
});

test('a combined export with manually added GIFs can resume a matching frozen release in any row order', async () => {
  const rows = { ...previous, 'animated/2.png': next, 'animated/2.gif': next };
  const frozen = JSON.stringify(Object.fromEntries(Object.entries(rows).reverse()), null, 2);
  const resume = (input: object) => assembleMixedSource(
    [JSON.stringify(input)], base, async () => assert.fail('unexpected archive read'), [], async () => frozen,
  );
  assert.equal(await resume(rows), frozen);
  const changed = { ...rows, 'animated/2.gif': [256, 256, 'new'] };
  assert.equal(await resume(changed), JSON.stringify(changed));
});

test('replay reuses exact bytes only when every reconstructed row matches, including GIFs and alternates', async () => {
  const animated = { ...posters, 'animated/2.png': next };
  const archived = JSON.stringify({ ...animated, 'animated/2.gif': next, ...previous }, null, 4) + '\n';
  const replay = (inputs: object[], saved = archived) => assembleMixedSource(
    inputs.map(input => JSON.stringify(input)), base, async () => original, [JSON.stringify(receipt(2))], async () => saved,
  );
  assert.equal(await replay([animated]), archived);
  assert.equal(await replay([{ ...paintings, ...models, ...videos, ...animated }]), archived);
  const edited = { ...JSON.parse(archived), 'paintings/alt/1.webp': next };
  assert.deepEqual(readArtworkSource(await replay([animated], JSON.stringify(edited))), JSON.parse(archived));
  await assert.rejects(replay([animated], archived.replace('{', '{"animated/2.gif":[1,1,"duplicate"],')), /duplicate paths/);
  await assert.rejects(replay([animated, { 'paintings/1.png': row }]), /changed or removed/);
});

test('family merges reject incomplete, changed, duplicate and unrelated inputs', async () => {
  await assert.rejects(assemble([{ 'paintings/1.png': row }]), /changed or removed/);
  await assert.rejects(assemble([{ '3d/1.png': next }]), /changed or removed/);
  await assert.rejects(assemble([{ ...posters, 'animated/1.gif': next }]), /changed or removed/);
  await assert.rejects(assemble([models, models]), /Duplicate artwork family/);
  await assert.rejects(assemble([previous, models]), /one file per artwork family/);
  await assert.rejects(assemble([{ 'unknown/1.png': row }]), /one file per artwork family/);
  await assert.rejects(assembleMixedSource(['{"3d/1.png":[1,1],"3d/1.png":[2,2]}'], base, async () => original), /duplicate paths/);
  await assert.rejects(assembleMixedSource([JSON.stringify(models)], base, async () => '{}'), /Archived input does not match/);
});

test('GIF receipts must uniquely match new posters by ID, dimensions and block', async () => {
  const animated = { ...posters, 'animated/2.png': next };
  for (const invalid of [receipt(1, 'old', [320, 240]), receipt(3), receipt(2, 'other'), receipt(2, 'new', [1, 1])]) {
    await assert.rejects(assemble([animated], [invalid]), /GIF receipt/);
  }
  await assert.rejects(assemble([animated], [receipt(2), receipt(2)]), /GIF receipt/);
  await assert.rejects(assemble([{ ...animated, 'animated/2.mp4': next }], [receipt(2)]), /GIF receipt/);
  await assert.rejects(assemble([animated], [{ ...receipt(2), kind: 'animated' }]), /animated-gif/);
});
