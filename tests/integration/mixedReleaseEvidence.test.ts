import assert from 'node:assert/strict';
import { fstatSync, fsyncSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { bundledCollectionBlocks } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/d1TestDatabase.ts';
import { sha256 } from '../../scripts/ethereum-metadata/catalog.ts';
import { prepareEvidenceArchive, writeOnce } from '../../scripts/ethereum-metadata/mixedReleaseEvidenceArchive.ts';
import { mixedReleaseFileCommand } from '../../scripts/ethereum-metadata/promoteMixedRelease.ts';
import { finalizeMixedRelease, saveReleaseProof } from '../../scripts/ethereum-metadata/mixedReleaseEvidence.ts';
import {
  completedMixedRelease, verifiedObservation, verifyMixedRelease, type EvidenceInput, type EvidenceDependencies,
} from '../../scripts/ethereum-metadata/mixedReleaseEvidenceChecks.ts';
import { prepareMixedPackage, previewMixedPackage } from '../../scripts/ethereum-metadata/stageMixedRelease.ts';
import { runMixedRelease } from '../../scripts/ethereum-metadata/mixedReleaseRun.ts';
import { openMixedRun, parseMixedRun } from '../../scripts/ethereum-metadata/mixedReleaseRunJournal.ts';
import { ordinaryRevealCatalogSource, type ArtworkSource } from '../../scripts/ethereum-metadata/ownerHatchingCatalog.ts';
import { archiveCatalogs, readCatalogArchive } from '../../scripts/ethereum-metadata/catalogArchive.ts';
import { updateReleaseIndex } from '../../scripts/generateReleaseIndex.ts';
import { discoverMixedArtifacts } from '../../scripts/shared/ethereumMixedReleaseArtifacts.ts';
import { releaseInput } from '../../scripts/shared/workerReleaseInputs.ts';
import { runEthereumRevealControl } from '../../scripts/ops/ethereumRevealControl.ts';
import { getInstalledMixedAllocation } from '../../shared/ethereum/installedMixedAllocation.ts';
import { getOwnerHatchingGrails } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { computeRevealCatalogDescriptor, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { getRevealCatalog, getRevealCatalogDescriptor } from '../../shared/ethereum/revealCatalogRegistry.ts';
import type { RevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { mixedAllocationCounts, mixedAllocationHash, mixedReleaseBlockData, mixedReleaseBlockHash,
  type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { ethereumNetwork } from '../../shared/ethereum/network.ts';
import type { EthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { scheduledJobGroups } from '../../shared/scheduledJobs.ts';
import { formatCatalogRows } from '../helpers/catalogArchiveInputs.ts';

const { definition: installed, targetCatalog } = getInstalledMixedAllocation('mainnet-toy-wife-machine-v18-20261224');
const v18Input = releaseInput('111k-catalog-v18', 'original-input.json');
assert.ok(installed.version === 2);
const mainnet = installed;
const versionId = '65c449af-9cd7-4001-9afd-1de2a27ec4b2';
const afterMs = 1_796_240_000_000;
const now = afterMs + 300_000;
const privateText = 'PRIVATE-DO-NOT-PUBLISH';
type Definition = Extract<MixedAllocationDefinition, { version: 2 }>;

async function temporaryRoot(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mixed-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function fixture(definition: Definition = mainnet, root = '/fixture', packageSha256 = 'a'.repeat(64)) {
  const { deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, batchId, target } = definition;
  const counts = mixedAllocationCounts(definition);
  const scope = { deploymentId, chainId, contractAddress, dropId: chainId === 1 ? '111k' : '111k_devnet', catalogRevision: 4 };
  const registry: EthereumRevealDeployment = {
    ...scope, deploymentBlock, metadataBaseUri, catalogVersion: definition.originCatalogVersion,
    state: 'active', revision: 10, catalogUpdateId: null, catalogUpdateStartedAtMs: null,
    templateJson: privateText, templateSha256: 'a'.repeat(64), provisionedAtMs: 2, activatedAtMs: 3, lastError: null,
    createdAtMs: 1, updatedAtMs: 4, effectiveCatalogVersion: target.catalogVersion,
    effectiveCatalogSha256: target.manifestSha256, effectivePackageSha256: packageSha256,
  };
  const receipt = {
    mediaObjects: counts.totalCount, traitSources: counts.totalCount, checkedAt: new Date(afterMs - 300_000).toISOString(),
    definitionSha256: mixedAllocationHash(definition), details: privateText,
  };
  const input: EvidenceInput = {
    bundle: join(root, 'bundle'), journal: join(root, 'original.journal.json'), sources: [],
    ...(chainId === 1 ? { deploymentId } : {}), expectedRevision: 7, sourceCatalogRevision: 3, packageSha256,
    promotionMedia: receipt, applyMedia: receipt,
    status: {
      deploymentId, batchId, phase: 'complete', complete: true, readyCount: counts.readyCount,
      grailCount: counts.preassignedCount, candidates: counts.readyCount, total: counts.readyCount, scanned: counts.readyCount,
      activationChecked: counts.readyCount, activationSelected: counts.readyCount, published: counts.readyCount,
      hatched: 0, pendingEnrichment: 0, failedEnrichment: 0, retrying: 0, retryAfterMs: 0, conflicts: 0, remainingCleanup: 0,
      observationUntilMs: afterMs, verificationPasses: 2, verificationInProgress: false, generationSeeded: 111_111,
      futureCount: counts.futureCount, staged: counts.totalCount, registryRevision: 10, catalogRevision: 4, catalogUpdateId: null,
      targetVersion: target.catalogVersion, targetSha256: target.manifestSha256, sourceSha256: definition.sourceSha256,
    },
  };
  const invocation = {
    status: 'observed', workerVersionId: versionId, cron: '*/5 * * * *', afterMs, scheduledTimeMs: afterMs + 10,
    eventTimestampMs: afterMs + 15, invocationOutcome: 'ok', exceptionCount: 0, privateText,
    commercePaused: false, jobCount: Object.keys(scheduledJobGroups).length,
    watchdog: { deploymentId, ...target, packageSha256, catalogRevision: scope.catalogRevision,
      get registryRevision() { return input.status.registryRevision; } },
    jobs: Object.keys(scheduledJobGroups).map(job => ({ job, outcome: 'succeeded', failed: 0, privateText,
      attempted: 1, completed: 1, deferred: 0, skipped: 0 })),
  };
  const config = {
    ...scope, ...ethereumNetwork(chainId), deploymentBlock, metadataBaseUri, testnet: chainId !== 1, enabled: true,
    revealEnabled: true, saleActive: true, cratePriceWei: '1', warehousePriceWei: '1', confirmationBlocks: 3,
    maxMintQuantity: 1, maxUnboxQuantity: 1,
  };
  const stats = {
    ...scope, owner: null, allocatedCrates: 1, warehousesMinted: 0, relicsAllocated: 0, relicsMinted: 0, artworksMinted: 1,
    publicRelicsMinted: 0, remainingCrates: 0, remainingWarehouses: 0, remainingRelics: 0, saleActive: true,
    cratePriceWei: '1', warehousePriceWei: '1', discountCratePriceWei: '1', discountMerkleRoot: '0x' + '0'.repeat(64),
    discountAllowance: 1, discountUsed: 0,
  };
  const ready = { ...scope, tokenIds: Array.from({ length: counts.readyCount + 1 }, (_, i) => String(73_773 + i)) };
  const expectedReady = [...ready.tokenIds];
  const calls: string[] = [];
  const dependencies: EvidenceDependencies = {
    root, now: () => now, workerVersion: () => versionId,
    proofQuery: async sql => {
      const digest = sha256(await readFile(input.journal + '.verified.json'));
      assert.ok(sql.includes(`checkpoint_sha256='${digest}'`));
      return [{ checkpoint_sha256: digest }];
    },
    registry: async id => { assert.equal(id, deploymentId); calls.push('registry'); return registry; },
    observe: async options => {
      assert.equal(options.afterMs, afterMs);
      assert.equal(options.versionId, versionId);
      assert.deepEqual(options.watchdog, { deploymentId, ...target, packageSha256,
        catalogRevision: scope.catalogRevision, registryRevision: input.status.registryRevision });
      assert.ok(options.directory.startsWith(join(root, '.operations')));
      calls.push('scheduler');
      return invocation;
    },
    compareReady: async request => {
      assert.equal(request.action, 'status');
      assert.equal(request.batchId, batchId);
      assert.equal(request.deploymentId, deploymentId);
      assert.equal(request.expectedRevision, input.expectedRevision);
      assert.equal(request.definitionSha256, mixedAllocationHash(definition));
      assert.equal(request.packageSha256, packageSha256);
      calls.push('compare');
      return { ...input.status, readyListMatched: request.readyListSha256 === mixedAllocationHash(expectedReady) };
    },
    verify: async args => {
      assert.deepEqual(args, { command: 'verify', batchId, revision: 7, packageSha256,
        journalPath: input.journal, deploymentId: input.deploymentId });
      calls.push('verify');
      return { ...input.status, verificationPasses: 3, hatched: 1, privateText };
    },
    fetch: async (url, options) => {
      const request = new URL(String(url));
      assert.equal(request.origin, 'https://mons.shop');
      assert.equal(request.searchParams.get('chainId'), String(chainId));
      assert.equal(request.searchParams.get('contractAddress'), contractAddress);
      assert.equal(options?.cache, 'no-store');
      assert.equal(options?.redirect, 'error');
      const route = request.pathname.slice('/api/ethereum/111k/'.length);
      const response = new Map<string, unknown>([['config', config], ['stats', stats], ['hatching/ready', ready]]);
      assert.ok(response.has(route));
      calls.push(route);
      return Response.json(response.get(route), { headers: { 'Cache-Control': 'no-store' } });
    },
  };
  const verify = () => verifyMixedRelease(input, definition, root, 'b'.repeat(64), dependencies);
  return { input, registry, config, stats, ready, invocation, dependencies, calls, verify };
}

test('a release holds the deployment until its durable checkpoint is acknowledged, including after a lost response', async t => {
  const root = await temporaryRoot(t);
  const f = fixture(mainnet, root);
  const { deploymentId, catalogVersion, contractAddress, metadataBaseUri, deploymentBlock } = f.registry;
  const { batchId, target } = mainnet;
  const { journal, packageSha256, expectedRevision } = f.input;
  const observed = await f.verify();
  using db = createOpsTestDatabase();
  db.prepare(`INSERT INTO ethereum_reveal_deployments(deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,
    deployment_block,catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,
    activated_at_ms,catalog_update_id,catalog_update_started_at_ms)
    VALUES(?,'111k',1,?,?,?,?,'{"name":"test","description":"","image":"test","attributes":[]}',?,'active',7,1,3,2,3,NULL,NULL)`)
    .run(deploymentId, contractAddress, metadataBaseUri, deploymentBlock, catalogVersion, 'b'.repeat(64));
  db.prepare('INSERT INTO ethereum_reveal_catalog_versions VALUES(?,?,?)')
    .run(target.catalogVersion, target.manifestSha256, mainnet.collectionBlocksSha256);
  const claim = db.prepare(`UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=4,
    revision=revision+1 WHERE deployment_id=? AND catalog_update_id IS NULL`);
  const activate = db.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    effective_package_sha256=?,catalog_revision=catalog_revision+1,revision=revision+1 WHERE deployment_id=?`);
  const finish = () => db.exec(`UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,
    revision=revision+1`);
  const digest = (batch: string) => db.prepare('SELECT checkpoint_sha256 FROM ethereum_reveal_release_proofs WHERE batch_id=?')
    .get(batch)?.checkpoint_sha256;
  const query = (sql: string) => db.prepare(sql).all();
  const status = () => runEthereumRevealControl(['status', '--deployment-id', deploymentId], { query });
  const proof = { ...observed, catalogRevision: 1, watchdog: { ...observed.watchdog, catalogRevision: 1 } };
  const save = (run = query) => saveReleaseProof(journal, batchId, expectedRevision, proof, run);
  claim.run(batchId, deploymentId);
  activate.run(target.catalogVersion, target.manifestSha256, packageSha256, deploymentId);
  assert.equal(digest(batchId), null);
  assert.throws(() => db.prepare('UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=?')
    .run('d'.repeat(64)), /invalid catalog release proof/);
  finish();
  assert.deepEqual((await status()).pendingVerifications, [{ deploymentId, batchId }]);
  assert.throws(() => claim.run('second', deploymentId), /finish verification/);
  await assert.rejects(save(() => { throw new Error('offline'); }), /offline/);
  const frozen = await readFile(journal + '.verified.json');
  assert.equal(digest(batchId), null);
  assert.throws(() => claim.run('second', deploymentId), /finish verification/);
  await assert.rejects(saveReleaseProof(journal, batchId, expectedRevision + 1, proof, query), /does not match/);
  assert.equal(digest(batchId), null);
  await assert.rejects(save(sql => { query(sql); throw new Error('lost response'); }), /lost response/);
  assert.equal(digest(batchId), sha256(frozen));
  assert.deepEqual((await status()).pendingVerifications, []);
  await assert.rejects(readFile(journal + '.acknowledged.json'), { code: 'ENOENT' });
  claim.run('second', deploymentId);
  activate.run(target.catalogVersion, target.manifestSha256, 'c'.repeat(64), deploymentId);
  finish();
  await save();
  assert.deepEqual((await status()).pendingVerifications, [{ deploymentId, batchId: 'second' }]);
  assert.equal(digest('second'), null);
  assert.throws(() => claim.run('third', deploymentId), /finish verification/);
  const receipt = JSON.parse(await readFile(journal + '.acknowledged.json', 'utf8'));
  assert.equal(receipt.checkpointSha256, sha256(frozen));
  await save(() => assert.fail('acknowledged replay must stay offline'));
  assert.throws(() => db.prepare('UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=? WHERE batch_id=?')
    .run('e'.repeat(64), batchId), /invalid catalog release proof/);
  assert.throws(() => db.exec('DELETE FROM ethereum_reveal_release_proofs'), /permanent/);
});

test('mixed verification rejects wrong publication, cleanup, catalog and revision evidence', () => {
  const { input } = fixture();
  for (const partial of [
    { catalogUpdateId: 'other' }, { catalogRevision: 8 }, { registryRevision: 9 }, { generationSeeded: 111_110 },
    { verificationPasses: 1 }, { verificationInProgress: true }, { remainingCleanup: undefined }, { remainingCleanup: 1 },
    { conflicts: 1 }, { failedEnrichment: 1 }, { pendingEnrichment: 1 }, { retrying: 1 }, { published: 1 },
    { staged: 0 }, { hatched: -1 }, { hatched: 1223 }, { activationSelected: 0 }, { futureCount: 1 }, { grailCount: 1 },
    { observationUntilMs: null }, { observationUntilMs: now + 1 }, { targetSha256: 'c'.repeat(64) }, { sourceSha256: 'd'.repeat(64) },
  ]) {
    assert.throws(() => completedMixedRelease(input, mainnet, { ...input.status, ...partial }, now), /Incomplete mixed/);
  }
});

test('the scheduled invocation must match the Worker, cutoff, complete schedule and active watchdog', async () => {
  for (const change of [{ scheduledTimeMs: afterMs - 1 }, { eventTimestampMs: now + 1 }, { afterMs: afterMs - 1 },
    { workerVersionId: '827e838c-d4da-409a-88b3-bd6cb9249c04' }, { invocationOutcome: 'failed' }, { exceptionCount: 1 },
    { cron: '* * * * *' }, { status: 'failed' }, { jobCount: 1 }]) {
    const f = fixture();
    Object.assign(f.invocation, change);
    await assert.rejects(f.verify, /scheduled reconciliation/);
    assert.ok(!f.calls.includes('verify'));
  }
  for (const change of [{ deploymentId: 'wrong' }, { catalogVersion: '111k-v2' }, { catalogRevision: 1 },
    { registryRevision: 2 }, { packageSha256: 'e'.repeat(64) }, { manifestSha256: 'f'.repeat(64) }]) {
    const f = fixture();
    f.invocation.watchdog = { ...f.invocation.watchdog, ...change };
    await assert.rejects(f.verify, /scheduled reconciliation/);
  }
  for (const change of [{ failed: 1 }, { attempted: 0, completed: 0 }, { skipped: 1 }, { job: 'ops' }]) {
    const f = fixture();
    Object.assign(f.invocation.jobs.find(row => row.job === 'ethereumReveal')!, change);
    await assert.rejects(f.verify, /scheduled reconciliation/);
  }
});

test('Commerce pauses allow only independent jobs, followed by another verification on the same Worker', async () => {
  const { invocation, dependencies, verify, input } = fixture();
  invocation.jobs = invocation.jobs.filter(entry => ['ethereumReveal', 'ops'].includes(entry.job));
  invocation.jobCount = 2;
  await assert.rejects(verify, /scheduled reconciliation/);
  invocation.commercePaused = true;
  const success = await verify();
  assert.deepEqual(success.schedule, { ops: 'independent', ethereumReveal: 'independent' });
  assert.equal(success.revealCompleted, 1);
  assert.deepEqual(success.watchdog, invocation.watchdog);
  const refresh = dependencies.verify;
  dependencies.verify = async () => input.status;
  await assert.rejects(verify, /verification pass/);
  dependencies.verify = refresh;
  let checks = 0;
  dependencies.workerVersion = () => ++checks === 1 ? versionId : 'another-version';
  await assert.rejects(verify, /Worker changed/);
});

test('the original schedule and proof survive new job lists and acknowledged offline replay', async t => {
  const root = await temporaryRoot(t);
  const { verify, input, dependencies } = fixture(mainnet, root);
  const observation = await verify();
  assert.deepEqual(observation.schedule, scheduledJobGroups);
  const schedule = { ops: 'independent', ethereumReveal: 'independent', retiredJob: 'independent', orders: 'commerce' };
  const checkpoint = { ...observation, schedule, jobCount: 4 };
  const frozen = JSON.stringify(checkpoint, null, 2) + '\n';
  const path = input.journal + '.verified.json';
  await writeFile(path, frozen, { mode: 0o600 });
  const observed = verifiedObservation.parse(JSON.parse(await readFile(path, 'utf8')));
  assert.throws(() => verifiedObservation.parse({ ...checkpoint, readyListMatched: undefined }), /readyListMatched/);
  for (const change of [{ jobCount: 3 }, { commercePaused: true }, { schedule: { ...schedule, ethereumReveal: 'commerce' } }]) {
    assert.throws(() => verifiedObservation.parse({ ...checkpoint, ...change }), /Scheduler job count/);
  }
  await saveReleaseProof(input.journal, mainnet.batchId, input.expectedRevision, observed, dependencies.proofQuery);
  const receipt = JSON.parse(await readFile(input.journal + '.acknowledged.json', 'utf8'));
  assert.equal(receipt.checkpointSha256, sha256(frozen));
  await saveReleaseProof(input.journal, mainnet.batchId, input.expectedRevision, observed, () => assert.fail('unexpected query'));
  assert.equal(await readFile(path, 'utf8'), frozen);
});

test('a pause and reactivation may precede verification, while a revision change during verification blocks it', async () => {
  const resumed = fixture();
  resumed.registry.revision = resumed.input.status.registryRevision = 12;
  const receipt = await resumed.verify();
  assert.equal(receipt.registryRevision, 12);
  assert.equal(receipt.catalogRevision, resumed.input.sourceCatalogRevision + 1);
  const raced = fixture();
  raced.dependencies.verify = async () => {
    raced.registry.revision = 12;
    return { ...raced.input.status, registryRevision: 12, verificationPasses: 3 };
  };
  await assert.rejects(raced.verify, /registry revision changed/);
});

test('registry changes, paused sales and stale public responses prevent finalization', async () => {
  const f = fixture();
  f.dependencies.registry = async () => ({ ...f.registry, catalogUpdateId: f.calls.includes('verify') ? 'new' : null });
  await assert.rejects(f.verify, /registry/);
  f.registry.effectivePackageSha256 = 'b'.repeat(64);
  await assert.rejects(f.verify, /registry/);
  const publicChecks = fixture();
  publicChecks.ready.catalogRevision--;
  await assert.rejects(publicChecks.verify, /ready list/);
  publicChecks.stats.saleActive = false;
  await assert.rejects(publicChecks.verify, /statistics/);
  publicChecks.config.revealEnabled = false;
  await assert.rejects(publicChecks.verify, /configuration/);
  publicChecks.dependencies.fetch = async () => Response.json(f.config, { headers: { 'Cache-Control': 'no-store', 'cf-cache-status': 'HIT' } });
  await assert.rejects(publicChecks.verify, /cached/);
});

test('verification checks exact ready membership without recording identities or the public digest', async () => {
  const f = fixture();
  f.ready.tokenIds.reverse();
  const proof = await f.verify();
  assert.equal(proof.readyListMatched, true);
  assert.equal(proof.batchReadyAtCheck, f.input.status.readyCount);
  assert.equal(proof.publiclyReady, f.ready.tokenIds.length);
  assert.doesNotMatch(JSON.stringify(proof), /tokenIds|readyListSha256/);

  const displaced = fixture();
  displaced.ready.tokenIds[0] = '100000';
  await assert.rejects(displaced.verify, /does not match the ledger/);
  assert.equal(displaced.calls.filter(name => name === 'compare').length, 3);
  assert.ok(!displaced.calls.includes('verify'));

  const missing = fixture();
  missing.dependencies.compareReady = async () => missing.input.status;
  await assert.rejects(missing.verify, /Invalid ledger ready-list/);
  const drift = fixture();
  drift.dependencies.compareReady = async () => ({ ...drift.input.status, readyListMatched: true, registryRevision: 11 });
  await assert.rejects(drift.verify, /Invalid ledger ready-list/);
});

test('verification retries the public read after a claim and pins the matching ledger snapshot', async () => {
  const f = fixture();
  let attempts = 0;
  f.dependencies.compareReady = async request => {
    attempts++;
    if (attempts === 1) f.ready.tokenIds.shift();
    return { ...f.input.status, hatched: 1, readyListMatched: request.readyListSha256 === mixedAllocationHash(f.ready.tokenIds) };
  };
  const proof = await f.verify();
  assert.equal(attempts, 2);
  assert.equal(proof.batchReadyAtCheck, f.input.status.readyCount - 1);
  assert.equal(proof.publiclyReady, f.ready.tokenIds.length);
  assert.equal(f.calls.filter(name => name === 'scheduler').length, 1);
  assert.equal(f.calls.filter(name => name === 'verify').length, 1);
});

async function preparedFixture(root: string, definition: Definition, original: string,
  manifest: RevealAssetCatalog = targetCatalog, blocks: RevealCollectionBlocks = bundledCollectionBlocks) {
  const bundle = join(root, definition.batchId);
  await mkdir(bundle);
  for (const [name, value] of Object.entries({
    definition, manifest, predecessor: getRevealCatalog(definition.predecessor.catalogVersion), 'collection-blocks': blocks,
  })) await writeFile(join(bundle, name + '.json'), JSON.stringify(value));
  await cp('shared/ethereum/ownerHatchingCatalog.json', join(bundle, 'owner-supplement.json'));
  await writeFile(join(bundle, 'source.json'), ordinaryRevealCatalogSource(original));
  await writeFile(join(bundle, 'original-input.json'), original);
  await writeFile(join(bundle, 'private.json'), privateText);
  const prepared = await prepareMixedPackage({ bundle, definition, definitionSha256: mixedAllocationHash(definition) });
  const f = fixture(definition, root, prepared.packageSha256);
  f.input.bundle = bundle;
  f.input.journal = bundle + '.journal.json';
  return f;
}

test('a shared input conflict blocks automatic and restarted activation retries but not post-activation verification', async t => {
  const root = await temporaryRoot(t);
  const releases = join(root, 'releases');
  const archive = join(releases, '111k-catalog-v18');
  const rows = JSON.parse(await readFile(v18Input, 'utf8'));
  const gif = getOwnerHatchingGrails().find(asset => asset.animation_url.endsWith('.gif'))!;
  const source = (scale: number) => JSON.stringify({ ...rows,
    [`animated/${gif.assetId}.gif`]: [gif.aspectRatio.width * scale, gif.aspectRatio.height * scale, gif.collectionBlock] });
  const definition = { ...mainnet, sourceSha256: sha256(source(1)) };
  const { input, registry, dependencies, calls } = await preparedFixture(root, definition, source(1));
  const { bundle, journal, expectedRevision, sourceCatalogRevision, packageSha256, deploymentId } = input;
  const run = await openMixedRun(parseMixedRun(['--bundle', bundle]), root);
  const { definitionSha256, mediaObjects, traitSources, checkedAt } = input.promotionMedia!;
  run.state.review = { definitionSha256, packageSha256, bundleSha256: run.verifyFiles() };
  run.state.approval = { deploymentId, journal, expectedRevision, sourceCatalogRevision };
  const media = { definitionSha256, mediaObjects, traitSources, checkedAt };
  run.state.promotionMedia = media;
  run.save();
  await mkdir(archive, { recursive: true });
  for (const name of ['source.json.gz', 'manifest.json.gz'] as const) {
    await cp(releaseInput('111k-catalog-v18', name), join(archive, name));
  }
  await writeFile(join(archive, 'preflight.json'), JSON.stringify({ sourceSha256: definition.sourceSha256 }));
  const original = join(archive, 'original-input.json');
  await writeFile(original, source(1));
  let claimed = false;
  let activated = false;
  let attempts = 0;
  const resume = () => runMixedRelease(['--bundle', bundle, '--deployment-id', definition.deploymentId, '--write'], {
    root, check: () => {}, stage: async () => ({ packageSha256 }), availability: async () => 0,
    control: {
      installed: () => ({ definition, targetCatalog }), onProgress: () => {},
      registry: async () => activated ? registry : { ...registry, revision: expectedRevision + Number(claimed), catalogRevision: sourceCatalogRevision,
        catalogUpdateId: claimed ? definition.batchId : null, effectiveCatalogVersion: definition.predecessor.catalogVersion,
        effectiveCatalogSha256: definition.predecessor.manifestSha256, effectivePackageSha256: undefined },
      preflight: async () => media,
      sleep: async ms => {
        if (ms === 1_000) await writeFile(original, source(2));
      },
      transport: async request => {
        if (request.action === 'activate') {
          assert.equal(++attempts, 1);
          throw new Error('Activation timed out');
        }
        if (request.action === 'begin') {
          claimed = true;
          await rm(original);
        } else assert.equal(request.action, 'status');
        return activated ? input.status : { ...input.status, phase: claimed ? 'prepared' : 'unstarted', complete: false,
          catalogRevision: sourceCatalogRevision, catalogUpdateId: claimed ? definition.batchId : null };
      },
    },
    finalize: evidence => finalizeMixedRelease(evidence, dependencies),
  });
  await assert.rejects(resume(), /Missing original input/);
  assert.equal(attempts, 0);
  await writeFile(original, source(1));
  await assert.rejects(resume(), /Existing catalog input differs/);
  await assert.rejects(resume(), /Existing catalog input differs/);
  assert.equal(attempts, 1);
  assert.equal(calls.length, 0);
  activated = true;
  await assert.rejects(resume(), /Existing catalog input differs/);
  assert.ok(calls.includes('verify'));
  const receipt = JSON.parse(await readFile(journal + '.acknowledged.json', 'utf8'));
  assert.equal(receipt.checkpointSha256, sha256(await readFile(journal + '.verified.json')));
});

test('archive replay retries directory sync after the verification file was published', async t => {
  const path = join(await temporaryRoot(t), 'verification.json');
  let attempts = 0;
  const write = () => writeOnce(path, '{}\n', {
    fsyncSync(fd) {
      if (fstatSync(fd).isDirectory() && ++attempts <= 2) throw new Error('directory sync failed');
      fsyncSync(fd);
    },
  });
  await assert.rejects(write(), /directory sync failed/);
  assert.equal(await readFile(path, 'utf8'), '{}\n');
  await assert.rejects(write(), /directory sync failed/);
  await write();
  assert.equal(attempts, 3);
});

test('Sepolia and mainnet share an archive across different predecessor histories and optional owner media labels', async t => {
  const root = await temporaryRoot(t);
  const releases = join(root, 'releases');
  const archive = join(releases, '111k-catalog-v18');
  const originalInput = await readFile(v18Input, 'utf8');
  const normalized = Buffer.from(ordinaryRevealCatalogSource(originalInput));
  const entries = Object.entries(JSON.parse(originalInput));
  const exportFamily = async (family: string, name: string) => {
    const data = JSON.stringify(Object.fromEntries(entries.filter(([path]) => path.startsWith(family + '/'))));
    const path = join(root, name);
    await writeFile(path, data);
    return { path, sha256: sha256(data) };
  };
  const paintings = await exportFamily('paintings', 'input.json');
  const modelsExport = await exportFamily('3d', 'models.json');
  const prepare = async (definition: Definition, input = originalInput, blocks = bundledCollectionBlocks) => {
    const f = await preparedFixture(root, definition, input, targetCatalog, blocks);
    f.input.sources.push(paintings);
    return f;
  };
  const gif = getOwnerHatchingGrails().find(asset => asset.animation_url.endsWith('.gif'))!;
  const mp4 = getOwnerHatchingGrails().find(asset => asset.animation_url.endsWith('.mp4'))!;
  const gifPath = `animated/${gif.assetId}.gif`;
  const mp4Path = `animated/${mp4.assetId}.mp4`;
  const rows = Object.fromEntries(entries);
  const reordered = JSON.stringify({
    ...Object.fromEntries([...entries.filter(([key]) => !key.startsWith('relics/')), ...entries.filter(([key]) => key.startsWith('relics/')).reverse()]),
    [gifPath]: [gif.aspectRatio.width, gif.aspectRatio.height],
    [mp4Path]: rows[`animated/${mp4.assetId}.png`],
  });
  const mainnetInput = JSON.stringify({ ...rows, [gifPath]: [gif.aspectRatio.width, gif.aspectRatio.height, gif.collectionBlock] });
  assert.equal(sha256(ordinaryRevealCatalogSource(reordered)), targetCatalog.source.sha256);
  assert.equal(sha256(ordinaryRevealCatalogSource(mainnetInput)), targetCatalog.source.sha256);
  const history = bundledCollectionBlocks.catalogs.filter(catalog => catalog.catalogVersion !== '111k-v16');
  assert.equal(history.length, bundledCollectionBlocks.catalogs.length - 1);
  const sepolia = await prepare({
    ...mainnet, batchId: 'sepolia-v18', deploymentId: 'sepolia', chainId: 11155111,
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/sepolia/', sourceSha256: sha256(reordered),
  }, reordered, { ...bundledCollectionBlocks, catalogs: history });
  const modelPath = modelsExport.path;
  const models = await readFile(modelPath);
  sepolia.input.sources.push(modelsExport);
  sepolia.input.recheckedMedia = sepolia.input.applyMedia;
  delete sepolia.input.applyMedia;
  await writeFile(modelPath, models.toString('utf8') + '\n');
  await assert.rejects(finalizeMixedRelease(sepolia.input, sepolia.dependencies), /Frozen export bytes differ/);
  assert.deepEqual(sepolia.calls, []);
  await assert.rejects(readFile(sepolia.input.journal + '.verified.json'), { code: 'ENOENT' });
  await assert.rejects(readdir(archive), { code: 'ENOENT' });
  await writeFile(modelPath, models);
  const observe = sepolia.dependencies.observe!;
  sepolia.dependencies.observe = async options => {
    await writeFile(modelPath, models.toString('utf8') + '\n');
    return observe(options);
  };
  const preview = await finalizeMixedRelease(sepolia.input, sepolia.dependencies);
  assert.equal(preview.directory, join(archive, 'batch-sepolia-v18'));
  assert.ok((await readFile(join(preview.directory, 'supplied-input-2.json'))).equals(models));
  const previewReceipt = JSON.parse(await readFile(join(preview.directory, 'preflight.json'), 'utf8'));
  assert.equal(previewReceipt.supplied[1].sha256, sha256(models));
  assert.deepEqual(previewReceipt.catalogChanges, {
    addedByFamily: { paintings: 81, videos: 0, '3d': 0, animated: 0 },
    mediaFilesAdded: { png: 81 }, paintingAlternatesAdded: 0,
    blocks: [{ family: 'paintings', collectionBlock: 'Toy Wife Machine', added: 81 }],
  });
  await writeFile(modelPath, models);
  assert.deepEqual(sepolia.calls, ['registry', 'scheduler', 'config', 'stats', 'hatching/ready', 'compare', 'verify', 'registry']);
  const sharedInput = join(archive, 'original-input.json');
  const sharedChecksum = join(archive, 'original-input.sha256');
  const checkArchive = () => archiveCatalogs(releases, { check: true });
  const checkSharedInput = async () => {
    assert.equal(await readFile(sharedChecksum, 'utf8'), sha256(reordered) + '\n');
    await checkArchive();
    await writeFile(sharedInput, reordered + '\n');
    await assert.rejects(checkArchive, /Existing catalog input differs.*original-input/);
    await writeFile(sharedInput, reordered);
    await rm(sharedChecksum);
    await assert.rejects(checkArchive, /Existing catalog input differs.*original-input/);
    await writeFile(sharedChecksum, sha256(reordered) + '\n');
    await checkArchive();
  };
  await checkSharedInput();
  const blocksFile = join(archive, 'collection-blocks.json');
  const blocks = await readFile(blocksFile, 'utf8');
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, mainnet.target);
  assert.deepEqual(JSON.parse(blocks), { version: 1, source: targetCatalog.source, catalogs: [binding], ranges });
  assert.equal(await readFile(join(preview.directory, 'collection-blocks.json'), 'utf8'), blocks);
  assert.equal(previewReceipt.collectionBlocksFileSha256, sha256(blocks));
  const sharedDefinition = { ...mainnet, batchId: 'shared-mainnet-v18', sourceSha256: sha256(mainnetInput) };
  const production = await prepare(sharedDefinition, mainnetInput);
  const candidate = { bundle: production.input.bundle, definition: sharedDefinition,
    definitionSha256: production.input.promotionMedia!.definitionSha256 };
  const approved = { ...candidate, packageSha256: production.input.packageSha256 };
  const changedBlocks = JSON.parse(blocks);
  changedBlocks.ranges.painting[0][1] = 'Changed historical block';
  for (const changed of [JSON.stringify(changedBlocks, null, 2) + '\n', blocks + '\n']) {
    await writeFile(blocksFile, changed);
    await assert.rejects(checkArchive, /collection blocks|collection-blocks/i);
    await assert.rejects(prepareMixedPackage(approved, releases), /collection blocks|collection-blocks/i);
    assert.equal(await readFile(join(preview.directory, 'collection-blocks.json'), 'utf8'), blocks);
    assert.equal(await readFile(blocksFile, 'utf8'), changed);
  }
  await writeFile(blocksFile, blocks);
  await checkArchive();
  assert.deepEqual(await prepareMixedPackage(approved, releases), { packageSha256: approved.packageSha256 });
  const resized = JSON.stringify({ ...JSON.parse(reordered), [gifPath]: [gif.aspectRatio.width * 2, gif.aspectRatio.height * 2] });
  assert.equal(sha256(ordinaryRevealCatalogSource(resized)), targetCatalog.source.sha256);
  await writeFile(sharedInput, resized);
  await assert.rejects(prepareMixedPackage(candidate, releases), /Existing catalog input differs/);
  await assert.rejects(prepareMixedPackage(approved, releases), /Existing catalog input differs/);
  await writeFile(sharedInput, reordered);
  production.registry.revision = production.input.status.registryRevision = 12;
  const complete = () => finalizeMixedRelease(production.input, production.dependencies);
  await assert.rejects(complete, /ENOENT.*README/);
  const checkpoint = production.input.journal + '.verified.json';
  const frozen = await readFile(checkpoint, 'utf8');
  assert.doesNotMatch(frozen, /PRIVATE-DO-NOT-PUBLISH|tokenIds/);
  assert.deepEqual(JSON.parse(frozen).schedule, scheduledJobGroups);
  assert.equal(JSON.parse(frozen).registryRevision, 12);
  production.registry.revision = 15;
  production.registry.catalogRevision = 5;
  production.registry.effectivePackageSha256 = 'd'.repeat(64);
  production.dependencies.registry = async () => { throw new Error('Archive resumed against a subsequent deployment'); };
  await writeFile(join(releases, 'README.md'), '| 111K mainnet artwork catalog | [historical](other/) |\n');
  const replay = () => finalizeMixedRelease({ ...production.input, status: undefined }, production.dependencies);
  const result = await replay();
  assert.equal(result.directory, archive);
  assert.equal(await readFile(blocksFile, 'utf8'), blocks);
  const preflightPath = join(archive, 'preflight.json');
  const preflight = await readFile(preflightPath, 'utf8');
  const receipt = JSON.parse(preflight);
  assert.equal(receipt.collectionBlocksFileSha256, sha256(blocks));
  assert.match(receipt.catalogChanges.artistMappingSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.catalogChanges, await previewMixedPackage(approved));
  assert.deepEqual(receipt.catalogChanges.blocks, [
    { ...previewReceipt.catalogChanges.blocks[0], credits: [{ artists: ['Petra Cortright'], count: 81 }] },
  ]);
  assert.equal(JSON.parse(frozen).preflightSha256, sha256(preflight));
  assert.equal(sha256(await readFile(join(archive, 'original-input.json'))), sha256(reordered));
  assert.equal(await readFile(join(archive, 'batch-original-input.json'), 'utf8'), mainnetInput);
  assert.match(await readFile(join(archive, 'README.md'), 'utf8'), /Complete input.*batch-original-input.json/);
  for (const change of [
    { [gifPath]: [gif.aspectRatio.width + 1, gif.aspectRatio.height, gif.collectionBlock] },
    { [gifPath]: [gif.aspectRatio.width * 2, gif.aspectRatio.height * 2, gif.collectionBlock] },
    { [gifPath]: [gif.aspectRatio.width, gif.aspectRatio.height, 'another block'] },
    { [`animated/${gif.assetId}.mp4`]: [gif.aspectRatio.width, gif.aspectRatio.height, gif.collectionBlock] },
    { [`animated/${mp4.assetId}.png`]: [1, 1, mp4.collectionBlock] },
    { 'paintings/1.png': [1, 1, 'another block'] },
  ]) {
    const originalSource = JSON.stringify({ ...rows, ...change });
    await assert.rejects(prepareEvidenceArchive(releases, {
      targetCatalog, definition: { ...mainnet, sourceSha256: sha256(originalSource) }, normalizedSource: normalized.toString(), originalSource,
    }, blocks), /Existing catalog input differs/);
  }
  const archivedInput = join(archive, 'original-input.json');
  await writeFile(archivedInput, JSON.stringify({ ...rows, [gifPath]: [gif.aspectRatio.width, gif.aspectRatio.height, 'wrong block'] }));
  await assert.rejects(prepareEvidenceArchive(releases, {
    targetCatalog, definition: { ...mainnet, sourceSha256: sha256(mainnetInput) }, normalizedSource: normalized.toString(), originalSource: mainnetInput,
  }, blocks), /Existing catalog input differs/);
  await writeFile(archivedInput, reordered);
  assert.equal(await readFile(join(archive, 'original-input.json'), 'utf8'), reordered);
  assert.equal(await readFile(join(archive, 'batch-original-input.json'), 'utf8'), mainnetInput);
  assert.equal(production.calls.filter(value => value === 'scheduler').length, 1);
  updateReleaseIndex(root, '--check');
  assert.match(await readFile(join(releases, 'README.md'), 'utf8'), /v18 with 80 eggs ready for holder claims/);
  assert.ok((await readFile(join(archive, 'supplied-input.json'))).equals(await readFile(production.input.sources[0].path)));
  const primary = await readFile(join(archive, 'verification.json'), 'utf8');
  const verification = JSON.parse(primary);
  assert.equal(verification.preflightSha256, sha256(preflight));
  await checkSharedInput();
  const distinctInput = join(archive, 'batch-original-input.json');
  await writeFile(distinctInput, reordered);
  await assert.rejects(checkArchive, /checksum mismatch.*batch-original-input/);
  await writeFile(distinctInput, mainnetInput);
  const supplied = join(preview.directory, 'supplied-input-2.json');
  await writeFile(supplied, Buffer.concat([models, Buffer.from('\n')]));
  await assert.rejects(checkArchive(), /checksum mismatch.*supplied-input-2/);
  await writeFile(supplied, models);
  const replaceReceipt = async () => {
    const bytes = JSON.stringify(receipt, null, 2) + '\n';
    await writeFile(preflightPath, bytes);
    await writeFile(join(archive, 'verification.json'), JSON.stringify({ ...verification, preflightSha256: sha256(bytes) }));
  };
  await writeFile(preflightPath, preflight + ' ');
  await assert.rejects(checkArchive(), /preflight checksum mismatch/);
  receipt.catalogChanges.blocks[0].credits[0].artists = ['Historical credit'];
  await replaceReceipt();
  await assert.rejects(checkArchive(), /Catalog changes differ/);
  receipt.catalogChanges.artistMappingSha256 = 'a'.repeat(64);
  await replaceReceipt();
  await checkArchive();
  receipt.catalogChanges.mediaFilesAdded.png++;
  await replaceReceipt();
  await assert.rejects(checkArchive(), /Catalog changes differ/);
  await writeFile(preflightPath, preflight);
  await writeFile(join(archive, 'verification.json'), primary);
  assert.equal(verification.packageSha256, production.input.packageSha256);
  assert.equal(verification.registry.revision, 12);
  assert.equal(verification.registry.catalogRevision, 4);
  assert.equal(verification.publication.verificationPasses, 3);
  assert.equal(verification.publication.hatchedAtVerification, 1);
  assert.equal(verification.cleanup.remaining, 0);
  assert.equal(verification.publicHealth.readyListMatched, true);
  assert.equal(verification.publicHealth.batchReadyAtCheck, production.input.status.readyCount);
  assert.doesNotMatch(primary, /readyListSha256|"schedule"|stripeNotifications/);
  const index = await readFile(join(releases, 'README.md'), 'utf8');
  const second = await prepare({ ...mainnet, batchId: 'second-mainnet', deploymentId: 'mainnet-v2',
    contractAddress: '0x' + '12'.repeat(20), metadataBaseUri: 'https://cdn.mons.shop/111k/mainnet-v2/' });
  const other = await finalizeMixedRelease(second.input, second.dependencies);
  assert.equal(other.directory, join(archive, 'batch-second-mainnet'));
  assert.equal(JSON.parse(await readFile(join(other.directory, 'verification.json'), 'utf8')).deploymentId, 'mainnet-v2');
  assert.equal(await readFile(join(archive, 'verification.json'), 'utf8'), primary);
  assert.equal(await readFile(join(releases, 'README.md'), 'utf8'), index);
  const retired = JSON.parse(await readFile(join(sepolia.input.bundle, 'definition.json'), 'utf8'));
  const cleanup = await discoverMixedArtifacts(root, sepolia.registry, [retired]);
  assert.deepEqual(cleanup.evidence, [preview.directory]);
  assert.match(await readFile(join(other.directory, 'README.md'), 'utf8'), /\(\.\.\/source.json.gz\)/);
  const files = await readdir(archive, { recursive: true, withFileTypes: true });
  for (const file of files.filter(entry => entry.isFile())) {
    const bytes = await readCatalogArchive(join(file.parentPath, file.name));
    assert.doesNotMatch(bytes.toString('utf8'), /PRIVATE-DO-NOT-PUBLISH|"(tokenIds?|rewardIds?|assignments|drawOrder|reservedArtworkIds?)"\s*:/);
  }
  await rm(preview.directory, { recursive: true });
  await checkSharedInput();
  assert.ok((await readCatalogArchive(join(archive, 'source.json.gz'))).equals(normalized));
  const changed = JSON.parse(frozen);
  changed.watchdog.packageSha256 = 'a'.repeat(64);
  await writeFile(checkpoint, JSON.stringify(changed, null, 2) + '\n');
  await assert.rejects(replay, /checkpoint/);
  await writeFile(checkpoint, frozen);
  await writeFile(join(archive, 'verification.json'), '{}');
  await assert.rejects(complete, /evidence differs/);
  assert.equal(await readFile(join(archive, 'verification.json'), 'utf8'), '{}');
});

test('an interrupted mainnet archive can recover its checksum only from the matching earlier checkpoint', async t => {
  const root = await temporaryRoot(t);
  const releases = join(root, 'releases');
  await mkdir(releases);
  await writeFile(join(releases, 'README.md'), '| 111K mainnet artwork catalog | [historical](other/) |\n');
  const original = await readFile(v18Input, 'utf8');
  const { input, dependencies, calls } = await preparedFixture(root, mainnet, original);
  input.sources.push({ path: join(input.bundle, 'original-input.json'), sha256: sha256(original) });
  const { directory } = await finalizeMixedRelease(input, dependencies);
  const before = calls.slice();
  const preflight = JSON.parse(await readFile(join(directory, 'preflight.json'), 'utf8'));
  delete preflight.catalogChanges;
  const legacy = JSON.stringify(preflight, null, 2) + '\n';
  const observation = JSON.parse(await readFile(input.journal + '.verified.json', 'utf8'));
  const pin = join(directory, 'original-input.sha256');
  const source = join(directory, 'original-input.json');
  for (const file of ['original-input.sha256', 'preflight.json', 'supplied-input.json', 'README.md', 'verification.json']) {
    await rm(join(directory, file));
  }
  const replay = () => finalizeMixedRelease({ ...input, status: undefined }, dependencies);
  await assert.rejects(replay, /Existing catalog input differs/);
  input.journal += '.legacy';
  observation.preflightSha256 = sha256(legacy);
  await saveReleaseProof(input.journal, mainnet.batchId, input.expectedRevision, observation, dependencies.proofQuery);
  dependencies.proofQuery = async () => assert.fail('Checkpoint already acknowledged');
  await writeFile(source, original + '\n');
  await assert.rejects(replay, /Interrupted mainnet archive differs.*original-input/);
  await assert.rejects(readFile(pin), { code: 'ENOENT' });
  await writeFile(source, original);
  await replay();
  assert.equal(await readFile(pin, 'utf8'), mainnet.sourceSha256 + '\n');
  assert.equal(await readFile(join(directory, 'preflight.json'), 'utf8'), legacy);
  assert.deepEqual(await archiveCatalogs(releases, { check: true }), { checked: 1 });
  assert.deepEqual(calls, before);
});

test('verified archive replay can rebuild a missing installed version but rejects catalog and archive conflicts', async t => {
  const root = await temporaryRoot(t);
  const releases = join(root, 'releases');
  await mkdir(releases);
  await writeFile(join(releases, 'README.md'), '| 111K mainnet artwork catalog | [historical](other/) |\n');
  const originalSource = await readFile(v18Input, 'utf8');
  const normalizedSource = ordinaryRevealCatalogSource(originalSource);
  const manifest = { ...targetCatalog, catalogVersion: '111k-v987654321' };
  const target = computeRevealCatalogDescriptor(manifest);
  assert.equal(getRevealCatalog(target.catalogVersion), undefined);
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, mainnet.target);
  const collectionBlocks = { version: 1 as const, source: manifest.source, ranges, catalogs: [
    ...bundledCollectionBlocks.catalogs.slice(0, bundledCollectionBlocks.catalogs.indexOf(binding)),
    { ...binding, ...target },
  ] };
  const definition = { ...mainnet, batchId: 'reviewed-before-reset', target,
    collectionBlocksSha256: mixedReleaseBlockHash(collectionBlocks, target) };
  const { input, dependencies, calls } = await preparedFixture(root, definition, originalSource, manifest, collectionBlocks);
  input.sources.push({ path: join(input.bundle, 'original-input.json'), sha256: sha256(originalSource) });
  const archive = join(releases, '111k-catalog-v987654321');
  await writeFile(archive, 'interrupted');
  await assert.rejects(finalizeMixedRelease(input, dependencies), /Missing original input/);
  const checkpoint = await readFile(input.journal + '.verified.json');
  const previous = calls.slice();
  await rm(archive);
  const replay = () => finalizeMixedRelease({ ...input, status: undefined }, dependencies);
  assert.equal((await replay()).directory, archive);
  assert.equal((await replay()).directory, archive);
  assert.deepEqual(await readFile(input.journal + '.verified.json'), checkpoint);
  assert.equal((await readCatalogArchive(join(archive, 'source.json.gz'))).toString(), normalizedSource);
  assert.equal((await readCatalogArchive(join(archive, 'manifest.json.gz'))).toString(), JSON.stringify(manifest, null, 2) + '\n');
  assert.equal(await readFile(join(archive, 'original-input.json'), 'utf8'), originalSource);
  assert.equal(JSON.parse(await readFile(join(archive, 'verification.json'), 'utf8')).packageSha256, input.packageSha256);
  updateReleaseIndex(root, '--check');
  await assert.rejects(archiveCatalogs(releases, { catalogVersion: target.catalogVersion, check: true }), /No generated archive/);
  const corrupted = gzipSync('different catalog');
  await writeFile(join(archive, 'source.json.gz'), corrupted);
  await assert.rejects(replay, /checksum mismatch/);
  assert.ok((await readFile(join(archive, 'source.json.gz'))).equals(corrupted));
  assert.deepEqual(calls, previous);

  const changed = normalizedSource + '\n';
  const conflicting = { ...targetCatalog, source: { ...targetCatalog.source, sha256: sha256(changed) } };
  await assert.rejects(prepareEvidenceArchive(releases, {
    targetCatalog: conflicting, normalizedSource: changed, originalSource,
    definition: { ...mainnet, target: computeRevealCatalogDescriptor(conflicting) },
  }, '{}'), /descriptor checksum/);
  await assert.rejects(prepareEvidenceArchive(releases, {
    targetCatalog, normalizedSource, originalSource, definition: { ...mainnet, collectionBlocksSha256: '0'.repeat(64) },
  }, '{}'), /Installed collection blocks/);
  await assert.rejects(readdir(join(releases, '111k-catalog-v18')), { code: 'ENOENT' });
});

test('historical source files remain immutable and each v5–9 batch has both verified archives', async t => {
  const previous = await readCatalogArchive(releaseInput('111k-catalog-v9', 'source.json.gz'));
  const source: ArtworkSource = JSON.parse(previous.toString());
  const entries = Object.entries(source);
  for (const version of [5, 6, 7, 8, 9]) {
    const root = await temporaryRoot(t);
    const releases = join(root, 'releases');
    await mkdir(join(releases, '.cache'), { recursive: true });
    const catalogVersion = '111k-v' + version;
    const targetCatalog = getRevealCatalog(catalogVersion)!;
    const target = getRevealCatalogDescriptor(catalogVersion)!;
    const batchId = 'ordinary-v' + version;
    const archive = join(releases, '111k-catalog-v' + version);
    const relative = version === 5 ? '111k-catalog-v6/predecessor-source.json'
      : '111k-catalog-v' + version + (version === 9 ? '/source.json.gz' : '/source.json');
    const original = join(releases, relative);
    const input = join(root, 'input.json');
    if (version >= 6 && version <= 8) {
      const rows = entries.filter(([path]) =>
        Number(/^paintings\/([0-9]+)\.png$/.exec(path)?.[1] ?? 0) <= targetCatalog.categories.paintings.count);
      const bytes = formatCatalogRows(rows.map(([path, items]) => [path, version < 8 ? items.slice(0, 2) : items]));
      await mkdir(archive);
      await writeFile(original, bytes);
    } else await cp(join('releases', relative), original);
    const before = sha256(await readFile(original));
    const normalizedSource = (await readCatalogArchive(original)).toString();
    assert.equal(sha256(normalizedSource), targetCatalog.source.sha256);
    const policy = {
      chainId: 11155111, deploymentId: 'sepolia', contractAddress: '0x' + '1'.repeat(40), deploymentBlock: 42, batchId,
      metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/sepolia/', predecessor: target, targetVersion: catalogVersion,
      originCatalogVersion: catalogVersion, ordinaryCount: 1, quotas: [],
    };
    const directory = join(archive, 'batch-' + batchId);
    if (version === 8) {
      const bundle = join(root, 'bundle');
      const policyPath = join(root, 'policy.json');
      await writeFile(input, normalizedSource);
      await writeFile(policyPath, JSON.stringify(policy));
      const prepared = await mixedReleaseFileCommand('prepare', [
        '--bundle', bundle, '--source', input, '--policy', policyPath, '--predecessor-source', original,
      ]);
      const definition = JSON.parse(await readFile(join(bundle, 'definition.json'), 'utf8'));
      const pkg = await prepareMixedPackage({ bundle, definition, definitionSha256: prepared.definitionSha256 });
      const f = fixture(definition, root, pkg.packageSha256);
      f.input.sources.push({ path: input, sha256: sha256(normalizedSource) });
      const result = await finalizeMixedRelease(f.input, f.dependencies);
      assert.equal(result.directory, directory);
      const readme = await readFile(join(directory, 'README.md'), 'utf8');
      assert.match(readme, /\(source.json.gz\).*\(manifest.json.gz\)/);
      const preflight = JSON.parse(await readFile(join(directory, 'preflight.json'), 'utf8'));
      assert.deepEqual(preflight.catalogChanges.blocks, []);
      assert.deepEqual(preflight.catalogChanges.mediaFilesAdded, {});
      const check = () => archiveCatalogs(releases, { check: true });
      const checkVersion = () => archiveCatalogs(releases, { check: true, catalogVersion });
      assert.deepEqual(await check(), { checked: 1 });
      assert.deepEqual(await checkVersion(), { checked: 1 });
      for (const name of ['original-input.json', 'supplied-input.json', 'source.json.gz', 'manifest.json.gz']) {
        const file = join(directory, name);
        const bytes = await readFile(file);
        await writeFile(file, name.endsWith('.gz') ? gzipSync('changed') : 'changed');
        await assert.rejects(check, /Catalog archive checksum mismatch/);
        await writeFile(file, bytes);
      }
      const manifest = join(directory, 'manifest.json.gz');
      const bytes = await readFile(manifest);
      await rm(manifest);
      await assert.rejects(checkVersion, /Missing catalog evidence.*manifest.json.gz/);
      await writeFile(manifest, bytes);
      delete preflight.catalogChanges;
      const legacy = JSON.stringify(preflight, null, 2) + '\n';
      const observation = JSON.parse(await readFile(f.input.journal + '.verified.json', 'utf8'));
      observation.preflightSha256 = sha256(legacy);
      f.input.journal += '.legacy';
      await writeFile(f.input.journal + '.verified.json', JSON.stringify(observation, null, 2) + '\n', { mode: 0o600 });
      await writeFile(join(directory, 'preflight.json'), legacy);
      await rm(join(directory, 'README.md'));
      await rm(join(directory, 'verification.json'));
      await finalizeMixedRelease({ ...f.input, status: undefined }, f.dependencies);
      assert.equal(await readFile(join(directory, 'preflight.json'), 'utf8'), legacy);
      assert.match(await readFile(join(directory, 'README.md'), 'utf8'), /\[Media checks\]/);
      assert.deepEqual(await check(), { checked: 1 });
    } else {
      const definition: Definition = { ...mainnet, ...policy, groups: [], target, sourceSha256: sha256(normalizedSource),
        collectionBlocksSha256: mixedReleaseBlockHash(bundledCollectionBlocks, target) };
      const prepare = () => prepareEvidenceArchive(releases, {
        definition, targetCatalog, normalizedSource, originalSource: normalizedSource,
      }, '{}');
      assert.equal((await prepare()).directory, directory);
      await rm(join(directory, 'manifest.json.gz'));
      assert.equal((await prepare()).directory, directory);
      if (version < 8) await assert.rejects(archiveCatalogs(releases, { check: true }), /Catalog preflight checksum mismatch/);
    }
    assert.equal(sha256(await readFile(original)), before);
    assert.equal(sha256(await readCatalogArchive(join(directory, 'source.json.gz'))), targetCatalog.source.sha256);
    assert.deepEqual(JSON.parse((await readCatalogArchive(join(directory, 'manifest.json.gz'))).toString()), targetCatalog);
    assert.ok(!(await readdir(archive)).includes('manifest.json.gz'));
  }
});
