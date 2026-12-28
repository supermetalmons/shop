import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { recoverMyDeliveryOrders } from '../../api/commerce';
import type { useSolanaAuth } from '../../hooks/useSolanaAuth';
import {
  cappedDeadlineStep,
  invalidateWalletScopedSerialRun,
  runWalletScopedSerial,
  walletDeliveryRecoveryNextCheckAt,
  type WalletScopedSerialRun
} from '../../lib/profileClientLifecycle';
import type { RecoverDeliveryOrdersArgs } from '../../types';
import { decodeDeliveryRecoveryCursor } from '../../../shared/deliveryRecoveryPagination';

type DeliveryRecoveryOptions = {
  auth: ReturnType<typeof useSolanaAuth>;
  authenticatedWallet: string | undefined;
  hasAuthenticatedAccount: boolean;
  isViewerMode: boolean;
  currentOwnerDeliveryRecoveryNextCheckAt: number | null;
  refetchInventory: () => Promise<unknown>;
};
type DeliveryRecoveryContinuation = { wallet: string; request: RecoverDeliveryOrdersArgs & { cursor: string } };
type RecoveryJob = { request: RecoverDeliveryOrdersArgs; stillNeeded?: () => boolean };

export function useDeliveryRecovery(
  { auth, authenticatedWallet, hasAuthenticatedAccount, isViewerMode, currentOwnerDeliveryRecoveryNextCheckAt, refetchInventory }: DeliveryRecoveryOptions,
  recoverOrders = recoverMyDeliveryOrders,
) {
  const { hasAuthenticatedWalletSession, beginDeliveryRecoveryScheduleUpdate, reconcileProfile, refreshProfileState } = auth;
  const deliveryRecoveryRunRef = useRef<WalletScopedSerialRun<RecoveryJob> | null>(null);
  const lastTriggeredDeliveryRecoveryAtRef = useRef<number | null>(null);
  const continuationRef = useRef<DeliveryRecoveryContinuation | null>(null);
  const viewerExit = useRef<{ ready: Promise<void>; resume: () => void } | null>(null);
  useLayoutEffect(() => {
    lastTriggeredDeliveryRecoveryAtRef.current = null;
    continuationRef.current = null;
    return () => {
      invalidateWalletScopedSerialRun(deliveryRecoveryRunRef);
      viewerExit.current?.resume();
      viewerExit.current = null;
    };
  }, [authenticatedWallet, hasAuthenticatedAccount]);
  useLayoutEffect(() => {
    if (!isViewerMode || viewerExit.current) return;
    let resume!: () => void;
    const ready = new Promise<void>(resolve => { resume = resolve; });
    viewerExit.current = { ready, resume };
  }, [isViewerMode, authenticatedWallet, hasAuthenticatedAccount]);
  useEffect(() => {
    if (isViewerMode) return;
    viewerExit.current?.resume();
    viewerExit.current = null;
  }, [isViewerMode]);

  const runDeliveryRecovery = useCallback(
    async (request: RecoverDeliveryOrdersArgs = {}, stillNeeded?: () => boolean) => {
      const recoveryWallet = authenticatedWallet;
      if (!recoveryWallet || !hasAuthenticatedAccount || isViewerMode || !hasAuthenticatedWalletSession(recoveryWallet)) return;

      return runWalletScopedSerial({
        runRef: deliveryRecoveryRunRef,
        wallet: recoveryWallet,
        request: { request, stillNeeded },
        isContextCurrent: () => hasAuthenticatedWalletSession(recoveryWallet),
        execute: async (job, isCurrentRun) => {
          while (viewerExit.current && isCurrentRun()) await viewerExit.current.ready;
          const canDispatch = () => isCurrentRun() && job.stillNeeded?.() !== false;
          if (!canDispatch()) return;
          const onDispatch = () => {
            if (!canDispatch()) throw new DOMException('Delivery recovery superseded', 'AbortError');
          };
          const activeRequest = job.request;
          const commitRecoverySchedule = beginDeliveryRecoveryScheduleUpdate();
          const continuation = continuationRef.current;
          const sameScope = continuation?.wallet === recoveryWallet && activeRequest.deliveryId === undefined &&
            continuation.request.dropId === activeRequest.dropId &&
            (continuation.request.force === true) === (activeRequest.force === true);
          if (!sameScope) continuationRef.current = null;
          const paginated = activeRequest.deliveryId === undefined;
          let cursor = activeRequest.cursor !== undefined ? activeRequest.cursor : sameScope ? continuation!.request.cursor : null;
          let refreshInventory = false;
          let refreshProfile = false;

          try {
            for (let page = 0; page < (paginated ? 2 : 1); page += 1) {
              if (!canDispatch()) return;
              const result = await recoverOrders(paginated ? { ...activeRequest, cursor } : activeRequest, { onDispatch });
              while (viewerExit.current && isCurrentRun()) await viewerExit.current.ready;
              if (!isCurrentRun()) return;
              refreshInventory ||= result.attempted > 0 || result.recovered > 0;
              const nextCursor = result.nextCursor;
              if (paginated && typeof nextCursor === 'string') {
                if (decodeDeliveryRecoveryCursor(nextCursor)?.owner !== recoveryWallet || nextCursor === cursor) {
                  throw new Error('Invalid delivery recovery continuation');
                }
                cursor = nextCursor;
                continuationRef.current = { wallet: recoveryWallet, request: { ...activeRequest, cursor: nextCursor } };
                if (page === 0) continue;
                commitRecoverySchedule(Date.now() + 30_000);
              } else {
                continuationRef.current = null;
                const nextCheckAt = walletDeliveryRecoveryNextCheckAt(result);
                if (nextCheckAt === undefined) {
                  await reconcileProfile({ includeDeliveryRecovery: true });
                } else {
                  commitRecoverySchedule(nextCheckAt);
                }
              }
              refreshProfile = true;
              break;
            }
          } catch (err) {
            if (!canDispatch()) return;
            console.warn('Delivery recovery failed', err);
            commitRecoverySchedule(Date.now() + 30_000);
          } finally {
            while (viewerExit.current && isCurrentRun()) await viewerExit.current.ready;
            if (refreshProfile && isCurrentRun()) {
              void refreshProfileState().catch(() => undefined);
            }
            if (refreshInventory && isCurrentRun()) {
              await refetchInventory().catch(() => undefined);
            }
          }
        },
      });
    },
    [
      beginDeliveryRecoveryScheduleUpdate,
      authenticatedWallet,
      hasAuthenticatedAccount,
      hasAuthenticatedWalletSession,
      isViewerMode,
      reconcileProfile,
      refreshProfileState,
      refetchInventory,
      recoverOrders,
    ],
  );

  const scheduledDeliveryRecoveryAt = currentOwnerDeliveryRecoveryNextCheckAt;

  useEffect(() => {
    if (!authenticatedWallet || !hasAuthenticatedAccount || isViewerMode) {
      return;
    }
    if (scheduledDeliveryRecoveryAt == null) {
      lastTriggeredDeliveryRecoveryAtRef.current = null;
      return;
    }

    let cancelled = false;
    let timeoutId: number | null = null;
    const runWhenDue = () => {
      if (cancelled) return;
      timeoutId = null;
      const step = cappedDeadlineStep(scheduledDeliveryRecoveryAt, Date.now());
      if (step.kind === 'wait') {
        timeoutId = window.setTimeout(runWhenDue, step.delayMs);
        return;
      }
      if (lastTriggeredDeliveryRecoveryAtRef.current === scheduledDeliveryRecoveryAt) return;
      lastTriggeredDeliveryRecoveryAtRef.current = scheduledDeliveryRecoveryAt;
      const continuation = continuationRef.current;
      void runDeliveryRecovery(continuation?.wallet === authenticatedWallet ? continuation.request : undefined);
    };
    runWhenDue();
    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [authenticatedWallet, hasAuthenticatedAccount, isViewerMode, runDeliveryRecovery, scheduledDeliveryRecoveryAt]);
  return runDeliveryRecovery;
}
