import { normalizeApiErrorCode } from '../../shared/apiErrorCode';
import type { GetProfileStateResponse, ReconcileProfileStateRequest, ReconcileProfileStateResponse } from '../types';
import { authSubjectChangeInvalidatesSession, mergeProfileState, type ProfileSnapshotState } from './profileState';
import {
  createProfileRefreshController, persistentRetryDelay, startProfilePolling, startProfileReconciliation,
} from './profileRefresh';
import { createSolanaWalletSignIn, walletChangedError, type SolanaSignInRuntime } from './solanaWalletSignIn';

export type SolanaAuthState = ProfileSnapshotState & { deliveryRecoveryNextCheckAt: number | null };
export type SessionResolution = 'disabled' | 'resolving' | 'settled';
export type WalletSessionRestoration = 'restored' | 'sign-in-required' | 'cancelled';

export type SolanaAuthWalletState = {
  connected: boolean;
  publicKey: { toBase58: () => string } | null;
  signMessage?: (message: Uint8Array) => Promise<Uint8Array>;
};

export type SolanaAuthRuntime = SolanaSignInRuntime & {
  currentAnonymousSubject?: () => string | null;
  subscribeAuthSubject: (listener: (subject: string | null, reason?: 'credential-expired' | 'session-renewed') => void) => () => void;
  ensureAuthenticated: () => Promise<string>;
  loadProfileState: () => Promise<GetProfileStateResponse>;
  reconcileProfileState: (options?: ReconcileProfileStateRequest) => Promise<ReconcileProfileStateResponse>;
  signOut: () => Promise<void>;
  subscribeRefreshEvents: (listener: () => void) => () => void;
  isPageVisible: () => boolean;
  setTimer: (callback: () => void, delay: number) => unknown;
  clearTimer: (timer: unknown) => void;
  hasStaffSession?: (wallet: string) => boolean;
};

type Snapshot = SolanaAuthState & {
  error: string | null;
  authSubject: string | null;
  sessionResolution: SessionResolution;
  intentCancellationSignal: AbortSignal;
};

type Owner = {
  wallet: string;
  subject: string;
  requested: number;
  applied: number;
};

type SignInAttempt = {
  wallet: string;
  subject: string | null;
  isCurrent: () => boolean;
  promise: Promise<{ wallet: string }>;
};

type SessionReset = {
  promise: Promise<void>;
  status: 'pending' | 'complete' | 'failed';
  anonymousSubject: string | null;
  error?: unknown;
};

const EMPTY: SolanaAuthState = {
  profile: null,
  shipments: [],
  shipmentsNextCursor: null,
  shipmentsRevision: 0,
  sessionWallet: null,
  authenticated: false,
  loading: false,
  profileReady: false,
  shipmentsReady: false,
  profileError: null,
  shipmentsError: null,
  deliveryRecoveryNextCheckAt: null,
};

const RESTORATION_TIMEOUT_MS = 20_000;
const SIGN_IN_FAILED = 'Unable to sign in. Please try again.';
const SIGNING_UNAVAILABLE = 'Wallet cannot sign messages';

function message(error: unknown, fallback: string) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message
    ? error.message : fallback;
}

function errorCode(error: unknown) {
  return normalizeApiErrorCode(typeof error === 'object' && error && 'code' in error ? error.code : undefined);
}

export function connectedAddress(wallet: SolanaAuthWalletState) {
  return wallet.connected ? wallet.publicKey?.toBase58() || null : null;
}

export function visibleSolanaAuth(snapshot: Snapshot, address: string | null): Snapshot {
  if (address && snapshot.sessionWallet && snapshot.sessionWallet !== address) {
    return { ...snapshot, ...EMPTY, loading: snapshot.loading, sessionResolution: 'resolving' };
  }
  return snapshot;
}

export function createSolanaAuthController(runtime: SolanaAuthRuntime, initialWallet: SolanaAuthWalletState) {
  const listeners = new Set<() => void>();
  const profile = createProfileRefreshController();
  const signer = createSolanaWalletSignIn(runtime);
  let walletState = initialWallet;
  let connectedWallet = connectedAddress(walletState);
  let intent = new AbortController();
  let snapshot: Snapshot = {
    ...EMPTY, error: null, sessionResolution: 'disabled',
    authSubject: runtime.currentAuthSubject(), intentCancellationSignal: intent.signal,
  };

  let attached = false;
  let contextGeneration = 0;
  let sessionRevision = 0;
  let owner: Owner | null = null;
  let signing: SignInAttempt | null = null;
  let reset: SessionReset | null = null;
  let mismatch: string | null = null;
  let mismatchTimer: unknown = null;
  let bootstrapping = 0;
  let restorationGeneration = 0;
  const waiters = new Set<() => void>();
  let stopPolling: (() => void) | undefined;
  let stopReconciliation: (() => void) | undefined;
  let pollingRevision = 0;

  function publish(change: Partial<Snapshot>) {
    const next = { ...snapshot, ...change, intentCancellationSignal: intent.signal };
    if (!connectedWallet && !next.sessionWallet) next.loading = false;
    if ((Object.keys(next) as (keyof Snapshot)[]).every(key => next[key] === snapshot[key])) return;
    snapshot = next;
    listeners.forEach(listener => listener());
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function cancelRestoration(cancelIntent: boolean) {
    restorationGeneration++;
    waiters.forEach(cancel => cancel());
    if (cancelIntent) {
      const previous = intent;
      intent = new AbortController();
      previous.abort();
    }
  }

  function invalidateContext() {
    contextGeneration++;
    profile.invalidate();
    signing = null;
  }

  function clearMismatch() {
    if (mismatchTimer !== null) runtime.clearTimer(mismatchTimer);
    mismatchTimer = null;
    mismatch = null;
  }

  function stopOwnerReconciliation() {
    stopReconciliation?.();
    stopReconciliation = undefined;
  }

  function scheduleReconciliation(commit = beginDeliveryRecoveryScheduleUpdate()) {
    const current = owner;
    if (!current) return;
    queueMicrotask(() => {
      if (!attached || owner !== current || stopReconciliation) return;
      const stop = startProfileReconciliation(runtime, () => runReconciliation(commit));
      if (attached && owner === current) stopReconciliation = stop;
      else stop();
    });
  }

  function clearOwner() {
    stopOwnerReconciliation();
    owner = null;
  }

  function bindOwner(wallet: string, subject: string) {
    if (owner?.wallet === wallet && owner.subject === subject) return false;
    stopOwnerReconciliation();
    owner = { wallet, subject, requested: 0, applied: 0 };
    return true;
  }

  function hasAuthenticatedWalletSession(wallet: string | null | undefined) {
    return Boolean(attached && wallet && owner?.wallet === wallet && owner.subject === snapshot.authSubject);
  }

  function captureStaffSession(wallet: string) {
    const current = owner;
    const revision = sessionRevision;
    const signal = intent.signal;
    const staff = runtime.currentStaffSession?.();
    if (!hasAuthenticatedWalletSession(wallet) || staff?.wallet !== wallet || staff.expiresAt <= runtime.now()) return null;
    return () => {
      if (signal.aborted || current !== owner || revision !== sessionRevision || !hasAuthenticatedWalletSession(wallet)) return false;
      const active = runtime.currentStaffSession?.();
      return active?.wallet === wallet && active.token === staff.token && active.expiresAt > runtime.now();
    };
  }

  function beginDeliveryRecoveryScheduleUpdate() {
    const current = owner;
    if (!current) return () => false;
    const request = ++current.requested;
    return (nextCheckAt: number | null) => {
      if (!attached || current !== owner || current.subject !== snapshot.authSubject || request <= current.applied) return false;
      current.applied = request;
      publish({ deliveryRecoveryNextCheckAt: typeof nextCheckAt === 'number' && Number.isFinite(nextCheckAt) ? nextCheckAt : null });
      return true;
    };
  }

  function reconcileProfile(options?: ReconcileProfileStateRequest) {
    const commit = options?.includeDeliveryRecovery === false ? null : beginDeliveryRecoveryScheduleUpdate();
    return runReconciliation(commit, options);
  }

  async function runReconciliation(
    commit: ReturnType<typeof beginDeliveryRecoveryScheduleUpdate> | null,
    options?: ReconcileProfileStateRequest,
  ) {
    const current = owner;
    if (!attached || !current) return null;
    const generation = contextGeneration;
    const result = await runtime.reconcileProfileState(options);
    if (generation !== contextGeneration || current !== owner) return null;
    commit?.(result.deliveryRecovery?.nextCheckAt ?? null);
    await refreshProfileState().catch(() => false);
    return result;
  }

  async function ensureAuthSubject() {
    bootstrapping++;
    try {
      return await runtime.ensureAuthenticated();
    } finally {
      bootstrapping--;
    }
  }

  function clearSession(explicit: boolean) {
    invalidateContext();
    clearOwner();
    if (explicit) {
      clearMismatch();
      signer.clear();
      cancelRestoration(true);
    }
    publish({ ...EMPTY, loading: !explicit, error: null, sessionResolution: explicit ? snapshot.sessionResolution : 'resolving' });
  }

  function resetAuthSession(reason: 'logout' | 'expired' | 'mismatch' | 'retry') {
    if (reset?.status === 'pending') {
      if (reason === 'logout') clearSession(true);
      return reset.promise;
    }
    let settle!: (completion: Promise<void>) => void;
    const promise = new Promise<void>(resolve => { settle = resolve; });
    const pending: SessionReset = { promise, status: 'pending', anonymousSubject: runtime.currentAnonymousSubject?.() ?? null };
    // Subscribers and abort handlers can synchronously request sign-in during cleanup.
    reset = pending;
    if (reason !== 'retry') clearSession(reason === 'logout');
    async function revoke() {
      try {
        await runtime.signOut();
        pending.status = 'complete';
      } catch (error) {
        pending.status = 'failed';
        pending.error = error;
        throw error;
      }
    }
    settle(revoke());
    return promise;
  }

  function endMismatchedSession(subject: string, boundWallet: string, nextWallet: string) {
    const key = `${subject}:${boundWallet}:${nextWallet}`;
    if (mismatch === key) return;
    clearMismatch();
    mismatch = key;
    let retry = 0;
    function revoke() {
      mismatchTimer = null;
      if (!attached || mismatch !== key) return;
      void resetAuthSession(retry ? 'retry' : 'mismatch').catch(error => {
        if (!attached || mismatch !== key) return;
        if (!waiters.size) publish({ error: message(error, 'Unable to end the previous wallet session') });
        mismatchTimer = runtime.setTimer(revoke, persistentRetryDelay(retry++));
      });
    }
    revoke();
  }

  function applyProfileState(response: GetProfileStateResponse, subject: string) {
    const wallet = response.sessionWallet;
    if (!wallet) {
      clearOwner();
      publish({ ...EMPTY, error: null, sessionResolution: 'settled' });
      return true;
    }
    if ((runtime.isStaffWallet?.(wallet) && runtime.hasStaffSession && !runtime.hasStaffSession(wallet)) ||
      (connectedWallet && wallet !== connectedWallet)) {
      endMismatchedSession(subject, wallet, connectedWallet || wallet);
      return true;
    }
    const changed = bindOwner(wallet, subject);
    if (changed) scheduleReconciliation();
    const next = mergeProfileState<SolanaAuthState>(changed ? EMPTY : snapshot, response, wallet, EMPTY);
    publish({ ...next, error: null, sessionResolution: 'settled' });
    return response.profile?.status !== 'error' && response.shipments?.status !== 'error';
  }

  function handleRefreshError(error: unknown) {
    if (errorCode(error) === 'unauthenticated') {
      const completion = resetAuthSession('expired');
      const generation = contextGeneration;
      return completion.catch(cause => {
        if (attached && generation === contextGeneration && !waiters.size) {
          publish({ error: message(cause, 'Unable to reset authentication') });
        }
      });
    }
    const problem = message(error, 'Unable to refresh profile');
    if (hasAuthenticatedWalletSession(owner?.wallet)) {
      publish({ profileError: problem, shipmentsError: problem, sessionResolution: 'settled' });
    } else {
      publish({ loading: true, error: waiters.size ? null : problem, sessionResolution: 'resolving' });
    }
  }

  function refreshProfileState(): Promise<boolean> {
    if (!attached) return Promise.resolve(true);
    if (reset?.status === 'pending') return reset.promise.then(refreshProfileState, () => false);
    const generation = contextGeneration;
    const revision = sessionRevision;
    return profile.refresh({
      contextGeneration: generation,
      sessionRevision: revision,
      isCurrent: () => attached && reset?.status !== 'pending' &&
        contextGeneration === generation && sessionRevision === revision,
      ensureAuthSubject, applyProfileState, onError: handleRefreshError,
    }, runtime);
  }

  async function awaitWalletSessionRestoration(expectedWallet: string, signal?: AbortSignal): Promise<WalletSessionRestoration> {
    const generation = restorationGeneration;
    const isCurrent = () => attached && !signal?.aborted && generation === restorationGeneration && connectedWallet === expectedWallet;
    const restored = () => hasAuthenticatedWalletSession(expectedWallet);
    if (!isCurrent()) return 'cancelled';
    if (restored()) return 'restored';
    if (snapshot.sessionResolution === 'settled' && !profile.getCurrentRun() && !mismatch &&
      reset?.status !== 'pending') return 'sign-in-required';

    let cancel!: () => void;
    const cancelled = new Promise<'cancelled'>(resolve => { cancel = () => resolve('cancelled'); });
    let timer: unknown;
    const expired = new Promise<'timed-out'>(resolve => {
      timer = runtime.setTimer(() => resolve('timed-out'), RESTORATION_TIMEOUT_MS);
    });
    const waitFor = (operation: Promise<unknown>) => Promise.race([
      operation.then(() => 'complete' as const, () => 'failed' as const), cancelled, expired,
    ]);
    waiters.add(cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    publish({ error: null });
    try {
      while (isCurrent()) {
        const pending = reset;
        if (pending?.status === 'pending') {
          const outcome = await waitFor(pending.promise);
          if (!isCurrent() || outcome === 'cancelled') return 'cancelled';
          if (outcome === 'timed-out') throw new Error(SIGN_IN_FAILED);
          if (outcome === 'failed') throw new Error(SIGN_IN_FAILED, { cause: pending.error });
          if (restored()) return 'restored';
          continue;
        }
        if (pending?.status === 'failed' && mismatch) throw new Error(SIGN_IN_FAILED, { cause: pending.error });
        if (restored()) return 'restored';
        let run = profile.getCurrentRun();
        if (!run || run.contextGeneration !== contextGeneration) {
          void refreshProfileState().catch(() => undefined);
          run = profile.getCurrentRun();
        }
        if (!run) return 'sign-in-required';
        const outcome = await waitFor(run.attempt);
        if (!isCurrent() || outcome === 'cancelled') return 'cancelled';
        if (restored()) return 'restored';
        if (outcome === 'timed-out') {
          if (reset?.status === 'pending') throw new Error(SIGN_IN_FAILED);
          invalidateContext();
          return 'sign-in-required';
        }
        if (reset?.status === 'pending') continue;
        if (reset?.status === 'failed' && (reset !== pending || mismatch)) {
          throw new Error(SIGN_IN_FAILED, { cause: reset.error });
        }
        if (outcome === 'failed' || run.contextGeneration === contextGeneration) return 'sign-in-required';
      }
      return 'cancelled';
    } finally {
      runtime.clearTimer(timer);
      signal?.removeEventListener('abort', cancel);
      waiters.delete(cancel);
    }
  }

  function restartPolling() {
    const revision = ++pollingRevision;
    stopPolling?.();
    stopPolling = undefined;
    if (!attached) return;
    const validated = hasAuthenticatedWalletSession(owner?.wallet);
    publish({ loading: !owner && !!connectedWallet, sessionResolution: validated ? 'settled' : 'resolving' });
    if (mismatch) return;
    const stop = startProfilePolling(runtime, refreshProfileState);
    if (revision === pollingRevision && attached) stopPolling = stop;
    else stop();
  }

  const subjectChanged: Parameters<SolanaAuthRuntime['subscribeAuthSubject']>[0] = (subject, reason) => {
    const previousSubject = snapshot.authSubject;
    if (previousSubject === subject) return;
    clearMismatch();
    const invalidates = authSubjectChangeInvalidatesSession({
      previousSubject, nextSubject: subject, signInActive: !!signing, activeSignInSubject: signing?.subject ?? null,
    });
    if (!invalidates) {
      if (owner && owner.subject !== subject) {
        clearOwner();
        publish({ ...EMPTY, authSubject: subject, loading: true, sessionResolution: 'resolving' });
      } else publish({ authSubject: subject });
      return;
    }
    const internalReset = reset?.status === 'pending' && (subject === null || subject === reset.anonymousSubject);
    const bootstrap = bootstrapping > 0 && previousSubject === null && subject !== null;
    if (!internalReset && !bootstrap && !reason) cancelRestoration(true);
    invalidateContext();
    clearOwner();
    publish({ ...EMPTY, authSubject: subject, loading: !!connectedWallet, error: null, sessionResolution: 'resolving' });
    const revision = ++pollingRevision;
    queueMicrotask(() => {
      if (attached && revision === pollingRevision) restartPolling();
    });
  };

  function setWallet(wallet: SolanaAuthWalletState) {
    const previous = connectedWallet;
    walletState = wallet;
    connectedWallet = connectedAddress(wallet);
    if (!attached || previous === connectedWallet) return;
    cancelRestoration(!!previous);
    invalidateContext();
    if (owner && connectedWallet && owner.wallet !== connectedWallet && owner.subject === snapshot.authSubject) {
      endMismatchedSession(owner.subject, owner.wallet, connectedWallet);
    } else if (owner) {
      stopOwnerReconciliation();
      scheduleReconciliation();
    }
    restartPolling();
  }

  function attach() {
    if (attached) throw new Error('Solana auth controller is already attached');
    attached = true;
    const unsubscribe = runtime.subscribeAuthSubject(subjectChanged);
    const subject = runtime.currentAuthSubject();
    publish({ authSubject: subject });
    restartPolling();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      attached = false;
      unsubscribe();
      stopPolling?.();
      stopPolling = undefined;
      pollingRevision++;
      clearOwner();
      clearMismatch();
      invalidateContext();
      cancelRestoration(true);
      signer.clear();
      snapshot = { ...EMPTY, error: null, sessionResolution: 'disabled', authSubject: null, intentCancellationSignal: intent.signal };
    };
  }

  function signIn(expectedWallet = connectedWallet): Promise<{ wallet: string }> {
    if (!attached || expectedWallet !== connectedWallet) return Promise.reject(walletChangedError());
    if (reset?.status === 'pending') return Promise.reject(new Error('Sign-out is in progress. Please try again.'));
    if (!walletState.publicKey) return Promise.reject(new Error('Select a wallet to sign in.'));
    const wallet = walletState.publicKey.toBase58();
    if (signing?.wallet === wallet) return signing.promise;
    if (!walletState.signMessage) return Promise.reject(new Error(SIGNING_UNAVAILABLE));
    invalidateContext();
    const generation = contextGeneration;
    const isCurrent = () => attached && signing === attempt && contextGeneration === generation && connectedWallet === wallet;
    let settle!: (result: Promise<{ wallet: string }>) => void;
    const promise = new Promise<{ wallet: string }>(resolve => { settle = resolve; });
    const attempt: SignInAttempt = { wallet, subject: null, isCurrent, promise };
    signing = attempt;
    function signMessage(message: Uint8Array) {
      if (!isCurrent()) throw walletChangedError();
      const sign = walletState.signMessage;
      if (!sign) throw new Error(SIGNING_UNAVAILABLE);
      return sign(message);
    }
    publish({ loading: true, error: null });
    async function run() {
      try {
        const subject = await signer.authenticate(attempt, signMessage, ensureAuthSubject);
        signer.check(attempt);
        sessionRevision++;
        const changed = bindOwner(wallet, subject);
        // Publishing the owner can start delivery recovery before the first profile read finishes.
        const initialSchedule = changed ? beginDeliveryRecoveryScheduleUpdate() : null;
        publish({ ...(changed ? EMPTY : {}), sessionWallet: wallet, authenticated: true, loading: false, error: null, sessionResolution: 'settled' });
        // The shared promise also covers later queued reads. Only the first attempt gates sign-in.
        const refresh = refreshProfileState().catch(() => false);
        await (profile.getCurrentRun()?.attempt ?? refresh).catch(() => false);
        signer.check(attempt);
        if (!hasAuthenticatedWalletSession(wallet)) throw new Error(SIGN_IN_FAILED);
        if (initialSchedule) scheduleReconciliation(initialSchedule);
        return { wallet };
      } catch (error) {
        if (isCurrent()) {
          const details = typeof error === 'object' && error && 'details' in error ? error.details : undefined;
          if (/invalid signature/i.test(message(error, '')) || typeof details === 'string' && /invalid signature/i.test(details)) signer.clear();
          publish({ loading: false, error: errorCode(error) === 'wallet-changed' ? null : message(error, 'Failed to sign in') });
        }
        throw error;
      } finally {
        if (signing === attempt) signing = null;
      }
    }
    settle(run());
    return promise;
  }

  async function signOut() {
    if (!attached) return;
    try {
      await resetAuthSession('logout');
    } catch (error) {
      await refreshProfileState().catch(() => false);
      throw error;
    }
  }

  return {
    attach, setWallet, subscribe, getSnapshot: () => snapshot,
    signIn, signOut, reconcileProfile, refreshProfileState, awaitWalletSessionRestoration,
    beginDeliveryRecoveryScheduleUpdate, hasAuthenticatedWalletSession, captureStaffSession,
  };
}
