import { useEffect } from 'react';
import { requestDeliveryTx, issueReceipts } from '../../api/commerce';
import { saveEncryptedAddress } from '../../api/profile';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { encryptAddressPayload, sendPreparedTransaction, shortAddress } from '../../lib/solana';
import { isRetryableReceiptIssuanceError, retryWithBackoff } from '../../lib/apiErrors';
import { createPreparedTransactionCoordinator, runPreparedSubmission } from '../preparedSubmission';
import type { InventoryItem } from '../../types';
import type { CommerceWalletContext, CommerceInventoryRefresh, PreparedTransactionSender, DropConnection } from './contracts';
import { SEPARATE_SIGNING_REQUIRED } from './preparedWallet';
import type { usePreparedTransactionState } from './usePreparedTransactionState';
import type { CommerceSession } from './useCommerceSession';
import type { usePreparedTransactionRecovery } from './usePreparedTransactionRecovery';
import { PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS, createPendingPreparedOperationId, isUserRejectedError } from './transactionSupport';

type DeliveryActionOptions = Omit<CommerceWalletContext, 'owner'> & {
  requireKnownDropConfig: (dropId: string | undefined, context: string) => FrontendDeploymentConfig;
  prepared: ReturnType<typeof usePreparedTransactionState>;
  modals: Pick<CommerceSession['modals'], 'deliveryOpen' | 'openDelivery' | 'setDeliveryOpen'>;
  beginDeliveryAction: CommerceSession['beginDeliveryAction'];
  signer: CommerceSession['signer'];
  recovery: ReturnType<typeof usePreparedTransactionRecovery>;
  selected: Set<string>;
  replaceSelection: (ids: Iterable<string>) => void;
  removeSelected: (ids: Iterable<string>) => void;
  deliverableItems: InventoryItem[];
  canShipSelected: boolean;
  awaitingSignIn?: boolean;
  setVisible: (visible: boolean) => void;
  showToast: (message: string) => void;
  addressEncryptionPublicKey: string;
  boxLabelForDropId: (dropId?: string, count?: number) => string;
  figureLabelForDropId: (dropId?: string, count?: number) => string;
  getDropConnection: DropConnection;
  signAndSendPreparedViaConnection: PreparedTransactionSender;
  hideAssetsForWallet: (wallet: string, ids: readonly string[]) => void;
  refetchInventory: CommerceInventoryRefresh;
  refreshProfileState: () => Promise<unknown>;
};

export function useDeliveryActions({
  prepared,
  modals,
  beginDeliveryAction,
  signer,
  recovery,
  connectedWallet,
  publicKey,
  requireKnownDropConfig,
  connectedWalletRef,
  ownerRef,
  ensureSignedIn,
  blockViewerModeAction,
  selected,
  replaceSelection,
  removeSelected,
  deliverableItems,
  canShipSelected,
  awaitingSignIn = false,
  setVisible,
  showToast,
  addressEncryptionPublicKey,
  boxLabelForDropId,
  figureLabelForDropId,
  getDropConnection,
  signAndSendPreparedViaConnection,
  hideAssetsForWallet,
  refetchInventory,
  refreshProfileState,
}: DeliveryActionOptions) {
  const {
    pendingDeliveryItemIds,
    pendingPreparedSubmissionKeysRef,
    readPendingPreparedTransaction,
    rememberPendingPreparedTransaction,
    submitPendingPreparedTransaction,
    forgetPendingPreparedTransaction,
  } = prepared;
  const { deliveryOpen, setDeliveryOpen } = modals;
  const { startShipmentRefresh, reconcilePendingPreparedTransaction, followUpDelivery, isViewingWallet, captureWalletSession } = recovery;
  useEffect(() => {
    if (!deliveryOpen || awaitingSignIn || canShipSelected || pendingDeliveryItemIds.size) return;
    setDeliveryOpen(false);
  }, [awaitingSignIn, canShipSelected, deliveryOpen, pendingDeliveryItemIds]);
  const handleOpenShip = async () => {
    if (blockViewerModeAction()) return;
    if (!canShipSelected) return;
    const signedIn = await ensureSignedIn();
    if (!signedIn) return;
    modals.openDelivery();
  };

  const handleShip = async ({
    formatted,
    country,
    email,
    countryCode,
  }: {
    formatted: string;
    country: string;
    email: string;
    countryCode: string;
  }) => {
    if (blockViewerModeAction()) return;
    if (!canShipSelected) {
      setDeliveryOpen(false);
      return;
    }
    if (!connectedWallet || !publicKey) {
      setVisible(true);
      return;
    }
    if (!selected.size) {
      showToast('Select items to ship');
      return;
    }
    const deliveryWallet = publicKey.toBase58();
    const sameAction = beginDeliveryAction();
    const deliverableIds = deliverableItems.map((item) => item.id);
    let deliverySession: ReturnType<typeof captureWalletSession> = null;
    const deliveryUiIsCurrent = () => (
      sameAction() &&
      connectedWalletRef.current === deliveryWallet &&
      ownerRef.current === deliveryWallet &&
      (!deliverySession || deliverySession.isCurrent())
    );
    const deliveryTransaction = createPreparedTransactionCoordinator('delivery', {
      wallet: deliveryWallet,
      isCurrent: () => deliveryUiIsCurrent() && signer.matchesWallet(deliveryWallet),
      readPending: readPendingPreparedTransaction,
      persistReservation: rememberPendingPreparedTransaction,
      persistSubmission: submitPendingPreparedTransaction,
      forget: forgetPendingPreparedTransaction,
    });
    const {
      assertCurrent: assertDeliveryWalletCurrent,
      recordSubmitted: recordSubmittedDelivery,
    } = deliveryTransaction;
    if (!deliverableIds.length) {
      showToast(`Select ${boxLabelForDropId(undefined, 2)} or ${figureLabelForDropId(undefined, 2)} to ship`);
      return;
    }
    const deliveryDropId = deliverableItems[0]?.dropId || '';
    if (!deliveryDropId) {
      showToast('Unable to determine drop for selected items');
      return;
    }
    if (deliverableItems.some((item) => item.dropId !== deliveryDropId)) {
      return;
    }
    const existingPending = deliveryTransaction.readPending(false);
    if (existingPending) {
      if (deliveryUiIsCurrent()) showToast('Another wallet transaction is already pending');
      return;
    }
    if (!signer.receiptSigningSupported) {
      showToast(SEPARATE_SIGNING_REQUIRED);
      return;
    }
    if (deliverableIds.length !== selected.size) {
      replaceSelection(deliverableIds);
    }

    const encryptionKey = (addressEncryptionPublicKey || '').trim();
    if (!encryptionKey) {
      showToast('Missing address encryption public key (src/App.tsx)');
      return;
    }

    try {
      const deliveryDrop = requireKnownDropConfig(deliveryDropId, 'delivery selection');
      const deliveryConnection = getDropConnection(deliveryDrop.dropId);
      const signedIn = await ensureSignedIn();
      if (!signedIn) return;
      deliverySession = captureWalletSession(deliveryWallet);
      if (!deliverySession) return;
      const { signal, isCurrent: sessionIsCurrent } = deliverySession;
      assertDeliveryWalletCurrent();
      const preparation = { signal, onDispatch: assertDeliveryWalletCurrent };
      const { cipherText, hint } = encryptAddressPayload(formatted, encryptionKey);
      const saved = await saveEncryptedAddress(cipherText, country, hint, email, countryCode, preparation);
      assertDeliveryWalletCurrent();

      const requestTx = async () => {
        assertDeliveryWalletCurrent();
        const prepared = await requestDeliveryTx(
          deliveryWallet,
          { itemIds: deliverableIds, addressId: saved.id },
          deliveryDrop.dropId,
          preparation,
        );
        assertDeliveryWalletCurrent();
        return prepared;
      };
      const submitDelivery = (encodedTx: string) => sendPreparedTransaction(
        encodedTx,
        deliveryConnection,
        (tx) => signAndSendPreparedViaConnection(tx, deliveryConnection, {
          assertWalletCurrent: assertDeliveryWalletCurrent,
          signedSendTimeoutMs: PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS,
          onBroadcastAttempt: recordSubmittedDelivery,
        }),
        {
          onSubmitted: recordSubmittedDelivery,
        },
      );
      const result = await runPreparedSubmission<'delivery', Awaited<ReturnType<typeof requestTx>>>({
        wallet: deliveryWallet,
        coordinator: deliveryTransaction,
        pendingSubmissionKeys: pendingPreparedSubmissionKeysRef.current,
        forgetSubmission: forgetPendingPreparedTransaction,
        prepare: async () => {
          const resp = await requestTx();
          return {
            context: resp,
            reservation: {
              kind: 'delivery',
              phase: 'preparing',
              wallet: deliveryWallet,
              dropId: deliveryDrop.dropId,
              createdAt: Date.now(),
              operationId: createPendingPreparedOperationId(),
              blockhashContextSlot: resp.blockhashContextSlot,
              deliveryId: resp.deliveryId,
              itemIds: [...deliverableIds],
            },
          };
        },
        send: (resp) => submitDelivery(resp.encodedTx),
        onConfirmed: () => {
          hideAssetsForWallet(deliveryWallet, deliverableIds);
        },
        onPending: (pendingSubmission) => {
          if (deliveryUiIsCurrent()) {
            showToast(
              `Shipment submitted · id ${pendingSubmission.deliveryId} · confirmation pending · ${shortAddress(pendingSubmission.signature)}`,
            );
          }
          void reconcilePendingPreparedTransaction(pendingSubmission).catch(() => undefined);
        },
        beforeRetry: () => {
          if (!deliveryUiIsCurrent()) return false;
          showToast('Prepared transaction expired before you approved it. Preparing a fresh one…');
          return true;
        },
      });
      if (result.status !== 'confirmed' || !sessionIsCurrent()) return;
      const { context: resp, signature: sig } = result;
      const idSuffix = resp.deliveryId ? ` · id ${resp.deliveryId}` : '';
      if (deliveryUiIsCurrent()) showToast(`Shipment submitted${idSuffix} · ${sig}`);

      if (deliveryUiIsCurrent()) {
        setDeliveryOpen(false);
        removeSelected(deliverableIds);
      }
      if (isViewingWallet(deliveryWallet)) {
        void refetchInventory().catch((err) => {
          console.warn('[mons] failed to refresh inventory after shipment', err);
        });
      }
      const deliveryId = resp.deliveryId;
      if (deliveryId) {
        startShipmentRefresh(deliveryWallet, deliveryDrop.dropId, deliveryId);
        try {
          if (deliveryUiIsCurrent()) showToast(`Shipment submitted${idSuffix} · ${sig} · issuing receipts…`);
          const issued = await retryWithBackoff(
            () => sessionIsCurrent()
              ? issueReceipts(deliveryWallet, deliveryId, sig, deliveryDrop.dropId, signal)
              : Promise.resolve(null),
            {
              maxAttempts: 3,
              baseDelayMs: 500,
              maxDelayMs: 2_000,
              shouldRetry: isRetryableReceiptIssuanceError,
            },
          );
          if (!issued || !sessionIsCurrent()) return;
          const minted = Number(issued.receiptsMinted || 0);
          if (deliveryUiIsCurrent()) {
            showToast(`Shipment submitted${idSuffix} · ${sig} · receipts issued (${minted})`);
          }
          await followUpDelivery(deliveryWallet, deliveryDrop.dropId, deliveryId, 'refresh');
        } catch (err) {
          if (!sessionIsCurrent()) return;
          console.warn('Direct issueReceipts failed, starting background recovery', err);
          if (isViewingWallet(deliveryWallet)) {
            void refreshProfileState().catch((refreshErr) => {
              console.warn('[mons] failed to refresh shipment before recovery', refreshErr);
            });
          }
          followUpDelivery(deliveryWallet, deliveryDrop.dropId, deliveryId, 'recover');
          if (deliveryUiIsCurrent()) {
            showToast(`Shipment submitted${idSuffix} · ${sig} · receipts recovering in background`);
          }
        }
      }
    } catch (err) {
      if (deliverySession && !deliverySession.isCurrent()) return;
      console.error(err);
      if (deliveryUiIsCurrent() && !isUserRejectedError(err)) {
        showToast(err instanceof Error ? err.message : 'Failed to ship');
      }
    }
  };

  return { handleOpenShip, handleShip };
}
