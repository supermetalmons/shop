import { summarizePayloadShape } from '../../shared/logSummaries.ts';
import {
  ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
  STRIPE_CHECKOUT_RETRY_HEADER,
  STRIPE_CHECKOUT_RETRY_SAME_OPERATION,
  type AdminIrlRedeemFinalizeRecovery,
} from '../../shared/contracts.ts';
import type { ApiRequest, AuthenticatedApiPath, AuthenticatedRoute, SingleApiPath } from '../../shared/api/contracts.ts';
import { ensureAnonymousSession } from '../lib/anonymousSession';
import { ensureDmxGuestSession } from '../lib/dmxGuestSession';
import { AUTHENTICATED_API_ORIGIN } from '../lib/authenticatedApiOrigin';
import { ensureStaffWalletSession } from '../lib/staffWalletSession';

const DEBUG_API = (() => {
  if (import.meta.env?.DEV) return true;
  try { return typeof window !== 'undefined' && window.localStorage?.getItem('monsDebugApi') === '1'; }
  catch { return false; }
})();

function summarizeError(err: unknown) {
  const anyErr = err as any;
  if (anyErr && typeof anyErr === 'object') {
    return {
      name: anyErr.name,
      code: anyErr.code,
      message: anyErr.message,
      details: anyErr.details,
      stack: anyErr.stack,
    };
  }
  return { message: String(err) };
}
function makeCallId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type ProfileApiErrorPayload = {
  code: string;
  message: string;
  details?: unknown;
  recovery?: AdminIrlRedeemFinalizeRecovery;
  retryAfterMs?: number;
  status?: number;
  retrySameOperation?: boolean;
};

export class ProfileApiError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly recovery?: AdminIrlRedeemFinalizeRecovery;
  readonly retryAfterMs?: number;
  readonly status?: number;
  readonly retrySameOperation: boolean;

  constructor(payload: ProfileApiErrorPayload) {
    super(payload.message);
    this.name = 'ProfileApiError';
    this.code = payload.code;
    this.details = payload.details;
    this.recovery = payload.recovery;
    this.retryAfterMs = payload.retryAfterMs;
    this.status = payload.status;
    this.retrySameOperation = payload.retrySameOperation === true;
  }
}

function retrySameOperation(response: Response): boolean {
  return response.status === 499 ||
    response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER) === STRIPE_CHECKOUT_RETRY_SAME_OPERATION;
}

function replaySafeUnrecognizedResponse(
  response: Response,
  replaySafe: boolean,
): boolean {
  return replaySafe && response.status >= 500;
}

const PROFILE_API_MAX_RETRY_AFTER_MS = 60_000;

function responseRetryAfterMs(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value || !/^\d+$/.test(value)) return undefined;
  const milliseconds = Number(value) * 1_000;
  return Number.isSafeInteger(milliseconds)
    ? Math.min(milliseconds, PROFILE_API_MAX_RETRY_AFTER_MS)
    : PROFILE_API_MAX_RETRY_AFTER_MS;
}

function profileApiErrorPayload(
  value: unknown,
  response: Response,
  replaySafe: boolean,
): ProfileApiErrorPayload {
  const status = response.status;
  const retryAfterMs = responseRetryAfterMs(response);
  const responseMetadata = {
    status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    retrySameOperation: retrySameOperation(response),
  };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const error = (value as Record<string, unknown>).error;
    if (error === 'commerce-maintenance' && status === 503) {
      return {
        code: 'commerce-maintenance',
        message: 'Commerce is temporarily unavailable.',
        ...responseMetadata,
        retrySameOperation: responseMetadata.retrySameOperation || replaySafe,
      };
    }
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const code = (error as Record<string, unknown>).code;
      const message = (error as Record<string, unknown>).message;
      const details = (error as Record<string, unknown>).details;
      const recovery = (error as Record<string, unknown>).recovery;
      if (typeof code === 'string' && code && typeof message === 'string' && message) {
        return {
          code,
          message,
          ...(details === undefined ? {} : { details }),
          ...(recovery === ADMIN_IRL_REDEEM_FINALIZE_RECOVERY ? { recovery } : {}),
          ...responseMetadata,
        };
      }
    }
  }
  return {
    code: status >= 500 ? 'unavailable' : `http-${status}`,
    message: 'Profile API request failed.',
    ...responseMetadata,
    retrySameOperation: responseMetadata.retrySameOperation ||
      replaySafeUnrecognizedResponse(response, replaySafe),
  };
}

type AuthenticatedUserCredential = {
  authSubject: string;
  token?: string;
};

async function authenticatedUserCredential(forceRefresh: boolean): Promise<AuthenticatedUserCredential> {
  const staffSession = await ensureStaffWalletSession(forceRefresh);
  if (staffSession) return { authSubject: staffSession.wallet, token: staffSession.token };
  const session = await ensureAnonymousSession(forceRefresh);
  return { authSubject: session.subject };
}

export type ProfileApiClientDependencies = {
  fetch: typeof fetch;
  getCredential: (forceRefresh: boolean) => Promise<AuthenticatedUserCredential>;
  origin: () => string;
  timeoutMs: number;
};

export type AuthenticatedApiCall = <P extends AuthenticatedApiPath>(
  route: AuthenticatedRoute<P>,
  data: NoInfer<ApiRequest<P>>,
  credentialCapture?: { authSubject?: string },
  options?: AuthenticatedApiCallOptions,
) => Promise<unknown>;

export type AuthenticatedApiCallOptions = {
  signal?: AbortSignal;
  dmxGuestIdentity?: boolean;
  headers?: Readonly<Record<string, string>>;
  credentialSubjectHeader?: string;
  expectedAuthSubject?: string | null;
  onCredential?: (authSubject: string) => void;
  onDispatch?: () => void;
  onPreDispatchFailure?: () => void;
  onResponseStatus?: (status: number) => void;
  replaySafe?: boolean;
  timeoutMs?: number;
};

const defaultProfileApiDependencies: Omit<ProfileApiClientDependencies, 'timeoutMs'> = {
  fetch: (input, init) => fetch(input, init),
  getCredential: authenticatedUserCredential,
  origin: () => AUTHENTICATED_API_ORIGIN,
};

function profileApiDeadlineError(
  retrySameOperation = true,
  retryAfterMs?: number,
): ProfileApiError {
  return new ProfileApiError({
    code: 'deadline-exceeded',
    message: 'Profile API request timed out.',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    retrySameOperation,
  });
}

async function waitForProfileApiValue<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function requestProfileApi<P extends AuthenticatedApiPath>(
  pathname: SingleApiPath<P>,
  data: NoInfer<ApiRequest<P>>,
  dependencies: ProfileApiClientDependencies,
  credentialCapture?: { authSubject?: string },
  options?: AuthenticatedApiCallOptions,
): Promise<unknown> {
  const startedAt = Date.now();
  const callId = DEBUG_API ? makeCallId() : undefined;
  const controller = new AbortController();
  const signal = options?.signal;
  signal?.throwIfAborted();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const requestedTimeoutMs = options?.timeoutMs;
  const replaySafe = options?.replaySafe === true;
  const timeoutMs = typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)
    ? Math.max(1, Math.min(dependencies.timeoutMs, Math.floor(requestedTimeoutMs)))
    : dependencies.timeoutMs;
  const timeout = setTimeout(
    () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
    timeoutMs,
  );
  let initialAuthSubject = options?.expectedAuthSubject;
  let deadlineRetryAfterMs: number | undefined;
  let deadlineRetrySameOperation = replaySafe;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      deadlineRetryAfterMs = undefined;
      deadlineRetrySameOperation = replaySafe;
      let dispatched = false;
      try {
        signal?.throwIfAborted();
        const credential = await waitForProfileApiValue(dependencies.getCredential(attempt > 0), controller.signal);
        signal?.throwIfAborted();
        const token = credential.token;
        if (initialAuthSubject === undefined) initialAuthSubject = credential.authSubject;
        else if (credential.authSubject !== initialAuthSubject) {
          throw new ProfileApiError({
            code: 'auth-subject-changed',
            message: 'Authentication changed. Please retry.',
          });
        }
        if (credentialCapture) credentialCapture.authSubject = credential.authSubject;
        options?.onCredential?.(credential.authSubject);
        if (DEBUG_API) {
          console.info(`[mons/api] → ${pathname}`, { callId, payload: summarizePayloadShape(data) });
        }
        const url = `${dependencies.origin()}${pathname}`;
        const init: RequestInit = {
          method: 'POST',
          headers: {
            ...options?.headers,
            ...(options?.credentialSubjectHeader && { [options.credentialSubjectHeader]: credential.authSubject }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            'Content-Type': 'application/json',
            'X-Mons-CSRF': '1',
          },
          body: JSON.stringify(data),
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        };
        options?.onDispatch?.();
        dispatched = true;
        const response = await dependencies.fetch(url, init);
        signal?.throwIfAborted();
        options?.onResponseStatus?.(response.status);
        deadlineRetryAfterMs = responseRetryAfterMs(response);
        deadlineRetrySameOperation = (replaySafe && response.ok) ||
          retrySameOperation(response) ||
          replaySafeUnrecognizedResponse(response, replaySafe);
        let payload: unknown;
        try {
          payload = await waitForProfileApiValue(response.json(), controller.signal);
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason;
          throw new ProfileApiError({
            code: 'unavailable',
            message: 'Profile API returned malformed JSON.',
            details: error,
            ...(deadlineRetryAfterMs === undefined ? {} : { retryAfterMs: deadlineRetryAfterMs }),
            status: response.status,
            retrySameOperation: (replaySafe && response.ok) ||
              retrySameOperation(response) ||
              replaySafeUnrecognizedResponse(response, replaySafe),
          });
        }
        if (response.status === 401 && attempt === 0) continue;
        if (!response.ok) throw new ProfileApiError(profileApiErrorPayload(payload, response, replaySafe));
        if (DEBUG_API) {
          console.info(`[mons/api] ← ${pathname}`, {
            callId,
            ms: Date.now() - startedAt,
            data: summarizePayloadShape(payload),
          });
        }
        return payload;
      } catch (error) {
        signal?.throwIfAborted();
        const normalizedError = controller.signal.aborted
          ? profileApiDeadlineError(deadlineRetrySameOperation, deadlineRetryAfterMs)
          : error;
        if (!dispatched) {
          if (attempt === 0 && normalizedError instanceof ProfileApiError && normalizedError.code === 'unauthenticated') continue;
          options?.onPreDispatchFailure?.();
        }
        console.error(`[mons/api] ✖ ${pathname}`, {
          ...(callId ? { callId } : {}),
          ms: Date.now() - startedAt,
          error: summarizeError(normalizedError),
        });
        throw normalizedError;
      }
    }
    throw new ProfileApiError({ code: 'unauthenticated', message: 'Authentication is required.' });
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timeout);
  }
}

export const callProfileApi: AuthenticatedApiCall = (route, data, credentialCapture, options) =>
  requestProfileApi(route.path, data, {
    ...defaultProfileApiDependencies,
    ...(options?.dmxGuestIdentity ? { getCredential: async (forceRefresh: boolean) => ({
      authSubject: (await ensureDmxGuestSession(forceRefresh)).subject,
    }) } : {}),
    timeoutMs: route.timeoutMs,
  }, credentialCapture, options);
