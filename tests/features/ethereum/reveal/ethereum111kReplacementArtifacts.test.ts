import { mockMethod } from '../../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanup111kReplacementArtifacts, uses111kMetadataNamespace, type ReplacementArtifactScope } from '../../../../scripts/shared/ethereum111kReplacementArtifacts.ts';
import { record111kReleaseLocation } from '../../../../scripts/shared/ethereum111kReleaseLocations.ts';
import { trackExternalMixedBundle } from '../../../../scripts/shared/ethereumMixedReleaseLocations.ts';
import { mixedBundleFiles } from '../../../../scripts/ethereum-metadata/mixedReleaseRunJournal.ts';

const old: ReplacementArtifactScope = { deploymentId: 'v16', chainId: 11155111,
  contractAddress: `0x${'16'.repeat(20)}`, metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v16/' };
const current: ReplacementArtifactScope = { deploymentId: 'v17', chainId: 11155111,
  contractAddress: `0x${'17'.repeat(20)}`, metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v17/' };
const manifest = (scope: ReplacementArtifactScope) => ({ chainId: scope.chainId, deploymentId: scope.deploymentId,
  contractAddress: scope.contractAddress, metadataBaseURI: scope.metadataBaseUri });
const retiredRow = (scope: ReplacementArtifactScope = old) => ({ deployment_id: scope.deploymentId, drop_id: '111k_devnet',
  chain_id: scope.chainId, contract_address: scope.contractAddress, metadata_base_uri: scope.metadataBaseUri,
  deployment_block: 1, catalog_version: '111k-v5', template_json: JSON.stringify({ name: '111k', description: '', image: 'image', attributes: [] }),
  template_sha256: 'a'.repeat(64), state: 'paused', revision: 3, created_at_ms: 1, updated_at_ms: 3,
  activated_at_ms: 2, provisioned_at_ms: 1, last_error: null, retired_at_ms: 3, replacement_deployment_id: 'v17' });

function fixture(t: { after: (callback: () => void) => void }, queryRetiredDeployments: (sql: string) => Record<string, unknown>[] = () => [],
  privateRoot: '.cache' | '.operations' = '.cache') {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), '111k-replacement-artifacts-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repositoryRoot = path.join(directory, 'repository');
  const homeRoot = path.join(directory, 'home');
  fs.mkdirSync(repositoryRoot); fs.mkdirSync(homeRoot);
  const write = (name: string, value: unknown, root = repositoryRoot) => {
    const filename = path.join(root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename, typeof value === 'string' ? value : JSON.stringify(value));
    return filename;
  };
  const releaseDirectory = path.join(repositoryRoot, `${privateRoot}/111k-v17-release/contract`);
  write('.gitignore', '.cache/\n.operations/\nonchain/ethereum/.local/\n');
  write(`${privateRoot}/111k-v17-release/contract/manifest.json`, { ...manifest(current), previousContract: old.contractAddress });
  const signedJournal = write(`${privateRoot}/111k-v17-release/contract/transactions.private.json`, { previousContract: old.contractAddress, signed: 'preserve-current' });
  write('releases/111k-sepolia-v16/deployment.json', manifest(old));
  write('releases/111k-sepolia-v16/README.md', '# Old release\n');
  write(`${privateRoot}/111k-v16-release/contract/manifest.json`, manifest(old));
  write(`${privateRoot}/111k-v16-release/contract/transactions.private.json`, { signed: 'old' });
  write('.cache/111k-metadata/v16/upload-sepolia-test.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v16/' });
  write('.cache/111k-metadata/v16/1.json', { image: 'public' });
  write('.cache/111k-metadata/v17/upload-sepolia-test.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v17/' });
  const newMetadata = write('.cache/111k-metadata/v17/1.json', { image: 'current' });
  write('.mons-shop-backups/ethereum111k/old.json', { scope: { chainId: old.chainId, contractAddress: old.contractAddress }, rows: ['old'] }, homeRoot);
  const mainnet = write('.mons-shop-backups/ethereum111k/mainnet.json', { scope: { chainId: 1, contractAddress: old.contractAddress } }, homeRoot);
  const newBackup = write('.mons-shop-backups/ethereum111k/current.json', { scope: { chainId: current.chainId, contractAddress: current.contractAddress } }, homeRoot);
  const unrelated = write('onchain/ethereum/.local/pre111k-mainnet-v2/manifest.json', { previousContract: old.contractAddress });
  write('README.md', '[Previous deployment](releases/111k-sepolia-v16/README.md)\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']); git(['remote', 'add', 'origin', 'https://github.com/supermetalmons/shop.git']);
  git(['add', '.gitignore', 'README.md', 'releases']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture']);
  const context = { oldDeployment: old, newDeployment: current, journalPath: path.join(releaseDirectory, 'cleanup-finalization.json') };
  const authorize = (plan: { planPath: string; planSha256: string }, cleanupContext = context) => {
    const cleanupDirectory = path.dirname(cleanupContext.journalPath);
    const frozen = JSON.parse(fs.readFileSync(path.join(cleanupDirectory, 'manifest.json'), 'utf8'));
    fs.writeFileSync(cleanupContext.journalPath, JSON.stringify({ version: 2, kind: '111k-replacement-cleanup', backendVerifiedAtMs: 1,
      oldDeployment: cleanupContext.oldDeployment, newDeployment: cleanupContext.newDeployment, release: { releaseDirectory: cleanupDirectory,
        manifestSha256: createHash('sha256').update(`${JSON.stringify(frozen, null, 2)}\n`).digest('hex') },
      artifacts: { planPath: plan.planPath, planSha256: plan.planSha256 } }));
  };
  const run = async (write = false) => {
    if (write && !fs.existsSync(context.journalPath)) authorize(await cleanup111kReplacementArtifacts(context, { repositoryRoot, homeRoot, queryRetiredDeployments }));
    return cleanup111kReplacementArtifacts(context, { repositoryRoot, homeRoot, write, queryRetiredDeployments });
  };
  return { repositoryRoot, homeRoot, releaseDirectory, context, run, authorize, write, git, signedJournal, newMetadata, mainnet, newBackup, unrelated };
}

test('replacement artifact planning is scoped and application removes only approved old evidence', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.signedJournal);
  const document = path.join(f.repositoryRoot, 'README.md');
  fs.chmodSync(document, 0o640);
  const planned = await f.run();
  assert.equal(planned.planned, true);
  assert.equal(planned.complete, false);
  assert.equal(planned.targets, 4);
  const plan = JSON.parse(fs.readFileSync(planned.planPath, 'utf8')) as {
    artifacts: Array<{ index: string; sha256: string }>;
    documents: Array<{ path: string; after: string }>;
  };
  assert.equal(fs.statSync(planned.planPath).mode & 0o777, 0o600);
  for (const artifact of plan.artifacts) {
    const filename = path.join(f.releaseDirectory, artifact.index);
    assert.equal(createHash('sha256').update(fs.readFileSync(filename)).digest('hex'), artifact.sha256);
    assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
  }
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/deployment.json')));
  const complete = await f.run(true);
  assert.equal(complete.complete, true);
  assert.equal(complete.planPath, planned.planPath);
  assert.equal(complete.planSha256, planned.planSha256);
  assert.deepEqual(fs.readFileSync(f.signedJournal), before);
  for (const file of [f.newMetadata, f.mainnet, f.newBackup, f.unrelated]) assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(path.join(f.repositoryRoot, 'README.md'), 'utf8'),
    /https:\/\/github\.com\/supermetalmons\/shop\/blob\/[0-9a-f]{40}\/releases\/111k-sepolia-v16\/README.md/);
  assert.equal(fs.statSync(document).mode & 0o777, 0o640 & ~process.umask());
  assert.equal(createHash('sha256').update(fs.readFileSync(document)).digest('hex'),
    plan.documents.find(change => change.path === 'README.md')?.after);
  assert.equal(fs.readdirSync(f.releaseDirectory).filter(name => name.endsWith('.jsonl')).length, 0);
  assert.equal((await f.run(true)).complete, true);
});

test('operations retirement removes the full old release parent and preserves unrelated private evidence', async t => {
  const f = fixture(t, undefined, '.operations');
  const oldParent = '.operations/111k-v16-release';
  f.write(`${oldParent}/published-metadata/1.json`, { image: 'old' });
  f.write(`${oldParent}/recovery/snapshot.json`, { scope: old });
  const protectedFiles = [f.signedJournal, f.newMetadata, f.mainnet, f.unrelated,
    f.write('.operations/111k-v17-release/published-metadata/1.json', { image: 'current' }),
    f.write('.operations/111k-mainnet-v1-release/contract/manifest.json', { ...manifest(old), chainId: 1 }),
    f.write('.operations/pre111k-mainnet-v2/transactions.private.json', { signed: 'pre111k' }),
    f.write('.operations/unrelated-audit/evidence.json', { previousContract: old.contractAddress }),
  ];
  const before = protectedFiles.map(filename => fs.readFileSync(filename));
  await record111kReleaseLocation(path.join(f.repositoryRoot, oldParent, 'contract'), old,
    { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot });
  const planned = await f.run();
  const plan = JSON.parse(fs.readFileSync(planned.planPath, 'utf8'));
  assert.deepEqual(plan.artifacts.filter((target: { path: string }) => target.path.startsWith('.operations/'))
    .map((target: { path: string }) => target.path), [oldParent]);
  assert.equal(planned.targets, 4);
  assert.equal((await f.run(true)).complete, true);
  assert.equal(fs.existsSync(path.join(f.repositoryRoot, oldParent)), false);
  for (const [index, filename] of protectedFiles.entries()) assert.deepEqual(fs.readFileSync(filename), before[index]);
  assert.equal((await f.run(true)).complete, true);
  f.write(`${oldParent}/contract/manifest.json`, manifest(old));
  await assert.rejects(f.run(), /Retired artifacts reappeared/);
});

test('interrupted per-file deletion resumes from checksum-proven remaining files', async t => {
  const f = fixture(t);
  const planned = await f.run();
  const original = fs.unlinkSync;
  let removed = 0;
  const mocked = mockMethod(t, fs, 'unlinkSync', filename => {
    if (String(filename).includes('releases/111k-sepolia-v16')) {
      if (++removed === 2) throw new Error('Fixture interrupted deletion');
    }
    original(filename);
  });
  await assert.rejects(f.run(true), /Fixture interrupted deletion/);
  mocked.mock.restore();
  assert.equal(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/README.md')), false);
  const result = await f.run(true);
  assert.equal(result.complete, true);
  assert.equal(result.planSha256, planned.planSha256);
  assert.ok(fs.existsSync(f.signedJournal));
});

test('retirement plans, prunes and verifies only the superseded mixed definitions and journals', async t => {
  const f = fixture(t);
  const release = (deployment: ReplacementArtifactScope, batchId: string) => {
    const descriptor = { catalogVersion: '111k-v10', manifestSha256: 'a'.repeat(64) };
    return { ...deployment, version: 2, batchId, deploymentBlock: 1, originCatalogVersion: '111k-v10',
      predecessor: descriptor, target: descriptor, sourceSha256: 'b'.repeat(64), collectionBlocksSha256: 'c'.repeat(64),
      ownerSupplementSha256: 'd'.repeat(64), groups: [], ordinaryCount: 1 };
  };
  const mainnet = release({ ...old, chainId: 1, deploymentId: 'mainnet-v1', metadataBaseUri: 'https://cdn.mons.shop/111k/' }, 'mainnet-batch');
  const replacement = release(current, 'v17-batch');
  const retired = release(old, 'v16-batch');
  const entries = [retired, mainnet, release(old, 'v16-second'), replacement];
  const registry = f.write('shared/ethereum/mixedAllocationReleases.json', entries);
  const journal = (entry: typeof retired) => f.write(`.operations/${entry.deploymentId}/${entry.batchId}.journal.json`, {
    deploymentId: entry.deploymentId, batchId: entry.batchId, chainId: entry.chainId, contractAddress: entry.contractAddress,
    metadataBaseUri: entry.metadataBaseUri, deploymentBlock: entry.deploymentBlock, sourceSha256: entry.sourceSha256,
    predecessorVersion: entry.predecessor.catalogVersion, predecessorSha256: entry.predecessor.manifestSha256,
    targetVersion: entry.target.catalogVersion, targetSha256: entry.target.manifestSha256,
    definitionSha256: createHash('sha256').update(JSON.stringify(entry)).digest('hex'), expectedRevision: 3, sourceCatalogRevision: 1,
  });
  const oldJournal = journal(retired);
  const keep = [journal(mainnet), journal(replacement), f.newMetadata,
    f.write('scripts/ethereum-metadata/reveal-assets/111k_devnet/source.json', { shared: true })];
  const before = keep.map(filename => fs.readFileSync(filename));
  const planned = await f.run();
  assert.ok(fs.existsSync(oldJournal));
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), entries);
  const extra = release(current, 'v17-second');
  f.write('shared/ethereum/mixedAllocationReleases.json', entries.map(row => row === retired ? { ...row, ordinaryCount: 2 } : row));
  await assert.rejects(f.run(true), /Retired mixed releases changed after artifact planning/);
  assert.ok(fs.existsSync(oldJournal));
  f.write('shared/ethereum/mixedAllocationReleases.json', [...entries, extra]);
  const unlink = fs.unlinkSync;
  const interrupted = mockMethod(t, fs, 'unlinkSync', filename => {
    if (filename === oldJournal) throw new Error('Interrupted mixed journal removal');
    unlink(filename);
  });
  await assert.rejects(f.run(true), /Interrupted mixed journal removal/);
  interrupted.mock.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), [mainnet, replacement, extra]);
  assert.ok(fs.existsSync(oldJournal));
  const completed = await f.run(true);
  assert.equal(completed.complete, true);
  assert.equal(completed.planSha256, planned.planSha256);
  assert.equal(fs.existsSync(path.dirname(oldJournal)), false);
  for (const [index, filename] of keep.entries()) assert.deepEqual(fs.readFileSync(filename), before[index]);
  assert.equal((await f.run()).complete, true);
  journal(retired);
  await assert.rejects(f.run(), /Retired artifacts reappeared/);
  fs.unlinkSync(oldJournal);
  f.write('shared/ethereum/mixedAllocationReleases.json', entries);
  await assert.rejects(f.run(), /Retired mixed releases reappeared/);
});

async function mixedFixture(t: Parameters<typeof fixture>[0], external = false) {
  const f = fixture(t);
  const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const checksum = (file: string) => digest(fs.readFileSync(file));
  const target = { catalogVersion: '111k-v22', manifestSha256: 'a'.repeat(64) };
  const batchId = 'v16-batch';
  const definition = { ...old, version: 2, batchId, deploymentBlock: 1, originCatalogVersion: target.catalogVersion,
    predecessor: target, target, sourceSha256: digest('source'), collectionBlocksSha256: 'c'.repeat(64),
    ownerSupplementSha256: 'd'.repeat(64), groups: [], ordinaryCount: 1 };
  const pkg = { version: 1, definition };
  const definitionSha256 = digest(JSON.stringify(definition)), packageSha256 = digest(JSON.stringify(pkg));
  const identity = { ...old, batchId, definitionSha256, packageSha256 };
  const binding = { ...identity, targetVersion: target.catalogVersion, targetSha256: target.manifestSha256 };
  const parent = external ? f.homeRoot : path.join(f.repositoryRoot, '.operations');
  const bundle = path.join(parent, 'work', 'prepared');
  const write = (file: string, value: unknown) => f.write(path.basename(file), value, path.dirname(file));
  const source = write(path.join(parent, 'work', 'supplied-export.json'), 'source');
  const journal = external ? path.join(parent, 'journals', 'approval.json') :
    path.join(parent, old.deploymentId, batchId + '.journal.json');
  const registry = f.write('shared/ethereum/mixedAllocationReleases.json', [definition]);
  const prepared = mixedBundleFiles.map(name => {
    const file = write(path.join(bundle, name), name === 'definition.json' ? definition : name === 'catalog-package.json' ? pkg : 'source');
    return [name, checksum(file)];
  });
  const run = bundle + '.run';
  const inputs = [{ kind: 'source', gzip: false, sha256: checksum(source) }];
  const review = { definitionSha256, packageSha256, bundleSha256: digest(JSON.stringify([inputs, prepared])) };
  const frozen = write(path.join(run, 'source-1.json'), 'source');
  write(path.join(run, 'journal.json'), { version: 1, inputs, review, approval: { expectedRevision: 3, sourceCatalogRevision: 1, journal },
    promotionMedia: { definitionSha256, checkedAt: new Date().toISOString(), mediaObjects: 1, traitSources: 1 }, staged: packageSha256 });
  write(journal, { ...binding, expectedRevision: 3, sourceCatalogRevision: 1 });
  const watchdog = { deploymentId: old.deploymentId, packageSha256, ...target, registryRevision: 6, catalogRevision: 2 };
  const proof = write(journal + '.verified.json', { watchdog, catalogRevision: 2 });
  const acknowledgment = write(journal + '.acknowledged.json', { deploymentId: old.deploymentId, batchId, packageSha256,
    expectedRevision: 3, catalogRevision: 2, checkpointSha256: checksum(proof) });
  const location = path.join(f.repositoryRoot, '.operations/mixed-locations', old.deploymentId);
  if (external) await trackExternalMixedBundle(f.repositoryRoot, bundle, path.join(bundle, 'definition.json'));
  const observation = '.operations/mixed-observations/v16/v16-batch/observation/cron-012abc/';
  const log = f.write(observation + 'tail.stdout.private.log', 'private fixture');
  f.write(observation + 'report.json', { version: 1, status: 'observed', workerVersionId: 'local', afterMs: 123, watchdog });
  const shared = 'releases/111k-catalog-v22/';
  const publicBatch = shared + 'batch-' + batchId + '/';
  const preflight = f.write(publicBatch + 'preflight.json', { ...identity, target, sourceSha256: checksum(source),
    collectionBlocksFileSha256: digest('blocks'), supplied: [{ name: 'supplied-input.json', sha256: checksum(source) }] });
  f.write(publicBatch + 'verification.json', { ...identity, preflightSha256: checksum(preflight),
    registry: { catalogVersion: target.catalogVersion, catalogSha256: target.manifestSha256 }, scheduler: { watchdog } });
  f.write(publicBatch + 'original-input.json', 'source');
  f.write(publicBatch + 'supplied-input.json', 'source');
  f.write(publicBatch + 'collection-blocks.json', 'blocks');
  f.write(publicBatch + 'README.md', '# 111k Sepolia catalog v22\n');
  const keep = [source, f.write(shared + 'original-input.json', 'shared'), f.write(shared + 'source.json.gz', 'shared'),
    f.write(shared + 'verification.json', { deploymentId: 'mainnet-v1' }), f.write(shared + 'batch-other/verification.json', { deploymentId: current.deploymentId }),
    f.write('.operations/mixed-observations/v17/keep', 'current'), f.signedJournal, f.mainnet];
  return { ...f, registry, journal, proof, acknowledgment, bundle, runDirectory: run, frozen, location, log, preflight, keep };
}

for (const external of [false, true]) test('retirement removes ' + (external ? 'registered external' : 'nested legacy') +
  ' mixed outputs, resumes partial deletion and preserves originals and shared catalogs', async t => {
  const f = await mixedFixture(t, external);
  const before = f.keep.map(file => fs.readFileSync(file));
  const plan = await f.run();
  const removed = [f.bundle, f.runDirectory, f.journal, f.proof, f.acknowledgment, f.log, path.dirname(f.preflight)];
  for (const file of removed) assert.ok(fs.existsSync(file));
  const unlink = fs.unlinkSync;
  const interrupted = mockMethod(t, fs, 'unlinkSync', file => {
    if (file === f.acknowledgment) throw new Error('Test interruption');
    unlink(file);
  });
  await assert.rejects(f.run(true), /Test interruption/);
  interrupted.mock.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry, 'utf8')), []);
  assert.equal(fs.existsSync(f.journal), false);
  const finish = await f.run(true);
  assert.equal(finish.planSha256, plan.planSha256);
  assert.equal(finish.complete, true);
  for (const file of [...removed, f.location]) assert.equal(fs.existsSync(file), false, file);
  for (const [index, file] of f.keep.entries()) assert.deepEqual(fs.readFileSync(file), before[index]);
  assert.equal((await f.run()).complete, true);
  fs.mkdirSync(path.dirname(f.acknowledgment), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f.acknowledgment, '{}');
  await assert.rejects(f.run(), /reappeared/);
});

test('retirement rejects a changed receipt, frozen input, or busy runner before removing anything', async t => {
  const f = await mixedFixture(t);
  const receipt = fs.readFileSync(f.acknowledgment);
  fs.writeFileSync(f.acknowledgment, JSON.stringify({ ...JSON.parse(receipt.toString()), deploymentId: 'v17' }));
  await assert.rejects(f.run(), /acknowledgment/);
  fs.writeFileSync(f.acknowledgment, receipt);
  await f.run();
  const lock = f.runDirectory + '.lock';
  fs.mkdirSync(lock);
  await assert.rejects(f.run(true), /operation lock/);
  fs.rmdirSync(lock);
  fs.writeFileSync(f.frozen, 'changed');
  await assert.rejects(f.run(true), /changed artifact/);
  assert.equal(JSON.parse(fs.readFileSync(f.registry, 'utf8')).length, 1);
  for (const file of [f.log, f.journal, f.preflight, ...f.keep]) assert.ok(fs.existsSync(file));
});

test('an unbound plan cannot substitute an identical unrelated private file for a frozen export', async t => {
  const f = await mixedFixture(t);
  const { planPath } = await f.run();
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const original = f.keep[0];
  const target = plan.artifacts.find((entry: { path: string }) => entry.path === f.frozen);
  assert.ok(target);
  Object.assign(target, { path: original, binding: { kind: 'journal', base: original } });
  fs.writeFileSync(planPath, JSON.stringify(plan));
  await assert.rejects(f.run(true), /targets changed after planning/);
  assert.equal(fs.readFileSync(original, 'utf8'), 'source');
  assert.equal(fs.readFileSync(f.frozen, 'utf8'), 'source');
  assert.ok(fs.existsSync(f.log));
});

test('retirement finds interrupted runs and ignores an abandoned approval that proposed the successful batch’s journal', async t => {
  const f = await mixedFixture(t);
  const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  const interrupted = '.operations/december.run/stopped.run/';
  const policy = JSON.stringify({ ...old, batchId: 'stopped' });
  f.write(interrupted + 'policy-1.json', policy);
  f.write(interrupted + 'source-2.json', 'frozen');
  const journal = f.write(interrupted + 'journal.json', { version: 1, inputs: [
    { kind: 'policy', gzip: false, sha256: digest(policy) },
    { kind: 'source', gzip: false, sha256: digest('frozen') },
  ] });
  const [installed] = JSON.parse(fs.readFileSync(f.registry, 'utf8'));
  const draft = path.join(f.repositoryRoot, '.operations/draft');
  fs.cpSync(f.bundle, draft, { recursive: true });
  fs.cpSync(f.runDirectory, draft + '.run', { recursive: true });
  const definition = { ...installed, ordinaryCount: 2 };
  const pkg = { version: 1, definition };
  f.write('.operations/draft/definition.json', definition);
  f.write('.operations/draft/catalog-package.json', pkg);
  const { inputs, review } = JSON.parse(fs.readFileSync(path.join(f.runDirectory, 'journal.json'), 'utf8'));
  const definitionSha256 = digest(JSON.stringify(definition));
  const packageSha256 = digest(JSON.stringify(pkg));
  const bundleSha256 = digest(JSON.stringify([inputs, mixedBundleFiles.map(name => [name, digest(fs.readFileSync(path.join(draft, name)))])]));
  f.write('.operations/draft.run/journal.json', { version: 1, inputs, review: { ...review, definitionSha256, packageSha256, bundleSha256 },
    approval: { expectedRevision: 2, sourceCatalogRevision: 1, journal: f.journal } });
  assert.ok((await f.run(true)).complete);
  for (const file of [path.dirname(journal), draft, draft + '.run', f.bundle, f.preflight]) assert.ok(!fs.existsSync(file));
  for (const file of f.keep) assert.ok(fs.existsSync(file));
});

test('planning leaves unrelated bundle files and foreign release evidence outside the deletion set', async t => {
  const f = await mixedFixture(t);
  const keep = [
    f.write('.operations/work/prepared/input-from-artist.json', 'original'),
    f.write('.operations/work/prepared.run/private-notes.txt', 'keep'),
    f.write('.operations/foreign/definition.json', current),
    f.write('.operations/foreign.run/journal.json', { private: true }),
  ];
  const before = keep.map(file => fs.readFileSync(file));
  assert.equal((await f.run(true)).complete, true);
  for (const [index, file] of keep.entries()) assert.deepEqual(fs.readFileSync(file), before[index]);
  assert.ok(!fs.existsSync(f.frozen));
  assert.ok(!fs.existsSync(f.proof));
  assert.ok(!fs.existsSync(f.log));
});

test('changed, injected and symlinked old artifacts abort before any deletion', async t => {
  const f = fixture(t);
  await f.run();
  const oldMetadata = path.join(f.repositoryRoot, '.cache/111k-metadata/v16/1.json');
  const original = fs.readFileSync(oldMetadata);
  fs.writeFileSync(oldMetadata, '{"image":"changed"}');
  await assert.rejects(f.run(true), /Unapproved or changed artifact/);
  fs.writeFileSync(oldMetadata, original);
  const unknown = f.write('.cache/111k-metadata/v16/new.json', '{}');
  await assert.rejects(f.run(true), /Unapproved or changed artifact/);
  fs.unlinkSync(unknown);
  fs.symlinkSync(f.newMetadata, unknown);
  await assert.rejects(f.run(true), /Refusing artifact symlink/);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/deployment.json')));
});

test('artifact deletion requires the verified backend journal and immutable plan binding', async t => {
  const f = fixture(t);
  const planned = await f.run();
  const apply = () => cleanup111kReplacementArtifacts(f.context, { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot, write: true });
  await assert.rejects(apply(), /Backend verification journal/);
  f.authorize(planned);
  const journal = JSON.parse(fs.readFileSync(f.context.journalPath, 'utf8'));
  fs.writeFileSync(f.context.journalPath, JSON.stringify({ ...journal, backendVerifiedAtMs: undefined }));
  await assert.rejects(apply(), /Backend verification is required/);
  fs.writeFileSync(f.context.journalPath, JSON.stringify(journal));
  const plan = JSON.parse(fs.readFileSync(planned.planPath, 'utf8'));
  fs.writeFileSync(planned.planPath, JSON.stringify({ ...plan, createdAt: 'changed' }));
  await assert.rejects(apply(), /Artifact plan changed after backend verification/);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/deployment.json')));
});

test('mainnet, current, forged predecessor and nested replacement scopes are rejected', async t => {
  const f = fixture(t);
  const options = { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot, write: true };
  await assert.rejects(cleanup111kReplacementArtifacts({ ...f.context, oldDeployment: { ...old, chainId: 1 } }, options), /Only Sepolia/);
  await assert.rejects(cleanup111kReplacementArtifacts({ ...f.context, oldDeployment: current }, options), /protected/);
  await assert.rejects(cleanup111kReplacementArtifacts({ ...f.context,
    oldDeployment: { ...old, contractAddress: `0x${'55'.repeat(20)}` } }, options), /Frozen predecessor/);
  const nested = path.join(f.repositoryRoot, '.cache/111k-v16-release/new');
  f.write('.cache/111k-v16-release/new/manifest.json', { ...manifest(current), previousContract: old.contractAddress });
  await assert.rejects(cleanup111kReplacementArtifacts({ ...f.context, journalPath: path.join(nested, 'cleanup-finalization.json') }, options),
    /contains the replacement release directory/);
  assert.ok(fs.existsSync(f.signedJournal));
});

test('runtime dependencies and links without Git provenance stop retirement planning', async t => {
  const f = fixture(t);
  const runtime = f.write('src/artwork.ts', 'export const source = "releases/111k-sepolia-v16/deployment.json";');
  await assert.rejects(f.run(), /still required by src\/artwork.ts/);
  fs.unlinkSync(runtime);
  const untracked = f.write('releases/111k-sepolia-v16/uncommitted.json', '{}');
  f.write('README.md', '[Latest report](releases/111k-sepolia-v16/uncommitted.json)\n');
  await assert.rejects(f.run(), /absent from Git history/);
  assert.ok(fs.existsSync(untracked));
});

test('shared metadata cache publications remain intact and unknown backup identities fail closed', async t => {
  const f = fixture(t);
  f.write('.cache/111k-metadata/v16/upload-mainnet-test.json', { network: 'mainnet', bucket: 'cdn-mons-shop', prefix: '111k/mainnet-v1/' });
  const invalid = f.write('.mons-shop-backups/ethereum111k/unknown.json', { rows: [] }, f.homeRoot);
  await assert.rejects(f.run(), /Unknown backup identity/);
  fs.unlinkSync(invalid);
  const plan = await f.run();
  assert.deepEqual(plan.preservedShared, ['.cache/111k-metadata/v16']);
  assert.equal(plan.targets, 3);
  assert.equal((await f.run(true)).complete, true);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-metadata/v16/1.json')));
});

for (const evidence of ['root-report', 'journal', 'snapshot', 'interrupted-snapshot'] as const) {
  test(`mainnet ${evidence} ownership preserves a shared metadata cache`, async t => {
    const f = fixture(t);
    const directory = '.cache/111k-metadata/v16';
    let protectedFile: string;
    if (evidence === 'root-report') {
      f.write(`${directory}/upload-mainnet.json`, { network: 'mainnet', bucket: 'cdn-mons-shop', prefix: '111k/' });
      protectedFile = f.write(`${directory}/snapshots/mainnet/objects.jsonl.gz`, 'mainnet rollback bytes');
    } else if (evidence === 'journal') {
      protectedFile = f.write(`${directory}/uploads/mainnet.jsonl`, `${JSON.stringify({ version: 1,
        network: 'mainnet', bucket: 'cdn-mons-shop', sourceHash: 'a'.repeat(64) })}\n`);
    } else {
      if (evidence === 'snapshot') f.write(`${directory}/snapshots/mainnet/manifest.json`, {
        network: 'mainnet', prefix: '111k/', destination: { bucket: 'cdn-mons-shop' },
      });
      protectedFile = f.write(`${directory}/snapshots/mainnet/objects.jsonl.gz${evidence === 'interrupted-snapshot' ? '.partial' : ''}`,
        'mainnet snapshot bytes');
    }
    const before = fs.readFileSync(protectedFile);
    const planned = await f.run();
    assert.deepEqual(planned.preservedShared, [directory]);
    assert.equal(planned.targets, 3);
    assert.equal((await f.run(true)).complete, true);
    assert.deepEqual(fs.readFileSync(protectedFile), before);
  });
}

test('old-only publication journals permit cleanup while unproven journal evidence blocks it', async t => {
  const f = fixture(t);
  const journal = f.write('.cache/111k-metadata/v16/uploads/sepolia-old.jsonl', `${JSON.stringify({ version: 1,
    network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v16/', sourceHash: 'a'.repeat(64) })}\n`);
  assert.equal((await f.run()).targets, 4);
  fs.writeFileSync(journal, '{"network":"mainnet"');
  await assert.rejects(f.run(true), /Unapproved or changed artifact/);
  assert.ok(fs.existsSync(journal));

  const incomplete = fixture(t);
  incomplete.write('.cache/111k-metadata/v16/uploads/mainnet.jsonl', '{"network":"mainnet"');
  await assert.rejects(incomplete.run(), /Incomplete publication journal header/);
  const unknown = fixture(t);
  unknown.write('.cache/111k-metadata/v16/other-backup/mainnet/objects.jsonl.gz.partial', 'unknown snapshot');
  await assert.rejects(unknown.run(), /Unknown metadata cache directory ownership/);
});

test('retained historical cleanup evidence is not a runtime dependency', async t => {
  const f = fixture(t);
  const history = JSON.parse(fs.readFileSync(new URL('../../../../releases/111k-testnet-cleanup-2026-11-08/local-artifacts.json', import.meta.url), 'utf8'));
  f.write('releases/111k-testnet-cleanup-2026-11-08/local-artifacts.json', history);
  assert.equal((await f.run()).planned, true);
  f.write('shared/runtime-assets.json', { directory: '.cache/111k-v16-release' });
  await assert.rejects(f.run(true), /still required by shared\/runtime-assets.json/);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-v16-release/contract/manifest.json')));
});

test('trusted root aliases are canonicalized while descendant symlinks remain forbidden', async t => {
  const f = fixture(t);
  const alias = path.join(path.dirname(f.repositoryRoot), 'root-alias');
  fs.symlinkSync(path.dirname(f.repositoryRoot), alias, 'dir');
  const context = { ...f.context, journalPath: path.join(alias, 'repository/.cache/111k-v17-release/contract/cleanup-finalization.json') };
  const options = { repositoryRoot: path.join(alias, 'repository'), homeRoot: path.join(alias, 'home') };
  const planned = await cleanup111kReplacementArtifacts(context, options);
  assert.equal(planned.planPath, path.join(f.releaseDirectory, 'cleanup-artifacts.json'));
  f.authorize(planned);
  assert.equal((await cleanup111kReplacementArtifacts(context, { ...options, write: true })).complete, true);
  assert.ok(fs.existsSync(f.signedJournal));

  const second = fixture(t);
  const actualManifest = path.join(second.releaseDirectory, 'manifest.json');
  fs.renameSync(actualManifest, `${actualManifest}.real`);
  fs.symlinkSync(`${actualManifest}.real`, actualManifest);
  await assert.rejects(second.run(), /Refusing artifact symlink/);
});

test('standard QA caches require matching old release evidence', async t => {
  const f = fixture(t);
  for (const [local, published] of [['verification.json', 'scene-verification.json'], ['ui-verification.json', 'scene-ui-verification.json'],
    ['interactive-verification.json', 'scene-interactive-verification.json']]) {
    f.write(`.cache/111k-v16-scenes/${local}`, { checked: true, local });
    f.write(`releases/111k-sepolia-v16/${published}`, { checked: true, local });
  }
  const report = { contractAddress: old.contractAddress, configurations: [{ metadataBaseUri: old.metadataBaseUri }] };
  f.write('.cache/111k-v16-live-ui/verification.json', report);
  f.write('releases/111k-sepolia-v16/live-ui-verification.json', report);
  const changed = f.write('.cache/111k-v16-scenes/verification.json', { changed: true });
  await assert.rejects(f.run(), /does not match scoped release evidence/);
  fs.writeFileSync(changed, JSON.stringify({ checked: true, local: 'verification.json' }));
  const plan = await f.run();
  assert.equal(plan.targets, 6);
  assert.equal((await f.run(true)).complete, true);
  assert.equal(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-v16-scenes')), false);
});

test('scoped local deployment and backup layouts retire without touching mainnet siblings', async t => {
  const f = fixture(t);
  f.write('onchain/ethereum/.local/111k-sepolia-v16/manifest.json', manifest(old));
  f.write('.mons-shop-backups/ethereum111k-acceptance/old.json', { chainId: old.chainId, oldContract: old.contractAddress }, f.homeRoot);
  f.write('.mons-shop-backups/111k-metadata/old/sepolia/manifest.json', { network: 'sepolia', prefix: '111k-sepolia/v16/' }, f.homeRoot);
  f.write('.mons-shop-backups/111k-metadata/old/sepolia/objects.jsonl.gz', 'old fixture bytes', f.homeRoot);
  const shared = f.write('.mons-shop-backups/111k-metadata/old/mainnet/manifest.json', { network: 'mainnet', prefix: '111k/' }, f.homeRoot);
  assert.equal((await f.run()).targets, 7);
  assert.equal((await f.run(true)).complete, true);
  assert.ok(fs.existsSync(shared));
});

test('an old release operation lock blocks artifact planning', async t => {
  const f = fixture(t);
  f.write('.cache/111k-v16-release/contract/operation.lock/owner.json', { pid: process.pid });
  await assert.rejects(f.run(), /Old release operation lock remains/);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-v16-release/contract/manifest.json')));
});

test('bound custom private releases are removed without a broad home scan', async t => {
  const f = fixture(t);
  fs.rmSync(path.join(f.repositoryRoot, '.cache/111k-v16-release'), { recursive: true });
  const oldDirectory = path.join(f.homeRoot, 'custom-private-v16');
  f.write('custom-private-v16/manifest.json', manifest(old), f.homeRoot);
  const oldJournal = f.write('custom-private-v16/transactions.private.json', { signed: 'retire' }, f.homeRoot);
  const unrelated = f.write('other-private/manifest.json', { unrelated: true }, f.homeRoot);
  const location = await record111kReleaseLocation(oldDirectory, old, { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot });
  f.write('.cache/111k-v17-release/contract/manifest.json', { ...manifest(current), previousContract: old.contractAddress,
    previousReleaseDirectory: location.directory, previousReleaseManifestSha256: location.manifestSha256 });
  const plan = await f.run();
  assert.equal(plan.targets, 4);
  const unlink = fs.unlinkSync;
  const interruption = mockMethod(t, fs, 'unlinkSync', filename => {
    if (String(filename) === oldJournal) throw new Error('Interrupted custom release cleanup');
    return unlink(filename);
  });
  await assert.rejects(f.run(true), /Interrupted custom release cleanup/);
  interruption.mock.restore();
  assert.equal(fs.existsSync(path.join(oldDirectory, 'manifest.json')), false);
  assert.equal((await f.run(true)).complete, true);
  assert.equal(fs.existsSync(oldJournal), false);
  assert.ok(fs.existsSync(unrelated)); assert.ok(fs.existsSync(f.signedJournal));
  assert.equal((await f.run(true)).complete, true);
});

test('unknown custom predecessor locations cannot produce a false complete result', async t => {
  const f = fixture(t);
  fs.rmSync(path.join(f.repositoryRoot, '.cache/111k-v16-release'), { recursive: true });
  const directory = path.join(f.homeRoot, 'custom-private-v16');
  f.write('custom-private-v16/manifest.json', manifest(old), f.homeRoot);
  f.write('custom-private-v16/transactions.private.json', { signed: 'retire' }, f.homeRoot);
  await assert.rejects(f.run(), /Previous private release location is unknown/);
  await record111kReleaseLocation(directory, old, { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot });
  assert.equal((await f.run(true)).complete, true);
  assert.equal(fs.existsSync(directory), false);
});

test('a custom predecessor location must retain its frozen identity and stay outside current state', async t => {
  const f = fixture(t);
  const directory = path.join(f.homeRoot, 'custom-private-v16');
  f.write('custom-private-v16/manifest.json', manifest(old), f.homeRoot);
  const location = await record111kReleaseLocation(directory, old, { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot });
  const frozen = { ...manifest(current), previousContract: old.contractAddress,
    previousReleaseDirectory: location.directory, previousReleaseManifestSha256: location.manifestSha256 };
  f.write('.cache/111k-v17-release/contract/manifest.json', frozen);
  f.write('custom-private-v16/manifest.json', { ...manifest(old), changed: true }, f.homeRoot);
  await assert.rejects(f.run(), /Previous release manifest changed/);
  f.write('custom-private-v16/manifest.json', manifest(old), f.homeRoot);
  f.write('.cache/111k-v17-release/contract/manifest.json', { ...frozen, previousReleaseDirectory: f.releaseDirectory });
  await assert.rejects(f.run(), /Recorded predecessor location changed/);
  assert.ok(fs.existsSync(f.signedJournal));
});

test('the replacement parent manifest protects a reused metadata cache until shared ownership is recorded', async t => {
  const f = fixture(t);
  f.write('.cache/111k-v17-release/reveal-manifest.json', { ...current, publicationDirectory: '../111k-metadata/v16' });
  await assert.rejects(f.run(), /Replacement still requires an old metadata cache/);
  f.write('.cache/111k-metadata/v16/upload-sepolia-current.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v17/' });
  const planned = await f.run();
  assert.deepEqual(planned.preservedShared, ['.cache/111k-metadata/v16']);
  assert.equal((await f.run(true)).complete, true);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-metadata/v16/1.json')));
});

test('two completed replacements remove a reused cache after every publication owner retires', async t => {
  const queries: string[] = [];
  const queryRetiredDeployments = (sql: string) => { queries.push(sql); return [retiredRow()]; };
  const f = fixture(t, queryRetiredDeployments);
  const reused = '.cache/111k-metadata/v16';
  fs.rmSync(path.join(f.repositoryRoot, '.cache/111k-metadata/v17'), { recursive: true });
  f.write(`${reused}/upload-sepolia-current.json`, { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v17/' });
  for (const id of ['v16', 'v17']) f.write(`${reused}/uploads/sepolia-${id}.jsonl`, `${JSON.stringify({ version: 1,
    network: 'sepolia', bucket: 'cdn-mons-shop', prefix: `111k-sepolia/${id}/`, sourceHash: 'b'.repeat(64) })}\n`);
  f.write('.cache/111k-v17-release/reveal-manifest.json', { ...current, publicationDirectory: '../111k-metadata/v16' });
  const first = await f.run(true);
  assert.equal(first.complete, true);
  assert.deepEqual(first.preservedShared, [reused]);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, `${reused}/1.json`)));
  assert.ok(fs.existsSync(f.signedJournal));
  assert.equal(queries.length, 0);

  const next = { deploymentId: 'v18', chainId: 11155111, contractAddress: `0x${'18'.repeat(20)}`,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v18/' };
  f.write('releases/111k-sepolia-v17/deployment.json', manifest(current));
  f.write('.cache/111k-v18-release/contract/manifest.json', { ...manifest(next), previousContract: current.contractAddress });
  const signed = f.write('.cache/111k-v18-release/contract/transactions.private.json', { signed: 'preserve-v18' });
  f.write('.cache/111k-v18-release/reveal-manifest.json', { ...next, publicationDirectory: '../111k-metadata/v18' });
  f.write('.cache/111k-metadata/v18/upload-sepolia-test.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v18/' });
  const newMetadata = f.write('.cache/111k-metadata/v18/1.json', { image: 'v18' });
  const context = { oldDeployment: current, newDeployment: next,
    journalPath: path.join(f.repositoryRoot, '.cache/111k-v18-release/contract/cleanup-finalization.json') };
  const options = { repositoryRoot: f.repositoryRoot, homeRoot: f.homeRoot, queryRetiredDeployments };
  const second = await cleanup111kReplacementArtifacts(context, options);
  assert.deepEqual(second.preservedShared, []);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^SELECT \* FROM ethereum_reveal_deployments WHERE retired_at_ms IS NOT NULL$/);
  f.authorize(second, context);
  assert.equal((await cleanup111kReplacementArtifacts(context, { ...options, write: true })).complete, true);
  assert.equal(fs.existsSync(path.join(f.repositoryRoot, reused)), false);
  assert.equal(fs.existsSync(f.signedJournal), false);
  for (const filename of [newMetadata, signed, f.mainnet, f.unrelated]) assert.ok(fs.existsSync(filename));
  assert.equal((await cleanup111kReplacementArtifacts(context, options)).complete, true);
});

test('permanent retired ownership removes backlog caches without an immediate predecessor publication', async t => {
  let queries = 0;
  const historical = { ...old, deploymentId: 'v15', contractAddress: `0x${'15'.repeat(20)}`,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v15/' };
  const legacy = { ...historical, deploymentId: 'sepolia-8b4044db', contractAddress: `0x${'14'.repeat(20)}`,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/' };
  const f = fixture(t, () => { queries++; return [retiredRow(historical), retiredRow(legacy)]; });
  const caches = ['historical-generated-cache', 'legacy-generated-cache'];
  for (const [index, owner] of [historical, legacy].entries()) {
    f.write(`.cache/111k-metadata/${caches[index]}/upload-sepolia-history.json`, {
      network: 'sepolia', bucket: 'cdn-mons-shop', prefix: owner.metadataBaseUri.slice('https://cdn.mons.shop/'.length),
    });
  }
  assert.equal((await f.run()).targets, 6);
  assert.equal(queries, 1);
  assert.equal((await f.run(true)).complete, true);
  for (const cache of caches) assert.equal(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-metadata', cache)), false);
});

for (const owner of ['mainnet', 'current', 'unknown', 'unmarked'] as const) {
  test(`${owner} ownership preserves a cache even with permanent historical retirement evidence`, async t => {
    let queries = 0;
    const historical = { ...old, deploymentId: 'v15', contractAddress: `0x${'15'.repeat(20)}`,
      metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v15/' };
    const f = fixture(t, () => { queries++; return [retiredRow(historical)]; });
    const cache = '.cache/111k-metadata/v16';
    f.write(`${cache}/upload-sepolia-historical.json`, { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v15/' });
    f.write(`${cache}/uploads/${owner === 'mainnet' ? 'mainnet' : 'sepolia'}-additional.jsonl`, `${JSON.stringify({
      network: owner === 'mainnet' ? 'mainnet' : 'sepolia', bucket: 'cdn-mons-shop',
      prefix: { mainnet: '111k/', current: '111k-sepolia/v17/', unknown: 'unknown/', unmarked: '111k-sepolia/v14/' }[owner],
    })}\n`);
    assert.deepEqual((await f.run()).preservedShared, [cache]);
    assert.equal(queries, owner === 'unmarked' ? 1 : 0);
    assert.equal((await f.run(true)).complete, true);
    assert.ok(fs.existsSync(path.join(f.repositoryRoot, cache, '1.json')));
  });
}

for (const forged of [
  { retired_at_ms: null, replacement_deployment_id: null },
  { state: 'active' },
  { chain_id: 1, metadata_base_uri: 'https://cdn.mons.shop/111k/v15/' },
  { drop_id: '111k' },
  { metadata_base_uri: 'https://cdn.mons.shop/unrelated/v15/' },
]) {
  test(`invalid OPS retirement evidence fails closed: ${JSON.stringify(forged)}`, async t => {
    const historical = { ...old, deploymentId: 'v15', contractAddress: `0x${'15'.repeat(20)}`,
      metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v15/' };
    const f = fixture(t, () => [{ ...retiredRow(historical), ...forged }]);
    f.write('.cache/111k-metadata/v16/upload-sepolia-historical.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v15/' });
    await assert.rejects(f.run(), /Invalid reveal|Invalid Ethereum metadata|permanent Sepolia retirement marker/);
    assert.equal(fs.existsSync(path.join(f.releaseDirectory, 'cleanup-artifacts.json')), false);
    assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-metadata/v16/1.json')));
  });
}

test('unavailable OPS retirement evidence cannot approve a shared cache', async t => {
  const f = fixture(t, () => { throw new Error('OPS unavailable'); });
  f.write('.cache/111k-metadata/v16/upload-sepolia-historical.json', { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v15/' });
  await assert.rejects(f.run(), /OPS unavailable/);
  assert.equal(fs.existsSync(path.join(f.releaseDirectory, 'cleanup-artifacts.json')), false);
});

test('newly retired owners cannot silently expand an already bound artifact plan', async t => {
  const historical = { ...old, deploymentId: 'v15', contractAddress: `0x${'15'.repeat(20)}`,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v15/' };
  let rows: Record<string, unknown>[] = [];
  const f = fixture(t, () => rows);
  const cache = '.cache/111k-metadata/v16';
  f.write(`${cache}/upload-sepolia-historical.json`, { network: 'sepolia', bucket: 'cdn-mons-shop', prefix: '111k-sepolia/v15/' });
  const complete = await f.run(true);
  assert.deepEqual(complete.preservedShared, [cache]);
  const plan = fs.readFileSync(complete.planPath);
  rows = [retiredRow(historical)];
  await assert.rejects(f.run(true), /Additional retired artifacts remain/);
  assert.deepEqual(fs.readFileSync(complete.planPath), plan);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, cache, '1.json')));
});

for (const privateRoot of ['.cache', '.operations'] as const) {
  test(`a ${privateRoot} replacement using a planned cache blocks deletion before any file is removed`, async t => {
    const f = fixture(t, undefined, privateRoot);
    await f.run();
    const publicationDirectory = path.relative(path.dirname(f.releaseDirectory), path.join(f.repositoryRoot, '.cache/111k-metadata/v16'));
    f.write(`${privateRoot}/111k-v17-release/reveal-manifest.json`, { ...current, publicationDirectory });
    await assert.rejects(f.run(true), /Replacement still requires an old metadata cache/);
    assert.ok(fs.existsSync(path.join(f.repositoryRoot, '.cache/111k-metadata/v16/1.json')));
    assert.ok(fs.existsSync(path.join(f.repositoryRoot, `${privateRoot}/111k-v16-release/contract/manifest.json`)));
    assert.ok(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/deployment.json')));
  });
}

test('both supported runtime defaults must move to the replacement namespace before artifact planning', async t => {
  const f = fixture(t);
  const config = (uri: string) => `export const baseURI = input.metadataBaseUri || '${uri}';`;
  const local = (uri: string) => `return vm.envOr("ETHEREUM_111K_METADATA_BASE_URI", "${uri}");`;
  f.write('shared/ethereum/config.ts', config(old.metadataBaseUri));
  f.write('onchain/ethereum/script/Deploy111K.s.sol', local(old.metadataBaseUri));
  await assert.rejects(f.run(), /still required by shared\/ethereum\/config.ts|still required by onchain\/ethereum\/script\/Deploy111K.s.sol/);
  f.write('shared/ethereum/config.ts', config(current.metadataBaseUri));
  await assert.rejects(f.run(), /still required by onchain\/ethereum\/script\/Deploy111K.s.sol/);
  f.write('onchain/ethereum/script/Deploy111K.s.sol', local('https://cdn.mons.shop/111k-sepolia/unrelated/'));
  await assert.rejects(f.run(), /supported metadata default.*Deploy111K.s.sol/);
  f.write('onchain/ethereum/script/Deploy111K.s.sol', local(current.metadataBaseUri));
  f.write('tests/historical.ts', config(old.metadataBaseUri));
  f.write('shared/ethereum/__tests__/historical.ts', config(old.metadataBaseUri));
  f.write('shared/migrations/history.ts', config(old.metadataBaseUri));
  f.write('scripts/docs/history.md', old.metadataBaseUri);
  f.write('releases/retained-history/evidence.json', { metadataBaseUri: old.metadataBaseUri });
  assert.equal((await f.run()).planned, true);
  assert.ok(fs.existsSync(path.join(f.repositoryRoot, 'releases/111k-sepolia-v16/deployment.json')));
});

test('namespace dependency matching is exact and ignores comment-only references', () => {
  const root = 'https://cdn.mons.shop/111k-sepolia/';
  assert.equal(uses111kMetadataNamespace(`const uri = '${current.metadataBaseUri}';`, root), false);
  assert.equal(uses111kMetadataNamespace(`const uri = '${root}';`, root), true);
  assert.equal(uses111kMetadataNamespace(`const uri = '${current.metadataBaseUri}';`, old.metadataBaseUri), false);
  assert.equal(uses111kMetadataNamespace(`const uri = \`${old.metadataBaseUri}\`;`, old.metadataBaseUri), true);
  assert.equal(uses111kMetadataNamespace(`// '${old.metadataBaseUri}'\n/* "${old.metadataBaseUri}" */\nconst uri = '${current.metadataBaseUri}';`, old.metadataBaseUri), false);
});
