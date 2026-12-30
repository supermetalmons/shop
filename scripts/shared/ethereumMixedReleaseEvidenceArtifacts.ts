import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { ReplacementArtifactScope } from './ethereum111kReplacementArtifacts.ts';
import { MIXED_SOURCE_FAMILIES } from './ethereumMixedSourceFamilies.ts';

export type MixedArtifactOwner = {
  batchId: string; definitionSha256: string; packageSha256?: string; targetVersion: string; targetSha256: string;
};

const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sha = /^[a-f0-9]{64}$/;
// Sepolia summaries can repeat the package's 1.5 MB of labels plus a formatted row per artwork.
const maxPreflightBytes = 1_500_000 + 111_111 * 128 + 128 * 1024;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const checksum = (path: string) => hash('sha256', readFileSync(path));

function directory(path: string) {
  const entry = stat(path);
  assert.ok(!entry || entry.isDirectory(), 'Expected a mixed evidence directory without symlinks.');
  return entry !== undefined;
}

function files(path: string) {
  const names = readdirSync(path).sort();
  for (const name of names) assert.ok(stat(join(path, name))?.isFile(), 'Unexpected directory, symlink or special file in mixed evidence.');
  return names;
}

function receipt(path: string, maxBytes = 128 * 1024): Record<string, any> | undefined {
  const entry = stat(path);
  if (!entry) return;
  assert.ok(entry.isFile() && entry.size <= maxBytes, 'Invalid mixed evidence receipt or symlink.');
  const value = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Invalid mixed evidence receipt.');
  return value;
}

function requireOwner(owners: ReadonlyMap<string, MixedArtifactOwner>, batchId: string) {
  const owner = owners.get(batchId);
  assert.ok(owner && slug.test(batchId) && owner.batchId === batchId && sha.test(owner.definitionSha256) &&
    sha.test(owner.targetSha256) && /^111k-v[1-9]\d{0,8}$/.test(owner.targetVersion) &&
    (owner.packageSha256 === undefined || sha.test(owner.packageSha256)), 'Unverified retired mixed release owner.');
  return owner;
}

function requireWatchdog(watchdog: Record<string, unknown> | undefined, id: string, owner: MixedArtifactOwner) {
  assert.ok(watchdog?.deploymentId === id && watchdog.catalogVersion === owner.targetVersion &&
    watchdog.manifestSha256 === owner.targetSha256 && typeof watchdog.packageSha256 === 'string' && sha.test(watchdog.packageSha256) &&
    (!owner.packageSha256 || owner.packageSha256 === watchdog.packageSha256), 'Mixed watchdog does not belong to the retired release.');
  return watchdog.packageSha256;
}

function checkObservation(path: string, id: string, owner: MixedArtifactOwner) {
  const names = readdirSync(path);
  assert.ok(!names.length || names.some(name => ['tail.stdout.private.log', 'tail.stderr.private.log', 'report.json', 'failure.json'].includes(name)),
    'Unverified mixed observation attempt.');
  for (const name of names) {
    const entry = join(path, name);
    if (name === 'wrangler') {
      if (stat(entry)?.isFile()) continue;
      assert.ok(directory(entry) && files(entry).every(file => /^wrangler-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_\d{3}\.log$/.test(file)),
        'Unrecognized mixed observation Wrangler logs.');
      continue;
    }
    assert.ok(stat(entry)?.isFile(), 'Unexpected directory or symlink in mixed observation.');
    if (name === 'tail.stdout.private.log' || name === 'tail.stderr.private.log') continue;
    assert.ok(name === 'report.json' || name === 'failure.json', 'Unrecognized mixed observation file.');
    const report = receipt(entry);
    assert.ok(report?.version === 1 && report.status === (name === 'report.json' ? 'observed' : 'failed') &&
      typeof report.workerVersionId === 'string' && Number.isSafeInteger(report.afterMs) && report.afterMs > 0 &&
      (report.deploymentId === undefined || report.deploymentId === id) && (report.batchId === undefined || report.batchId === owner.batchId) &&
      (report.chainId === undefined || report.chainId === 11155111), 'Invalid mixed observation result.');
    if (name === 'report.json' || report.watchdog !== undefined) owner.packageSha256 = requireWatchdog(report.watchdog, id, owner);
  }
}

function checkPublicBatch(path: string, id: string, owner: MixedArtifactOwner, preflight: ReturnType<typeof receipt>,
  verification: ReturnType<typeof receipt>) {
  const { batchId, definitionSha256, targetVersion, targetSha256 } = owner;
  const version = Number(targetVersion.slice(6));
  const contents = files(path);
  const expected = new Set(['preflight.json', 'verification.json', 'README.md']);
  const packageSha256 = owner.packageSha256 ?? preflight?.packageSha256 ?? verification?.packageSha256;
  assert.ok((preflight || verification) && typeof packageSha256 === 'string' && sha.test(packageSha256) &&
    [preflight, verification].every(row => !row || row.deploymentId === id && row.chainId === 11155111 &&
      row.batchId === batchId && row.definitionSha256 === definitionSha256 && row.packageSha256 === packageSha256),
  'Retired mixed batch identity changed or is missing.');
  if (verification) {
    assert.ok(verification.registry?.catalogVersion === targetVersion && verification.registry.catalogSha256 === targetSha256 &&
      typeof verification.preflightSha256 === 'string' && sha.test(verification.preflightSha256) &&
      (!preflight || verification.preflightSha256 === checksum(join(path, 'preflight.json'))) &&
      requireWatchdog(verification.scheduler?.watchdog, id, owner) === packageSha256, 'Retired mixed verification changed.');
  }
  if (preflight) {
    const check = (name: string, digest: string) => {
      assert.ok(typeof digest === 'string' && sha.test(digest) &&
        (!contents.includes(name) || checksum(join(path, name)) === digest), 'Mixed batch file checksum changed.');
      expected.add(name);
    };
    const supplied = preflight.supplied;
    assert.ok(preflight.target?.catalogVersion === targetVersion && preflight.target.manifestSha256 === targetSha256 &&
      Array.isArray(supplied) && supplied.length > 0 && supplied.length <= MIXED_SOURCE_FAMILIES.length, 'Invalid mixed batch target or exports.');
    check('original-input.json', preflight.sourceSha256);
    check('collection-blocks.json', preflight.collectionBlocksFileSha256);
    for (const [index, input] of supplied.entries()) {
      const name: string = supplied.length === 1 ? 'supplied-input.json' : 'supplied-input-' + (index + 1) + '.json';
      assert.equal(input?.name, name, 'Unexpected mixed batch export name.');
      check(name, input.sha256);
    }
  }
  if (version < 10 && contents.includes('manifest.json.gz')) {
    expected.add('manifest.json.gz');
    expected.add('source.json.gz');
    const unpack = (file: string) => gunzipSync(readFileSync(join(path, file)), { maxOutputLength: 64 * 1024 * 1024 });
    const manifest = JSON.parse(unpack('manifest.json.gz').toString('utf8'));
    assert.ok(manifest?.catalogVersion === targetVersion && hash('sha256', JSON.stringify(manifest)) === targetSha256 &&
      (!contents.includes('source.json.gz') || manifest.source?.sha256 === hash('sha256', unpack('source.json.gz'))),
    'Historical mixed batch archive changed.');
  }
  assert.ok(contents.every(name => expected.has(name)), 'Unrecognized or unverified mixed batch files.');
  if (contents.includes('README.md')) assert.ok(
    readFileSync(join(path, 'README.md'), 'utf8').startsWith('# 111k Sepolia catalog v' + version + '\n'),
  'Retired mixed release page changed.');
  return packageSha256;
}

export function discoverMixedEvidence(repository: string, old: ReplacementArtifactScope,
  owners: ReadonlyMap<string, MixedArtifactOwner>): string[] {
  repository = resolve(repository);
  const id = old.deploymentId;
  assert.ok(directory(repository) && old.chainId === 11155111 && slug.test(id) && /^0x[0-9a-f]{40}$/.test(old.contractAddress) &&
    !/^0x0{40}$/.test(old.contractAddress) && old.metadataBaseUri === 'https://cdn.mons.shop/111k-sepolia/' + id + '/',
    'Mixed evidence retirement requires a scoped Sepolia deployment.');
  const targets: string[] = [];
  const checked = new Map(owners);
  const releases = join(repository, 'releases');
  if (directory(releases)) for (const name of readdirSync(releases).sort()) {
    const version = /^111k-catalog-v([1-9]\d{0,8})$/.exec(name)?.[1];
    const archive = join(releases, name);
    if (!version || !directory(archive)) continue;
    const targetVersion = '111k-v' + version;
    for (const entry of readdirSync(archive).sort()) {
      const batchId = /^batch-([a-z0-9][a-z0-9-]{0,63})$/.exec(entry)?.[1];
      const path = join(archive, entry);
      if (!batchId || !directory(path)) continue;
      const preflight = receipt(join(path, 'preflight.json'), maxPreflightBytes);
      const verification = receipt(join(path, 'verification.json'));
      if (preflight?.deploymentId !== id && verification?.deploymentId !== id && owners.get(batchId)?.targetVersion !== targetVersion) continue;
      const owner = requireOwner(owners, batchId);
      assert.equal(owner.targetVersion, targetVersion, 'Retired mixed batch is under a different catalog.');
      const packageSha256 = checkPublicBatch(path, id, owner, preflight, verification);
      checked.set(batchId, { ...owner, packageSha256 });
      targets.push(path);
    }
  }
  const operations = join(repository, '.operations');
  const observations = join(operations, 'mixed-observations');
  const deployment = join(observations, id);
  if (directory(operations) && directory(observations) && directory(deployment)) {
    for (const batchId of readdirSync(deployment)) {
      const owner = { ...requireOwner(checked, batchId) };
      const batch = join(deployment, batchId);
      assert.ok(directory(batch), 'Missing mixed observation batch.');
      for (const subdirectory of readdirSync(batch)) {
        const observation = join(batch, subdirectory);
        assert.ok(subdirectory === 'observation' && directory(observation), 'Unrecognized mixed observation directory.');
        for (const attempt of readdirSync(observation)) {
          const path = join(observation, attempt);
          assert.ok(/^cron-[a-zA-Z0-9]{6}$/.test(attempt) && directory(path), 'Unrecognized mixed observation attempt.');
          checkObservation(path, id, owner);
        }
      }
    }
    targets.push(deployment);
  }
  return targets;
}
