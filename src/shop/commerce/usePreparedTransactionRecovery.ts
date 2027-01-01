import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import {
  PENDING_PREPARED_TRANSACTION_PREPARING_TTL_MS,
  pendingPreparingTransactionExpired,
  samePendingPreparedTransaction,
  type PendingSubmittedTransaction,
} from '../../lib/pendingPreparedTransactions';
import { reconcileSubmittedTransaction, shortAddress } from '../../lib/solana';
import { abortScope } from '../../lib/abortScope';
import { watchShipment } from './watchShipment';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import type { usePreparedTransactionState } from './usePreparedTransactionState';
import type { useClaimPresentation } from './useClaimPresentation';
import type { CommerceSession } from './useCommerceSession';
import type { CommerceInventoryRefresh, DeliveryRecovery, DropConnection } from './contracts';
import {
  pendingSubmittedTransactionKey,
  DELIVERY_SHIPMENT_REFRESH_INITIAL_DELAY_MS,
  type PendingPreparedResolution,
} from './transactionSupport';

type DeliveryFollowUp = 'early' | 'recover' | 'refresh';

type Recovery = {
  attached: boolean;
  pendingSignature?: boolean;
  check?: Promise<PendingPreparedResolution>;
  retry?: number;
  earlyRecovery?: number;
  watcher?: ReturnType<typeof watchShipment> | null;
  deferred?: { wallet: string; dropId: string; deliveryId: number; action: DeliveryFollowUp };
};

function shipmentKey(wallet: string, dropId: string, deliveryId: number) {
  return `${wallet}:delivery:${dropId}:${deliveryId}`;
}

type PreparedRecoveryOptions = {
  prepared: ReturnType<typeof usePreparedTransactionState>;
  connectedWallet: string | undefined;
  requireKnownDropConfig: (dropId: string | undefined, context: string) => FrontendDeploymentConfig;
  connectedWalletRef: RefObject<string | null>;
  ownerRef: RefObject<string | undefined>;
  captureClaimPresentation: CommerceSession['captureClaimPresentation'];
  isViewerMode: boolean;
  suspended: boolean;
  isSignedInWallet: boolean;
  sessionSignal: AbortSignal;
  getDropConnection: DropConnection;
  hasAuthenticatedWalletSession: (wallet: string) => boolean;
  hideAssetsForWallet: (wallet: string, ids: readonly string[]) => void;
  runDeliveryRecovery: DeliveryRecovery;
  refetchInventory: CommerceInventoryRefresh;
  refreshProfileState: () => Promise<boolean>;
  showToast: (message: string) => void;
  presentConfirmedNumericClaim: ReturnType<typeof useClaimPresentation>;
};

export function usePreparedTransactionRecovery({
  prepared,
  connectedWallet,
  requireKnownDropConfig,
  connectedWalletRef,
  ownerRef,
  captureClaimPresentation,
  isViewerMode,
  suspended,
  isSignedInWallet,
  sessionSignal,
  getDropConnection,
  hasAuthenticatedWalletSession,
  hideAssetsForWallet,
  runDeliveryRecovery,
  refetchInventory,
  refreshProfileState,
  showToast,
  presentConfirmedNumericClaim,
}: PreparedRecoveryOptions) {
  const {
    pendingPreparedTransaction,
    pendingPreparedSubmissionKeysRef,
    readPendingPreparedTransaction,
    forgetPendingPreparedTransaction,
  } = prepared;
  const recoveries = useRef(new Map<string, Recovery>()).current;
  const session = useRef<AbortSignal | null>(null);
  const pendingDeliveryKey = isSignedInWallet && pendingPreparedTransaction?.wallet === connectedWallet &&
    pendingPreparedTransaction?.phase === 'submitted' && pendingPreparedTransaction.kind === 'delivery'
    ? pendingSubmittedTransactionKey(pendingPreparedTransaction) : null;

  useLayoutEffect(() => {
    if (!pendingDeliveryKey) return;
    const recovery: Recovery = recoveries.get(pendingDeliveryKey) ?? { attached: false };
    recoveries.set(pendingDeliveryKey, recovery);
    recovery.pendingSignature = true;
    return () => {
      recovery.pendingSignature = false;
      releaseIfIdle(pendingDeliveryKey, recovery);
    };
  }, [pendingDeliveryKey]);

  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const scope = abortScope([sessionSignal, lifetime.signal]);
    session.current = scope.signal;
    return () => {
      session.current = null;
      lifetime.abort();
      scope.dispose();
      for (const [key, recovery] of recoveries) {
        detach(recovery);
        window.clearTimeout(recovery.earlyRecovery);
        recovery.earlyRecovery = undefined;
        recovery.deferred = undefined;
        recovery.watcher?.stop();
        recovery.watcher = undefined;
        releaseIfIdle(key, recovery);
      }
    };
  }, [connectedWallet, isSignedInWallet, sessionSignal]);

  useLayoutEffect(() => {
    if (!isViewerMode) return;
    for (const [key, recovery] of recoveries) {
      detach(recovery);
      recovery.watcher?.pause();
      releaseIfIdle(key, recovery);
    }
  }, [isViewerMode]);

  function detach(recovery: Recovery) {
    window.clearTimeout(recovery.retry);
    recovery.retry = undefined;
    recovery.attached = false;
  }

  function hasCurrentWalletSession(wallet: string) {
    return session.current !== null && !session.current.aborted &&
      connectedWalletRef.current === wallet && hasAuthenticatedWalletSession(wallet);
  }

  function captureWalletSession(wallet: string) {
    const signal = session.current;
    if (!signal || !hasCurrentWalletSession(wallet)) return null;
    return { signal, isCurrent: () => signal === session.current && hasCurrentWalletSession(wallet) };
  }

  function isViewingWallet(wallet: string) {
    return ownerRef.current === wallet && hasCurrentWalletSession(wallet);
  }

  function releaseIfIdle(key: string, recovery: Recovery) {
    if (recovery.pendingSignature || recovery.check || recovery.retry !== undefined || recovery.watcher || recovery.deferred) return;
    if (recoveries.get(key) === recovery) recoveries.delete(key);
  }

  function startShipmentRefresh(wallet: string, dropId: string, deliveryId: number, key = shipmentKey(wallet, dropId, deliveryId)) {
    if (!hasCurrentWalletSession(wallet)) return false;
    const recovery: Recovery = recoveries.get(key) ?? { attached: true };
    if (recovery.watcher !== undefined) return false;
    recoveries.set(key, recovery);
    recovery.watcher = watchShipment({
      wallet, dropId, deliveryId, isCurrent: () => isViewingWallet(wallet), refreshProfileState,
      onStop: () => {
        recovery.watcher = null;
        releaseIfIdle(key, recovery);
      },
    });
    return true;
  }

  function followUpDelivery(
    wallet: string, dropId: string, deliveryId: number, action: DeliveryFollowUp,
    key = shipmentKey(wallet, dropId, deliveryId),
  ) {
    const owner = captureWalletSession(wallet);
    if (!owner) return;
    if (ownerRef.current !== wallet) {
      const recovery: Recovery = recoveries.get(key) ?? { attached: false };
      recovery.deferred = { wallet, dropId, deliveryId, action };
      recoveries.set(key, recovery);
      return;
    }
    if (action === 'refresh') {
      const profile = refreshProfileState().catch(err => {
        console.warn('[mons] failed to refresh shipments after issuing shipment receipts', err);
        return false;
      });
      recoveries.get(key)?.watcher?.resume(profile);
      return Promise.all([
        refetchInventory().catch(err => console.warn('[mons] failed to refresh inventory after issuing shipment receipts', err)),
        profile,
      ]);
    }
    const stillNeeded = () => owner.isCurrent() && (action !== 'early' || recoveries.get(key)?.pendingSignature === true);
    if (!stillNeeded()) return;
    void runDeliveryRecovery({ dropId, deliveryId, force: true }, stillNeeded).catch(err => {
      console.warn('[mons] failed to recover shipment', err);
    });
  }

  useEffect(() => {
    if (isViewerMode || !connectedWallet || !isSignedInWallet) return;
    for (const [key, recovery] of recoveries) {
      const delivery = recovery.deferred;
      if (delivery) {
        recovery.deferred = undefined;
        const { wallet, dropId, deliveryId, action } = delivery;
        if (isViewingWallet(wallet)) void followUpDelivery(wallet, dropId, deliveryId, action, key);
      }
      recovery.watcher?.resume();
      releaseIfIdle(key, recovery);
    }
  }, [connectedWallet, isSignedInWallet, isViewerMode]);

  function reconcilePendingPreparedTransaction(
    record: PendingSubmittedTransaction,
    options: {
      announce?: boolean;
      claimUiIsCurrent?: () => boolean;
      previousReceiptIds?: ReadonlySet<string>;
    } = {},
  ): Promise<PendingPreparedResolution> {
    const key = pendingSubmittedTransactionKey(record);
    const recovery: Recovery = recoveries.get(key) ?? { attached: false };
    recoveries.set(key, recovery);
    const isCurrent = () => recovery.attached && isViewingWallet(record.wallet);
    if (!recovery.attached && hasCurrentWalletSession(record.wallet)) {
      recovery.attached = ownerRef.current === record.wallet;
      if (record.kind === 'delivery' && startShipmentRefresh(record.wallet, record.dropId, record.deliveryId, key)) {
        recovery.earlyRecovery = window.setTimeout(() => {
          followUpDelivery(record.wallet, record.dropId, record.deliveryId, 'early', key);
        }, DELIVERY_SHIPMENT_REFRESH_INITIAL_DELAY_MS);
      }
    }
    if (recovery.check) return recovery.check;
    window.clearTimeout(recovery.retry);
    recovery.retry = undefined;
    const announce = (message: string) => {
      if (options.announce !== false && isCurrent()) showToast(message);
    };

    const run = (async (): Promise<PendingPreparedResolution> => {
      let resolution: PendingPreparedResolution = 'unknown';
      try {
        const connection = getDropConnection(requireKnownDropConfig(record.dropId, 'pending transaction').dropId);
        resolution = await reconcileSubmittedTransaction(connection, record, { timeoutMs: 75_000 });
      } catch (err) {
        console.warn(`[mons] failed to reconcile pending ${record.kind} transaction`, err);
      } finally {
        window.clearTimeout(recovery.earlyRecovery);
        recovery.earlyRecovery = undefined;
      }

      if (resolution !== 'unknown') {
        recovery.pendingSignature = false;
        recovery.deferred = undefined;
      }
      const label = record.kind === 'delivery' ? 'Shipment' : 'Claim';
      if (resolution === 'failed' || resolution === 'expired') {
        recovery.watcher?.stop();
        forgetPendingPreparedTransaction(record);
        announce(`${label} transaction ${resolution} · you can retry`);
        return resolution;
      }

      if (resolution === 'confirmed') {
        if (record.kind === 'delivery') hideAssetsForWallet(record.wallet, record.itemIds);
        forgetPendingPreparedTransaction(record);
        if (record.kind === 'delivery') {
          followUpDelivery(record.wallet, record.dropId, record.deliveryId, 'recover', key);
          if (!isCurrent()) return resolution;
          await refetchInventory().catch(err => {
            console.warn('[mons] failed to refresh inventory after pending shipment', err);
          });
          announce(`Shipment confirmed · id ${record.deliveryId} · ${shortAddress(record.signature)}`);
        } else if (isCurrent()) {
          presentConfirmedNumericClaim(record, options.previousReceiptIds, options.claimUiIsCurrent);
          announce(`Claim confirmed · ${shortAddress(record.signature)}`);
        }
        return resolution;
      }

      if (!isCurrent()) return resolution;
      if (record.kind === 'delivery') followUpDelivery(record.wallet, record.dropId, record.deliveryId, 'early', key);
      recovery.retry = window.setTimeout(() => {
        recovery.retry = undefined;
        if (isCurrent()) {
          const current = readPendingPreparedTransaction(record.wallet, false);
          const stillPending = current?.phase === 'submitted' && samePendingPreparedTransaction(current, record);
          if (stillPending || recovery.watcher) {
            void reconcilePendingPreparedTransaction(record, { ...options, announce: false });
          }
        }
        releaseIfIdle(key, recovery);
      }, 30_000);
      announce(`${label} confirmation is still pending · do not submit again`);
      return resolution;
    })();

    recovery.check = run;
    const clearRun = () => {
      recovery.check = undefined;
      releaseIfIdle(key, recovery);
    };
    void run.then(clearRun, clearRun);
    return run;
  }

  useEffect(() => {
    const entry = pendingPreparedTransaction;
    if (!connectedWallet || !entry || entry.wallet !== connectedWallet || isViewerMode || suspended) return;
    if (pendingPreparedSubmissionKeysRef.current.has(entry.wallet)) return;
    if (entry.phase === 'preparing') {
      if (pendingPreparingTransactionExpired(entry)) {
        forgetPendingPreparedTransaction(entry);
        return;
      }
      const retry = window.setTimeout(() => {
        const current = readPendingPreparedTransaction(entry.wallet);
        if (current && samePendingPreparedTransaction(current, entry) && pendingPreparingTransactionExpired(current)) {
          forgetPendingPreparedTransaction(current);
        }
      }, Math.max(1, entry.createdAt + PENDING_PREPARED_TRANSACTION_PREPARING_TTL_MS - Date.now()));
      return () => window.clearTimeout(retry);
    }
    if (!isSignedInWallet) return;
    const claimUiIsCurrent = captureClaimPresentation();
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || !isViewingWallet(entry.wallet) || pendingPreparedSubmissionKeysRef.current.has(entry.wallet)) return;
      void reconcilePendingPreparedTransaction(entry, { claimUiIsCurrent });
    });
    return () => { cancelled = true; };
  }, [connectedWallet, isSignedInWallet, isViewerMode, pendingPreparedTransaction, sessionSignal, suspended]);

  return { reconcilePendingPreparedTransaction, startShipmentRefresh, followUpDelivery, isViewingWallet, captureWalletSession };
}
