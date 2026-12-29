import assert from 'node:assert/strict';
import { z } from 'zod';
import { apiWorkerName } from '../../cloud/workers/api/resources.ts';
import type { MixedAllocationMaintenanceResult } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import type { mixedAllocationCounts } from '../../shared/ethereum/revealMixedAllocation.ts';

type Counts = ReturnType<typeof mixedAllocationCounts>;
type Publication = Pick<MixedAllocationMaintenanceResult, 'generationSeeded' | 'readyCount' | 'published' | 'futureCount' |
  'pendingEnrichment' | 'failedEnrichment' | 'conflicts' | 'retrying' | 'remainingCleanup'>;

export function publicationComplete(counts: Counts, status: Publication) {
  return status.generationSeeded === 111_111 && status.readyCount === counts.readyCount && status.published === counts.readyCount &&
    status.futureCount === counts.futureCount && status.remainingCleanup === 0 && status.pendingEnrichment === 0 &&
    status.failedEnrichment === 0 && status.conflicts === 0 && status.retrying === 0;
}

const batchCount = z.int().min(0).max(2_000);
const catalogCount = z.int().min(0).max(111_111);
const timestamp = z.iso.datetime({ precision: 3 }).transform(value => Date.parse(value));

export const observedScheduler = {
  workerVersionId: z.uuid(), scheduledTimeMs: z.int().positive(), verifiedAtMs: z.int().positive(),
  commercePaused: z.boolean(), jobCount: z.int().positive(), revealCompleted: z.int().positive().max(100),
};
export const observedReady = {
  readyListMatched: z.literal(true), batchReadyAtCheck: batchCount,
  verificationPasses: z.int().min(3), hatched: z.int().nonnegative(), publiclyReady: catalogCount,
};

type Observation = { scheduledTimeMs: number; verifiedAtMs: number; hatched: number; batchReadyAtCheck: number; publiclyReady: number };

export function observationMatches(readyCount: number, deadline: number, result: Observation) {
  return result.scheduledTimeMs >= deadline && result.verifiedAtMs >= result.scheduledTimeMs &&
    result.hatched <= readyCount && result.batchReadyAtCheck <= readyCount &&
    result.batchReadyAtCheck >= readyCount - result.hatched && result.publiclyReady >= result.batchReadyAtCheck;
}

const preflightCounts = z.object({
  totalCount: catalogCount, futureCount: catalogCount, readyCount: batchCount,
  ordinaryCount: batchCount, preassignedCount: batchCount, observationUntilMs: z.int().positive(),
});
const verificationResult = z.object({
  verifiedUtc: timestamp,
  publication: z.object({
    slots: catalogCount, readyAtActivation: batchCount, published: batchCount, futureAllocations: catalogCount,
    publiclyReadyAtVerification: batchCount, hatchedAtVerification: observedReady.hatched, verificationPasses: observedReady.verificationPasses,
    pendingEnrichment: catalogCount, failedEnrichment: catalogCount, conflicts: catalogCount, retrying: catalogCount,
  }),
  cleanup: z.object({ remaining: catalogCount }),
  scheduler: z.object({
    worker: z.literal(apiWorkerName), workerVersionId: observedScheduler.workerVersionId, observationDeadlineUtc: timestamp,
    scheduledUtc: timestamp, ethereumReveal: z.literal('succeeded'), commercePaused: observedScheduler.commercePaused,
    jobCount: observedScheduler.jobCount, revealCompleted: observedScheduler.revealCompleted,
  }).refine(({ commercePaused, jobCount }) => commercePaused || jobCount >= 2),
  publicHealth: z.object({
    config: z.literal('active'), stats: z.literal('active'), readyListMatched: observedReady.readyListMatched,
    readyListCount: observedReady.publiclyReady, batchReadyAtCheck: observedReady.batchReadyAtCheck,
  }),
});

export function requireArchivedCompletion(receipt: unknown, proof: unknown, path: string) {
  const counts = preflightCounts.safeParse(receipt);
  const result = verificationResult.safeParse(proof);
  const message = `Incomplete or inconsistent catalog release results: ${path}`;
  assert.ok(counts.success && result.success, message);
  const { readyCount, ordinaryCount, preassignedCount, totalCount, futureCount, observationUntilMs } = counts.data;
  const { publication, cleanup, scheduler, publicHealth, verifiedUtc } = result.data;
  assert.ok((totalCount > 0 || readyCount > 0) && totalCount === preassignedCount + futureCount &&
    readyCount === preassignedCount + ordinaryCount && publicationComplete(counts.data, {
      ...publication, generationSeeded: publication.slots, readyCount: publication.readyAtActivation,
      futureCount: publication.futureAllocations, remainingCleanup: cleanup.remaining,
    }) && publication.publiclyReadyAtVerification + publication.hatchedAtVerification === readyCount &&
    scheduler.observationDeadlineUtc === observationUntilMs && observationMatches(readyCount, observationUntilMs, {
      scheduledTimeMs: scheduler.scheduledUtc, verifiedAtMs: verifiedUtc, hatched: publication.hatchedAtVerification,
      batchReadyAtCheck: publicHealth.batchReadyAtCheck, publiclyReady: publicHealth.readyListCount,
    }), message);
}
