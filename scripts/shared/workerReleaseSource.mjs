import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runCheckoutGit } from './checkoutGit.ts';

const dependencies = ['node_modules', 'cloud/workers/api/node_modules', 'cloud/workers/frontend/node_modules',
  'onchain/ethereum/node_modules'];

const releaseInputs = new Set(Object.entries({
  '111k-catalog-v6': ['predecessor-source.json', 'source.json'],
  '111k-catalog-v7': ['batch.json', 'predecessor-source.json', 'source.json'],
  '111k-catalog-v9': ['original-input.json', 'source.json.gz'],
  '111k-catalog-v10': [
    'collection-blocks.json', 'definition.json', 'mainnet-mixed-20261117.journal.json', 'manifest.json.gz',
    'original-input.json', 'owner-supplement.json', 'predecessor-collection-blocks.json',
    'predecessor-owner-supplement.json', 'source.json.gz',
  ],
  '111k-catalog-v17': ['original-input.json', 'source.json.gz'],
  '111k-catalog-v18': ['original-input.json', 'preflight.json'],
  '111k-mainnet-duplicate-correction-2026-11-19': ['definition.json', 'duplicate-painting-groups.csv.gz', 'eligible-egg-media.json'],
  '111k-mainnet-v1/rare-crate-2026-11-12': ['116666.json', 'journal.json'],
  '111k-relic-images-2026-11-11': ['preflight.json'],
  '111k-relic-names-2026-11-11': ['verification.json'],
  '111k-testnet-cleanup-2026-11-08': ['local-artifacts.json'],
  'dmx-mainnet-claim-revocation-v1': ['disabled-ids.json'],
  'dmx-mainnet-v1': ['credential-binding.json', 'deployments.json'],
  'dmx-metadata-v8': ['metadata-manifest.json'],
  'dmx-redemption-v1': ['metadata-manifest.json', 'metadata.json'],
  'dmx-sale-mainnet-v2': ['deployment.json'],
  'dmx-sale-mainnet-v3': ['deployment.json'],
  'dmx-sale-sepolia-v1': ['deployment.json', 'reserved-ids.json'],
  'dmx-sale-sepolia-v2': ['verification.json'],
  'dmx-sepolia-v3': ['collection-deployment.json', 'credential-set.json'],
  'mi-note-cards': ['inventory.json'],
  'mi-note-cards-devnet': ['activation.json', 'inventory.json'],
  'solana-legacy-restoration-2026-12-11': ['completion.json'],
  'solana-legacy-retirement-2026-12-11': ['retirement.json'],
}).flatMap(([directory, files]) => files.map(file => `releases/${directory}/${file}`)));

function isReleaseEvidence(name) {
  return name.startsWith('releases/') && !releaseInputs.has(name) && name !== 'releases/README.md' &&
    !/^releases\/111k-catalog-v[1-9]\d*\/(?:README\.md|verification\.json)$/.test(name);
}

export function checkReleaseImports(root) {
  for (const operation of ['111k-assets', '111k-collection-blocks']) {
    if (lstatSync(join(root, '.cache', operation, 'recovery.json'), { throwIfNoEntry: false })) {
      throw new Error(`Resume the interrupted ${operation} import before releasing the Workers.`);
    }
  }
}

function releaseFiles(root, tree) {
  checkReleaseImports(root);
  const files = (...args) => runCheckoutGit(root, ['ls-files', '-z', '--exclude-standard', ...args]).split('\0').filter(Boolean);
  const includeIgnored = tree === 'copy' ? ['public', 'releases'] : ['public'];
  const names = new Set([...files('--cached', '--others'), ...files('--others', '--ignored', '--', ...includeIgnored)]);
  for (const name of names) {
    if (basename(name) === '.DS_Store' || name.split('/').includes('node_modules') ||
      (tree === 'original' && isReleaseEvidence(name)) ||
      name.startsWith('.operations/') || name === 'cloud/workers/frontend/.env.bundle-scan') names.delete(name);
  }
  return names;
}

function copySource(root, destination) {
  const inputs = new Map();
  for (const name of releaseFiles(root, 'original')) {
    const file = join(root, name);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error(`Expected a regular release input: ${name}`);
    const bytes = readFileSync(file);
    const target = join(destination, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx', mode: Number(stat.mode & 0o777n) });
    inputs.set(name, {
      original: stat.ctimeNs, copy: lstatSync(target, { bigint: true }).ctimeNs,
      digest: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  return inputs;
}

function verifySource(root, inputs, tree) {
  const names = releaseFiles(root, tree);
  for (const name of new Set([...names, ...inputs.keys()])) {
    const expected = inputs.get(name);
    const file = join(root, name);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!expected && !stat) continue;
    if (!expected || !stat?.isFile() || (tree === 'original' && !names.has(name)) ||
      stat.ctimeNs !== expected[tree] || createHash('sha256').update(readFileSync(file)).digest('hex') !== expected.digest) {
      throw new Error(`Source changed during paired Worker validation: ${name}. Restart the release.`);
    }
  }
}

export function snapshotReleaseSource(root) {
  const cache = join(root, 'cloud/workers/api/.cache');
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempDisposableSync(join(cache, 'worker-release-'));
  try {
    const inputs = copySource(root, directory.path);
    runCheckoutGit(directory.path, ['init', '--quiet']);
    for (const name of dependencies) {
      const installed = join(root, name);
      if (existsSync(installed)) symlinkSync(installed, join(directory.path, name), 'dir');
    }
    return {
      path: directory.path,
      verify() {
        verifySource(root, inputs, 'original');
        verifySource(directory.path, inputs, 'copy');
      },
      [Symbol.dispose]() { directory.remove(); },
    };
  } catch (error) {
    directory.remove();
    throw error;
  }
}
