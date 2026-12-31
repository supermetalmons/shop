import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { privateDirectory } from './claimLinks.ts';

const COLLECTION = 'dmx-mainnet-v1';
const COUNT = 777;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type MainnetClaimLinks = {
  version: 1; chainId: 1; collectionKey: 'dmx-mainnet-v1'; contractAddress: null;
  batchId: string; createdAtMs: number; links: { tokenId: number; code: string; url: string }[];
};

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function url(tokenId: number, code: string): string {
  return `https://mons.shop/nfc?code=${code}&tokenId=${tokenId}`;
}

export function mainnetCredentials(manifest: MainnetClaimLinks): { tokenId: number; codeHash: string }[] {
  if (!manifest || manifest.version !== 1 || manifest.chainId !== 1 || manifest.collectionKey !== COLLECTION ||
    manifest.contractAddress !== null || typeof manifest.batchId !== 'string' || !UUID.test(manifest.batchId) ||
    !Number.isSafeInteger(manifest.createdAtMs) || manifest.createdAtMs < 0 ||
    !Array.isArray(manifest.links) || manifest.links.length !== COUNT) throw new Error('Invalid private mainnet claim manifest.');
  const seen = new Set<string>();
  return manifest.links.map((link, index) => {
    if (!link || link.tokenId !== index + 1 || typeof link.code !== 'string' || !UUID.test(link.code) ||
      seen.has(link.code) || link.url !== url(link.tokenId, link.code)) throw new Error('Invalid private mainnet claim link.');
    seen.add(link.code);
    return { tokenId: link.tokenId,
      codeHash: hash(`mons:dmx:mainnet-staging:v1:1:${manifest.batchId}:${link.tokenId}:${link.code}`) };
  });
}

export function mainnetCredentialFingerprint(manifest: MainnetClaimLinks): string {
  const credentials = mainnetCredentials(manifest);
  return hash('mons:dmx:mainnet-staging-set:v1\n' + JSON.stringify({ version: 1, chainId: 1,
    collectionKey: COLLECTION, batchId: manifest.batchId, createdAtMs: manifest.createdAtMs, credentials }));
}

export function mainnetClaimCsv(manifest: MainnetClaimLinks): string {
  mainnetCredentials(manifest);
  return manifest.links.map(link => `${link.url}\n`).join('');
}

function paths(directory: string, root: string) {
  privateDirectory(directory, root, 'existing');
  const manifest = resolve(directory, 'claim-links.private.json');
  const csv = resolve(directory, 'claim-links.private.csv');
  for (const filename of [manifest, csv]) {
    const name = relative(resolve(root), filename);
    const options = { cwd: root, stdio: 'ignore' as const };
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', name], options);
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', name], options);
    if (ignored.status !== 0 || tracked.status !== 1) throw new Error('Mainnet claim files must be ignored and untracked.');
  }
  return { manifest, csv };
}

function exists(filename: string): boolean {
  return lstatSync(filename, { throwIfNoEntry: false }) !== undefined;
}

function readPrivate(filename: string): string {
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
    throw new Error('Mainnet claim files must be regular private files with mode 0600.');
  }
  return readFileSync(filename, 'utf8');
}

function writePrivateOnce(filename: string, contents: string): void {
  if (exists(filename)) {
    if (readPrivate(filename) !== contents) throw new Error('Existing private mainnet claim files conflict.');
    return;
  }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(descriptor, contents); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    linkSync(temporary, filename);
  } finally { unlinkSync(temporary); }
  const parent = openSync(dirname(filename), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function readManifest(filename: string): MainnetClaimLinks {
  let manifest: MainnetClaimLinks;
  try { manifest = JSON.parse(readPrivate(filename)) as MainnetClaimLinks; }
  catch { throw new Error('Cannot read a valid private mainnet claim manifest.'); }
  mainnetCredentials(manifest);
  return manifest;
}

export function restoreMainnetClaimCsv(directory: string, root: string, expectedFingerprint: string): MainnetClaimLinks {
  const files = paths(directory, root);
  const manifest = readManifest(files.manifest);
  if (mainnetCredentialFingerprint(manifest) !== expectedFingerprint) {
    throw new Error('Private mainnet manifest does not match the bound credential set.');
  }
  writePrivateOnce(files.csv, mainnetClaimCsv(manifest));
  return manifest;
}
