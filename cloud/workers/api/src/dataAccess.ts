import type { ApiErrorCode } from '../../../../shared/apiErrorCode.js';

export type { ApiErrorCode };

export class ProfileReadError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ProfileReadError';
  }
}

export { isRecord } from '../../../../shared/api/validation.js';
