import assert from 'node:assert/strict';
import { join } from 'node:path';
import { z } from 'zod';
import { apiWorkerName } from '../../cloud/workers/api/resources.ts';
import { ethereumPublicRoutes } from '../../shared/api/ethereumPublic.ts';
import { ethereumRevealRoutes } from '../../shared/api/ethereumReveal.ts';
import type { MixedAllocationMaintenanceRequest, MixedAllocationMaintenanceResult as Status } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import type { EthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { mixedAllocationCounts, mixedAllocationHash, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { sameRevealWatchdog, scheduledJobGroups, scheduledJobsForRun, scheduledRevealWatchdog, type ScheduledRevealWatchdog } from '../../shared/scheduledJobs.ts';
import { runScheduledObservation, successfulJob, watchdogEvidence } from '../dmx-sale/mainnet-observe.mjs';
import { runMixedOperation } from '../ops/ethereumMixedAllocationControl.ts';
import { runEthereumRevealControl } from '../ops/ethereumRevealControl.ts';
import type { CommerceAuthorityQuery } from '../shared/commerceD1Maintenance.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';
import { currentWorkerDeployment, readWorkerMetadata } from '../shared/workerDeployment.ts';

type Preflight = Awaited<ReturnType<typeof import('./mixedMedia.ts').preflightMixedMedia>>;
type Release = Extract<MixedAllocationDefinition, { version: 2 }>;
export type EvidenceInput = {
  bundle: string; sources: { path: string; sha256: string }[]; journal: string;
  deploymentId?: string; expectedRevision: number; sourceCatalogRevision: number;
  packageSha256: string; status: Status;
  promotionMedia?: Preflight | null; applyMedia?: Preflight | null; recheckedMedia?: Preflight | null;
};
export type EvidenceDependencies = {
  root?: string;
  proofQuery?: CommerceAuthorityQuery;
  now?: () => number;
  fetch?: typeof fetch;
  workerVersion?: () => string;
  observe?: typeof runScheduledObservation;
  registry?: (deploymentId: string) => Promise<EthereumRevealDeployment | undefined>;
  verify?: typeof runMixedOperation;
  compareReady?: (request: MixedAllocationMaintenanceRequest) => Promise<Status>;
};

export const verifiedObservation = z.strictObject({
  preflightSha256: z.string().regex(/^[a-f0-9]{64}$/),
  registryRevision: z.int().positive(), catalogRevision: z.int().positive(), observationUntilMs: z.int().positive(),
  generationSeeded: z.literal(111_111), published: z.int().min(0).max(2_000), remainingCleanup: z.literal(0),
  workerVersionId: z.uuid(), scheduledTimeMs: z.int().positive(), verifiedAtMs: z.int().positive(),
  commercePaused: z.boolean(), jobCount: z.int().positive(), revealCompleted: z.int().positive().max(100), watchdog: watchdogEvidence,
  readyListMatched: z.literal(true), batchReadyAtCheck: z.int().min(0).max(2_000),
  verificationPasses: z.int().min(3), hatched: z.int().nonnegative(), publiclyReady: z.int().min(0).max(111_111),
  schedule: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/), z.enum(['commerce', 'independent'])),
}).refine(({ schedule, commercePaused, jobCount }) => {
  const groups = Object.values(schedule);
  return schedule.ethereumReveal === 'independent' && jobCount === groups.length && commercePaused === !groups.includes('commerce');
}, {
  path: ['jobCount'], message: 'Scheduler job count does not match the recorded Commerce state.',
});

function apiVersion() {
  const rows = readWorkerMetadata(apiWorkerName, ['deployments', 'list']) as { deployments?: unknown };
  return currentWorkerDeployment(rows?.deployments).versions[0].version_id;
}

async function registry(deploymentId: string) {
  return (await runEthereumRevealControl(['status', '--deployment-id', deploymentId])).deployments?.[0];
}

function requireRegistry(row: EthereumRevealDeployment | undefined, release: Release, target: ScheduledRevealWatchdog) {
  const active = row && scheduledRevealWatchdog(row);
  assert.ok(row && active && sameRevealWatchdog(active, target) && row.chainId === release.chainId &&
    row.dropId === (release.chainId === 1 ? '111k' : '111k_devnet') && row.contractAddress === release.contractAddress &&
    row.metadataBaseUri === release.metadataBaseUri && row.deploymentBlock === release.deploymentBlock &&
    row.catalogVersion === release.originCatalogVersion && row.catalogUpdateStartedAtMs === null,
  'Mixed release registry changed or is still busy.');
}

function released(input: EvidenceInput, release: Release, status: Status) {
  return status.complete === true && status.phase === 'complete' && status.deploymentId === release.deploymentId &&
    status.batchId === release.batchId && status.targetVersion === release.target.catalogVersion &&
    status.targetSha256 === release.target.manifestSha256 && status.sourceSha256 === release.sourceSha256 &&
    status.catalogUpdateId === null && status.catalogRevision === input.sourceCatalogRevision + 1 &&
    Number.isSafeInteger(status.registryRevision) && status.registryRevision >= input.expectedRevision + 3 && status.remainingCleanup === 0 &&
    Number.isSafeInteger(status.hatched) && status.hatched >= 0 && status.hatched <= status.readyCount;
}

export function completedMixedRelease(input: EvidenceInput, release: Release, status: Status, now: number) {
  const counts = mixedAllocationCounts(release);
  assert.ok(released(input, release, status) &&
    status.generationSeeded === 111_111 && status.readyCount === counts.readyCount && status.grailCount === counts.preassignedCount &&
    status.futureCount === counts.futureCount && status.activationSelected === counts.readyCount &&
    status.staged === counts.totalCount && status.published === counts.readyCount && status.pendingEnrichment === 0 && status.failedEnrichment === 0 &&
    status.retrying === 0 && status.conflicts === 0 && Number.isSafeInteger(status.verificationPasses) &&
    status.verificationPasses >= 2 && status.verificationInProgress === false && status.observationUntilMs !== null &&
    Number.isSafeInteger(status.observationUntilMs) && status.observationUntilMs > 0 && status.observationUntilMs <= now,
  'Incomplete mixed publication, verification, scheduler interval or cleanup.');
  return status.observationUntilMs;
}

async function publicAvailability(release: Release, catalogRevision: number, request: typeof fetch) {
  const { deploymentId, chainId, contractAddress } = release;
  const scope = { deploymentId, chainId, contractAddress, dropId: chainId === 1 ? '111k' : '111k_devnet', scoped: true };
  const query = new URLSearchParams({ chainId: String(chainId), contractAddress });
  async function get(path: string) {
    const response = await request(`https://mons.shop/api${path}?${query}`, {
      headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    assert.ok(response.ok && response.headers.get('content-type')?.startsWith('application/json') &&
      response.headers.get('cache-control') === 'no-store' && response.headers.get('cf-cache-status') !== 'HIT', 'Mixed release public route unavailable or cached.');
    return response.json();
  }
  const { collectionConfig, stats } = ethereumPublicRoutes;
  const { ready } = ethereumRevealRoutes;
  const config = collectionConfig.decode(await get(collectionConfig.path), scope);
  assert.ok(config?.enabled && config.revealEnabled && config.saleActive && config.catalogRevision === catalogRevision &&
    config.metadataBaseUri === release.metadataBaseUri && config.deploymentBlock === release.deploymentBlock,
  'Mixed release public configuration mismatch.');
  const sale = stats.decode(await get(stats.path), { ...scope, owner: null });
  assert.ok(sale?.saleActive && 'catalogRevision' in sale && sale.catalogRevision === catalogRevision,
    'Mixed release public statistics mismatch.');
  return async () => {
    const available = ready.decode(await get(ready.path), scope);
    assert.ok(available && available.catalogRevision === catalogRevision, 'Mixed release public ready list mismatch.');
    return available.tokenIds;
  };
}

export async function checkMixedReleaseAvailability(release: Release, catalogRevision: number, request: typeof fetch = fetch) {
  const read = await publicAvailability(release, catalogRevision, request);
  return (await read()).length;
}

async function verifyReadyList(input: EvidenceInput, definition: Release, dependencies: EvidenceDependencies) {
  const read = await publicAvailability(definition, input.status.catalogRevision, dependencies.fetch ?? fetch);
  const check = async (compare: NonNullable<EvidenceDependencies['compareReady']>) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ids = await read();
      const snapshot = await compare({
        action: 'status', deploymentId: definition.deploymentId, batchId: definition.batchId,
        expectedRevision: input.expectedRevision, definitionSha256: mixedAllocationHash(definition),
        packageSha256: input.packageSha256, readyListSha256: mixedAllocationHash(ids.toSorted((a, b) => Number(a) - Number(b))),
      });
      assert.ok(released(input, definition, snapshot) && snapshot.registryRevision === input.status.registryRevision &&
        snapshot.readyCount === input.status.readyCount && snapshot.hatched >= input.status.hatched &&
        typeof snapshot.readyListMatched === 'boolean', 'Invalid ledger ready-list verification.');
      if (snapshot.readyListMatched) {
        const batchReadyAtCheck = snapshot.readyCount - snapshot.hatched;
        assert.ok(ids.length >= batchReadyAtCheck, 'Public ready list is smaller than the verified batch.');
        return { publiclyReady: ids.length, batchReadyAtCheck, readyListMatched: true as const };
      }
    }
    throw new Error('Public ready list does not match the ledger. Retry verification after concurrent claims settle.');
  };
  if (dependencies.compareReady) return check(dependencies.compareReady);
  return withEthereumRevealMaintenance(async transport => {
    if (!transport.mixedAllocation) throw new Error('Mixed allocation maintenance is unavailable.');
    return check(request => transport.mixedAllocation!(request));
  });
}

export async function verifyMixedRelease(input: EvidenceInput, definition: Release, root: string, preflightSha256: string,
  dependencies: EvidenceDependencies) {
  const now = dependencies.now ?? Date.now;
  const workerVersion = dependencies.workerVersion ?? apiVersion;
  const readRegistry = dependencies.registry ?? registry;
  const registryRevision = input.status.registryRevision;
  const afterMs = completedMixedRelease(input, definition, input.status, now());
  const versionId = workerVersion();
  const directory = join(root, '.operations', 'mixed-observations', definition.deploymentId, definition.batchId);
  const watchdog = { deploymentId: definition.deploymentId, registryRevision, catalogRevision: input.status.catalogRevision,
    ...definition.target, packageSha256: input.packageSha256 };
  const checkRegistry = async () => requireRegistry(await readRegistry(definition.deploymentId), definition, watchdog);
  await checkRegistry();
  const report = await (dependencies.observe ?? runScheduledObservation)({ versionId, afterMs, directory, watchdog });
  const jobs = scheduledJobsForRun(report.commercePaused);
  const reveal = report.jobs.find(entry => entry.job === 'ethereumReveal');
  assert.ok(report.status === 'observed' && report.invocationOutcome === 'ok' && report.exceptionCount === 0 &&
    report.cron === '*/5 * * * *' && report.workerVersionId === versionId && report.afterMs === afterMs &&
    [report.scheduledTimeMs, report.eventTimestampMs].every(time => Number.isSafeInteger(time) && time >= afterMs && time <= now()) &&
    typeof report.commercePaused === 'boolean' && sameRevealWatchdog(report.watchdog, watchdog) && reveal && report.jobCount === jobs.length && jobs.length === report.jobs.length &&
    jobs.every(job => report.jobs.some(row => row.job === job && successfulJob(row, true))),
  'Missing or mismatched scheduled reconciliation after the observation window.');
  const ready = await verifyReadyList(input, definition, dependencies);
  const status = await (dependencies.verify ?? runMixedOperation)({
    command: 'verify', batchId: definition.batchId, revision: input.expectedRevision,
    packageSha256: input.packageSha256, journalPath: input.journal, deploymentId: input.deploymentId,
  });
  assert.ok(status.registryRevision === registryRevision, 'Mixed release registry revision changed during verification.');
  assert.ok(completedMixedRelease(input, definition, status, now()) === afterMs &&
    status.verificationPasses > input.status.verificationPasses && status.hatched >= input.status.hatched,
  'The post-scheduler verification pass did not finish.');
  assert.ok(ready.batchReadyAtCheck >= status.readyCount - status.hatched, 'The batch ready count increased after ledger verification.');
  await checkRegistry();
  assert.ok(workerVersion() === versionId, 'The API Worker changed during verification.');
  return verifiedObservation.parse({
    registryRevision: status.registryRevision, catalogRevision: status.catalogRevision, observationUntilMs: afterMs,
    generationSeeded: status.generationSeeded, published: status.published, remainingCleanup: status.remainingCleanup,
    preflightSha256, workerVersionId: versionId, scheduledTimeMs: report.scheduledTimeMs, verifiedAtMs: now(),
    commercePaused: report.commercePaused, jobCount: report.jobCount, revealCompleted: reveal.completed, watchdog: report.watchdog,
    schedule: Object.fromEntries(jobs.map(job => [job, scheduledJobGroups[job]])),
    verificationPasses: status.verificationPasses, hatched: status.hatched, ...ready,
  });
}
