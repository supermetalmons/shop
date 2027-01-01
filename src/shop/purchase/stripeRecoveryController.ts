import {
  retainMatchingOwnerRecoveryKey, stripeInventoryRecoveryTargetForResolvedSessions, type OwnerRecoveryKey,
} from '../../lib/profileClientLifecycle';
import { stripeMergeReconciliationOptions } from '../../lib/profileState';
import type { createSolanaAuthController } from '../../lib/solanaAuthController';
import {
  completeStripeCheckoutMarker, completedStripeCheckoutMarkerSummaryForAuthSubject,
  forgetCompletedStripeCheckoutMarkersForAuthSubject, isStripeCheckoutMintProgressSettled,
  loadStripeCheckoutMarkers, rememberStripeCheckoutStarted, stripeCheckoutMintProgressForSession,
  type StripeCheckoutMarker, type StripeCheckoutMintProgress,
} from '../../lib/stripeCheckoutMarkers';
import {
  mergeStripeCheckoutRecoverySessionIds, resolveStripeCheckoutDataOwner,
  shouldUseAnonymousStripeHistory,
} from '../../lib/stripeCheckoutRecovery';
import type { StripeCheckoutReturn } from '../../lib/stripeCheckoutReturn';
import type { MintStats } from '../../types';
import { hiddenGuestHistory, startStripeGuestRecovery, type GuestHistory } from './stripeGuestRecovery';
import type { StripeRecoveryRuntime } from './stripeRecoveryRuntime';
import { createStripeReturn, STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS, type StripeCheckoutStatusHandler } from './stripeReturn';
import { startStripeWalletRecovery } from './stripeWalletRecovery';

type Auth = ReturnType<typeof createSolanaAuthController>;

export type StripeRecoveryInput = {
  auth: Pick<ReturnType<Auth['getSnapshot']>, 'authSubject' | 'sessionWallet' | 'authenticated' |
    'loading' | 'sessionResolution' | 'shipmentsRevision'> & Pick<Auth, 'reconcileProfile' | 'refreshProfileState'>;
  connectedWallet: string | undefined;
  dropId: string | undefined;
  mintStats: MintStats | undefined;
  shouldFetchMintStats: boolean;
  refetchStats: () => Promise<unknown>;
  onStatus: StripeCheckoutStatusHandler;
  onCompleted: (message: string) => void | (() => void);
};

type Progress = StripeCheckoutMintProgress & { expiresAt: number };
type Snapshot = {
  subject: string | null;
  recoveredOwner: string | null;
  optimisticMintProgress: Progress | null;
  recoveredProfile: OwnerRecoveryKey | null;
  profileRecoveryPending: boolean;
  anonymousHistory: GuestHistory;
};

function signedWallet({ auth, connectedWallet }: StripeRecoveryInput) {
  return auth.authenticated && (!connectedWallet || connectedWallet === auth.sessionWallet) ? auth.sessionWallet : null;
}

export function visibleStripeRecovery(snapshot: Snapshot, input: StripeRecoveryInput) {
  const { auth, connectedWallet } = input;
  const sameBuyer = snapshot.subject === auth.authSubject;
  const dataOwner = resolveStripeCheckoutDataOwner(connectedWallet, signedWallet(input), sameBuyer ? snapshot.recoveredOwner : null);
  return {
    dataOwner,
    optimisticMintProgress: sameBuyer ? snapshot.optimisticMintProgress : null,
    recoveredProfile: sameBuyer && snapshot.recoveredProfile?.owner === dataOwner ? snapshot.recoveredProfile : null,
    profileRecoveryPending: sameBuyer && snapshot.profileRecoveryPending,
    anonymousHistory: sameBuyer && auth.sessionResolution === 'settled' && !dataOwner ? snapshot.anonymousHistory : hiddenGuestHistory,
  };
}

export function createStripeRecoveryController(runtime: StripeRecoveryRuntime) {
  const listeners = new Set<() => void>();
  const returns = createStripeReturn(runtime);
  const pendingMarkers = new Map<string, { subject: string; at: number }>();
  const confirmedByBuyer = new Map<string, Set<string>>();
  const deliveryRecoveryLoaded = new Set<string>();
  let markers: StripeCheckoutMarker[] | undefined;
  let input: StripeRecoveryInput | undefined;
  let progressSession: { subject: string; sessionId: string; value: Progress | null } | undefined;
  let cancelProgress: (() => void) | undefined;
  let job: { key: string; connectedWallet?: string; stop(): void; refresh?(): void } | undefined;
  let lastGuestHistory = hiddenGuestHistory;
  const state: Snapshot = {
    subject: null, recoveredOwner: null, optimisticMintProgress: null, recoveredProfile: null,
    profileRecoveryPending: false, anonymousHistory: hiddenGuestHistory,
  };

  let snapshot = { ...state };

  function publish() {
    state.optimisticMintProgress = progressSession?.subject === state.subject ? progressSession.value : null;
    if ((Object.keys(state) as (keyof Snapshot)[]).every(key => state[key] === snapshot[key])) return;
    snapshot = { ...state };
    for (const listener of listeners) listener();
  }

  function stopJob() {
    job?.stop();
    job = undefined;
    if (state.anonymousHistory.updatedAt) lastGuestHistory = state.anonymousHistory;
    state.anonymousHistory = hiddenGuestHistory;
  }

  function updateProgress(current: StripeRecoveryInput) {
    const request = returns.active();
    const subject = current.auth.authSubject;
    if (request && subject && (subject !== progressSession?.subject || request.sessionId !== progressSession.sessionId)) {
      const progress = stripeCheckoutMintProgressForSession(subject, request.sessionId, markers ?? []);
      if (progress) {
        cancelProgress?.();
        cancelProgress = undefined;
        progressSession = {
          subject, sessionId: request.sessionId,
          value: progress.remainingBeforeCheckout != null || progress.variantRemainingBeforeCheckout != null
            ? { ...progress, expiresAt: request.deadline } : null,
        };
        if (current.dropId === progress.dropId && current.shouldFetchMintStats) void current.refetchStats().catch(() => undefined);
      }
    }
    const session = progressSession;
    if (!session?.value) return;
    const progress = session.value;
    const remaining = progress.expiresAt - runtime.now();
    if (remaining <= 0 || (current.dropId === progress.dropId && isStripeCheckoutMintProgressSettled(current.mintStats, progress))) {
      cancelProgress?.();
      cancelProgress = undefined;
      session.value = null;
    } else {
      cancelProgress ??= runtime.schedule(() => {
        cancelProgress = undefined;
        session.value = null;
        publish();
      }, remaining);
    }
  }

  function walletPresence(subject: string, wallet: string, sessions: string[], matches: string[]) {
    if (!input || input.auth.authSubject !== subject || signedWallet(input) !== wallet) return false;
    const confirmed = sessions.filter(id => matches.includes(id));
    if (!confirmed.length) return false;
    const active = job;
    const settled = confirmed.length === sessions.length;
    const retired = confirmedByBuyer.get(subject) ?? new Set<string>();
    for (const id of confirmed) retired.add(id);
    confirmedByBuyer.set(subject, retired);
    markers = forgetCompletedStripeCheckoutMarkersForAuthSubject(
      { authSubject: subject, sessionIds: [...retired] }, runtime.storage, markers,
    ).markers;
    const sessionId = returns.active()?.sessionId;
    lastGuestHistory = hiddenGuestHistory;
    runtime.clearHistory(subject);
    if (sessionId && confirmed.includes(sessionId)) returns.confirm('wallet');
    if (active !== job) return true;
    const target = stripeInventoryRecoveryTargetForResolvedSessions({ owner: wallet, authSubject: subject, sessionIds: confirmed });
    if (target) state.recoveredProfile = retainMatchingOwnerRecoveryKey(state.recoveredProfile, target);
    if (settled) {
      state.profileRecoveryPending = false;
      if (!input.connectedWallet) state.recoveredOwner = wallet;
    }
    void input.auth.refreshProfileState().catch(error => {
      console.warn('[mons] failed to refresh shipments after Stripe checkout recovery', error);
    });
    synchronize(input);
    return settled;
  }

  function synchronize(current: StripeRecoveryInput) {
    const { auth, connectedWallet } = current;
    const { authSubject: subject, sessionWallet, sessionResolution } = auth;
    const request = returns.active();
    const completed = completedStripeCheckoutMarkerSummaryForAuthSubject(
      subject, markers ?? [], subject ? confirmedByBuyer.get(subject) : undefined,
    );
    const sessions = mergeStripeCheckoutRecoverySessionIds(completed.sessionIds, request?.sessionId);
    const wallet = signedWallet(current);
    const ready = sessionResolution === 'settled' && (sessionWallet ? !!wallet : !connectedWallet || !auth.loading);
    const showHistory = shouldUseAnonymousStripeHistory({
      connectedWallet, recoveredWallet: wallet ?? state.recoveredOwner,
      hasCompletedCheckout: sessions.length > 0, recoveryFallbackReady: ready && !sessionWallet,
    });
    const selectors = wallet || showHistory ? sessions : request ? [request.sessionId] : [];
    if (!subject || !ready || !selectors.length) {
      stopJob();
      state.profileRecoveryPending = Boolean(subject && sessions.length && !ready);
      return publish();
    }

    const stopAt = Math.max(request?.deadline ?? 0, completed.latestCompletedAt
      ? completed.latestCompletedAt + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS : 0);
    const key = JSON.stringify([subject, wallet, request?.id, selectors, showHistory, stopAt]);
    if (job?.key === key && (!wallet || job.connectedWallet === connectedWallet)) return publish();
    stopJob();
    state.profileRecoveryPending = Boolean(wallet);
    if (wallet) {
      job = { key, connectedWallet, ...startStripeWalletRecovery(runtime, {
        subject, wallet, sessions, stopAt,
        async reconcile(signal) {
          const options = stripeMergeReconciliationOptions(deliveryRecoveryLoaded.has(key));
          const result = await input?.auth.reconcileProfile(options);
          if (!result || signal.aborted) return false;
          deliveryRecoveryLoaded.add(key);
          return true;
        },
        onPresence: matches => walletPresence(subject, wallet, sessions, matches),
        onFallback() {
          state.profileRecoveryPending = false;
          publish();
        },
      }) };
    } else {
      const guest = startStripeGuestRecovery(runtime, {
        subject, selectors, returnSessionId: request?.sessionId, showHistory, stopAt,
      }, lastGuestHistory, history => {
        state.anonymousHistory = history;
        publish();
      }, () => returns.confirm('anonymous'));
      state.anonymousHistory = guest.initial;
      job = { key, stop: guest.stop };
    }
    publish();
  }

  function update(current: StripeRecoveryInput, result?: StripeCheckoutReturn | null) {
    const { auth, connectedWallet, onStatus, onCompleted } = current;
    const { authSubject, sessionResolution, sessionWallet, shipmentsRevision } = auth;
    const authReady = sessionResolution === 'settled';
    const previous = input;
    input = current;
    if (state.subject !== authSubject) {
      stopJob();
      lastGuestHistory = hiddenGuestHistory;
      state.subject = authSubject;
      state.recoveredOwner = null;
      state.recoveredProfile = null;
    }
    if (connectedWallet || (authReady && state.recoveredOwner !== sessionWallet)) state.recoveredOwner = null;

    if (!markers || result?.status === 'success') markers = loadStripeCheckoutMarkers(runtime.storage, markers);
    const marker = result?.status === 'success' ? markers.find(item => item.sessionId === result.sessionId) : undefined;
    if (marker) pendingMarkers.set(marker.sessionId, { subject: marker.authSubject, at: runtime.now() });
    returns.update({ authSubject, authReady, wallet: authReady ? signedWallet(current) : null, onStatus, onCompleted },
      result, marker?.authSubject);
    for (const [sessionId, pending] of pendingMarkers) {
      if (authSubject !== pending.subject) continue;
      const completed = completeStripeCheckoutMarker({ authSubject, sessionId, completedAt: pending.at }, runtime.storage, markers);
      if (completed.completed) markers = completed.markers;
      pendingMarkers.delete(sessionId);
    }

    updateProgress(current);
    const active = job;
    synchronize(current);
    if (active === job && previous?.auth.shipmentsRevision !== shipmentsRevision) job?.refresh?.();
  }

  function rememberCheckoutStarted(checkout: Parameters<typeof rememberStripeCheckoutStarted>[0]) {
    markers = rememberStripeCheckoutStarted({ ...checkout, createdAt: checkout.createdAt ?? runtime.now() }, runtime.storage, markers);
    if (input) {
      updateProgress(input);
      synchronize(input);
    }
  }

  function detach() {
    input = undefined;
    stopJob();
    returns.stop();
    cancelProgress?.();
    cancelProgress = undefined;
  }

  return {
    update, detach, rememberCheckoutStarted,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
