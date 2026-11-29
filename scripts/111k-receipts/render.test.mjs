import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MAINNET_COLLECTION, approvedPreset, checkOutput, derivePaintingSource, normalizeTokenIds,
  placementFor, publishReceiptBatch, readRenderManifest, readRenderManifestBytes, resolveTokenMetadata,
  validateAltSource, validateRenderManifest, visibleBounds } from './render.mjs';

const script = fileURLToPath(new URL('./render.mjs', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fakeHash = 'a'.repeat(64);
function manifest() {
  return { version: 1, collection: { ...MAINNET_COLLECTION, catalogRevision: 4 }, preset: approvedPreset().identity,
    renderedAt: '2026-11-28T20:00:00.000Z', images: [{ tokenId: '2900', receiptTokenId: '1002900', assetId: 9726,
      metadataUrl: 'https://cdn.mons.shop/111k/2900.json', metadataSha256: fakeHash,
      sourceUrl: 'https://cdn.lil.org/nft/111k/paintings/alt/9726.webp', sourceSha256: fakeHash,
      imageUrl: 'https://cdn.lil.org/nft/111k/receipts/2900.png', outputPath: '/previous/output/2900.png',
      outputSha256: fakeHash, width: 2000, height: 2000, placement: { left: 519, top: 555, width: 962, height: 1038 } }] };
}
function workspace(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), '111k-receipt-test-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('original token identities stay decimal strings and cannot collide', () => {
  assert.deepEqual(normalizeTokenIds(['1', '111111']), ['1', '111111']);
  for (const values of [[], ['01'], ['0'], ['111112'], ['1e3'], ['1.0'], ['-1'], ['../1'], ['1\n'], [1], ['1', '1']]) {
    assert.throws(() => normalizeTokenIds(values));
  }
});

test('painting IDs are taken only from canonical original image paths', () => {
  assert.deepEqual(derivePaintingSource('https://cdn.lil.org/nft/111k/paintings/9726.png'),
    { assetId: 9726, sourceUrl: 'https://cdn.lil.org/nft/111k/paintings/alt/9726.webp' });
  for (const image of [null, 'https://cdn.lil.org/nft/111k/eggs/2900.png', 'https://cdn.lil.org/nft/111k/placeholder.png',
    'https://cdn.lil.org/nft/111k/paintings/09726.png', 'https://cdn.lil.org/nft/111k/paintings/9726.png?x=1',
    'https://evil.example/nft/111k/paintings/9726.png', 'https://cdn.lil.org/nft/111k/paintings/alt/9726.webp']) {
    assert.throws(() => derivePaintingSource(image));
  }
});

test('alt sources reject truncated responses, HTML and changed frozen bytes', () => {
  const bytes = readFileSync(new URL('./reference/2900.webp', import.meta.url));
  assert.equal(validateAltSource(bytes), sha256(bytes));
  assert.equal(validateAltSource(bytes, sha256(bytes)), sha256(bytes));
  assert.throws(() => validateAltSource(bytes, fakeHash), /changed/);
  assert.throws(() => validateAltSource(bytes.subarray(0, bytes.length - 1)), /complete WebP/);
  assert.throws(() => validateAltSource(Buffer.from('<html>not found</html>')), /complete WebP/);
});

test('only completely transparent padding is trimmed, preserving faint alpha and opaque corners', () => {
  assert.deepEqual(visibleBounds(Uint8Array.from([0, 0, 0, 0, 1, 255, 0, 0, 0]), 3, 3),
    { left: 1, top: 1, width: 2, height: 1 });
  assert.deepEqual(visibleBounds(new Uint8Array(12).fill(255), 4, 3), { left: 0, top: 0, width: 4, height: 3 });
  assert.deepEqual(visibleBounds(Uint8Array.from([255, 0, 0, 0]), 2, 2), { left: 0, top: 0, width: 1, height: 1 });
  assert.throws(() => visibleBounds(new Uint8Array(4), 2, 2), /fully transparent/);
  assert.throws(() => visibleBounds(new Uint8Array(4), 3, 2), /alpha plane/);
});

test('approved placement preserves square, portrait, landscape and odd-width centering', () => {
  assert.deepEqual(placementFor(1038, 1038), { left: 481, top: 555, width: 1038, height: 1038 });
  assert.deepEqual(placementFor(962, 1038), { left: 519, top: 555, width: 962, height: 1038 });
  assert.deepEqual(placementFor(963, 1038), { left: 519, top: 555, width: 963, height: 1038 });
  assert.deepEqual(placementFor(1038, 600), { left: 481, top: 774, width: 1038, height: 600 });
  assert.throws(() => placementFor(1039, 1038));
  assert.throws(() => placementFor(0, 1038));
});

test('frozen manifests bind original and receipt identities, sources, preset and dimensions', () => {
  assert.equal(validateRenderManifest(manifest()).images[0].tokenId, '2900');
  for (const change of [
    value => value.collection.chainId = 11155111,
    value => value.preset.sha256 = fakeHash,
    value => value.images[0].receiptTokenId = '1009726',
    value => value.images[0].sourceUrl = 'https://cdn.lil.org/nft/111k/paintings/alt/2900.webp',
    value => value.images[0].metadataUrl = 'https://cdn.mons.shop/111k/1002900.json',
    value => value.images[0].imageUrl = 'https://cdn.lil.org/nft/111k/receipts/1002900.png',
    value => value.images[0].outputSha256 = 'bad',
    value => value.images[0].width = 4061,
    value => value.images[0].placement.left = 518,
    value => value.images.push(structuredClone(value.images[0])),
  ]) {
    const value = manifest();
    change(value);
    assert.throws(() => validateRenderManifest(value));
  }
});

test('regular rendering manifests are accepted through the exact size limit', t => {
  const filename = join(workspace(t), 'render-manifest.json');
  const value = manifest(), body = JSON.stringify(value);
  for (const bytes of [body, body.padEnd(5 * 1024 * 1024, ' ')]) {
    writeFileSync(filename, bytes);
    assert.deepEqual(readRenderManifest(filename), value);
  }
});

test('oversized rendering manifests and their symbolic links are rejected', t => {
  const directory = workspace(t), filename = join(directory, 'render-manifest.json');
  writeFileSync(filename, JSON.stringify(manifest()).padEnd(5 * 1024 * 1024 + 1, ' '));
  assert.throws(() => readRenderManifest(filename), /too large/);
  const linked = join(directory, 'linked.json');
  symlinkSync(filename, linked);
  assert.throws(() => readRenderManifest(linked), /regular file/);
});

test('manifest byte reads honor smaller limits even when the file grows after inspection', t => {
  const filename = join(workspace(t), 'render-manifest.json');
  const body = JSON.stringify(manifest()), maximumBytes = Buffer.byteLength(body);
  writeFileSync(filename, body);
  assert.deepEqual(readRenderManifestBytes(filename, maximumBytes), Buffer.from(body));
  assert.throws(() => readRenderManifestBytes(filename, maximumBytes - 1), /too large/);
  for (const limit of [0, -1, 1.5, NaN, Infinity, 5 * 1024 * 1024 + 1]) {
    assert.throws(() => readRenderManifestBytes(filename, limit), /byte limit/);
  }
  const stat = fs.fstatSync;
  const replacement = t.mock.method(fs, 'fstatSync', descriptor => {
    const result = stat(descriptor);
    writeFileSync(filename, body.padEnd(maximumBytes + 1, ' '));
    return result;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => readRenderManifestBytes(filename, maximumBytes), /too large/); }
  finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});

test('directories and FIFO rendering manifests fail without blocking', t => {
  const directory = workspace(t), fifo = join(directory, 'manifest.fifo'), filename = join(directory, 'render-manifest.json');
  assert.throws(() => readRenderManifest(directory), /regular file/);
  const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  writeFileSync(filename, JSON.stringify(manifest()));
  const code = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { readRenderManifest } from ${JSON.stringify(script)};
    assert.throws(() => readRenderManifest(${JSON.stringify(fifo)}), /regular file/);
    const open = fs.openSync;
    fs.openSync = (path, ...options) => {
      fs.renameSync(${JSON.stringify(fifo)}, path);
      return open(path, ...options);
    };
    syncBuiltinESMExports();
    assert.throws(() => readRenderManifest(${JSON.stringify(filename)}), /regular file/);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 3000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
});

test('output paths are chosen from explicit output and original IDs, with safe overwrite behavior', t => {
  const directory = workspace(t);
  const output = join(directory, 'renders');
  mkdirSync(output);
  const outside = join(directory, 'untouched.png');
  writeFileSync(outside, 'original');
  const frozen = manifest();
  frozen.images[0].outputPath = outside;
  validateRenderManifest(frozen);
  assert.equal(checkOutput(output, frozen.images.map(image => image.tokenId)), output);
  symlinkSync(outside, join(output, '2900.png'));
  assert.throws(() => checkOutput(output, ['2900'], true), /linked/);
  rmSync(join(output, '2900.png'));
  linkSync(outside, join(output, '2900.png'));
  assert.throws(() => checkOutput(output, ['2900'], true), /linked/);
  rmSync(join(output, '2900.png'));
  writeFileSync(join(output, '2900.png'), 'prior image');
  assert.throws(() => checkOutput(output, ['2900']), /already exists/);
  assert.equal(checkOutput(output, ['2900'], true), output);
  assert.equal(readFileSync(outside, 'utf8'), 'original');
});

function publicationFixture(t) {
  const output = workspace(t);
  const staging = join(output, '.receipt-work-test');
  mkdirSync(staging);
  for (const name of ['1.png', '2.png', '3.png', 'render-manifest.json']) writeFileSync(join(staging, name), `new ${name}`);
  for (const name of ['1.png', '2.png', 'render-manifest.json']) writeFileSync(join(output, name), `old ${name}`);
  writeFileSync(join(output, 'unrelated'), 'keep');
  return { output, staging, recovery: join(output, '.receipt-publish') };
}

test('receipt publication commits all files and preserves unrelated outputs', t => {
  const { output, staging, recovery } = publicationFixture(t);
  publishReceiptBatch(staging, output, ['1', '2', '3'], true);
  for (const name of ['1.png', '2.png', '3.png', 'render-manifest.json']) assert.equal(readFileSync(join(output, name), 'utf8'), `new ${name}`);
  assert.equal(readFileSync(join(output, 'unrelated'), 'utf8'), 'keep');
  assert.equal(existsSync(recovery), false);
});

test('new receipt batches publish without leaving linked output files', t => {
  const { output, staging, recovery } = publicationFixture(t);
  for (const name of ['1.png', '2.png', 'render-manifest.json']) rmSync(join(output, name));
  publishReceiptBatch(staging, output, ['1', '2', '3']);
  for (const name of ['1.png', '2.png', '3.png', 'render-manifest.json']) {
    assert.equal(readFileSync(join(output, name), 'utf8'), `new ${name}`);
    assert.equal(fs.lstatSync(join(output, name)).nlink, 1);
  }
  assert.equal(existsSync(recovery), false);
  assert.equal(checkOutput(output, ['1', '2', '3'], true), output);
});

for (const failed of ['2.png', 'render-manifest.json']) {
  test(`receipt publication restores the previous batch when publishing ${failed} fails`, t => {
    const { output, staging, recovery } = publicationFixture(t);
    const rename = fs.renameSync;
    const replacement = t.mock.method(fs, 'renameSync', (source, target) => {
      if (source.startsWith(staging)) {
        assert.equal(existsSync(join(output, 'render-manifest.json')), false);
        if (source === join(staging, failed)) throw new Error('Injected publication failure');
      }
      return rename(source, target);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => publishReceiptBatch(staging, output, ['1', '2', '3'], true), /Injected publication failure/);
      for (const name of ['1.png', '2.png', 'render-manifest.json']) assert.equal(readFileSync(join(output, name), 'utf8'), `old ${name}`);
      assert.equal(existsSync(join(output, '3.png')), false);
      assert.equal(existsSync(recovery), false);
      assert.equal(readFileSync(join(output, 'unrelated'), 'utf8'), 'keep');
    } finally {
      replacement.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('failed rollback retains recovery files and keeps the old manifest unpublished', t => {
  const { output, staging, recovery } = publicationFixture(t);
  const rename = fs.renameSync;
  const replacement = t.mock.method(fs, 'renameSync', (source, target) => {
    if (source === join(staging, '2.png') || source === join(recovery, '1.png')) throw new Error('Injected I/O failure');
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => publishReceiptBatch(staging, output, ['1', '2', '3'], true), /rollback failed.*Recovery files/);
    assert.equal(existsSync(join(output, 'render-manifest.json')), false);
    for (const name of ['1.png', '2.png', 'render-manifest.json']) assert.equal(readFileSync(join(recovery, name), 'utf8'), `old ${name}`);
    assert.throws(() => checkOutput(output, ['1', '2', '3'], true), /needs recovery/);
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});

test('process termination during publication leaves backups without an accepted old manifest', t => {
  const { output, staging, recovery } = publicationFixture(t);
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { publishReceiptBatch } from ${JSON.stringify(script)};
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      rename(source, target);
      if (source === ${JSON.stringify(join(staging, '1.png'))}) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    publishReceiptBatch(${JSON.stringify(staging)}, ${JSON.stringify(output)}, ['1', '2', '3'], true);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.equal(readFileSync(join(output, '1.png'), 'utf8'), 'new 1.png');
  assert.equal(readFileSync(join(output, '2.png'), 'utf8'), 'old 2.png');
  assert.equal(existsSync(join(output, 'render-manifest.json')), false);
  for (const name of ['1.png', '2.png', 'render-manifest.json']) assert.equal(readFileSync(join(recovery, name), 'utf8'), `old ${name}`);
  assert.deepEqual(JSON.parse(readFileSync(join(recovery, 'publication.json'))), {
    files: ['1.png', '2.png', '3.png', 'render-manifest.json'], previous: ['1.png', '2.png', 'render-manifest.json'],
  });
  assert.throws(() => checkOutput(output, ['1', '2', '3'], true), /needs recovery/);
});

test('public metadata resolution verifies collection and hashes the exact returned bytes', async () => {
  const metadata = Buffer.from('{"name":"2900","image":"https://cdn.lil.org/nft/111k/paintings/9726.png"}\n');
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Origin, 'https://vvv.so');
    return new Response(url.includes('/config?') ? JSON.stringify({ ...MAINNET_COLLECTION, catalogRevision: 4 }) : metadata);
  };
  const result = await resolveTokenMetadata(['2900'], { fetcher });
  assert.equal(calls.length, 2);
  assert.equal(calls[1], 'https://cdn.mons.shop/111k/2900.json');
  assert.equal(result.images[0].metadataSha256, sha256(metadata));
  assert.equal(result.images[0].assetId, 9726);
  assert.equal(result.images[0].receiptTokenId, '1002900');
  await assert.rejects(resolveTokenMetadata(['2900'], { fetcher: async () => new Response(JSON.stringify({ ...MAINNET_COLLECTION, chainId: 11155111 })) }), /Wrong receipt collection/);
  await assert.rejects(resolveTokenMetadata(['2900'], { fetcher: async () => new Response('missing', { status: 404 }) }), /HTTP 404/);
});

test('CLI rejects ambiguous input and missing output without starting the native renderer', () => {
  for (const args of [[], ['--token-ids', '2900'], ['--token-ids', '2900', '--verify'], ['--verify', '--output', '/tmp/output'],
    ['--token-ids', '1,01', '--output', '/tmp/output'], ['--input', '/tmp/art.png']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
    assert.equal(result.status, 1, args.join(' '));
    assert.doesNotMatch(result.stderr, /ImageMagick/);
  }
});
