import type { EthereumRevealDeployment } from './ethereum/revealDeployment.ts';

export const SCHEDULED_JOB_EVENT = 'scheduled_reconciliation_job';
export const SCHEDULED_COMMERCE_PAUSED_EVENT = 'scheduled_reconciliation_job_commerce_paused';
export const SCHEDULED_REVEAL_WATCHDOG_EVENT = 'scheduled_reconciliation_job_reveal_watchdog';

export const scheduledJobGroups = Object.freeze({
  notifications: 'commerce',
  ops: 'independent',
  packStatus: 'commerce',
  stripe: 'commerce',
  stripeNotifications: 'commerce',
  shippedNotifications: 'commerce',
  receiptClaims: 'commerce',
  receiptClaimNotifications: 'commerce',
  preorders: 'commerce',
  ethereum: 'commerce',
  dmxRedemptions: 'commerce',
  passkeyMints: 'commerce',
  ethereumReveal: 'independent',
} as const satisfies Record<string, 'commerce' | 'independent'>);

export type ScheduledJob = keyof typeof scheduledJobGroups;

export function scheduledJobsForRun(commercePaused: boolean) {
  return (Object.keys(scheduledJobGroups) as ScheduledJob[]).filter(job => !commercePaused || scheduledJobGroups[job] === 'independent');
}

export function scheduledRevealWatchdog(deployment: EthereumRevealDeployment) {
  if (deployment.state !== 'active' || !deployment.provisionedAtMs || deployment.retiredAtMs != null ||
    deployment.lastError !== null || deployment.catalogUpdateId != null || !deployment.effectivePackageSha256 ||
    !deployment.effectiveCatalogVersion || !deployment.effectiveCatalogSha256 || !deployment.catalogRevision) return;
  return {
    deploymentId: deployment.deploymentId, registryRevision: deployment.revision,
    catalogVersion: deployment.effectiveCatalogVersion, catalogRevision: deployment.catalogRevision,
    manifestSha256: deployment.effectiveCatalogSha256, packageSha256: deployment.effectivePackageSha256,
  };
}

export type ScheduledRevealWatchdog = NonNullable<ReturnType<typeof scheduledRevealWatchdog>>;

export function sameRevealWatchdog(left: ScheduledRevealWatchdog, right: ScheduledRevealWatchdog): boolean {
  return left.deploymentId === right.deploymentId && left.registryRevision === right.registryRevision &&
    left.catalogRevision === right.catalogRevision && left.catalogVersion === right.catalogVersion &&
    left.manifestSha256 === right.manifestSha256 && left.packageSha256 === right.packageSha256;
}
