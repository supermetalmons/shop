import type { ScheduledRevealWatchdog } from '../../shared/scheduledJobs.ts';

export const watchdogEvidence: import('zod').ZodType<ScheduledRevealWatchdog>;
export function successfulJob(row: unknown, requireReveal: boolean): boolean;
export function runScheduledObservation(options: {
  versionId: string; afterMs: number; directory: string; timeoutMs?: number; watchdog: ScheduledRevealWatchdog;
}): Promise<{
  status: string; cron: string; invocationOutcome: string; exceptionCount: number;
  workerVersionId: string; afterMs: number; scheduledTimeMs: number; eventTimestampMs: number;
  commercePaused: boolean; watchdog: ScheduledRevealWatchdog; jobCount: number; jobs: { job: string; completed: number }[];
}>;
