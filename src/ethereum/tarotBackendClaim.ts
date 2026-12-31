import type { TarotBackendClaim, TarotRequest, TarotStatus } from '../../shared/ethereum/tarot';
import { ethereumAddress } from './wallet';
import { TarotApiError } from './tarotApi';
import {
  claimNeedsWallet, planTarotRecovery, reconcileTarotClaim, reconcileTarotHistory, sameClaimObservation,
  tarotClaimView, WALLET_RETRY, type TarotClaimIntent as Intent,
} from './tarotBackendRecovery';
import { validRecipient } from './tarotBackendStorage';
import type { TarotClaimRuntime } from './tarotClaimRuntime';
import { createTarotPoll } from './tarotClaimPolling';

type Host = {
  changed(): void;
  suspended(): boolean;
  blocked(): boolean;
  refreshing(): boolean;
  refresh(background: boolean, revalidate?: boolean): Promise<TarotStatus | null>;
  reportError(error: TarotApiError): void;
};

export function createTarotBackendClaim(request: TarotRequest, runtime: TarotClaimRuntime, host: Host) {
  let status: TarotStatus | null = null;
  let scope: string | null = null;
  let lifetime: AbortController | null = null;
  let intent: Intent | null = null;
  let finalizedCard: string | null = null;
  let sponsorshipLimit: string | null = null;
  let recoveryRequest: string | null = null;
  let sending = false;
  let historyInFlight = false;
  let retryAt = 0;
  let formVisible = false;
  let recipient = '';
  let error: string | null = null;
  let discovering = false;
  let walletProgress: string | null = null;

  const poll = createTarotPoll(runtime, () => retryAt);
  const view = () => tarotClaimView(intent, status);
  const sponsorshipLimited = () => scope !== null && sponsorshipLimit === scope;
  const requiresWallet = (candidate = view().operation) =>
    claimNeedsWallet(intent, candidate, sponsorshipLimited());
  const backgroundObservation = () => status?.claimed === true && status.config.confirmationBlocks === 1;
  const canStart = () => status?.config.enabled && !host.blocked() && !host.suspended() && !sending && !view().pending;
  const current = (controller: AbortController) => lifetime === controller && !controller.signal.aborted;

  function update(next: Intent | null) {
    if (!scope) return;
    runtime.writeIntent(scope, next);
    intent = next;
  }

  function recoverRecipient(requestId: string, address: string) {
    if (recoveryRequest === requestId) return;
    recoveryRequest = requestId;
    recipient = address;
  }

  function accept(incoming: TarotBackendClaim, passkey = false) {
    const previous = intent;
    const next = reconcileTarotClaim(previous, incoming, {
      status, passkey, sponsorshipLimited: sponsorshipLimited(), cardFinalized: finalizedCard === scope,
    });
    if (!next) return;
    walletProgress = null;
    update(next.intent);
    error = next.error;
    if (next.form === 'recover' && runtime.provider() === 'unavailable') {
      recoverRecipient(incoming.requestId, previous?.recipient ?? incoming.recipient);
      formVisible = true;
    } else if (next.form !== 'keep') formVisible = false;
  }

  function observe(next: TarotStatus | null) {
    status = next;
    const key = next?.config.contractAddress ?
      `mons.shop.tarot.backend:${next.config.chainId}:${next.config.contractAddress}:${request.tokenId}` : null;
    if (scope !== key) {
      poll.stop();
      lifetime?.abort();
      lifetime = key ? new AbortController() : null;
      scope = key;
      intent = key ? runtime.readIntent(key) : null;
      recoveryRequest = null;
      formVisible = false;
      discovering = false;
      sending = false;
      historyInFlight = false;
      recipient = '';
      error = null;
      walletProgress = null;
      retryAt = 0;
    }
    if (!scope || !status) return;
    if (status.backendClaim) accept(status.backendClaim);
    if (status.claimed) {
      if (status.config.confirmationBlocks === 3 && !intent?.passkey && intent?.operation?.revision === undefined) update(null);
      formVisible = false;
      error = null;
    } else if (intent?.rejected && !intent.operation?.transactionHash) {
      recoverRecipient(intent.requestId, intent.recipient);
      const wallet = requiresWallet(null);
      formVisible = !intent.passkey && !wallet && runtime.provider() === 'unavailable';
      error = wallet ? WALLET_RETRY : intent.rejectionError ?? null;
    }
    syncPolling();
  }

  function changed() {
    syncPolling();
    host.changed();
  }

  function finishSend(controller: AbortController) {
    if (!current(controller)) return;
    sending = false;
    changed();
  }

  async function checkPasskey(saved: Intent, controller: AbortController) {
    const collection = status?.config.contractAddress;
    if (!collection || sending || saved.needsSignIn || saved.rejected || !current(controller)) return;
    const unchanged = () => current(controller) && intent?.requestId === saved.requestId;
    const first = saved.passkey === 'unsubmitted';
    const operation = { tokenId: request.tokenId, expectedWallet: saved.recipient, expectedCollection: collection,
      ...(request.testnet ? {} : { chainId: 1 as const }) };
    sending = true;
    try {
      let result = first ? null : await runtime.api.passkeyClaimStatus({ ...operation, operationId: saved.requestId }, controller.signal);
      if (!unchanged()) return;
      if (!result) {
        if (saved.passkey === 'observing') throw new Error('Missing saved claim operation.');
        update({ ...saved, passkey: 'uncertain' });
        result = await runtime.api.passkeyClaim({ ...request, ...operation, requestId: saved.requestId }, controller.signal);
      }
      if (!unchanged()) return;
      retryAt = 0;
      walletProgress = null;
      error = null;
      if (result.state === 'admitted') {
        accept(result.backendClaim, true);
        if (result.backendClaim.transactionHash || result.backendClaim.state === 'failed') void host.refresh(backgroundObservation());
      } else if (result.state === 'queued') {
        update({ ...saved, requestId: result.operationId, passkey: 'observing' });
        retryAt = runtime.now() + 15_000;
        if (result.recoveryRequired) error = result.message ?? 'Wallet deployment needs attention. Mons is checking your claim.';
        else walletProgress = result.message ?? 'Your NFC claim is queued.';
      } else {
        update({ ...saved, requestId: result.operationId, passkey: 'observing',
          rejected: result.error.sponsorshipExhausted ? 'wallet' : 'retry', rejectionError: result.error.message });
        error = result.error.message;
        void host.refresh(backgroundObservation());
      }
    } catch (cause) {
      if (!unchanged()) return;
      const failure = cause instanceof TarotApiError ? cause : null;
      if (failure?.status === 409 && failure.kind === 'passkey-claim-operation-exists' && failure.operationId && failure.operationId !== saved.requestId) {
        update({ ...saved, requestId: failure.operationId, passkey: 'observing', operation: null });
        walletProgress = 'Checking the existing claim for this wallet…';
        error = null;
        retryAt = 0;
      } else if (failure?.claimAccepted === false && (first || failure.status === 400 && failure.kind === 'passkey-claim-id-unavailable')) {
        update({ ...saved, rejected: 'retry', rejectionError: failure.message });
        error = failure.message;
        if (failure.status === 429) host.reportError(failure);
        else void host.refresh(backgroundObservation());
      } else if (failure?.status === 401 || failure?.kind === 'passkey-wallet-changed' ||
          failure?.status === 409 && failure.kind === 'passkey-wallet-not-provisioned') {
        update({ ...saved, passkey: saved.passkey === 'observing' ? 'observing' : 'uncertain', needsSignIn: true });
        error = null;
      } else {
        retryAt = failure?.retryAt ?? runtime.now() + 5_000;
        error = failure?.message ?? 'Checking the status of your original claim…';
      }
    } finally { finishSend(controller); }
  }

  async function send(expected: Intent, controller: AbortController) {
    if (sending || expected.rejected || intent?.rejected || !current(controller) || retryAt > runtime.now() || status?.claimed) return;
    sending = true;
    try {
      const response = await runtime.api.claim({ ...request, requestId: expected.requestId, recipient: expected.recipient }, controller.signal);
      if (!current(controller) || intent?.requestId !== expected.requestId) return;
      accept(response.backendClaim);
      retryAt = 0;
      void host.refresh(backgroundObservation());
    } catch (cause) {
      if (!current(controller) || intent?.requestId !== expected.requestId) return;
      const failure = cause instanceof TarotApiError ? cause : null;
      const denied = failure?.status === 401 || failure?.status === 403;
      const limited = failure?.status === 429;
      const rejected = failure && !intent.operation?.transactionHash &&
        (failure.sponsorshipExhausted || failure.field === 'recipient' || failure.claimAccepted === false);
      if (rejected) {
        const wallet = failure.sponsorshipExhausted;
        const keep = status?.config.confirmationBlocks === 1;
        if (wallet) sponsorshipLimit = scope;
        update(keep ? { ...intent, rejected: wallet ? 'wallet' : 'retry', rejectionError: denied ? null : failure.message } : null);
        recipient = expected.recipient;
        formVisible = !status?.claimed && !wallet;
        error = status?.claimed || denied ? null : wallet ? WALLET_RETRY : failure.message;
        if (limited) retryAt = failure.retryAt ?? runtime.now() + 60_000;
        if (wallet && !keep) void host.refresh(backgroundObservation());
      } else {
        retryAt = failure?.retryAt ?? runtime.now() + 4_000;
        error = !status?.claimed && limited ? failure.message : null;
      }
      if (denied || limited) host.reportError(failure);
      if (!rejected && !limited) void host.refresh(backgroundObservation(), denied);
    } finally { finishSend(controller); }
  }

  function syncPolling() {
    const controller = lifetime;
    if (!controller || host.suspended() || !view().watching) return poll.stop();
    poll.start(async turn => {
      const savedPasskey = intent;
      if (savedPasskey?.passkey && !savedPasskey.rejected) {
        if (!savedPasskey.needsSignIn && retryAt <= runtime.now() && !host.refreshing()) {
          if (savedPasskey.passkey === 'unsubmitted' && (status?.claimed || !status?.config.enabled || !status.passkeyEnabled)) {
            update(null);
            changed();
          } else await checkPasskey(savedPasskey, controller);
        }
        return turn.schedule();
      }
      const background = backgroundObservation();
      const snapshot = await host.refresh(background);
      if (!turn.current()) return;
      turn.schedule();
      const saved = intent;
      if (!snapshot || !saved || retryAt > runtime.now()) return;
      const recovery = planTarotRecovery(saved, snapshot, background);
      if (recovery.action === 'send') return void send(saved, controller);
      if (recovery.action !== 'history' || historyInFlight) return;
      const unchanged = () => sameClaimObservation(saved, intent);
      historyInFlight = true;
      try {
        const history = await runtime.api.status({ ...request, ...recovery.query }, controller.signal);
        if (!turn.current()) return;
        const result = reconcileTarotHistory(saved, intent, snapshot, history, status?.claimed === true);
        if (!result) return;
        if (result.finalized) {
          finalizedCard = scope;
          update(null);
          formVisible = false;
          error = null;
        } else if (result.operation) accept(result.operation);
        if (unchanged()) retryAt = 0;
        changed();
      } catch (cause) {
        if (!turn.current() || !unchanged()) return;
        const failure = cause instanceof TarotApiError ? cause : null;
        retryAt = failure?.retryAt ?? runtime.now() + 4_000;
        error = !status?.claimed && failure?.status === 429 ? failure.message : null;
        if (failure && [401, 403, 429].includes(failure.status)) host.reportError(failure);
        turn.schedule();
        changed();
      } finally { if (current(controller)) historyInFlight = false; }
    });
  }

  function closeRecipient(message: string | null = error) {
    formVisible = false;
    error = message;
    changed();
  }

  async function claim(walletClaim: () => void) {
    const controller = lifetime;
    if (!controller || discovering || !canStart() || host.refreshing()) return;
    let provider = runtime.provider();
    if (provider === 'unknown' && !requiresWallet()) {
      discovering = true;
      changed();
      try { await runtime.discover(); } catch {}
      if (!current(controller)) return;
      discovering = false;
      changed();
      if (!canStart() || host.refreshing()) return;
      provider = runtime.provider();
    }
    if (provider === 'available') return walletClaim();
    if (requiresWallet()) return closeRecipient(WALLET_RETRY);
    if (provider === 'unavailable') {
      error = null;
      formVisible = true;
      changed();
    }
  }

  function startIntent(next: Intent) {
    error = null;
    retryAt = 0;
    update(next);
    changed();
  }

  function submitPasskey(address: string, controller: AbortController | null) {
    if (!controller || !current(controller) || !canStart() || !status?.passkeyEnabled || !ethereumAddress(address) || requiresWallet()) return false;
    const next: Intent = { requestId: runtime.randomId(), recipient: address, operation: null, passkey: 'unsubmitted' };
    formVisible = false;
    startIntent(next);
    if (!host.refreshing()) void checkPasskey(next, controller);
    return true;
  }

  function resumePasskey(address: string, controller: AbortController | null, saved: Intent | null) {
    if (!controller || !current(controller) || saved !== intent || !intent?.passkey || !intent.needsSignIn || sending ||
        intent.recipient.toLowerCase() !== address.toLowerCase() || host.suspended()) return false;
    const next = { ...intent, needsSignIn: false };
    startIntent(next);
    void checkPasskey(next, controller);
    return true;
  }

  function submitRecipient() {
    const controller = lifetime;
    if (!controller || !formVisible || !canStart() || host.refreshing()) return;
    if (requiresWallet()) return closeRecipient(WALLET_RETRY);
    if (runtime.provider() === 'available') return closeRecipient(null);
    if (!validRecipient(recipient)) {
      error = 'Enter a valid Ethereum address or ENS name.';
      return changed();
    }
    const next = { requestId: runtime.randomId(), recipient: recipient.trim(), operation: null };
    startIntent(next);
    void send(next, controller);
  }

  function getSnapshot() {
    const { operation, pending, claimedPasskeyWallet } = view();
    const controller = lifetime;
    const saved = intent;
    return {
      submitPasskey: (address: string) => submitPasskey(address, controller),
      resumePasskey: (address: string) => resumePasskey(address, controller, saved),
      reauthenticationWallet: intent?.needsSignIn ? intent.recipient : null,
      walletProgress: pending && !operation?.transactionHash ? walletProgress : null,
      passkeyAvailable: !requiresWallet(operation), claimedPasskeyWallet,
      formVisible: formVisible && (!operation?.transactionHash || operation.state === 'failed') && !status?.claimed,
      recipient, recipientValid: validRecipient(recipient), error, pending, discovering,
      transactionHash: pending ? operation?.transactionHash ?? null : null,
    };
  }

  return {
    observe, getSnapshot, syncPolling, submitRecipient,
    claim: (walletClaim: () => void) => { void claim(walletClaim); },
    closeRecipient: () => closeRecipient(),
    providerChanged() {
      if (formVisible && !view().pending && runtime.provider() === 'available') closeRecipient();
    },
    setRecipient(value: string) {
      recipient = value;
      error = null;
      if (intent?.rejectionError) update({ ...intent, rejectionError: null });
      changed();
    },
  };
}
