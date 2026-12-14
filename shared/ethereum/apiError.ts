import type { ApiErrorCode } from '../apiErrorCode.ts';

export class EthereumApiError extends Error {
  readonly code: ApiErrorCode;
  readonly details?: unknown;

  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = 'EthereumApiError';
  }
}
