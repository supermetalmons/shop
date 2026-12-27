import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getShipmentPresence } from '../api/profile';
import { isRetryableApiError } from '../lib/apiErrors';
import {
  retainMatchingOwnerRecoveryKey,
  stripeInventoryRecoveryTargetForResolvedSessions,
  stripeRecoveryKeyForResolvedSessions,
  type OwnerRecoveryKey,
} from '../lib/profileClientLifecycle';
import { stripeProfileRecoveryAfterRefresh, stripeMergeReconciliationOptions } from '../lib/profileState';
import {
  completedStripeCheckoutMarkerSummaryForAuthSubject,
  forgetCompletedStripeCheckoutMarkersForAuthSubject,
  isStripeCheckoutMintProgressSettled,
  loadStripeCheckoutMarkers,
  rememberStripeCheckoutStarted,
  stripeCheckoutMintProgressForSession,
  type StripeCheckoutMintProgress,
} from '../lib/stripeCheckoutMarkers';
import {
  mergeStripeCheckoutRecoverySessionIds,
  pendingStripeCheckoutRecoverySessionIds,
  resolveStripeCheckoutDataOwner,
  stripeCheckoutRetryDelay,
  shouldUseAnonymousStripeHistory,
  type StripeCheckoutProfileRecoveryStatus,
} from '../lib/stripeCheckoutRecovery';
import type { MintStats } from '../types';
import type { useSolanaAuth } from './useSolanaAuth';
import { useStripeGuestRecovery } from './useStripeGuestRecovery';
import { useStripeCheckoutReturn, STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS, type StripeCheckoutStatusHandler } from './useStripeCheckoutReturn';

type StripeCheckoutOptimisticMintProgress = StripeCheckoutMintProgress & {
  expiresAt: number;
};

type StripeCheckoutRecoveryOptions = {
  routePath?: string;
  auth: Pick<
    ReturnType<typeof useSolanaAuth>,
    | 'authSubject'
    | 'sessionWallet'
    | 'authenticated'
    | 'loading'
    | 'sessionResolution'
    | 'shipmentsRevision'
    | 'reconcileProfile'
    | 'refreshProfileState'
  >;
  connectedWallet: string | undefined;
  dropId: string | undefined;
  mintStats: MintStats | undefined;
  shouldFetchMintStats: boolean;
  refetchStats: () => Promise<unknown>;
  onStatus: StripeCheckoutStatusHandler;
  onCompleted: (message: string) => void | (() => void);
};

export function useStripeCheckoutRecovery({
  routePath,
  auth,
  connectedWallet,
  dropId,
  mintStats,
  shouldFetchMintStats,
  refetchStats,
  onCompleted,
  onStatus,
}: StripeCheckoutRecoveryOptions) {
  const {
    authSubject,
    sessionWallet,
    authenticated,
    loading: authLoading,
    sessionResolution,
    shipmentsRevision,
    reconcileProfile,
    refreshProfileState,
  } = auth;
  const authReady = sessionResolution === 'settled';
  const authenticatedWallet = authenticated && sessionWallet ? sessionWallet : undefined;
  const queryClient = useQueryClient();
  const [stripeCheckoutMarkers, setStripeCheckoutMarkers] = useState(() => loadStripeCheckoutMarkers());
  const { sessionId: stripeCheckoutReturnSessionId, pollUntil, attempt, confirm } = useStripeCheckoutReturn({
    wallet: authReady && authenticatedWallet && (!connectedWallet || authenticatedWallet === connectedWallet)
      ? authenticatedWallet : null,
    routePath, authSubject, authReady, onMarkers: setStripeCheckoutMarkers, onStatus, onCompleted,
  });
  const [stripeRecoveryOwner, setStripeRecoveryOwner] = useState<string | null>(null);
  const [stripeCheckoutProfileRecovery, setStripeCheckoutProfileRecovery] =
    useState<StripeCheckoutProfileRecoveryStatus | null>(null);
  const anonymousStripeHistoryCompletion = useMemo(
    () => completedStripeCheckoutMarkerSummaryForAuthSubject(authSubject, stripeCheckoutMarkers),
    [authSubject, stripeCheckoutMarkers],
  );
  const completedStripeCheckoutSessionIds = anonymousStripeHistoryCompletion.sessionIds;
  const stripeCheckoutRecoverySessionIds = useMemo(
    () =>
      mergeStripeCheckoutRecoverySessionIds(
        completedStripeCheckoutSessionIds,
        stripeCheckoutReturnSessionId,
      ),
    [anonymousStripeHistoryCompletion.markerKey, stripeCheckoutReturnSessionId],
  );
  const stripeCheckoutRecoveryKey = stripeRecoveryKeyForResolvedSessions(
    authSubject,
    stripeCheckoutRecoverySessionIds,
  );
  const profileRecoveryKey = sessionWallet
    ? `${sessionWallet}:${attempt ?? ''}:${stripeCheckoutRecoveryKey}`
    : `guest:${authSubject ?? ''}`;
  const guestKey = useMemo(() => ['anonymousStripeDeliveryHistory', authSubject] as const, [authSubject]);
  const [stripeCheckoutOptimisticMintProgress, setStripeCheckoutOptimisticMintProgress] =
    useState<StripeCheckoutOptimisticMintProgress | null>(null);
  const [stripeCheckoutRecoveredProfile, setStripeCheckoutRecoveredProfile] =
    useState<OwnerRecoveryKey | null>(null);
  const stripeCheckoutOptimisticMintSessionRef = useRef<string | null>(null);
  const stripeCheckoutRecoveryLoadedKeysRef = useRef<Set<string>>(new Set());
  const stripeCheckoutProfileRecoveryPending = Boolean(
    stripeCheckoutRecoveryKey &&
      (stripeCheckoutProfileRecovery?.key !== profileRecoveryKey ||
        stripeCheckoutProfileRecovery.phase === 'pending'),
  );
  const stripeCheckoutAnonymousFallbackReady = Boolean(
    stripeCheckoutRecoveryKey &&
      stripeCheckoutProfileRecovery?.key === profileRecoveryKey &&
      stripeCheckoutProfileRecovery.phase === 'fallback',
  );
  const hasRecoverySessions = Boolean(stripeCheckoutRecoveryKey);
  const anonymousStripeHistoryPollUntil = Math.max(pollUntil, anonymousStripeHistoryCompletion.latestCompletedAt
    ? anonymousStripeHistoryCompletion.latestCompletedAt + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS
    : 0);
  const anonymousStripeHistoryEnabled = authReady && shouldUseAnonymousStripeHistory({
    connectedWallet,
    recoveredWallet: authenticatedWallet || stripeRecoveryOwner,
    hasCompletedCheckout: hasRecoverySessions,
    recoveryFallbackReady: stripeCheckoutAnonymousFallbackReady,
  });
  const anonymousHistory = useStripeGuestRecovery({
    queryKey: guestKey,
    attempt,
    authSubject,
    historyEnabled: anonymousStripeHistoryEnabled,
    verifyReturn: authReady && !sessionWallet && stripeCheckoutAnonymousFallbackReady,
    returnSessionId: stripeCheckoutReturnSessionId,
    sessionIds: stripeCheckoutRecoverySessionIds,
    stopAt: anonymousStripeHistoryPollUntil,
    confirm,
  });

  useEffect(() => {
    const sessionId = stripeCheckoutReturnSessionId;
    if (
      !authSubject ||
      !sessionId ||
      stripeCheckoutOptimisticMintSessionRef.current === sessionId
    ) {
      return;
    }
    const markerProgress = stripeCheckoutMintProgressForSession(
      authSubject,
      sessionId,
      stripeCheckoutMarkers,
    );
    if (!markerProgress) return;

    stripeCheckoutOptimisticMintSessionRef.current = sessionId;
    if (
      dropId === markerProgress.dropId &&
      shouldFetchMintStats
    ) {
      void refetchStats().catch(() => undefined);
    }
    if (
      markerProgress.remainingBeforeCheckout == null &&
      markerProgress.variantRemainingBeforeCheckout == null
    ) {
      return;
    }
    setStripeCheckoutOptimisticMintProgress({
      ...markerProgress,
      expiresAt: Date.now() + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS,
    });
  }, [
    authSubject,
    refetchStats,
    dropId,
    shouldFetchMintStats,
    stripeCheckoutMarkers,
    stripeCheckoutReturnSessionId,
  ]);

  useEffect(() => {
    const progress = stripeCheckoutOptimisticMintProgress;
    if (!progress) return;
    const clear = () => setStripeCheckoutOptimisticMintProgress(current => current === progress ? null : current);
    const remainingMs = progress.expiresAt - Date.now();
    if (remainingMs <= 0 || (dropId === progress.dropId && isStripeCheckoutMintProgressSettled(mintStats, progress))) return clear();
    const timeout = setTimeout(clear, remainingMs);
    return () => clearTimeout(timeout);
  }, [mintStats, dropId, stripeCheckoutOptimisticMintProgress]);

  useEffect(() => {
    if (connectedWallet) {
      setStripeRecoveryOwner(null);
      return;
    }
    if (
      sessionResolution === 'settled' &&
      stripeRecoveryOwner &&
      sessionWallet !== stripeRecoveryOwner
    ) {
      setStripeRecoveryOwner(null);
    }
  }, [
    connectedWallet,
    sessionResolution,
    sessionWallet,
    stripeRecoveryOwner,
  ]);

  const applyWalletPresence = useEffectEvent((key: string, sessionIds: string[]) => {
    if (!authSubject || !sessionWallet || key !== profileRecoveryKey) return false;
    const settled = !pendingStripeCheckoutRecoverySessionIds(stripeCheckoutRecoverySessionIds, sessionIds).length;
    const markerResult = forgetCompletedStripeCheckoutMarkersForAuthSubject({ authSubject, sessionIds });
    const matchedReturn = stripeCheckoutReturnSessionId && sessionIds.includes(stripeCheckoutReturnSessionId)
      ? stripeCheckoutReturnSessionId : null;
    if (matchedReturn) confirm('wallet');
    if (markerResult.removed) setStripeCheckoutMarkers(markerResult.markers);
    if (settled || markerResult.removed || matchedReturn) {
      const inventoryRecoveryTarget = stripeInventoryRecoveryTargetForResolvedSessions({
        owner: sessionWallet,
        authSubject,
        sessionIds: settled ? stripeCheckoutRecoverySessionIds :
          mergeStripeCheckoutRecoverySessionIds(markerResult.removedSessionIds, matchedReturn),
      });
      if (inventoryRecoveryTarget) {
        setStripeCheckoutRecoveredProfile((current) =>
          retainMatchingOwnerRecoveryKey(current, inventoryRecoveryTarget),
        );
      }
    }
    if (markerResult.removed || matchedReturn) {
      queryClient.removeQueries({ queryKey: guestKey });
      void refreshProfileState().catch((error) => {
        console.warn('[mons] failed to refresh shipments after Stripe checkout recovery', error);
      });
    }
    if (!settled) return false;
    setStripeCheckoutProfileRecovery((current) =>
      stripeProfileRecoveryAfterRefresh(current, profileRecoveryKey, true),
    );
    if (!connectedWallet) setStripeRecoveryOwner(sessionWallet);
    return true;
  });

  useEffect(() => {
    if (!authSubject || !stripeCheckoutRecoveryKey || !stripeCheckoutRecoverySessionIds.length) return;
    if (!sessionWallet) {
      if (connectedWallet && (!authReady || authLoading)) return;
      if (!connectedWallet && sessionResolution !== 'settled') return;
      setStripeCheckoutProfileRecovery({ key: profileRecoveryKey, phase: 'fallback' });
      return;
    }
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const stopAt = anonymousStripeHistoryPollUntil;
    let deliveryRecoveryLoaded = stripeCheckoutRecoveryLoadedKeysRef.current.has(profileRecoveryKey);
    let retryIndex = 0;
    setStripeCheckoutProfileRecovery({ key: profileRecoveryKey, phase: 'pending' });

    const recoverUntilSettled = async () => {
      if (cancelled) return;
      let retryable = true;
      let settled = false;
      const checkPresence = async () => {
        const presence = await getShipmentPresence({
          scope: 'wallet', expectedWallet: sessionWallet, stripeSessionIds: stripeCheckoutRecoverySessionIds,
        }, authSubject);
        if (!cancelled) settled = applyWalletPresence(profileRecoveryKey, presence.stripeSessionIds);
      };
      try {
        await checkPresence();
        if (cancelled || settled) return;
        const reconciliationOptions = stripeMergeReconciliationOptions(deliveryRecoveryLoaded);
        const result = await reconcileProfile(reconciliationOptions);
        if (cancelled) return;
        if (!result) retryable = false;
        else {
          if (reconciliationOptions.includeDeliveryRecovery) {
            deliveryRecoveryLoaded = true;
            stripeCheckoutRecoveryLoadedKeysRef.current.add(profileRecoveryKey);
          }
          await checkPresence();
        }
      } catch (err) {
        retryable = isRetryableApiError(err);
        console.warn('[mons] failed to reconcile profile after Stripe checkout', err);
      } finally {
        if (cancelled || settled) return;
        const retryDelay = stripeCheckoutRetryDelay({
          hasPendingWork: true,
          retryable,
          now: Date.now(),
          stopAt,
          retryIndex,
        });
        if (retryDelay === null) {
          setStripeCheckoutProfileRecovery({ key: profileRecoveryKey, phase: 'fallback' });
          return;
        }
        retryIndex += 1;
        timeout = setTimeout(() => { void recoverUntilSettled(); }, retryDelay);
      }
    };

    void recoverUntilSettled();
    return () => {
      cancelled = true;
      if (timeout) clearTimeout(timeout);
    };
  }, [
    anonymousStripeHistoryPollUntil,
    authLoading,
    authReady,
    connectedWallet,
    authSubject,
    profileRecoveryKey,
    reconcileProfile,
    sessionWallet,
    sessionResolution,
    stripeCheckoutRecoveryKey,
  ]);

  useEffect(() => {
    if (!authSubject || !sessionWallet || !stripeCheckoutAnonymousFallbackReady) return;
    let cancelled = false;
    void getShipmentPresence({ scope: 'wallet', expectedWallet: sessionWallet, stripeSessionIds: stripeCheckoutRecoverySessionIds }, authSubject)
      .then((presence) => {
        if (!cancelled) applyWalletPresence(profileRecoveryKey, presence.stripeSessionIds);
      })
      .catch((error) => {
        if (!cancelled) console.warn('[mons] failed to check Stripe shipment presence after profile refresh', error);
      });
    return () => { cancelled = true; };
  }, [
    authSubject, sessionWallet, shipmentsRevision, stripeCheckoutAnonymousFallbackReady,
    profileRecoveryKey,
  ]);

  const rememberCheckoutStarted = useCallback((checkout: Parameters<typeof rememberStripeCheckoutStarted>[0]) => {
    setStripeCheckoutMarkers(rememberStripeCheckoutStarted(checkout));
  }, []);

  return {
    dataOwner: resolveStripeCheckoutDataOwner(connectedWallet, authenticatedWallet, stripeRecoveryOwner),
    optimisticMintProgress: stripeCheckoutOptimisticMintProgress,
    profileRecoveryPending: stripeCheckoutProfileRecoveryPending,
    recoveredProfile: stripeCheckoutRecoveredProfile,
    anonymousHistory,
    rememberCheckoutStarted,
  };
}
