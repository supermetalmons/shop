import type { TarotBackendClaim, TarotStatus } from '../../shared/ethereum/tarot';

export type TarotClaimIntent = {
  requestId: string;
  recipient: string;
  operation: TarotBackendClaim | null;
  passkey?: 'unsubmitted' | 'uncertain' | 'observing';
  needsSignIn?: boolean;
  rejected?: 'retry' | 'wallet';
  rejectionError?: string | null;
};

export const WALLET_RETRY = 'This sponsored claim failed. Connect an Ethereum wallet to try again.';
const CLAIM_FAILED = 'This claim could not be completed. Please try again later.';

const terminal = (claim: TarotBackendClaim) => claim.state === 'failed' || claim.state === 'confirmed';
const canObserveCard = (claim: TarotBackendClaim | null) =>
  !claim?.transactionHash || claim.state === 'failed' && claim.finalized === true;
const finalizedClaim = (status: TarotStatus) =>
  status.backendClaim?.state === 'confirmed' && status.backendClaim.finalized === true;

export function shouldPersistClaim(intent: TarotClaimIntent): boolean {
  return Boolean(intent.passkey || intent.rejected || !intent.operation?.finalized || !terminal(intent.operation));
}

export function claimNeedsWallet(intent: TarotClaimIntent | null, claim: TarotBackendClaim | null | undefined, sponsorshipLimited: boolean) {
  return sponsorshipLimited || intent?.rejected === 'wallet' ||
    claim?.state === 'failed' && claim.finalized === true && claim.transactionHash !== null;
}

export function tarotClaimView(intent: TarotClaimIntent | null, status: TarotStatus | null) {
  const reported = status?.backendClaim;
  const operation = intent?.operation ?? (reported && (!intent?.passkey || intent.rejected) &&
    (!intent || reported.requestId === intent.requestId || !terminal(reported)) ? reported : null);
  const pending = !status?.claimed && Boolean(operation ? operation.state !== 'failed' : intent && !intent.rejected);
  const observeRejection = status?.claimed && intent?.rejected && canObserveCard(operation);
  const observeRequest = operation ? !operation.finalized && (operation.transactionHash !== null || !terminal(operation))
    : intent && !intent.rejected;
  const watching = intent?.passkey
    ? !intent.rejected && !intent.needsSignIn && (!operation?.finalized || operation.state === 'confirmed' && !status?.claimed)
    : pending || status?.config.confirmationBlocks === 1 && Boolean(observeRejection || observeRequest);
  const claimedPasskeyWallet = intent?.passkey && !intent.needsSignIn && operation &&
    operation.recipient.toLowerCase() === intent.recipient.toLowerCase() && operation.requestId === intent.requestId &&
    operation.state === 'confirmed' && operation.transactionHash && status?.claimed ? operation.recipient : null;
  return { operation, pending, watching, claimedPasskeyWallet };
}

function canReplaceClaim(existing: TarotBackendClaim, incoming: TarotBackendClaim) {
  if (existing.transactionHash && !incoming.transactionHash) return false;
  const previous = existing.revision;
  const revision = incoming.revision;
  const versioned = previous !== undefined && revision !== undefined;
  if (versioned && revision < previous) return false;
  if (!terminal(existing) || terminal(incoming)) return true;
  return versioned && revision > previous && !existing.finalized &&
    existing.transactionHash !== null && incoming.transactionHash === existing.transactionHash;
}

export function reconcileTarotClaim(previous: TarotClaimIntent | null, incoming: TarotBackendClaim, context: {
  status: TarotStatus | null; passkey: boolean; sponsorshipLimited: boolean; cardFinalized: boolean;
}) {
  const { status, passkey, sponsorshipLimited, cardFinalized } = context;
  const sameRequest = previous?.requestId === incoming.requestId;
  if (!passkey && previous?.passkey && !previous.rejected) return null;
  if (sameRequest && previous.rejected && !incoming.transactionHash && incoming.state !== 'failed') return null;
  if (!passkey && previous && !sameRequest && terminal(incoming)) {
    const activeSigned = previous.operation?.transactionHash && previous.operation.state !== 'failed';
    if (activeSigned || !claimNeedsWallet(previous, incoming, sponsorshipLimited)) return null;
  }
  if (sameRequest && previous.operation && !canReplaceClaim(previous.operation, incoming)) return null;

  const rejected = status?.config.confirmationBlocks === 1 && !cardFinalized &&
    incoming.state === 'failed' && canObserveCard(incoming);
  const intent: TarotClaimIntent = {
    requestId: incoming.requestId, recipient: sameRequest ? previous.recipient : incoming.recipient, operation: incoming,
    ...(passkey ? { passkey: 'observing' } : {}),
  };
  if (rejected) {
    intent.rejected = incoming.transactionHash ? 'wallet' : previous?.rejected ?? 'retry';
    intent.rejectionError = sameRequest && previous.rejectionError !== undefined ? previous.rejectionError : incoming.error ?? CLAIM_FAILED;
  }
  const requiresWallet = claimNeedsWallet(intent, incoming, sponsorshipLimited);
  const error = status?.claimed ? null : requiresWallet ? WALLET_RETRY : rejected ? intent.rejectionError ?? null
    : incoming.state === 'failed' || incoming.state === 'recovery-required' ? incoming.error ?? CLAIM_FAILED : null;
  const form = status?.claimed ? 'close'
    : incoming.state === 'failed' && !previous?.passkey && !requiresWallet ? 'recover'
    : incoming.state === 'submitting' && incoming.transactionHash === null && sameRequest ? 'keep' : 'close';
  return { intent, error, form } as const;
}

export function planTarotRecovery(saved: TarotClaimIntent, snapshot: TarotStatus, background: boolean) {
  const reported = snapshot.backendClaim;
  const otherTerminal = reported && terminal(reported) && reported.requestId !== saved.requestId;
  if (!snapshot.claimed && !saved.operation && !saved.rejected && (!reported || otherTerminal)) {
    return { action: 'send' } as const;
  }
  const unfinished = saved.operation && (!terminal(saved.operation) ||
    saved.operation.state === 'confirmed' && !saved.operation.finalized);
  const needsHistory = snapshot.claimed
    ? reported?.requestId !== saved.requestId || saved.rejected && canObserveCard(saved.operation)
    : otherTerminal && unfinished;
  if (!needsHistory) return { action: 'wait' } as const;
  return { action: 'history', query: {
    requestId: saved.requestId,
    ...(background ? { background: true } : {}),
    ...(background && canObserveCard(saved.operation) && !finalizedClaim(snapshot) ? { includeFinalized: true } : {}),
  } } as const;
}

export function sameClaimObservation(saved: TarotClaimIntent, current: TarotClaimIntent | null) {
  return current?.requestId === saved.requestId && current.rejected === saved.rejected &&
    current.operation?.revision === saved.operation?.revision && current.operation?.state === saved.operation?.state &&
    current.operation?.transactionHash === saved.operation?.transactionHash && current.operation?.finalized === saved.operation?.finalized;
}

export function reconcileTarotHistory(saved: TarotClaimIntent, current: TarotClaimIntent | null,
  snapshot: TarotStatus, history: TarotStatus, claimed: boolean) {
  if (current?.requestId !== saved.requestId || (!snapshot.claimed && history.claimed) ||
    history.config.chainId !== snapshot.config.chainId || history.config.contractAddress !== snapshot.config.contractAddress) return null;
  const claim = history.backendClaim;
  if ((!claim || claim.state === 'failed' && canObserveCard(claim)) && sameClaimObservation(saved, current) &&
    canObserveCard(saved.operation) && claimed && (finalizedClaim(snapshot) || history.finalizedState?.claimed === true)) {
    return { finalized: true, operation: null };
  }
  return { finalized: false, operation: claim?.requestId === saved.requestId ? claim : null };
}
