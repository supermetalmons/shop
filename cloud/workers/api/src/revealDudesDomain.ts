import { PublicKey } from '@solana/web3.js';
import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import { DEPLOYMENT_DROPS } from '../../../../shared/deploymentRegistry.js';
import { buildOpeningDropRuntime } from './solanaDropRuntime.js';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../../shared/solanaProgramAddresses.js';
import type { ProfileProviderFetch } from './boundedResponse.js';
import type { ApiErrorCode } from './dataAccess.js';
import type { RevealSubmissionRecord } from './revealSubmissionD1.js';

export const MPL_CORE_PROGRAM_ID = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);

export type RevealErrorCode = ApiErrorCode;

export class RevealDudesError extends Error {
  constructor(
    readonly code: RevealErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RevealDudesError';
  }
}

export class RevealRpcError extends RevealDudesError {
  constructor(
    message: string,
    readonly rpcCode?: number,
    readonly rpcData?: unknown,
  ) {
    super('unavailable', message, {
      ...(rpcCode === undefined ? {} : { upstreamCode: rpcCode }),
    });
    this.name = 'RevealRpcError';
  }
}

export type RevealRuntime = ReturnType<typeof runtimeForDrop>;

export type ProviderContext = {
  apiKey: string;
  fetch: ProfileProviderFetch;
  signal: AbortSignal;
};

export type RevealContext = {
  commerceDb: D1Database;
  nowMs: number;
  providerFetch: ProfileProviderFetch;
  signal: AbortSignal;
  dataDb?: D1Database;
  opsDb?: D1Database;
};

export type RevealSubmission = RevealSubmissionRecord;

export type RevealSubmissionOutcome = 'confirmed' | 'failed' | 'expired' | 'unknown';

export const RESERVATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function runtimeForDrop(rawDropId: string) {
  const dropId = normalizeDropId(rawDropId);
  const config = DEPLOYMENT_DROPS[dropId];
  if (!config) throw new RevealDudesError('invalid-argument', `Unsupported dropId: ${dropId}`);
  return buildOpeningDropRuntime(config, {
    dropId,
    error: RevealDudesError,
    invalidConfigurationMessage: 'This drop does not support opening.',
  });
}
