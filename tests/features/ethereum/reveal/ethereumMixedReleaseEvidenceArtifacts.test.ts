import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { discoverMixedEvidence, type MixedArtifactOwner } from '../../../../scripts/shared/ethereumMixedReleaseEvidenceArtifacts.ts';

const old = { chainId: 11155111, deploymentId: 'retired', contractAddress: '0x' + 'a'.repeat(40),
  metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/retired/' };
const digest = (value: string) => hash('sha256', value);
const source = '{"paintings/1.png":[1,1]}\n';
const text = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function fixture(t: TestContext, version = 22) {
  const repository = mkdtempSync(join(tmpdir(), 'retirement-evidence-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const manifest = { catalogVersion: '111k-v' + version, source: { sha256: digest(source) } };
  const owner = { batchId: 'test-batch', definitionSha256: digest('definition'), targetVersion: manifest.catalogVersion,
    targetSha256: digest(JSON.stringify(manifest)) };
  const owners = new Map<string, MixedArtifactOwner>([[owner.batchId, owner]]);
  const identity = { deploymentId: old.deploymentId, chainId: old.chainId, batchId: owner.batchId,
    definitionSha256: owner.definitionSha256, packageSha256: digest('package') };
  const watchdog = { deploymentId: old.deploymentId, catalogVersion: owner.targetVersion, manifestSha256: owner.targetSha256,
    registryRevision: 7, catalogRevision: 2, packageSha256: identity.packageSha256 };
  const preflight = { ...identity, target: { catalogVersion: owner.targetVersion, manifestSha256: owner.targetSha256 },
    supplied: [{ name: 'supplied-input.json', sha256: digest(source) }],
    sourceSha256: digest(source), collectionBlocksFileSha256: digest('{}') };
  const verification = { ...identity, preflightSha256: digest(text(preflight)), scheduler: { watchdog },
    registry: { catalogVersion: owner.targetVersion, catalogSha256: owner.targetSha256 } };
  const archive = join(repository, 'releases', '111k-catalog-v' + version);
  const batch = join(archive, 'batch-' + owner.batchId);
  const observations = join(repository, '.operations', 'mixed-observations', old.deploymentId);
  const cron = join(observations, owner.batchId, 'observation', 'cron-aBc123');
  const report = { version: 1, status: 'observed', workerVersionId: '50445edc-496e-44e0-b3b2-de20eccd69fb', afterMs: 101, watchdog };
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  const discover = () => discoverMixedEvidence(repository, old, owners);
  return { repository, manifest, owner, owners, preflight, verification, watchdog, archive, batch, observations, cron, report, write, discover };
}

test('retirement selects only a verified Sepolia batch and its scoped observations, including failed attempts', t => {
  const f = fixture(t);
  const preserved = [
    join(f.archive, 'original-input.json'), join(f.archive, 'batch-original-input.json'),
    join(f.repository, 'exports', 'paintings.json'), join(f.repository, '.operations/mixed-observations/current/other/data'),
  ];
  for (const name of preserved) f.write(name, source);
  for (const deploymentId of ['mainnet-v1', 'current']) {
    const path = join(f.archive, 'batch-' + deploymentId);
    f.write(join(path, 'verification.json'), text({ ...f.verification, deploymentId, chainId: deploymentId === 'current' ? old.chainId : 1 }));
  }
  const preflight = { ...f.preflight, supplied: [1, 2].map(i => ({ name: 'supplied-input-' + i + '.json', sha256: digest(source) })) };
  f.write(join(f.batch, 'preflight.json'), text(preflight));
  f.write(join(f.batch, 'verification.json'), text({ ...f.verification, preflightSha256: digest(text(preflight)) }));
  f.write(join(f.batch, 'README.md'), '# 111k Sepolia catalog v22\n');
  f.write(join(f.batch, 'collection-blocks.json'), '{}');
  for (const name of ['original-input.json', ...preflight.supplied.map(row => row.name)]) f.write(join(f.batch, name), source);
  assert.deepEqual(f.discover(), [f.batch]);
  f.write(join(f.cron, 'report.json'), text(f.report));
  for (const name of ['tail.stdout.private.log', 'tail.stderr.private.log', 'wrangler/wrangler-2026-12-21_14-35-04_333.log']) {
    f.write(join(f.cron, name), 'local log');
  }
  const failed = join(dirname(f.cron), 'cron-D2f4g6');
  f.write(join(failed, 'failure.json'), text({ version: 1, status: 'failed', workerVersionId: f.report.workerVersionId,
    afterMs: 101, observedAtMs: 102, reason: 'timed out' }));
  f.write(join(failed, 'wrangler'), 'log');
  assert.deepEqual(f.discover(), [f.batch, f.observations]);
  for (const name of preserved) assert.equal(readFileSync(name, 'utf8'), source);
});

test('retirement verifies the sixth export and rejects empty or oversized export lists', t => {
  const f = fixture(t);
  const supplied = ['paintings', '3d', 'animated', 'videos', 'relics', 'html'].map((family, i) => {
    const name = `supplied-input-${i + 1}.json`;
    const bytes = text({ [`${family}/1.${family === 'videos' ? 'webp' : 'png'}`]: [640, 480] });
    f.write(join(f.batch, name), bytes);
    return { name, sha256: digest(bytes) };
  });
  const record = (entries: typeof supplied) => {
    const preflight = text({ ...f.preflight, supplied: entries });
    f.write(join(f.batch, 'preflight.json'), preflight);
    f.write(join(f.batch, 'verification.json'), text({ ...f.verification, preflightSha256: digest(preflight) }));
  };
  for (const invalid of [[], [...supplied, { ...supplied[5], name: 'supplied-input-7.json' }]]) {
    record(invalid);
    assert.throws(f.discover, /Invalid mixed batch target or exports/);
  }
  record(supplied);
  assert.deepEqual(f.discover(), [f.batch]);
  f.write(join(f.batch, 'supplied-input-6.json'), '{}');
  assert.throws(f.discover, /checksum changed/);
});

test('partial public evidence requires a matching receipt and checks every surviving input', t => {
  const f = fixture(t);
  f.write(join(f.batch, 'original-input.json'), source);
  assert.throws(f.discover, /identity/);
  f.write(join(f.batch, 'preflight.json'), text(f.preflight));
  assert.deepEqual(f.discover(), [f.batch]);
  f.write(join(f.batch, 'supplied-input.json'), source + ' ');
  assert.throws(f.discover, /checksum/);
  unlinkSync(join(f.batch, 'supplied-input.json'));
  unlinkSync(join(f.batch, 'preflight.json'));
  f.write(join(f.batch, 'verification.json'), text(f.verification));
  assert.throws(f.discover, /unverified/);
  unlinkSync(join(f.batch, 'original-input.json'));
  assert.deepEqual(f.discover(), [f.batch]);
  f.owners.clear();
  assert.throws(f.discover, /Unverified/);
});

test('only the catalog preflight can exceed the normal receipt limit when retiring many blocks', t => {
  const f = fixture(t);
  const blocks = Array.from({ length: 2_000 }, (_, i) => ({ family: 'paintings', collectionBlock: 'Block ' + i, added: 1 }));
  const preflight = text({ ...f.preflight, catalogChanges: { blocks } });
  assert.ok(preflight.length > 128 * 1024);
  f.write(join(f.batch, 'preflight.json'), preflight);
  const proof = { ...f.verification, preflightSha256: digest(preflight) };
  f.write(join(f.batch, 'verification.json'), text(proof));
  assert.deepEqual(f.discover(), [f.batch]);
  f.write(join(f.batch, 'verification.json'), text({ ...proof, blocks }));
  assert.throws(f.discover, /Invalid mixed evidence receipt/);
});

test('retirement rejects contradictory batch ownership, changed checksums and unexpected files before selection', t => {
  const f = fixture(t);
  const path = join(f.batch, 'preflight.json');
  for (const change of [{ chainId: 1 }, { deploymentId: 'current' }, { definitionSha256: digest('different') },
    { batchId: 'another' }, { target: { ...f.preflight.target, catalogVersion: '111k-v9' } }]) {
    f.write(path, text({ ...f.preflight, ...change }));
    assert.throws(f.discover);
  }
  f.write(path, text(f.preflight));
  f.owners.set(f.owner.batchId, { ...f.owner, packageSha256: digest('wrong') });
  assert.throws(f.discover, /identity/);
  f.owners.set(f.owner.batchId, f.owner);
  f.write(join(f.batch, 'verification.json'), text({ ...f.verification, preflightSha256: digest('unrelated') }));
  assert.throws(f.discover, /verification/);
  f.write(join(f.batch, 'verification.json'), text(f.verification));
  const unknown = join(f.batch, 'unrelated.json');
  f.write(unknown, source);
  assert.throws(f.discover, /Unrecognized/);
  unlinkSync(unknown);
  symlinkSync(path, join(f.batch, 'original-input.json'));
  assert.throws(f.discover, /symlink/);
});

test('historical compressed inputs are selected only inside a validated old batch', t => {
  const f = fixture(t, 8);
  f.write(join(f.archive, 'source.json'), source);
  f.write(join(f.batch, 'preflight.json'), text(f.preflight));
  f.write(join(f.batch, 'source.json.gz'), gzipSync(source));
  assert.throws(f.discover, /unverified/);
  f.write(join(f.batch, 'manifest.json.gz'), gzipSync(text(f.manifest)));
  assert.deepEqual(f.discover(), [f.batch]);
  f.write(join(f.batch, 'source.json.gz'), gzipSync('{}'));
  assert.throws(f.discover, /archive changed/);
});

test('observation ownership is checked without inspecting raw logs or requiring a successful attempt', t => {
  const f = fixture(t);
  const log = join(f.cron, 'tail.stderr.private.log');
  f.write(log, 'attempt interrupted before a receipt');
  assert.deepEqual(f.discover(), [f.observations]);
  f.owners.clear();
  assert.throws(f.discover, /Unverified/);
  f.owners.set(f.owner.batchId, f.owner);
  f.write(join(f.batch, 'preflight.json'), text(f.preflight));
  const report = join(f.cron, 'report.json');
  for (const change of [{ deploymentId: 'current' }, { packageSha256: digest('different') }, { manifestSha256: digest('other') }]) {
    f.write(report, text({ ...f.report, watchdog: { ...f.watchdog, ...change } }));
    assert.throws(f.discover, /watchdog/);
  }
  unlinkSync(report);
  f.write(join(f.cron, 'unknown'), 'unrelated');
  assert.throws(f.discover, /Unrecognized/);
  unlinkSync(join(f.cron, 'unknown'));
  symlinkSync(log, join(f.cron, 'tail.stdout.private.log'));
  assert.throws(f.discover, /symlink/);
});

test('a foreign failure, an unowned log or a link to another deployment cannot authorize removal', t => {
  const f = fixture(t);
  const failure = join(f.cron, 'failure.json');
  f.write(failure, text({ version: 1, status: 'failed', deploymentId: 'current', workerVersionId: f.report.workerVersionId, afterMs: 1 }));
  assert.throws(f.discover, /Invalid mixed observation/);
  unlinkSync(failure);
  f.write(join(f.cron, 'wrangler'), 'unknown');
  assert.throws(f.discover, /Unverified/);
  rmSync(f.observations, { recursive: true });
  const replacement = join(dirname(f.observations), 'current');
  mkdirSync(replacement);
  symlinkSync(replacement, f.observations);
  assert.throws(f.discover, /symlink/);
});
