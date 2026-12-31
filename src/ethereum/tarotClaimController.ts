import { tarotChainId, type TarotConfig, type TarotFinalizedState, type TarotRequest, type TarotStatus } from '../../shared/ethereum/tarot';
import { abortScope } from '../lib/abortScope';
import { TarotApiError } from './tarotApi';
import { createTarotBackendClaim } from './tarotBackendClaim';
import { createTarotPoll } from './tarotClaimPolling';
import type { PendingClaim, SubmittedClaim, TarotClaimRuntime } from './tarotClaimRuntime';
import { abortableEthereumOperation, ethereumOperation, ethereumWalletError } from './wallet';

type ChainObservation = { blockNumber: number; blockHash: string; claimed: boolean };
type WalletWait = { intent: SubmittedClaim | null; controller: AbortController };
type ClaimFeedback = { error: string | null; transientConfirmation?: boolean };
type Validation = { state: 'initial'; failures: number } | { state: 'accepted' | 'denied' | 'recheck' };

const INITIAL_RETRY_DELAYS = [2_000, 4_000, 8_000, 16_000, 30_000];
const deploymentKey = (config: TarotConfig) => `${config.chainId}:${config.contractAddress}`;

function samePending(a: PendingClaim | null, b: PendingClaim | null) {
  return a === b || a !== null && b !== null && a.id === b.id && a.wallet === b.wallet && a.transactionHash === b.transactionHash &&
    a.deadline === b.deadline && a.settled === b.settled;
}

function isCredentialDenial(error: unknown): boolean {
  return error instanceof TarotApiError && (error.status === 401 || error.status === 403);
}

function canRetryInitialValidation(error: unknown): boolean {
  return error instanceof TarotApiError ? error.status === 429 || error.status >= 500 && error.status < 600 :
    error instanceof TypeError || error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function validationMessage(error: unknown) {
  return error instanceof TarotApiError ? error.message : 'Couldn’t verify this Tarot claim. Please try again.';
}

function proofStillApplies(baseline: ChainObservation | null, latest: ChainObservation | null) {
  return baseline === latest || Boolean(baseline && latest && latest.claimed === baseline.claimed &&
    (latest.blockNumber > baseline.blockNumber ||
     latest.blockNumber === baseline.blockNumber && latest.blockHash === baseline.blockHash));
}

export function createTarotClaimController(request: TarotRequest, runtime: TarotClaimRuntime) {
  const listeners = new Set<() => void>();
  let lifecycle: AbortController | null = null;
  let suspended = false;
  let connecting = false;
  let status: TarotStatus | null = null;
  let error: string | null = null;
  let feedback: ClaimFeedback | null = null;
  let pending: PendingClaim | null = null;
  let walletWait: WalletWait | null = null;
  let deployment: string | null = null;
  let observation: ChainObservation | null = null;
  let epoch = 0;
  let latestStatusRead = 0;
  let refreshing: Promise<TarotStatus | null> | null = null;
  let validation: Validation = { state: 'initial', failures: 0 };
  let retryAt = 0;
  let cancelRetry: (() => void) | undefined;
  const poll = createTarotPoll(runtime, () => retryAt);
  const coolingDown = () => retryAt > runtime.now();
  const initial = () => validation.state === 'initial' && !validation.failures;
  const loading = () => initial() || refreshing !== null;
  const blocked = () => Boolean(pending && !pending.settled || status?.claimed || coolingDown());
  const backend = createTarotBackendClaim(request, runtime, {
    changed: publish, suspended: () => suspended, blocked, refreshing: loading, refresh, reportError: recordError,
  });

  function readSnapshot() {
    return { status, loading: loading(), error, pending, feedback, coolingDown: coolingDown(), backend: backend.getSnapshot() };
  }

  let snapshot = readSnapshot();

  function publish() {
    if (!lifecycle) return;
    syncWalletWatch();
    snapshot = readSnapshot();
    for (const listener of listeners) listener();
  }

  function setStatus(value: TarotStatus | null) {
    if (status?.config.confirmationBlocks !== value?.config.confirmationBlocks) poll.stop();
    status = value;
    error = null;
    if (value?.claimed) feedback = null;
    backend.observe(value);
  }

  function updatePending(config: TarotConfig, value: PendingClaim | null) {
    runtime.writePending(config, value);
    if (!lifecycle || deployment !== deploymentKey(config) || samePending(pending, value)) return;
    poll.stop();
    const previous = pending;
    pending = value;
    if (!value || value.settled) {
      if (feedback?.transientConfirmation) feedback = null;
      if (previous && walletWait?.intent?.id === previous.id) {
        walletWait.controller.abort(new Error('This claim expired or changed. Please try again.'));
      }
    }
  }

  function settlePending(config: TarotConfig, expected: PendingClaim, value: PendingClaim | null) {
    if (lifecycle && deployment === deploymentKey(config) && pending?.id !== expected.id) return;
    const existing = runtime.readPending(config);
    if (existing?.id !== expected.id || existing.settled) return;
    updatePending(config, value);
    publish();
  }

  function scheduleRetry() {
    cancelRetry?.();
    cancelRetry = undefined;
    if (!lifecycle || suspended || runtime.hidden() || !retryAt) return;
    cancelRetry = runtime.schedule(() => {
      cancelRetry = undefined;
      if (coolingDown()) return scheduleRetry();
      retryAt = 0;
      publish();
      if (validation.state === 'recheck' || validation.state === 'initial' && validation.failures <= INITIAL_RETRY_DELAYS.length) void refresh();
    }, Math.min(2_147_483_647, Math.max(0, retryAt - runtime.now())));
  }

  function invalidateRead() {
    refreshing = null;
    return ++epoch;
  }

  function recordError(cause: unknown) {
    if (!lifecycle) return;
    const denied = isCredentialDenial(cause);
    if (denied) {
      if (cause instanceof TarotApiError && cause.credentialRejected) runtime.settleScan(false);
      feedback = null;
      if (!status?.claimed) setStatus(null);
    }
    const deadline = cause instanceof TarotApiError ? cause.retryAt ?? (cause.status === 429 ? runtime.now() + 60_000 : 0) : 0;
    retryAt = denied ? Math.max(retryAt, deadline) : deadline;
    if (denied || coolingDown()) {
      invalidateRead();
      walletWait?.controller.abort(cause);
    }
    if (validation.state === 'initial') {
      if (canRetryInitialValidation(cause)) {
        const delay = INITIAL_RETRY_DELAYS[Math.min(validation.failures++, INITIAL_RETRY_DELAYS.length - 1)];
        retryAt = Math.max(retryAt, runtime.now() + delay);
      } else validation = { state: 'denied' };
    }
    error = status?.claimed ? null : validationMessage(cause);
    scheduleRetry();
    publish();
  }

  function acceptObservation(blockNumber: number, blockHash: string, claimed: boolean, baseline: ChainObservation | null) {
    const hash = blockHash.toLowerCase();
    if (observation && (blockNumber < observation.blockNumber || blockNumber === observation.blockNumber &&
      (hash === observation.blockHash && observation.claimed && !claimed ||
        observation !== baseline && hash !== observation.blockHash))) return false;
    observation = { blockNumber, blockHash: hash, claimed };
    return true;
  }

  function acceptStatus(next: TarotStatus, baseline: ChainObservation | null) {
    const scope = deploymentKey(next.config);
    if (deployment !== scope) {
      poll.stop();
      walletWait?.controller.abort(new Error('This Tarot drop changed. Please reload and try again.'));
      deployment = scope;
      observation = null;
      pending = null;
      feedback = connecting ? { error: null } : null;
    }
    if (!acceptObservation(next.observedBlock, next.blockHash, next.claimed, baseline)) return false;
    setStatus(next);
    return true;
  }

  function refresh(background = false, revalidate = false): Promise<TarotStatus | null> {
    const controller = lifecycle;
    if (!controller || validation.state === 'denied') return Promise.resolve(null);
    if (coolingDown() || suspended || runtime.hidden()) {
      if (revalidate) validation = { state: 'recheck' };
      return Promise.resolve(null);
    }
    if (validation.state === 'recheck') validation = { state: 'accepted' };
    if (refreshing) return refreshing;
    const read = readStatus(controller.signal, background).finally(() => {
      if (refreshing === read) {
        refreshing = null;
        publish();
      }
    });
    refreshing = read;
    publish();
    return read;
  }

  async function readStatus(signal: AbortSignal, background: boolean) {
    const readId = ++latestStatusRead;
    const started = epoch;
    const baseline = observation;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const saved = runtime.readCode();
        const result = await runtime.api.status(background ? { ...request, background: true } : request, signal);
        if (signal.aborted || epoch !== started) return null;
        if (runtime.readCode() !== saved) continue;
        if (!acceptStatus(result, baseline)) return null;
        validation = { state: 'accepted' };
        runtime.settleScan(true);
        retryAt = 0;
        scheduleRetry();
        const recovered = runtime.readPending(result.config);
        if (result.config.confirmationBlocks === 3 && (result.claimed || recovered &&
          (recovered.settled || result.observedTimestamp > recovered.deadline))) {
          updatePending(result.config, null);
          if (result.claimed) walletWait?.controller.abort(new Error('This card has already been claimed.'));
        } else if (recovered !== pending) updatePending(result.config, recovered);
        return result;
      }
      throw new DOMException('The saved NFC claim changed during validation.', 'AbortError');
    } catch (cause) {
      if (!signal.aborted && readId === latestStatusRead && (epoch === started || isCredentialDenial(cause))) recordError(cause);
      return null;
    }
  }

  function confirmClaim() {
    invalidateRead();
    if (status) setStatus({ ...status, claimed: true });
  }

  function syncWalletWatch() {
    const controller = lifecycle;
    const blocks = status?.config.confirmationBlocks;
    if (!controller || !deployment || suspended || !pending || !blocks || pending.settled && !status?.claimed) {
      return poll.stop();
    }
    const claim = pending;
    let checking = false;
    let observedReceipt = false;

    poll.start(async turn => {
      const refreshed = await refresh(blocks === 1 && observation?.claimed === true);
      if (!turn.current()) return;
      turn.schedule();
      if (!refreshed || checking) return;
      const baseline = observation;
      const started = epoch;
      const current = () => turn.current() && started === epoch;
      const finishFinalized = (finalized: TarotFinalizedState | undefined) => {
        if (!finalized) return false;
        if (finalized.claimed) {
          if (!refreshed.claimed && !acceptObservation(finalized.blockNumber, finalized.blockHash, true, baseline)) return false;
          confirmClaim();
          updatePending(refreshed.config, null);
        } else {
          if (claim.settled || finalized.timestamp <= claim.deadline) return false;
          updatePending(refreshed.config, { ...claim, settled: true });
        }
        return true;
      };

      const checkFinality = async () => {
        const evidence = await runtime.api.status({ ...request, includeFinalized: true }, controller.signal);
        return current() && deploymentKey(evidence.config) === deployment &&
          proofStillApplies(baseline, observation) && finishFinalized(evidence.finalizedState);
      };

      checking = true;
      try {
        if (claim.settled || claim.transactionHash === null) {
          if (blocks === 1 && (refreshed.claimed || !claim.settled && refreshed.observedTimestamp > claim.deadline)) {
            await checkFinality();
          }
          return;
        }
        const includeFinalized = blocks === 1 && (refreshed.claimed || observedReceipt || refreshed.observedTimestamp > claim.deadline);
        const result = await runtime.api.confirm({ ...request, wallet: claim.wallet, transactionHash: claim.transactionHash,
          ...(includeFinalized ? { includeFinalized: true } : {}) }, controller.signal).catch(async cause => {
            if (!current()) return null;
            if (blocks === 1 && refreshed.observedTimestamp > claim.deadline &&
              cause instanceof TarotApiError && cause.status === 400 && await checkFinality()) return null;
            throw cause;
          });
        if (!result || !current()) return;
        observedReceipt = result.blockNumber !== null;
        if (includeFinalized ? !proofStillApplies(baseline, observation) : observation !== baseline) return;
        const confirmed = result.confirmations >= blocks;
        const settled = result.finalized === true || blocks === 3 && confirmed;
        if (result.status === 'confirmed' && result.blockNumber !== null && result.blockHash !== null &&
            confirmed && (refreshed.claimed || acceptObservation(result.blockNumber, result.blockHash, true, baseline))) {
          confirmClaim();
          if (settled) updatePending(refreshed.config, null);
        } else if (result.status === 'failed' && settled && confirmed) {
          updatePending(refreshed.config, blocks === 1 ? { ...claim, settled: true } : null);
          if (!refreshed.claimed) {
            error = 'The claim transaction failed. Please try again.';
            feedback = { error };
          }
          void refresh();
        } else if (result.status === 'pending') {
          if (result.blockNumber === null && finishFinalized(result.finalizedState)) return;
          if (feedback?.transientConfirmation) feedback = null;
        }
      } catch (cause) {
        if (!current()) return;
        recordError(cause);
        if (!isCredentialDenial(cause) && !observation?.claimed && (!feedback?.error || feedback.transientConfirmation)) {
          feedback = { error: validationMessage(cause), transientConfirmation: true };
        }
      } finally {
        checking = false;
        if (lifecycle === controller) publish();
      }
    }, true);
  }

  async function submit(): Promise<boolean> {
    const controller = lifecycle;
    const config = status?.config;
    if (!controller || !config || suspended || blocked() || backend.getSnapshot().pending || walletWait) return false;
    const wait: WalletWait = { intent: null, controller: new AbortController() };
    const current = () => !controller.signal.aborted && deployment === deploymentKey(config);
    const operation = ethereumOperation(() => current() && !wait.controller.signal.aborted
      ? runtime.wallet() : { address: null, provider: null }, config);
    walletWait = wait;
    const scope = abortScope([controller.signal, operation.signal, wait.controller.signal]);
    const { signal } = scope;
    let started = epoch;
    try {
      await abortableEthereumOperation(operation.ensureNetwork(), signal);
      signal.throwIfAborted();
      started = invalidateRead();
      const baseline = observation;
      const result = await runtime.api.status(request, signal);
      operation.assertCurrent();
      if (result.config.contractAddress !== config.contractAddress || result.config.chainId !== config.chainId ||
        result.config.testnet !== request.testnet || result.config.chainId !== tarotChainId(request.testnet) || !result.config.enabled) {
        throw new Error('This Tarot drop changed. Please reload and try again.');
      }
      if (!acceptStatus(result, baseline)) return false;
      if (result.claimed) {
        if (result.config.confirmationBlocks === 1) updatePending(result.config, pending ?? runtime.readPending(result.config) ??
          { id: runtime.randomId(), transactionHash: null, settled: true });
        return true;
      }
      if (result.backendClaim && result.backendClaim.state !== 'failed') return false;
      publish();
      const authorization = await runtime.api.prepare({ ...request, wallet: operation.address }, config, signal);
      operation.assertCurrent();
      signal.throwIfAborted();
      const submission = operation.send(authorization.transaction, {
        beforeSend() {
          signal.throwIfAborted();
          if (authorization.expiresAtMs <= runtime.now()) throw new Error('This claim expired. Please try again.');
          wait.intent = { id: runtime.randomId(), wallet: operation.address, transactionHash: null, deadline: authorization.deadline };
          updatePending(config, wait.intent);
          publish();
        },
      }).then(response => {
        const { intent } = wait;
        if (response.status === 'submitted') {
          if (intent) settlePending(config, intent, { ...intent, transactionHash: response.hash });
          return;
        }
        if (intent && response.status !== 'unknown') {
          if (walletWait === wait) walletWait = null;
          const blocks = current() && status ? status.config.confirmationBlocks : config.confirmationBlocks;
          settlePending(config, intent, blocks === 1 ? { ...intent, settled: true } : null);
        }
        throw response.error;
      });
      await abortableEthereumOperation(submission, signal);
      if (current()) feedback = null;
      return true;
    } catch (cause) {
      if (current() && epoch === started) {
        if (cause instanceof TarotApiError) recordError(cause);
        else error = ethereumWalletError(cause);
        if (!isCredentialDenial(cause)) feedback = { error };
        if (cause instanceof TarotApiError && cause.status === 409) void refresh();
      }
      return false;
    } finally {
      if (walletWait === wait) walletWait = null;
      scope.dispose();
      operation.dispose();
      if (current()) publish();
    }
  }

  function attach() {
    const controller = new AbortController();
    lifecycle = controller;
    const unsubscribe = runtime.onFocus(() => {
      scheduleRetry();
      void refresh();
    });
    void refresh();
    return () => {
      unsubscribe();
      controller.abort();
      if (lifecycle !== controller) return;
      lifecycle = null;
      cancelRetry?.();
      poll.stop();
      walletWait = null;
      pending = null;
      observation = null;
      feedback = null;
      deployment = null;
      refreshing = null;
      validation = { state: 'initial', failures: 0 };
      retryAt = 0;
      setStatus(null);
      snapshot = readSnapshot();
    };
  }

  function setSuspended(value: boolean) {
    if (suspended === value) return;
    suspended = value;
    if (!lifecycle) return;
    scheduleRetry();
    syncWalletWatch();
    backend.syncPolling();
    if (!suspended && (validation.state === 'recheck' || initial())) void refresh();
  }

  return {
    attach, setSuspended, refresh, submit,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    beginWallet() { feedback = { error: null }; publish(); },
    setConnecting(value: boolean) { connecting = value; },
    providerChanged: backend.providerChanged,
    claim: backend.claim, submitRecipient: backend.submitRecipient, closeRecipient: backend.closeRecipient,
    setRecipient: backend.setRecipient,
  };
}
