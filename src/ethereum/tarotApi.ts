import {
  isTarotOperationId, parseTarotConfig, tarotPasskeyRoutes, tarotRoutes, type PasskeyStatusRequest, type PasskeySubmitRequest,
} from '../../shared/api/tarot';
import type { ApiRoute } from '../../shared/api/validatedRoute';
import { isRecord as record } from '../../shared/api/validation';
import {
  tarotChainId, type TarotClaimRequest, type TarotConfig, type TarotConfirmRequest, type TarotPrepareRequest, type TarotStatusRequest,
} from '../../shared/ethereum/tarot';
import { abortScope } from '../lib/abortScope';
import { ethereumRetryAfterMs } from './retryAfter';

export class TarotApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAt: number | null = null,
    readonly credentialRejected = false, readonly field: 'recipient' | null = null,
    readonly claimAccepted?: boolean, readonly sponsorshipExhausted = false, readonly kind?: string, readonly operationId?: string) { super(message); }
}

function invalid(): never { throw new Error('Couldn’t verify this Tarot claim. Please reload and try again.'); }

const passkeySubmit = tarotPasskeyRoutes.submit.path;
const passkeyStatus = tarotPasskeyRoutes.status.path;

type PostRoute = { path: string; method: 'POST' };

async function post<Request, Result extends object>(route: ApiRoute<string, Request, Result> & PostRoute, request: NoInfer<Request>,
  signal?: AbortSignal, body: unknown = request): Promise<Result> {
  const scope = abortScope(signal ? [signal] : [], route.timeoutMs);
  try {
    const value = await postRequest(route, body, scope.signal, signal);
    return route.decode(value, request) ?? invalid();
  } finally { scope.dispose(); }
}

async function postRequest({ path, method }: PostRoute, body: unknown, requestSignal: AbortSignal, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Mons-CSRF': '1',
      ...(path === passkeySubmit ? { 'X-Mons-Claim-Intake': '1' } : {}) },
    body: JSON.stringify(body), cache: 'no-store', credentials: path === passkeySubmit || path === passkeyStatus ? 'same-origin' : 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: requestSignal,
  });
  const value: unknown = await response.json().catch(error => {
    signal?.throwIfAborted();
    if (response.ok) {
      requestSignal.throwIfAborted();
      if (error instanceof TypeError || error instanceof DOMException) throw error;
    }
    return null;
  });
  if (!response.ok) {
    const detail = record(value) && record(value.error) ? value.error : null;
    const delay = ethereumRetryAfterMs(response.headers.get('Retry-After'),
      detail && record(detail.details) ? detail.details.retryAfterMs : undefined);
    if (path === passkeySubmit || path === passkeyStatus) {
      const details = detail && record(detail.details) ? detail.details : null;
      const notDispatched = path === passkeySubmit && details?.claimAccepted === false && details.requestNotDispatched === true;
      throw new TarotApiError(typeof detail?.message === 'string' ? detail.message : 'Couldn’t check this wallet claim. Please try again.',
        response.status, delay === null ? null : Date.now() + delay, false, null, notDispatched ? false : undefined,
        false, typeof details?.kind === 'string' ? details.kind : undefined,
        path === passkeySubmit && response.status === 409 && details?.kind === 'passkey-claim-operation-exists' &&
          isTarotOperationId(details.operationId) ? details.operationId : undefined);
    }
    const claimPath = path === tarotRoutes.claim.path;
    const recipientError = claimPath && response.status === 400 && detail?.code === 'invalid-argument' &&
      record(detail.details) && detail.details.field === 'recipient';
    const claimRejected = claimPath && detail && record(detail.details) && detail.details.claimAccepted === false;
    const sponsorshipExhausted = Boolean(claimRejected && response.status === 409 && detail?.code === 'failed-precondition' &&
      record(detail.details) && detail.details.kind === 'sponsorship-limit');
    const message = (recipientError || claimRejected && response.status !== 401 && response.status !== 403) && typeof detail?.message === 'string' ? detail.message :
      response.status === 429 ? 'Too many attempts. Please wait a minute and try again.' :
      response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404 ?
        'This Tarot claim link is invalid.' : response.status === 409 ? 'This card’s claim changed. Please try again.' :
          'Couldn’t load this Tarot claim. Please try again.';
    throw new TarotApiError(message, response.status, delay === null ? null : Date.now() + delay,
      response.status === 401 && detail?.code === 'unauthenticated', recipientError ? 'recipient' : null,
      claimRejected ? false : undefined, sponsorshipExhausted);
  }
  return value;
}

export const tarotApi = {
  async status(request: TarotStatusRequest, signal?: AbortSignal) {
    try { return await post(tarotRoutes.status, request, signal); }
    catch (error) {
      if (!(error instanceof TarotApiError) || error.status !== 400 || !request.background && !request.includeFinalized) throw error;
      const { background: _background, includeFinalized: _includeFinalized, ...legacyRequest } = request;
      return post(tarotRoutes.status, legacyRequest, signal);
    }
  },
  claim(request: TarotClaimRequest, signal?: AbortSignal) {
    return post(tarotRoutes.claim, request, signal);
  },
  async passkeyClaim(request: PasskeySubmitRequest, signal?: AbortSignal) {
    const chainId = tarotChainId(request.testnet);
    if (request.chainId !== undefined && request.chainId !== chainId) return invalid();
    return post(tarotPasskeyRoutes.submit, chainId === 1 ? { ...request, chainId } : request, signal);
  },
  async passkeyClaimStatus(request: PasskeyStatusRequest, signal?: AbortSignal) {
    try { return await post(tarotPasskeyRoutes.status, request, signal); }
    catch (error) {
      if (error instanceof TarotApiError && error.status === 404 && error.kind === 'passkey-claim-not-found') return null;
      throw error;
    }
  },
  async prepare(request: TarotPrepareRequest, config: TarotConfig, signal?: AbortSignal) {
    const expected = parseTarotConfig(config, request);
    if (!expected) return invalid();
    return post(tarotRoutes.prepare, { ...request, contractAddress: expected.contractAddress }, signal, request);
  },
  confirm(request: TarotConfirmRequest, signal?: AbortSignal) {
    return post(tarotRoutes.confirm, request, signal);
  },
};
