import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { apiWorkerName } from '../../cloud/workers/api/resources.ts';
import { mixedAllocationCounts, mixedAllocationHash } from '../../shared/ethereum/revealMixedAllocation.ts';
import { sameRevealWatchdog } from '../../shared/scheduledJobs.ts';
import { updateReleaseIndex } from '../generateReleaseIndex.ts';
import { createAsyncD1MaintenanceQuery } from '../shared/asyncD1MaintenanceQuery.ts';
import { sqlString } from '../shared/commerceD1Maintenance.ts';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { sha256 } from './catalog.ts';
import { prepareEvidenceArchive, writeOnce } from './mixedReleaseEvidenceArchive.ts';
import { withMetadataLock } from './lock.ts';
import { readPreparedMixedRelease, type PreparedMixedRelease } from './mixedAllocation.ts';
import {
  verifiedObservation, verifyMixedRelease, type EvidenceDependencies, type EvidenceInput,
} from './mixedReleaseEvidenceChecks.ts';
import { readArtworkSource } from './ownerHatchingCatalog.ts';
import { privateHatchPath } from './privateHatchPath.ts';
import { readFrozenMixedPackage } from './stageMixedRelease.ts';

const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const utc = (ms: number) => new Date(ms).toISOString();
const quantity = (count: number, noun: string) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
type Finalization = Omit<EvidenceInput, 'status'> & { status?: EvidenceInput['status'] };

async function suppliedInputs(paths: EvidenceInput['sources'], originalSource: string) {
  assert.ok(paths.length, 'Missing frozen exports.');
  const catalog = readArtworkSource(originalSource);
  const families = new Set<string>();
  const inputs = [];
  for (const [index, { path, sha256: expected }] of paths.entries()) {
    const bytes = await readFile(privateHatchPath(path));
    const digest = sha256(bytes);
    assert.ok(digest === expected, 'Frozen export bytes differ from the reviewed input.');
    const source = bytes.toString('utf8');
    assert.ok(bytes.equals(Buffer.from(source)), 'Invalid export encoding.');
    const rows = readArtworkSource(source);
    const names = new Set(Object.keys(rows).map(key => key.split('/', 1)[0]));
    assert.ok(names.size && (paths.length === 1 || names.size === 1) && [...names].every(name => !families.has(name)),
      'Mixed release exports must be one combined file or distinct families.');
    for (const name of names) families.add(name);
    assert.ok(Object.entries(rows).every(([path, row]) => isDeepStrictEqual(catalog[path], row)) &&
      Object.keys(catalog).every(key => !names.has(key.split('/', 1)[0]) || Object.hasOwn(rows, key) ||
        /^animated\/[1-9]\d*\.(gif|mp4)$/.test(key)),
    'Supplied export does not match the complete reviewed catalog.');
    const name = paths.length === 1 ? 'supplied-input.json' : `supplied-input-${index + 1}.json`;
    inputs.push({ source, summary: { name, sha256: digest, families: [...names].sort(), rows: Object.keys(rows).length } });
  }
  return inputs;
}

function mediaReceipts(input: Finalization, release: PreparedMixedRelease, definitionSha256: string) {
  const { totalCount } = mixedAllocationCounts(release.definition);
  const altCount = ({ categories: { paintings } }: PreparedMixedRelease['targetCatalog']) =>
    paintings.variants?.alt ? paintings.variants.alt.assetIds?.length ?? paintings.count : 0;
  const companions = release.definition.groups.reduce((sum, group) =>
    sum + (group.category === 'painting' ? 0 : group.lastId - group.firstId + 1), 0);
  const objects = totalCount + companions + altCount(release.targetCatalog) - altCount(release.predecessor);
  function receipt(value: EvidenceInput['promotionMedia']) {
    if (!value) return;
    assert.ok(value.definitionSha256 === definitionSha256 && value.traitSources === totalCount && value.mediaObjects === objects &&
      typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) && utc(Date.parse(value.checkedAt)) === value.checkedAt,
    'Invalid or mismatched mixed media receipt.');
    return { definitionSha256, checkedAt: value.checkedAt, traitSources: totalCount, mediaObjects: objects };
  }
  assert.ok(input.promotionMedia && input.applyMedia || input.recheckedMedia, 'Missing mixed release media checks.');
  return {
    promotionMedia: receipt(input.promotionMedia), applyMedia: receipt(input.applyMedia), recheckedMedia: receipt(input.recheckedMedia),
  };
}

export async function saveReleaseProof(journal: string, batchId: string, expectedRevision: number,
  observed: ReturnType<typeof verifiedObservation.parse>, query?: EvidenceDependencies['proofQuery']) {
  const checkpoint = privateHatchPath(journal + '.verified.json');
  const receipt = privateHatchPath(journal + '.acknowledged.json');
  writeJsonOnce(checkpoint, observed);
  const checkpointSha256 = sha256(pretty(observed));
  const { deploymentId, packageSha256 } = observed.watchdog;
  const { catalogRevision } = observed;
  const file = stat(receipt);
  if (file) {
    assert.ok(file.isFile() && file.size <= 1_024, 'Invalid release proof receipt.');
  } else {
    const rows = await (query ?? createAsyncD1MaintenanceQuery('ops'))(`
      UPDATE ethereum_reveal_release_proofs SET checkpoint_sha256=${sqlString(checkpointSha256)}
      WHERE deployment_id=${sqlString(deploymentId)} AND batch_id=${sqlString(batchId)}
        AND package_sha256=${sqlString(packageSha256)} AND expected_revision=${expectedRevision}
        AND catalog_revision=${catalogRevision}
        AND (checkpoint_sha256 IS NULL OR checkpoint_sha256=${sqlString(checkpointSha256)})
      RETURNING checkpoint_sha256`);
    assert.ok(rows.length === 1 && rows[0].checkpoint_sha256 === checkpointSha256,
      'Release proof does not match the activated package and checkpoint. Resume with the original verified journal.');
  }
  writeJsonOnce(receipt, { deploymentId, batchId, packageSha256, expectedRevision, catalogRevision, checkpointSha256 });
}

export async function finalizeMixedRelease(input: Finalization, dependencies: EvidenceDependencies = {}) {
  const root = dependencies.root ?? resolve(import.meta.dirname, '../..');
  const now = dependencies.now ?? Date.now;
  privateHatchPath(input.journal);
  const release = await readPreparedMixedRelease(privateHatchPath(input.bundle));
  const { definition } = release;
  assert.ok(definition.version === 2 && (input.deploymentId === undefined ? definition.chainId === 11155111 :
    input.deploymentId === definition.deploymentId), 'Mixed release requires the reviewed deployment selection.');
  assert.ok(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision > 0 &&
    Number.isSafeInteger(input.sourceCatalogRevision) && input.sourceCatalogRevision >= 0, 'Invalid mixed release revision.');
  const { pkg } = await readFrozenMixedPackage(input.bundle, release, input.packageSha256);
  const checkpoint = privateHatchPath(input.journal + '.verified.json');
  const file = stat(checkpoint);
  assert.ok(!file || file.isFile() && file.size <= 16_384, 'Invalid mixed verification checkpoint.');
  const frozen = file ? verifiedObservation.parse(JSON.parse(await readFile(checkpoint, 'utf8'))) : undefined;
  const observationUntilMs = frozen?.observationUntilMs ?? input.status?.observationUntilMs;
  assert.ok(observationUntilMs, 'Local archive replay requires a verified checkpoint.');
  const { deploymentId, chainId, batchId, sourceSha256, predecessor, target } = definition;
  const definitionSha256 = mixedAllocationHash(definition);
  const identity = { deploymentId, chainId, batchId, definitionSha256, packageSha256: input.packageSha256 };
  const counts = mixedAllocationCounts(definition);
  const exports = await suppliedInputs(input.sources, release.originalSource);
  const blocks = pretty(pkg.collectionBlocks);
  const preflight = pretty({
    ...identity, sourceSha256, predecessor, target, ...counts,
    originalRevision: input.expectedRevision, sourceCatalogRevision: input.sourceCatalogRevision, observationUntilMs,
    collectionBlocksFileSha256: sha256(blocks), supplied: exports.map(entry => entry.summary),
    ...mediaReceipts(input, release, definitionSha256),
  });
  const preflightSha256 = sha256(preflight);
  const observed = frozen ?? await verifyMixedRelease({ ...input, status: input.status! }, definition, root, preflightSha256, dependencies);
  assert.ok(observed.preflightSha256 === preflightSha256 && observed.scheduledTimeMs >= observationUntilMs &&
    observed.registryRevision >= input.expectedRevision + 3 && observed.catalogRevision === input.sourceCatalogRevision + 1 &&
    observed.published === counts.readyCount && sameRevealWatchdog(observed.watchdog, { ...target, deploymentId,
      packageSha256: input.packageSha256, registryRevision: observed.registryRevision, catalogRevision: observed.catalogRevision }) &&
    observed.verifiedAtMs >= observed.scheduledTimeMs && observed.verifiedAtMs <= now() && observed.hatched <= counts.readyCount &&
    observed.batchReadyAtCheck <= counts.readyCount && observed.batchReadyAtCheck >= counts.readyCount - observed.hatched &&
    observed.publiclyReady >= observed.batchReadyAtCheck,
  'Mixed verification checkpoint does not match this operation.');
  await saveReleaseProof(input.journal, batchId, input.expectedRevision, observed, dependencies.proofQuery);
  const verifiedUtc = utc(observed.verifiedAtMs);
  const remaining = counts.readyCount - observed.hatched;
  const verification = pretty({
    ...identity, preflightSha256, verifiedUtc,
    registry: {
      state: 'active', catalogVersion: target.catalogVersion, catalogSha256: target.manifestSha256,
      revision: observed.registryRevision, catalogRevision: observed.catalogRevision,
      operationPointerCleared: true, originalRevision: input.expectedRevision,
    },
    publication: {
      slots: observed.generationSeeded, readyAtActivation: counts.readyCount, published: observed.published,
      publiclyReadyAtVerification: remaining, hatchedAtVerification: observed.hatched, futureAllocations: counts.futureCount,
      verificationPasses: observed.verificationPasses, conflicts: 0, retrying: 0, pendingEnrichment: 0, failedEnrichment: 0,
    },
    scheduler: {
      worker: apiWorkerName, workerVersionId: observed.workerVersionId, observationDeadlineUtc: utc(observationUntilMs),
      scheduledUtc: utc(observed.scheduledTimeMs), jobCount: observed.jobCount, ethereumReveal: 'succeeded',
      commercePaused: observed.commercePaused, revealCompleted: observed.revealCompleted, watchdog: observed.watchdog,
    },
    cleanup: { remaining: observed.remainingCleanup },
    publicHealth: { config: 'active', stats: 'active', readyListCount: observed.publiclyReady,
      readyListMatched: observed.readyListMatched, batchReadyAtCheck: observed.batchReadyAtCheck },
  });
  const releases = join(root, 'releases');
  return withMetadataLock(join(releases, '.cache', 'mixed-evidence.lock'), async () => {
    const { directory, primary, prefix, inputName } = await prepareEvidenceArchive(releases, { ...release, definition }, blocks);
    const links = exports.map(({ summary }, i) => `[Export ${i + 1}](${summary.name})`);
    const readme = [
      `# 111k ${chainId === 1 ? 'mainnet' : 'Sepolia'} catalog ${target.catalogVersion.slice(5)}`,
      `This release made ${quantity(counts.readyCount, 'egg')} ready for holder claims and added ${quantity(counts.futureCount, 'artwork')} for future reveals. Only a signed holder claim hatches an egg.`,
      `At ${verifiedUtc}, holders had hatched ${quantity(observed.hatched, 'egg')} from this release and ${remaining.toLocaleString('en-US')} remained ready. Supply stayed at 111,111 slots.`,
      'The scheduled reveal job succeeded after the observation window. Verification confirmed publication, registry completion, cleanup and public availability.',
      '[Media checks](preflight.json) · [Verification](verification.json)',
      [`[Complete input](${inputName})`, ...links, '[Collection blocks](collection-blocks.json)',
        `[Normalized source](${prefix}source.json.gz)`, `[Manifest](${prefix}manifest.json.gz)`].join(' · '),
    ].join('\n\n') + '\n';
    await writeOnce(join(directory, 'preflight.json'), preflight);
    if (primary && inputName !== 'original-input.json') await writeOnce(join(directory, inputName), release.originalSource);
    for (const { source, summary } of exports) await writeOnce(join(directory, summary.name), source);
    await writeOnce(join(directory, 'README.md'), readme);
    await writeOnce(join(directory, 'verification.json'), verification);
    if (primary) {
      updateReleaseIndex(root, '--write');
      updateReleaseIndex(root, '--check');
    }
    return { directory, definitionSha256, verifiedUtc };
  });
}
