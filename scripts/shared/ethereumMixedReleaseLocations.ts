import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { globSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { privateHatchPath } from '../ethereum-metadata/privateHatchPath.ts';
import { syncParentDirectory } from './durableFile.ts';
import { writeJsonOnce } from './durableJsonJournal.ts';

const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;

function directory(root: string, deploymentId: string) {
  assert.match(deploymentId, slug);
  return join(root, '.operations', 'mixed-locations', deploymentId);
}

function ensurePrivate(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && !(stat.mode & 0o077), 'Mixed release locations must be private directories without links.');
}

export function withEthereumMixedReleaseLocationsLock<T>(id: string, root: string, work: () => Promise<T>) {
  const dir = directory(root, id);
  ensurePrivate(dirname(dirname(dir)));
  ensurePrivate(dirname(dir));
  return withMetadataLock(dir + '.lock', work);
}

const filename = (bundle: string) => hash('sha256', bundle) + '.json';

function identity(identityPath: string) {
  const { deploymentId, batchId, chainId, contractAddress, metadataBaseUri } = JSON.parse(readFileSync(identityPath, 'utf8')) ?? {};
  const address = normalizeEthereumAddress(contractAddress);
  const prefix = chainId === 1 ? 'https://cdn.mons.shop/111k/' : 'https://cdn.mons.shop/111k-sepolia/';
  assert.ok((chainId === 1 || chainId === 11155111) &&
    [deploymentId, batchId].every(id => typeof id === 'string' && slug.test(id)) &&
    address && address === contractAddress && !/^0x0{40}$/.test(address) &&
    (metadataBaseUri === prefix || metadataBaseUri === prefix + deploymentId + '/'), 'Invalid mixed release identity.');
  return { chainId, deploymentId };
}

const freezeKey = (root: string, bundle: string) => bundle.startsWith(root + sep) ? relative(root, bundle) : bundle;

export async function trackMixedFreeze(root: string, bundle: string, identityPath: string, temp: string, inputsSha256: string) {
  const { deploymentId } = identity(identityPath);
  const key = freezeKey(root, bundle);
  return withEthereumMixedReleaseLocationsLock(deploymentId, root, async () => {
    const dir = directory(root, deploymentId);
    ensurePrivate(dir);
    const marker = join(dir, hash('sha256', key) + '.freeze');
    const { dev, ino } = lstatSync(temp, { bigint: true });
    writeJsonOnce(marker, { bundle: key, suffix: temp.slice(bundle.length), owner: `${dev}:${ino}`, inputsSha256 });
    return marker;
  });
}

export function recoverMixedFreeze(root: string, bundle: string, inputsSha256?: string) {
  const key = freezeKey(root, bundle);
  for (const name of globSync('.operations/mixed-locations/*/' + hash('sha256', key) + '.freeze', { cwd: root })) {
    const marker = join(root, name);
    const info = lstatSync(marker);
    assert.ok(info.isFile() && info.nlink === 1 && !(info.mode & 0o077) && realpathSync(marker) === marker, 'Invalid input freeze marker.');
    const saved = JSON.parse(readFileSync(marker, 'utf8'));
    assert.ok(saved.bundle === key && /^\.run\.tmp-[a-zA-Z0-9]{6}$/.test(saved.suffix), 'Invalid input freeze location.');
    const temp = bundle + saved.suffix;
    const stat = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    if (stat || inputsSha256) {
      assert.ok(inputsSha256 && saved.inputsSha256 === inputsSha256,
        'Interrupted input freeze. Retry without --write using all original input files in the same order.');
    }
    if (stat) {
      assert.ok(stat.isDirectory() && realpathSync(temp) === temp && saved.owner === `${stat.dev}:${stat.ino}`, 'Input freeze directory changed.');
      const entries = readdirSync(temp, { withFileTypes: true });
      assert.ok(entries.every(entry => entry.isFile() && /^(?:journal|(?:policy|source|gif-receipt|predecessor-source|template-file)-[1-9]\d*)\.json(?:\.gz)?$/.test(entry.name)),
        'Unexpected file in interrupted input freeze.');
      for (const entry of entries) unlinkSync(join(temp, entry.name));
      rmdirSync(temp);
      syncParentDirectory(temp);
    }
    unlinkSync(marker);
  }
}

export async function trackExternalMixedBundle(root: string, bundle: string, identityPath: string) {
  const { chainId, deploymentId } = identity(identityPath);
  if (chainId !== 11155111 || bundle.startsWith(root + sep)) return;
  const path = privateHatchPath(bundle);
  await withEthereumMixedReleaseLocationsLock(deploymentId, root, async () => {
    const dir = directory(root, deploymentId);
    ensurePrivate(dir);
    writeJsonOnce(join(dir, filename(path)), { bundle: path });
  });
}

export function externalMixedBundles(root: string, id: string) {
  const dir = directory(root, id);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  assert.ok(info.isDirectory() && realpathSync(dir) === dir && !(info.mode & 0o077), 'Invalid mixed locations directory.');
  return readdirSync(dir).sort().map(name => {
    const file = join(dir, name);
    assert.ok(!name.endsWith('.freeze'), 'Unfinished mixed input freeze. Retry the original bundle before retirement.');
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 32768 && !(stat.mode & 0o077), 'Invalid mixed location file.');
    const source = readFileSync(file, 'utf8');
    const { bundle } = JSON.parse(source);
    assert.ok(typeof bundle === 'string' && bundle === resolve(bundle) && !bundle.startsWith(root + sep) &&
      filename(bundle) === name && source === JSON.stringify({ bundle }, null, 2) + '\n', 'Mixed bundle location changed.');
    return { file, bundle };
  });
}
