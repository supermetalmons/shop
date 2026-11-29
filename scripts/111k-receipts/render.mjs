import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../..');
const cache = join(root, '.cache/111k-receipts');
const maximumImageBytes = 64 * 1024 * 1024;
const maximumMetadataBytes = 128 * 1024;
const maximumManifestBytes = 5 * 1024 * 1024;
const sha256Pattern = /^[a-f0-9]{64}$/;
const imageRoot = 'https://cdn.lil.org/nft/111k/';
export const MAINNET_COLLECTION = Object.freeze({ chainId: 1, deploymentId: 'mainnet-v1',
  contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d', metadataBaseUri: 'https://cdn.mons.shop/111k/' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const documentBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export function normalizeTokenIds(values) {
  if (!Array.isArray(values) || !values.length || values.length > 500) throw new Error('Select between 1 and 500 original artwork token IDs.');
  const ids = values.map(value => {
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,5}$/.test(value) || BigInt(value) > 111111n) {
      throw new Error(`Invalid original artwork token ID: ${String(value)}`);
    }
    return value;
  });
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate original artwork token IDs.');
  return ids;
}

export function derivePaintingSource(image) {
  const match = typeof image === 'string' && /^https:\/\/cdn\.lil\.org\/nft\/111k\/paintings\/([1-9][0-9]*)\.png$/.exec(image);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error('Receipt artwork must have a canonical revealed painting image URL.');
  return { assetId: Number(match[1]), sourceUrl: `${imageRoot}paintings/alt/${match[1]}.webp` };
}

export function placementFor(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > 1038 || height > 1038) {
    throw new Error('Artwork must fit the approved 1038 × 1038 placement.');
  }
  return { left: Math.round(1000 - width / 2), top: Math.round(1074 - height / 2), width, height };
}

export function visibleBounds(alpha, width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || alpha.length !== width * height) {
    throw new Error('Invalid artwork alpha plane.');
  }
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < left) throw new Error('Artwork is fully transparent.');
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

export function approvedPreset() {
  const bytes = readFileSync(join(directory, 'preset.json'));
  const preset = JSON.parse(bytes);
  assert.equal(preset.id, '111k-receipt-v1', 'Unknown receipt preset');
  assert.equal(preset.version, 1, 'Unknown receipt preset version');
  assert.equal(preset.template, 'assets/receipt-template.png', 'Unexpected receipt template path');
  assert.deepEqual(preset.templateDimensions, { width: 4061, height: 4061 });
  assert.deepEqual(preset.output, { width: 2000, height: 2000, depth: 8, compressionLevel: 9 });
  assert.deepEqual(preset.artwork, { maximumWidth: 1038, maximumHeight: 1038, centerX: 1000, centerY: 1074 });
  assert.equal(preset.filter, 'Lanczos');
  assert.equal(preset.trim, 'fully-transparent-padding');
  assert.equal(preset.compose, 'Over');
  assert.deepEqual(preset.imageMagick, { version: '7.1.2-13', quantum: 'Q16-HDRI' });
  assert.match(preset.templateSha256, sha256Pattern);
  assert.equal(hash(readFileSync(join(directory, preset.template))), preset.templateSha256, 'Approved receipt template changed');
  return { definition: preset, identity: { id: preset.id, sha256: hash(bytes), templateSha256: preset.templateSha256 } };
}

function validateCollection(collection) {
  assert.ok(object(collection), 'Missing collection identity');
  for (const [key, value] of Object.entries(MAINNET_COLLECTION)) assert.equal(collection[key], value, `Wrong receipt collection ${key}`);
  if (collection.catalogRevision !== undefined) assert.ok(integer(collection.catalogRevision), 'Invalid catalog revision');
}

export function validateRenderManifest(value) {
  assert.ok(object(value) && value.version === 1, 'Unknown receipt rendering manifest');
  validateCollection(value.collection);
  assert.deepEqual(value.preset, approvedPreset().identity, 'Receipt manifest uses a different approved preset');
  assert.ok(typeof value.renderedAt === 'string' && Number.isFinite(Date.parse(value.renderedAt)), 'Invalid rendering timestamp');
  assert.ok(Array.isArray(value.images), 'Missing rendered images');
  normalizeTokenIds(value.images.map(image => image?.tokenId));
  for (const image of value.images) {
    assert.equal(image.receiptTokenId, (1000000n + BigInt(image.tokenId)).toString(), 'Wrong receipt token ID');
    assert.ok(Number.isSafeInteger(image.assetId) && image.assetId > 0, 'Invalid painting asset ID');
    assert.equal(image.metadataUrl, `${MAINNET_COLLECTION.metadataBaseUri}${image.tokenId}.json`, 'Wrong original metadata URL');
    assert.equal(image.sourceUrl, `${imageRoot}paintings/alt/${image.assetId}.webp`, 'Wrong painting alt URL');
    assert.equal(image.imageUrl, `${imageRoot}receipts/${image.tokenId}.png`, 'Wrong receipt image URL');
    for (const key of ['metadataSha256', 'sourceSha256', 'outputSha256']) assert.match(image[key] ?? '', sha256Pattern, `Invalid ${key}`);
    assert.ok(typeof image.outputPath === 'string' && isAbsolute(image.outputPath) && !image.outputPath.includes('\0'), 'Invalid recorded output path');
    if (image.sourcePath !== undefined) assert.ok(typeof image.sourcePath === 'string' && image.sourcePath.length > 0 && !image.sourcePath.includes('\0'), 'Invalid frozen source path');
    assert.equal(image.width, 2000);
    assert.equal(image.height, 2000);
    assert.deepEqual(image.placement, placementFor(image.placement?.width, image.placement?.height), 'Wrong approved artwork placement');
  }
  return value;
}

export function readRenderManifestBytes(filename, maximumBytes = maximumManifestBytes) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > maximumManifestBytes) {
    throw new Error(`Rendering manifest byte limit must be between 1 and ${maximumManifestBytes}.`);
  }
  if (!lstatSync(filename).isFile()) throw new Error('Rendering manifest must be a regular file.');
  const descriptor = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('Rendering manifest must be a regular file.');
    if (stat.size > maximumBytes) throw new Error('Rendering manifest is too large.');
    const bytes = Buffer.alloc(maximumBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maximumBytes) throw new Error('Rendering manifest is too large.');
    return bytes.subarray(0, length);
  } finally { closeSync(descriptor); }
}

export function readRenderManifest(filename) {
  return validateRenderManifest(JSON.parse(readRenderManifestBytes(filename).toString('utf8')));
}

function magick(args, raw = false) {
  try {
    return execFileSync('magick', args, { encoding: raw ? undefined : 'utf8', maxBuffer: maximumImageBytes,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  } catch (error) {
    const message = error.stderr?.toString().trim().slice(0, 500);
    throw new Error(`ImageMagick failed${message ? ': ' + message : '. Install the pinned version listed in README.md.'}`);
  }
}

function requireRuntime() {
  const version = magick(['-version']).split('\n')[0];
  if (!/^Version: ImageMagick 7\.1\.2-13 Q16-HDRI\b/.test(version)) throw new Error(`Receipt rendering requires ImageMagick 7.1.2-13 Q16-HDRI; found ${version}`);
  return version;
}

function imageInfo(filename) {
  const result = magick(['identify', '-ping', '-format', '%n %w %h %[colorspace]', filename]).trim();
  const match = /^1 ([1-9][0-9]*) ([1-9][0-9]*) sRGB$/.exec(result);
  if (!match) throw new Error('Receipt inputs must be single-frame sRGB images.');
  const width = Number(match[1]), height = Number(match[2]);
  if (!Number.isSafeInteger(width * height) || width * height > 16777216) throw new Error('Receipt artwork dimensions are too large.');
  return { width, height };
}

export function decodedPixelSha256(filename) {
  const { width, height } = imageInfo(filename);
  const pixels = magick([filename, '-alpha', 'on', '-depth', '8', 'rgba:-'], true);
  assert.equal(pixels.length, width * height * 4);
  return hash(pixels);
}

function privateDirectory(filename) {
  if (existsSync(filename)) {
    const stat = lstatSync(filename);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Cache directory is not a regular directory: ${filename}`);
  } else mkdirSync(filename, { recursive: true, mode: 0o700 });
  return filename;
}

async function fetchBytes(url, maximum, fetcher = fetch) {
  const response = await fetcher(url, { headers: { Origin: 'https://vvv.so' }, redirect: 'error', signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(`Public source request failed: HTTP ${response.status} ${url}`);
  if (Number(response.headers.get('content-length')) > maximum) throw new Error('Public source exceeds the size limit.');
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maximum) throw new Error('Public source exceeds the size limit.');
    chunks.push(chunk);
  }
  if (!length) throw new Error('Public source is empty.');
  return Buffer.concat(chunks);
}

function checkedWebp(bytes) {
  if (bytes.length < 16 || bytes.length > maximumImageBytes || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    throw new Error('Painting alt source is not a complete WebP image.');
  }
  return bytes;
}

export function validateAltSource(bytes, expectedSha256) {
  const sourceSha256 = hash(checkedWebp(Buffer.from(bytes)));
  if (expectedSha256 !== undefined && expectedSha256 !== sourceSha256) throw new Error('Frozen alt source bytes changed.');
  return sourceSha256;
}

function cachedBytes(group, filename, bytes) {
  const location = join(privateDirectory(join(privateDirectory(cache), group)), filename);
  if (existsSync(location)) {
    const stat = lstatSync(location);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error('Refusing a linked source cache entry.');
    if (hash(readFileSync(location)) !== hash(bytes)) throw new Error('Immutable receipt source cache entry changed.');
  } else writeFileSync(location, bytes, { flag: 'wx', mode: 0o600 });
  return location;
}

export async function resolveTokenMetadata(tokenIds, { fetcher = fetch } = {}) {
  const ids = normalizeTokenIds(tokenIds);
  const query = new URLSearchParams({ chainId: '1', contractAddress: MAINNET_COLLECTION.contractAddress });
  const configuration = JSON.parse(await fetchBytes(`https://api.mons.shop/ethereum/111k/config?${query}`, maximumMetadataBytes, fetcher));
  const collection = { ...MAINNET_COLLECTION, catalogRevision: configuration.catalogRevision };
  validateCollection(configuration);
  validateCollection(collection);
  const images = [];
  for (const tokenId of ids) {
    const metadataUrl = `${collection.metadataBaseUri}${tokenId}.json`;
    const metadataBytes = await fetchBytes(metadataUrl, maximumMetadataBytes, fetcher);
    const metadata = JSON.parse(metadataBytes);
    const { assetId, sourceUrl } = derivePaintingSource(metadata.image);
    images.push({ tokenId, receiptTokenId: (1000000n + BigInt(tokenId)).toString(), assetId,
      metadataUrl, metadataSha256: hash(metadataBytes), sourceUrl, imageUrl: `${imageRoot}receipts/${tokenId}.png` });
  }
  return { collection, images };
}

async function prepareSource(image, manifestDirectory) {
  let bytes;
  if (image.sourcePath !== undefined) {
    const filename = resolve(manifestDirectory, image.sourcePath);
    if (existsSync(filename)) {
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumImageBytes) throw new Error('Frozen source must be a regular bounded image file.');
      bytes = readFileSync(filename);
    }
  }
  if (!bytes && image.sourceSha256) {
    const filename = join(cache, 'sources', `${image.assetId}-${image.sourceSha256}.webp`);
    if (existsSync(filename)) {
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > maximumImageBytes) throw new Error('Invalid frozen source cache entry.');
      bytes = readFileSync(filename);
    }
  }
  bytes ??= await fetchBytes(image.sourceUrl, maximumImageBytes);
  const sourceSha256 = validateAltSource(bytes, image.sourceSha256);
  const sourcePath = cachedBytes('sources', `${image.assetId}-${sourceSha256}.webp`, bytes);
  imageInfo(sourcePath);
  return { ...image, sourcePath, sourceSha256 };
}

export function checkOutput(output, tokenIds, overwrite = false) {
  const target = resolve(output);
  let current = target;
  while (!existsSync(current)) current = dirname(current);
  if (!lstatSync(current).isDirectory() || lstatSync(current).isSymbolicLink()) throw new Error('Output must be a regular directory.');
  if (realpathSync(current) !== current) throw new Error('Output directory cannot traverse a symbolic link.');
  const recovery = join(target, '.receipt-publish');
  if (lstatSync(recovery, { throwIfNoEntry: false })) throw new Error(`Receipt publication needs recovery before rendering: ${recovery}`);
  const targets = [...normalizeTokenIds(tokenIds).map(id => `${id}.png`), 'render-manifest.json'];
  for (const name of targets) {
    const stat = lstatSync(join(target, name), { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error(`Refusing a linked or non-file output: ${name}`);
    if (!overwrite) throw new Error(`Output already exists: ${name}. Choose another directory or use --overwrite.`);
  }
  return target;
}

function publishFile(staged, target, overwrite) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1)) throw new Error('Output changed to a linked or non-file path.');
  if (overwrite) renameSync(staged, target);
  else linkSync(staged, target);
}

export function publishReceiptBatch(staging, output, tokenIds, overwrite = false) {
  const target = checkOutput(output, tokenIds, overwrite);
  const recovery = join(target, '.receipt-publish');
  mkdirSync(recovery, { mode: 0o700 });
  const names = [...normalizeTokenIds(tokenIds).map(id => `${id}.png`), 'render-manifest.json'];
  const previous = names.filter(name => existsSync(join(target, name)));
  const installed = [];
  let manifestSaved = false, keepRecovery = false;
  try {
    writeFileSync(join(recovery, 'publication.json'), documentBytes({ files: names, previous }), { flag: 'wx', mode: 0o600 });
    for (const name of previous.filter(name => name !== 'render-manifest.json')) {
      copyFileSync(join(target, name), join(recovery, name));
    }
    if (previous.includes('render-manifest.json')) {
      renameSync(join(target, 'render-manifest.json'), join(recovery, 'render-manifest.json'));
      manifestSaved = true;
    }
    for (const name of names) {
      publishFile(join(staging, name), join(target, name), overwrite);
      installed.push(name);
    }
  } catch (failure) {
    const errors = [];
    for (const name of installed.reverse()) {
      try {
        if (previous.includes(name)) renameSync(join(recovery, name), join(target, name));
        else rmSync(join(target, name));
      } catch (error) { errors.push(error); }
    }
    if (!errors.length && manifestSaved) {
      try { renameSync(join(recovery, 'render-manifest.json'), join(target, 'render-manifest.json')); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) {
      keepRecovery = true;
      throw new AggregateError([failure, ...errors], `${failure.message}; rollback failed. Recovery files: ${recovery}`);
    }
    throw failure;
  } finally {
    if (!keepRecovery) rmSync(recovery, { recursive: true, force: true });
  }
  if (!overwrite) for (const name of names) rmSync(join(staging, name));
}

function resizeTemplate(work) {
  const filename = join(work, 'template-2000.png');
  const template = join(directory, 'assets/receipt-template.png');
  assert.deepEqual(imageInfo(template), { width: 4061, height: 4061 });
  magick([template, '-filter', 'Lanczos', '-resize', '2000x2000', '-depth', '8', filename]);
  return filename;
}

function composite(image, template, work) {
  const dimensions = imageInfo(image.sourcePath);
  const alpha = magick([image.sourcePath, '-alpha', 'extract', '-depth', '8', 'gray:-'], true);
  const bounds = visibleBounds(alpha, dimensions.width, dimensions.height);
  const placed = join(work, `${image.tokenId}-placed.png`);
  magick([image.sourcePath, '-crop', `${bounds.width}x${bounds.height}+${bounds.left}+${bounds.top}`, '+repage',
    '-filter', 'Lanczos', '-resize', '1038x1038', '-depth', '8', placed]);
  const { width, height } = imageInfo(placed);
  const placement = placementFor(width, height);
  const filename = join(work, `${image.tokenId}.png`);
  magick([template, placed, '-geometry', `+${placement.left}+${placement.top}`, '-compose', 'Over', '-composite',
    '-depth', '8', '-define', 'png:compression-level=9', filename]);
  assert.deepEqual(imageInfo(filename), { width: 2000, height: 2000 });
  return { filename, placement, outputSha256: hash(readFileSync(filename)) };
}

export async function renderReceipts({ tokenIds, manifest, output, overwrite = false }) {
  const preset = approvedPreset();
  requireRuntime();
  let selection, manifestDirectory = process.cwd();
  if (manifest) {
    const filename = resolve(manifest);
    selection = readRenderManifest(filename);
    manifestDirectory = dirname(filename);
  } else selection = await resolveTokenMetadata(tokenIds);
  const target = checkOutput(output, selection.images.map(image => image.tokenId), overwrite);
  const sources = [];
  for (const image of selection.images) sources.push(await prepareSource(image, manifestDirectory));
  mkdirSync(target, { recursive: true });
  checkOutput(target, selection.images.map(image => image.tokenId), overwrite);
  const work = mkdtempSync(join(target, '.receipt-work-'));
  try {
    const template = resizeTemplate(work);
    const images = [];
    for (const image of sources) {
      const rendered = composite(image, template, work);
      images.push({ tokenId: image.tokenId, receiptTokenId: image.receiptTokenId, assetId: image.assetId,
        metadataUrl: image.metadataUrl, metadataSha256: image.metadataSha256, sourceUrl: image.sourceUrl,
        sourceSha256: image.sourceSha256, sourcePath: image.sourcePath, imageUrl: image.imageUrl,
        outputPath: join(target, `${image.tokenId}.png`), outputSha256: rendered.outputSha256,
        width: 2000, height: 2000, placement: rendered.placement });
    }
    const result = { version: 1, collection: selection.collection, preset: preset.identity, renderedAt: new Date().toISOString(), images };
    validateRenderManifest(result);
    writeFileSync(join(work, 'render-manifest.json'), documentBytes(result), { mode: 0o600 });
    publishReceiptBatch(work, target, images.map(image => image.tokenId), overwrite);
    return result;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

export function verifyApprovedReceipt() {
  const preset = approvedPreset();
  const runtime = requireRuntime();
  const references = JSON.parse(readFileSync(join(directory, 'reference/manifest.json')));
  assert.equal(references.version, 1);
  assert.equal(references.presetId, preset.identity.id);
  assert.equal(hash(readFileSync(join(directory, preset.definition.provenance.preview))), preset.definition.provenance.previewSha256);
  const work = mkdtempSync(join(privateDirectory(join(privateDirectory(cache), 'verification')), 'run-'));
  try {
    const template = resizeTemplate(work);
    assert.equal(decodedPixelSha256(template), references.templatePixelSha256, 'Resized template pixels changed');
    const images = [];
    for (const reference of references.images) {
      normalizeTokenIds([reference.tokenId]);
      assert.match(reference.sourceFile, /^[1-9][0-9]*\.webp$/);
      const sourcePath = join(directory, 'reference', reference.sourceFile);
      assert.equal(hash(readFileSync(sourcePath)), reference.sourceSha256, 'Approved alt fixture changed');
      const result = composite({ tokenId: reference.tokenId, sourcePath }, template, work);
      assert.deepEqual(result.placement, reference.placement, 'Approved artwork placement changed');
      const pixelSha256 = decodedPixelSha256(result.filename);
      assert.equal(pixelSha256, reference.outputPixelSha256, `Receipt pixels changed for fixture ${reference.tokenId}`);
      images.push({ tokenId: reference.tokenId, placement: result.placement, pixelSha256 });
    }
    return { verified: true, preset: preset.identity, runtime, images };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

const help = `Render 2000 × 2000 PNGs with the approved 111k receipt template.

Usage:
  npm run render:receipts -- --token-ids 2900,4009 --output /absolute/output
  npm run render:receipts -- --manifest /path/render-manifest.json --output /absolute/output
  npm run render:receipts -- --verify

Token IDs are original Ethereum mainnet artwork token IDs, not painting asset IDs.
The frozen manifest mode works after burning originals and verifies source hashes.
Existing outputs require --overwrite. This command never uploads, signs or burns.
`;

async function main() {
  const { values } = parseArgs({ options: { 'token-ids': { type: 'string' }, manifest: { type: 'string' },
    output: { type: 'string' }, overwrite: { type: 'boolean', default: false }, verify: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
  if (values.help) { console.log(help); return; }
  const modes = Number(values['token-ids'] !== undefined) + Number(values.manifest !== undefined) + Number(values.verify);
  if (modes !== 1) throw new Error('Choose exactly one of --token-ids, --manifest or --verify.');
  if (values.verify) {
    if (values.output || values.overwrite) throw new Error('--verify cannot be combined with output options.');
    console.log(JSON.stringify(verifyApprovedReceipt(), null, 2));
  } else {
    if (!values.output) throw new Error('Rendering requires an explicit --output directory.');
    const tokenIds = values['token-ids'] === undefined ? undefined : normalizeTokenIds(values['token-ids'].split(',').map(value => value.trim()));
    const result = await renderReceipts({ tokenIds, manifest: values.manifest, output: values.output, overwrite: values.overwrite });
    console.log(JSON.stringify({ rendered: result.images.length, output: resolve(values.output), manifest: join(resolve(values.output), 'render-manifest.json') }, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
