import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import {
  encodeTarotClaim, TAROT_API_PATHS, TAROT_CHAIN_ID, TAROT_MAX_CARDS, tarotChainId, tarotReceiptTokenId,
  type PasskeyClaimOperation, type TarotBackendClaim, type TarotClaimRequest, type TarotClaimResponse,
  type TarotConfig, type TarotConfirmRequest, type TarotConfirmResponse, type TarotFinalizedState,
  type TarotPrepareRequest, type TarotPrepareResponse, type TarotRequest, type TarotStatus, type TarotStatusRequest,
} from '../ethereum/tarot.ts';
import { isTarotTokenId } from '../ethereum/tarotCard.ts';
import { DMX_CLAIM_FENCE, type DmxClaimFenceReadiness } from '../ethereum/tarotSaleFence.ts';
import type { PasskeyChainId } from '../passkeySafe.ts';
import { ethereumAmount, ethereumCount, isEthereumHash, matchesEthereumAddress, validEthereumNetwork } from '../ethereum/validation.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { validatedRoute } from './validatedRoute.ts';
import { isRecord } from './validation.ts';

export type PasskeyStatusRequest = {
  operationId: string; tokenId: number; expectedWallet: string; expectedCollection: string; chainId?: PasskeyChainId;
};
export type PasskeySubmitRequest = TarotRequest & Omit<PasskeyStatusRequest, 'operationId'> & { requestId: string };

export function isTarotOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function matchesCard(value: unknown, request: Pick<TarotRequest, 'tokenId'>): value is Record<string, unknown> & {
  tokenId: number; receiptTokenId: number;
} {
  return isRecord(value) && isTarotTokenId(request.tokenId) && value.tokenId === request.tokenId &&
    value.receiptTokenId === tarotReceiptTokenId(request.tokenId);
}

export function parseTarotConfig(value: unknown, request: TarotRequest): TarotConfig | null {
  const chainId = tarotChainId(request.testnet);
  if (!isRecord(value) || typeof value.testnet !== 'boolean' || value.testnet !== request.testnet ||
    value.chainId !== chainId || value.maxCards !== TAROT_MAX_CARDS ||
    typeof value.enabled !== 'boolean' || !validEthereumNetwork(value) || !ethereumCount(value.deploymentBlock) ||
    (value.confirmationBlocks !== 1 && value.confirmationBlocks !== 3)) return null;
  const contractAddress = normalizeEthereumAddress(value.contractAddress);
  if (value.contractAddress !== null && (!contractAddress || /^0x0{40}$/.test(contractAddress)) || value.enabled && !contractAddress) return null;
  try {
    if (new URL(value.explorerUrl).protocol !== 'https:') return null;
  } catch { return null; }
  const { chainName, walletRpcUrl, explorerUrl, testnet, enabled, deploymentBlock, confirmationBlocks, maxCards } = value;
  return { chainId, chainName, walletRpcUrl, explorerUrl, testnet, contractAddress, enabled, deploymentBlock, confirmationBlocks, maxCards };
}

function parseSaleFence(value: unknown, config: TarotConfig): DmxClaimFenceReadiness | null {
  if (!isRecord(value) || config.chainId !== DMX_CLAIM_FENCE.chainId || config.contractAddress !== DMX_CLAIM_FENCE.collection ||
    Object.entries(DMX_CLAIM_FENCE).some(([key, expected]) => value[key] !== expected)) return null;
  const { sponsorshipEnabled, signedReservedPending, chainRecoveryRequired, relayerAddress, latestNonce, pendingNonce,
    journalNextNonce, pendingOccupancySha256, nonceStatus, paidAllocationVersion, paidAllocatedPending } = value;
  if (typeof sponsorshipEnabled !== 'boolean' || !ethereumCount(signedReservedPending) || !ethereumCount(chainRecoveryRequired) ||
    typeof relayerAddress !== 'string' || !normalizeEthereumAddress(relayerAddress) ||
    !ethereumAmount(latestNonce) || !ethereumAmount(pendingNonce) || (journalNextNonce !== null && !ethereumAmount(journalNextNonce)) ||
    (pendingOccupancySha256 !== null && (typeof pendingOccupancySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pendingOccupancySha256))) ||
    (nonceStatus !== 'ready' && nonceStatus !== 'untracked' && nonceStatus !== 'retry') ||
    (paidAllocationVersion !== undefined && paidAllocationVersion !== 1) ||
    (paidAllocatedPending !== undefined && !ethereumCount(paidAllocatedPending))) return null;
  return { ...DMX_CLAIM_FENCE, sponsorshipEnabled, signedReservedPending, chainRecoveryRequired, relayerAddress,
    latestNonce, pendingNonce, journalNextNonce, pendingOccupancySha256, nonceStatus,
    ...(paidAllocationVersion !== undefined && { paidAllocationVersion }), ...(paidAllocatedPending !== undefined && { paidAllocatedPending }) };
}

function finalized(value: unknown): TarotFinalizedState | null {
  if (!isRecord(value) || !ethereumCount(value.blockNumber) || !isEthereumHash(value.blockHash) ||
    !ethereumCount(value.timestamp) || typeof value.claimed !== 'boolean') return null;
  return { blockNumber: value.blockNumber, blockHash: value.blockHash.toLowerCase(), timestamp: value.timestamp, claimed: value.claimed };
}

function parseBackendClaim(value: unknown, legacyWallet = false): TarotBackendClaim | null {
  if (!isRecord(value) || !isTarotOperationId(value.requestId)) return null;
  const { state, transactionHash, error, revision, finalized } = value;
  const recipient = normalizeEthereumAddress(value.recipient);
  if (!recipient || /^0x0{40}$/.test(recipient) ||
    (state !== 'submitting' && state !== 'pending' && state !== 'confirmed' && state !== 'failed' && state !== 'recovery-required') ||
    (transactionHash !== null && !isEthereumHash(transactionHash)) ||
    (transactionHash === null && (state === 'pending' || state === 'confirmed')) ||
    (error !== undefined && typeof error !== 'string') || (revision !== undefined && !ethereumCount(revision)) ||
    (finalized !== undefined && typeof finalized !== 'boolean')) return null;
  return { requestId: value.requestId, state, recipient, transactionHash: transactionHash?.toLowerCase() ?? null,
    ...(error !== undefined && { error }), ...(revision !== undefined && { revision }), ...(finalized !== undefined && { finalized }),
    ...(legacyWallet && value.indexedMintObserved === true && { indexedMintObserved: true }),
    ...(legacyWallet && value.indexedMintFinalized === true && { indexedMintFinalized: true }),
    ...(legacyWallet && value.indexedMintRetryable === true && { indexedMintRetryable: true }) };
}

function status(value: unknown, request: TarotStatusRequest): TarotStatus | null {
  if (!matchesCard(value, request) || typeof value.claimed !== 'boolean' ||
    !ethereumCount(value.observedBlock) || !ethereumCount(value.observedTimestamp) || !isEthereumHash(value.blockHash) ||
    (value.passkeyEnabled !== undefined && typeof value.passkeyEnabled !== 'boolean')) return null;
  const { tokenId, receiptTokenId, claimed, observedBlock, observedTimestamp, blockHash, passkeyEnabled } = value;
  const config = parseTarotConfig(value.config, request);
  if (!config) return null;
  const saleFence = request.includeSaleFence ? parseSaleFence(value.saleFence, config) : null;
  if (value.saleFence !== undefined && !saleFence) return null;
  const backendClaim = value.backendClaim == null ? value.backendClaim : parseBackendClaim(value.backendClaim);
  const finalizedState = finalized(value.finalizedState);
  if ((value.backendClaim != null && !backendClaim) || (value.finalizedState !== undefined && !finalizedState) ||
    (request.requestId && backendClaim && backendClaim.requestId !== request.requestId)) return null;
  return { tokenId, receiptTokenId, config, claimed, observedBlock, observedTimestamp, blockHash,
    ...(passkeyEnabled !== undefined && { passkeyEnabled }), ...(saleFence && { saleFence }),
    ...(finalizedState && { finalizedState }), ...(backendClaim !== undefined && { backendClaim }) };
}

function claim(value: unknown, request: TarotClaimRequest | PasskeySubmitRequest): TarotClaimResponse | null {
  if (!matchesCard(value, request)) return null;
  const backendClaim = parseBackendClaim(value.backendClaim, 'expectedWallet' in request);
  if (!backendClaim || ('expectedWallet' in request && !matchesEthereumAddress(backendClaim.recipient, request.expectedWallet))) return null;
  return { tokenId: value.tokenId, receiptTokenId: value.receiptTokenId, backendClaim };
}

function prepare(value: unknown, request: TarotPrepareRequest & { contractAddress: string | null; nowMs?: number }): TarotPrepareResponse | null {
  if (!matchesCard(value, request) || !matchesEthereumAddress(value.wallet, request.wallet) ||
    !ethereumCount(value.deadline) || !ethereumCount(value.expiresAtMs) || value.expiresAtMs !== value.deadline * 1000 ||
    value.expiresAtMs <= (request.nowMs ?? Date.now()) ||
    typeof value.signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(value.signature) || !isRecord(value.transaction)) return null;
  const { tokenId, receiptTokenId, wallet, deadline, expiresAtMs, signature } = value;
  const chainId = tarotChainId(request.testnet);
  const { to, data, value: amount } = value.transaction;
  if (value.transaction.chainId !== chainId || !matchesEthereumAddress(to, request.contractAddress) ||
    amount !== '0x0' || data !== encodeTarotClaim(request.tokenId, deadline, signature)) return null;
  return { tokenId, receiptTokenId, wallet, deadline, expiresAtMs, signature, transaction: { chainId, to, data, value: amount } };
}

function confirm(value: unknown, request: TarotConfirmRequest): TarotConfirmResponse | null {
  if (!matchesCard(value, request)) return null;
  const { tokenId, receiptTokenId, status, transactionHash, confirmations, blockNumber, blockHash } = value;
  if (!isEthereumHash(transactionHash) || transactionHash !== request.transactionHash ||
    (status !== 'pending' && status !== 'confirmed' && status !== 'failed') || !ethereumCount(confirmations) ||
    !(blockNumber === null && blockHash === null || ethereumCount(blockNumber) && blockNumber > 0 && isEthereumHash(blockHash)) ||
    (status !== 'pending' && (confirmations < 1 || blockNumber === null)) ||
    (value.finalized !== undefined && typeof value.finalized !== 'boolean') ||
    (value.finalized === true && status === 'pending')) return null;
  const finalizedState = finalized(value.finalizedState);
  if (value.finalizedState !== undefined && !finalizedState) return null;
  if (value.finalized && finalizedState && (blockNumber === null || finalizedState.blockNumber < blockNumber ||
    finalizedState.blockNumber === blockNumber && finalizedState.blockHash !== blockHash?.toLowerCase())) return null;
  return { tokenId, receiptTokenId, status, transactionHash, confirmations, blockNumber, blockHash,
    ...(value.finalized !== undefined && { finalized: value.finalized }), ...(finalizedState && { finalizedState }) };
}

function passkeyOperation(value: unknown, request: PasskeyStatusRequest | PasskeySubmitRequest): PasskeyClaimOperation | null {
  const chainId = 'testnet' in request ? tarotChainId(request.testnet) : request.chainId ?? TAROT_CHAIN_ID;
  const expectedId = 'operationId' in request ? request.operationId : request.requestId;
  if (!matchesCard(value, request) || !isTarotOperationId(value.operationId) || value.operationId !== expectedId ||
    (request.chainId !== undefined && request.chainId !== chainId) ||
    (value.chainId === undefined ? chainId !== TAROT_CHAIN_ID : value.chainId !== chainId) ||
    !matchesEthereumAddress(value.wallet, request.expectedWallet) ||
    !matchesEthereumAddress(value.collection, request.expectedCollection)) return null;
  const { operationId, tokenId, receiptTokenId, wallet, collection, state } = value;
  const operation = { operationId, tokenId, receiptTokenId, wallet, collection, ...(value.chainId !== undefined && { chainId }) };
  if (state === 'admitted') {
    const backendClaim = parseBackendClaim(value.backendClaim);
    if (!backendClaim || backendClaim.requestId !== operationId || backendClaim.recipient !== request.expectedWallet.toLowerCase()) return null;
    return { ...operation, state, backendClaim };
  }
  if (state === 'queued') {
    const { message, recoveryRequired } = value;
    if ((message !== undefined && typeof message !== 'string') || (recoveryRequired !== undefined && recoveryRequired !== true)) return null;
    return { ...operation, state, ...(message !== undefined && { message }), ...(recoveryRequired && { recoveryRequired }) };
  }
  if (state === 'rejected' && isRecord(value.error)) {
    const { code, message, sponsorshipExhausted } = value.error;
    if (typeof code !== 'string' || typeof message !== 'string' ||
      (sponsorshipExhausted !== undefined && sponsorshipExhausted !== true)) return null;
    return { ...operation, state, error: { code, message, ...(sponsorshipExhausted && { sponsorshipExhausted }) } };
  }
  return null;
}

export const tarotRoutes = {
  status: ethereumRoute('POST', TAROT_API_PATHS.status, status),
  prepare: ethereumRoute('POST', TAROT_API_PATHS.prepare, prepare),
  confirm: ethereumRoute('POST', TAROT_API_PATHS.confirm, confirm),
  claim: ethereumRoute('POST', TAROT_API_PATHS.claim, (value, request: TarotClaimRequest) => claim(value, request)),
};

function passkeyRoute<Path extends `/passkeys/${string}`, Request, Result extends object>(
  path: Path, decode: (value: unknown, request: Request) => Result | null,
) {
  return { ...validatedRoute(path, decode, 30_000), method: 'POST' as const };
}

export const tarotPasskeyRoutes = {
  claim: passkeyRoute('/passkeys/claim', (value, request: PasskeySubmitRequest) => claim(value, request)),
  submit: passkeyRoute('/passkeys/claim/submit', (value, request: PasskeySubmitRequest) => passkeyOperation(value, request)),
  status: passkeyRoute('/passkeys/claim/status', (value, request: PasskeyStatusRequest) => passkeyOperation(value, request)),
};
