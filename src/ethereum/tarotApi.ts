import { abortScope } from '../lib/abortScope';
import { encodeTarotClaim, TAROT_API_PATHS, TAROT_MAX_CARDS, tarotChainId, tarotReceiptTokenId,
  type PasskeyClaimOperation, type TarotBackendClaim, type TarotClaimRequest, type TarotClaimResponse,
  type TarotConfig, type TarotConfirmRequest, type TarotConfirmResponse, type TarotFinalizedState, type TarotPrepareRequest,
  type TarotPrepareResponse, type TarotRequest, type TarotStatus, type TarotStatusRequest } from '../../shared/ethereum/tarot';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { ethereumRetryAfterMs } from './retryAfter';
import type { PasskeyChainId } from '../../shared/passkeySafe';

type PasskeyStatusRequest = { operationId: string; tokenId: number; expectedWallet: string; expectedCollection: string; chainId?: PasskeyChainId };
type PasskeySubmitRequest = TarotRequest & Omit<PasskeyStatusRequest, 'operationId'> & { requestId: string };

export class TarotApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAt: number | null = null,
    readonly credentialRejected = false, readonly field: 'recipient' | null = null,
    readonly claimAccepted?: boolean, readonly sponsorshipExhausted = false, readonly kind?: string, readonly operationId?: string) { super(message); }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
function invalid(): never { throw new Error('Couldn’t verify this Tarot claim. Please reload and try again.'); }

function parseConfig(value: unknown, request: TarotRequest): TarotConfig {
  if (!record(value) || typeof value.testnet !== 'boolean' || value.testnet !== request.testnet ||
    value.chainId !== tarotChainId(request.testnet) || value.maxCards !== TAROT_MAX_CARDS ||
    typeof value.enabled !== 'boolean' || typeof value.chainName !== 'string' || !integer(value.deploymentBlock) ||
    (value.confirmationBlocks !== 1 && value.confirmationBlocks !== 3) || typeof value.walletRpcUrl !== 'string' ||
    typeof value.explorerUrl !== 'string') return invalid();
  const address = normalizeEthereumAddress(value.contractAddress);
  if (value.contractAddress !== null && (!address || /^0x0{40}$/.test(address)) || value.enabled && !address) return invalid();
  for (const url of [value.walletRpcUrl, value.explorerUrl]) {
    try { if (new URL(url).protocol !== 'https:') return invalid(); } catch { return invalid(); }
  }
  return { ...value, contractAddress: address } as TarotConfig;
}

function parseFinalizedState(value: unknown): TarotFinalizedState | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || !integer(value.blockNumber) || !hash(value.blockHash) ||
    !integer(value.timestamp) || typeof value.claimed !== 'boolean') return invalid();
  return { blockNumber: value.blockNumber, blockHash: value.blockHash.toLowerCase(), timestamp: value.timestamp, claimed: value.claimed };
}

function parseBackendClaim(value: unknown): TarotBackendClaim {
  if (!record(value) || typeof value.requestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.requestId) ||
    !['submitting', 'pending', 'confirmed', 'failed', 'recovery-required'].includes(String(value.state)) ||
    !normalizeEthereumAddress(value.recipient) || /^0x0{40}$/i.test(String(value.recipient)) ||
    value.transactionHash !== null && !hash(value.transactionHash) ||
    value.error !== undefined && typeof value.error !== 'string' ||
    value.revision !== undefined && !integer(value.revision) ||
    value.finalized !== undefined && typeof value.finalized !== 'boolean' ||
    (value.state === 'pending' || value.state === 'confirmed') && !hash(value.transactionHash)) return invalid();
  return { ...value, recipient: normalizeEthereumAddress(value.recipient)!,
    transactionHash: typeof value.transactionHash === 'string' ? value.transactionHash.toLowerCase() : null } as TarotBackendClaim;
}

const operationId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const passkeySubmit = '/passkeys/claim/submit';
const passkeyStatus = '/passkeys/claim/status';

async function post(path: string, body: TarotRequest | PasskeyStatusRequest, signal?: AbortSignal): Promise<unknown> {
  const scope = abortScope(signal ? [signal] : [], 30_000);
  try { return await postRequest(path, body, scope.signal, signal); }
  finally { scope.dispose(); }
}

async function postRequest(path: string, body: TarotRequest | PasskeyStatusRequest, requestSignal: AbortSignal, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Mons-CSRF': '1',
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
          typeof details.operationId === 'string' && operationId.test(details.operationId) ? details.operationId : undefined);
    }
    const claimPath = path === TAROT_API_PATHS.claim;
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

function matchesCard(value: Record<string, unknown>, request: Pick<TarotRequest,'tokenId'>): boolean {
  return value.tokenId === request.tokenId && value.receiptTokenId === tarotReceiptTokenId(request.tokenId);
}

function parsePasskeyOperation(value: unknown, request: Pick<PasskeyStatusRequest,'tokenId'|'expectedWallet'|'expectedCollection'|'chainId'>, expectedId: string): PasskeyClaimOperation {
  const chainId = request.chainId ?? 11155111;
  if (!record(value) || !matchesCard(value, request) || typeof value.operationId !== 'string' ||
    (value.chainId === undefined ? chainId !== 11155111 : value.chainId !== chainId) ||
    !operationId.test(value.operationId) || value.operationId !== expectedId ||
    normalizeEthereumAddress(value.wallet) !== request.expectedWallet.toLowerCase() ||
    normalizeEthereumAddress(value.collection) !== request.expectedCollection.toLowerCase()) return invalid();
  if (value.state === 'admitted') {
    const backendClaim = parseBackendClaim(value.backendClaim);
    if (backendClaim.requestId !== value.operationId || backendClaim.recipient !== request.expectedWallet.toLowerCase()) return invalid();
    return { ...value, backendClaim } as PasskeyClaimOperation;
  }
  if (value.state === 'queued' && (value.message === undefined || typeof value.message === 'string') &&
    (value.recoveryRequired === undefined || value.recoveryRequired === true)) return value as PasskeyClaimOperation;
  if (value.state === 'rejected' && record(value.error) && typeof value.error.code === 'string' && typeof value.error.message === 'string' &&
    (value.error.sponsorshipExhausted === undefined || value.error.sponsorshipExhausted === true)) return value as PasskeyClaimOperation;
  return invalid();
}

export const tarotApi = {
  async status(request: TarotStatusRequest, signal?: AbortSignal): Promise<TarotStatus> {
    let value: unknown;
    try { value = await post(TAROT_API_PATHS.status, request, signal); }
    catch (error) {
      if (!(error instanceof TarotApiError) || error.status !== 400 || !request.background && !request.includeFinalized) throw error;
      const { background: _background, includeFinalized: _includeFinalized, ...legacyRequest } = request;
      value = await post(TAROT_API_PATHS.status, legacyRequest, signal);
    }
    if (!record(value) || !matchesCard(value, request) || typeof value.claimed !== 'boolean' ||
      !integer(value.observedBlock) || !integer(value.observedTimestamp) || !hash(value.blockHash)) return invalid();
    const backendClaim = value.backendClaim == null ? value.backendClaim : parseBackendClaim(value.backendClaim);
    const finalizedState = parseFinalizedState(value.finalizedState);
    if (request.requestId && backendClaim && backendClaim.requestId !== request.requestId) return invalid();
    return { ...value, config: parseConfig(value.config, request),
      ...(finalizedState !== undefined ? { finalizedState } : {}),
      ...(backendClaim !== undefined ? { backendClaim } : {}) } as TarotStatus;
  },
  async claim(request: TarotClaimRequest, signal?: AbortSignal): Promise<TarotClaimResponse> {
    const value = await post(TAROT_API_PATHS.claim, request, signal);
    if (!record(value) || !matchesCard(value, request)) return invalid();
    return { tokenId: request.tokenId, receiptTokenId: tarotReceiptTokenId(request.tokenId), backendClaim: parseBackendClaim(value.backendClaim) };
  },
  async passkeyClaim(request: PasskeySubmitRequest, signal?: AbortSignal) {
    const chainId = tarotChainId(request.testnet);
    if (request.chainId !== undefined && request.chainId !== chainId) return invalid();
    const body = chainId === 1 ? { ...request, chainId } : request;
    return parsePasskeyOperation(await post(passkeySubmit, body, signal), body, request.requestId);
  },
  async passkeyClaimStatus(request: PasskeyStatusRequest, signal?: AbortSignal) {
    try { return parsePasskeyOperation(await post(passkeyStatus, request, signal), request, request.operationId); }
    catch (error) {
      if (error instanceof TarotApiError && error.status === 404 && error.kind === 'passkey-claim-not-found') return null;
      throw error;
    }
  },
  async prepare(request: TarotPrepareRequest, config: TarotConfig, signal?: AbortSignal): Promise<TarotPrepareResponse> {
    const expected = parseConfig(config, request);
    const value = await post(TAROT_API_PATHS.prepare, request, signal);
    if (!record(value) || !matchesCard(value, request) || normalizeEthereumAddress(value.wallet) !== normalizeEthereumAddress(request.wallet) ||
      !integer(value.deadline) || !integer(value.expiresAtMs) || value.expiresAtMs !== value.deadline * 1000 || value.expiresAtMs <= Date.now() ||
      typeof value.signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(value.signature) || !record(value.transaction)) return invalid();
    const transaction = value.transaction;
    if (transaction.chainId !== expected.chainId || normalizeEthereumAddress(transaction.to) !== expected.contractAddress ||
      transaction.value !== '0x0' || transaction.data !== encodeTarotClaim(request.tokenId, value.deadline, value.signature)) return invalid();
    return value as TarotPrepareResponse;
  },
  async confirm(request: TarotConfirmRequest, signal?: AbortSignal): Promise<TarotConfirmResponse> {
    const value = await post(TAROT_API_PATHS.confirm, request, signal);
    if (!record(value) || !matchesCard(value, request) || value.transactionHash !== request.transactionHash ||
      !['pending', 'confirmed', 'failed'].includes(String(value.status)) || !integer(value.confirmations) ||
      !(value.blockNumber === null && value.blockHash === null || integer(value.blockNumber) && value.blockNumber > 0 && hash(value.blockHash)) ||
      value.status !== 'pending' && (value.confirmations < 1 || value.blockNumber === null) ||
      value.finalized !== undefined && typeof value.finalized !== 'boolean' ||
      value.finalized === true && value.status === 'pending') return invalid();
    const finalizedState = parseFinalizedState(value.finalizedState);
    if (value.finalized === true && finalizedState &&
      (finalizedState.blockNumber < Number(value.blockNumber) || finalizedState.blockNumber === value.blockNumber &&
        finalizedState.blockHash !== String(value.blockHash).toLowerCase())) return invalid();
    return { ...value, ...(finalizedState !== undefined ? { finalizedState } : {}) } as TarotConfirmResponse;
  },
};
