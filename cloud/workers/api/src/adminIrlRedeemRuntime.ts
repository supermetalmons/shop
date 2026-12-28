import { AdminIrlRedeemPrepareError } from './adminIrlRedeemErrors.js';
import type { ApiDropConfig } from './dropConfig.js';
import { buildReceiptDropRuntime } from './solanaDropRuntime.js';

export type AdminIrlRedeemRuntime = ReturnType<typeof buildRuntime>;

export function buildRuntime(config: ApiDropConfig) {
  return buildReceiptDropRuntime(config, {
    error: AdminIrlRedeemPrepareError,
    invalidConfigurationMessage: 'Admin IRL redeem drop configuration is invalid.',
  });
}
