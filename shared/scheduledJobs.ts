export const SCHEDULED_JOB_EVENT = 'scheduled_reconciliation_job';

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
