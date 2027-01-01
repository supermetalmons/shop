import type { Connection } from '@solana/web3.js';
import { prepareAdminIrlRedeemTx, finalizeAdminIrlRedeem, prepareReceiptTransferTx } from '../../api/commerce';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { canAdminIrlRedeemCardReceipt, canAdminIrlRedeemSelection, forgetPendingAdminIrlRedeem, rememberPendingAdminIrlRedeem } from '../../lib/adminIrlRedeem';
import { isPotentiallySubmittedTransactionError, isSubmittedTransactionFailureError, reconcileSubmittedTransaction, shortAddress } from '../../lib/solana';
import { unresolvedSubmission } from '../../lib/solanaTransaction';
import { receiptOperationKey } from '../../lib/receiptTransfer';
import type { InventoryItem } from '../../types';
import { ADMIN_VIEWER_READ_ONLY_MESSAGE } from '../account/display';
import type { RevealOverlayState } from '../reveal/types';
import type { CommerceWalletContext, CommerceInventoryRefresh, PreparedTransactionSender, DropConnection } from './contracts';
import type { CommerceSession } from './useCommerceSession';
import { isRetryableBlockhashExpiry, isUserRejectedError, RECEIPT_TRANSFER_WALLET_UNSUPPORTED_MESSAGE } from './transactionSupport';
import { sendReceiptSubmission } from './receiptSubmission';
import { createReceiptOperationTracker } from './receiptOperationTracker';
import { useReceiptReconciliation } from './useReceiptReconciliation';

const DEFAULT_RUNTIME = {
  prepareAdminIrlRedeemTx,
  finalizeAdminIrlRedeem,
  prepareReceiptTransferTx,
  sendReceiptSubmission,
  reconcileSubmittedTransaction,
};

type ReceiptActionOptions = CommerceWalletContext & Pick<CommerceSession, 'signer' | 'modals' | 'receiptState'> & {
  captureStaffSession: (wallet: string) => (() => boolean) | null;
  getDropConfig: (dropId?: string) => FrontendDeploymentConfig | undefined;
  requireKnownDropConfig: (dropId: string | undefined, context: string) => FrontendDeploymentConfig;
  getDropConnection: DropConnection;
  selectedDropId: string;
  adminIrlRedeemSelection: Omit<Parameters<typeof canAdminIrlRedeemSelection>[0], 'wallet' | 'isSignedInWallet'>;
  deliverableItems: InventoryItem[];
  removeSelected: (ids: Iterable<string>) => void;
  getCurrentOverlay: () => RevealOverlayState | null;
  closeRevealOverlay: () => void;
  setVisible: (visible: boolean) => void;
  showToast: (message: string) => void;
  showSubmissionWarning: (message: string) => void;
  markAssetsHidden: (ids: string[]) => void;
  refetchInventory: CommerceInventoryRefresh;
  signAndSendPreparedViaConnection: PreparedTransactionSender;
};

export function useReceiptActions({
  signer,
  modals,
  receiptState,
  connectedWallet,
  publicKey,
  connectedWalletRef,
  owner,
  ownerRef,
  ensureSignedIn,
  blockViewerModeAction,
  captureStaffSession,
  getDropConfig,
  requireKnownDropConfig,
  getDropConnection,
  selectedDropId,
  adminIrlRedeemSelection,
  deliverableItems,
  removeSelected,
  getCurrentOverlay,
  closeRevealOverlay,
  setVisible,
  showToast,
  showSubmissionWarning,
  markAssetsHidden,
  refetchInventory,
  signAndSendPreparedViaConnection,
}: ReceiptActionOptions, runtime: Partial<typeof DEFAULT_RUNTIME> = {}) {
  const {
    prepareAdminIrlRedeemTx,
    finalizeAdminIrlRedeem,
    prepareReceiptTransferTx,
    sendReceiptSubmission,
    reconcileSubmittedTransaction,
  } = { ...DEFAULT_RUNTIME, ...runtime };
  const {
    adminIrlRedeeming,
    captureDeliveryIntent,
    receiptTransferTarget,
    receiptTransferInFlightRef,
    setAdminIrlRedeeming,
    setDeliveryOpen,
    setReceiptTransferTarget,
    setReceiptTransferInFlight,
  } = modals;
  const {
    receiptOperationsRef,
    updateReceiptOperation,
    isReceiptOperationCurrent,
  } = receiptState;
  const { reconcilePendingReceiptSubmission, checkReceiptOperationStatus } = useReceiptReconciliation({
    receiptState, connectedWalletRef, getDropConnection, refetchInventory, showToast,
  }, { reconcileSubmittedTransaction });

  const handleAdminIrlRedeem = async (receiptTarget?: InventoryItem) => {
    if (blockViewerModeAction()) return;
    if (adminIrlRedeeming) return;
    const isReceiptTarget = receiptTarget?.kind === 'certificate';
    if (receiptTransferInFlightRef.current || receiptTransferTarget) {
      showToast('Finish the receipt transfer first');
      return;
    }
    if (!connectedWallet || !publicKey) {
      setVisible(true);
      return;
    }
    if (isReceiptTarget && !signer.receiptSigningSupported) {
      showToast(RECEIPT_TRANSFER_WALLET_UNSUPPORTED_MESSAGE);
      return;
    }
    const wallet = publicKey.toBase58();
    const sameDialog = captureDeliveryIntent();
    const { isWalletCurrent, assertWalletCurrent: assertSigner } = signer.captureSigner(wallet, isReceiptTarget ? 'receipt' : 'admin-pack');
    if (!isWalletCurrent()) return;
    let sameSession = captureStaffSession(wallet);
    if (!sameSession) {
      if (!await ensureSignedIn() || !isWalletCurrent()) return;
      sameSession = captureStaffSession(wallet);
      if (!sameSession) {
        showToast('Sign in again and retry Admin IRL Redeem.');
        return;
      }
    }
    const assertWalletCurrent = () => {
      if (!sameSession()) throw new DOMException('Admin sign-in changed', 'AbortError');
      assertSigner();
    };
    if (
      isReceiptTarget &&
      receiptOperationsRef.current.has(receiptOperationKey(wallet, receiptTarget.id))
    ) {
      showToast('Check the existing receipt transfer status before starting another action');
      return;
    }
    const currentOverlay = getCurrentOverlay();
    const currentOverlayReceiptCount = currentOverlay?.receiptImages?.length || 0;
    const receiptTargetMatchesOverlay = Boolean(
      isReceiptTarget &&
        currentOverlay?.viewerMode === 'receipt-image' &&
        currentOverlay.imageViewerSize === 'receipt' &&
        currentOverlay.adminIrlRedeemReceipt?.id === receiptTarget.id &&
        currentOverlayReceiptCount === 1 &&
        currentOverlay.receiptImages?.[0]?.key === receiptTarget.id,
    );
    const closeReceiptTargetOverlayIfCurrent = () => {
      if (!isReceiptTarget) return;
      const overlay = getCurrentOverlay();
      if (
        overlay?.viewerMode !== 'receipt-image' ||
        overlay.imageViewerSize !== 'receipt' ||
        overlay.adminIrlRedeemReceipt?.id !== receiptTarget.id ||
        overlay.receiptImages?.length !== 1 ||
        overlay.receiptImages[0]?.key !== receiptTarget.id
      ) {
        return;
      }
      closeRevealOverlay();
    };
    const eligible = isReceiptTarget
      ? canAdminIrlRedeemCardReceipt({
          wallet,
          isSignedInWallet: true,
          selectionOwner: owner,
          receiptCount: receiptTargetMatchesOverlay ? currentOverlayReceiptCount : 0,
          item: receiptTarget,
          dropFamily: getDropConfig(receiptTarget.dropId)?.dropFamily,
        })
      : canAdminIrlRedeemSelection({
          wallet,
          isSignedInWallet: true,
          ...adminIrlRedeemSelection,
        });
    if (!eligible) {
      showToast(
        isReceiptTarget
          ? 'Open one card_nft_2 card receipt to run Admin IRL Redeem'
          : 'Select only card_nft_2 packs for Admin IRL Redeem',
      );
      return;
    }

    const adminIrlDropId = isReceiptTarget ? receiptTarget.dropId : selectedDropId;
    const redeemIds = isReceiptTarget ? [receiptTarget.id] : deliverableItems.map((item) => item.id);
    const transfer: {
      attemptId?: string;
      submitted?: { requestId: string; signature: string; connection: Connection };
      confirmed: boolean;
    } = { confirmed: false };
    let receiptTracker: ReturnType<typeof createReceiptOperationTracker> | null = null;
    const ownsRedemption = () => isReceiptTarget
      ? isWalletCurrent() && isReceiptOperationCurrent(receiptTracker?.operation ?? null)
      : connectedWalletRef.current === wallet;
    const ownsInventory = () => ownsRedemption() && (isReceiptTarget || ownerRef.current === wallet);
    const ownsDialog = () => ownsInventory() && (isReceiptTarget || sameDialog());
    const warnBuyer = isReceiptTarget ? showToast : showSubmissionWarning;
    try {
      setAdminIrlRedeeming(true);
      const adminIrlDrop = requireKnownDropConfig(adminIrlDropId, 'Admin IRL redeem selection');
      const adminIrlConnection = getDropConnection(adminIrlDrop.dropId);
      if (isReceiptTarget) {
        receiptTracker = createReceiptOperationTracker(receiptState, {
          wallet,
          assetId: receiptTarget.id,
          dropId: adminIrlDrop.dropId,
        });
      }
      const requestTx = () => {
        assertWalletCurrent();
        return prepareAdminIrlRedeemTx({
          owner: wallet,
          dropId: adminIrlDrop.dropId,
          itemIds: redeemIds,
        }, { onDispatch: assertWalletCurrent });
      };
      const submitTransfer = (encodedTx: string, requestId: string): Promise<string> =>
        sendReceiptSubmission({
          encodedTx,
          connection: adminIrlConnection,
          signAndSendPreparedViaConnection,
          assertWalletCurrent,
          onBroadcastAttempt: isReceiptTarget ? (signature, submittedTx) => {
            receiptTracker?.recordSubmission({ phase: 'in-flight', signature, transaction: submittedTx, adminFinalizeRequestId: requestId });
            rememberPendingAdminIrlRedeem(wallet, {
              dropId: adminIrlDrop.dropId,
              requestId,
              transferSignature: signature,
              itemIds: redeemIds,
            });
            transfer.attemptId = requestId;
          } : undefined,
          onSubmitted: (submittedSig, submittedTx) => {
            rememberPendingAdminIrlRedeem(wallet, {
              dropId: adminIrlDrop.dropId,
              requestId,
              transferSignature: submittedSig,
              itemIds: redeemIds,
            });
            transfer.submitted = { requestId, signature: submittedSig, connection: adminIrlConnection };
            transfer.attemptId = undefined;
            receiptTracker?.recordSubmission({ phase: 'hidden', signature: submittedSig, transaction: submittedTx, adminFinalizeRequestId: requestId });
          },
        });

      let resp = await requestTx();
      let sig: string;
      try {
        sig = await submitTransfer(resp.encodedTx, resp.requestId);
      } catch (err) {
        if (transfer.submitted || !isRetryableBlockhashExpiry(err) || !sameSession()) throw err;
        if (transfer.attemptId) {
          forgetPendingAdminIrlRedeem(wallet, transfer.attemptId);
          transfer.attemptId = undefined;
        }
        receiptTracker?.resetForRetry();
        if (isWalletCurrent() && ownsDialog()) {
          showToast('Prepared transaction expired before you approved it. Preparing a fresh one…');
        }
        resp = await requestTx();
        sig = await submitTransfer(resp.encodedTx, resp.requestId);
      }

      transfer.confirmed = true;
      if (!isReceiptTarget && ownsRedemption()) markAssetsHidden(redeemIds);
      if (ownsDialog()) {
        if (isReceiptTarget) closeReceiptTargetOverlayIfCurrent();
        else removeSelected(redeemIds);
        showToast(`Admin IRL transfer confirmed · finalizing…`);
      }
      const finalized = await finalizeAdminIrlRedeem({
        dropId: adminIrlDrop.dropId,
        requestId: resp.requestId,
        transferSignature: sig,
      });
      forgetPendingAdminIrlRedeem(wallet, resp.requestId);
      transfer.submitted = undefined;

      if (ownsDialog()) {
        const codeCount = Math.max(
          0,
          finalized.claimCodes?.length || finalized.cards?.length || finalized.boxes?.length || redeemIds.length,
        );
        const codeLabel = codeCount === 1 ? 'code' : 'codes';
        const orderSuffix = finalized.deliveryId ? ` · order ${finalized.deliveryId}` : '';
        showToast(`Admin IRL redeem ready${orderSuffix} · ${codeCount} ${codeLabel}`);
        if (!isReceiptTarget) setDeliveryOpen(false);
      }
      if (ownsInventory()) {
        await refetchInventory().catch((refreshErr) => {
          console.warn('[mons] failed to refresh inventory after Admin IRL finalization', refreshErr);
        });
      }
    } catch (err) {
      if (transfer.attemptId) forgetPendingAdminIrlRedeem(wallet, transfer.attemptId);
      const { submitted, confirmed } = transfer;
      const submission = unresolvedSubmission(err);
      const failed = !confirmed && isSubmittedTransactionFailureError(err);
      if (!submitted && !failed && !submission && (isUserRejectedError(err) || !sameSession())) return;
      console.error(err);
      if (failed) {
        if (submitted) forgetPendingAdminIrlRedeem(wallet, submitted.requestId);
        transfer.submitted = undefined;
        if (ownsRedemption()) showToast(err.message);
        return;
      }
      if (!submitted) {
        if (submission && ownsRedemption()) warnBuyer(submission.message);
        else if (isWalletCurrent() && ownsDialog()) {
          showToast(err instanceof Error ? err.message : 'Failed to run Admin IRL Redeem');
        }
        return;
      }

      if (ownsDialog()) {
        if (isReceiptTarget) closeReceiptTargetOverlayIfCurrent();
        else {
          if (!confirmed) removeSelected(redeemIds);
          setDeliveryOpen(false);
        }
      }
      if (ownsRedemption()) {
        warnBuyer('Admin IRL transfer submitted · finalization details saved locally for support');
      }
      if (ownsInventory()) {
        void refetchInventory().catch((refreshErr) => {
          console.warn('[mons] failed to refresh inventory after pending Admin IRL redeem transfer', refreshErr);
        });
      }
      console.warn('[mons] Admin IRL redeem transfer submitted but finalization did not complete', {
        dropId: adminIrlDropId,
        requestId: submitted.requestId,
        transferSignature: submitted.signature,
        error: err,
      });
      if (receiptTracker && !confirmed) {
        reconcilePendingReceiptSubmission({
          connection: submitted.connection,
          operation: receiptTracker.operation,
        });
      }
    } finally {
      if (receiptTracker && !transfer.submitted && !transfer.confirmed) {
        updateReceiptOperation(receiptTracker.operation, () => null);
      }
      setAdminIrlRedeeming(false);
    }
  };
  const handleReceiptTransfer = async (destination: string): Promise<void> => {
    const target = receiptTransferTarget;
    if (!target || target.kind !== 'certificate') {
      throw new Error('Receipt is no longer available to transfer');
    }
    if (adminIrlRedeeming) {
      throw new Error('Wait for Admin IRL Redeem to finish before transferring');
    }
    if (blockViewerModeAction()) {
      throw new Error(ADMIN_VIEWER_READ_ONLY_MESSAGE);
    }
    const wallet = connectedWallet;
    if (!wallet || owner !== wallet) {
      throw new Error('Sign in with the receipt owner wallet to transfer.');
    }
    const { assertWalletCurrent } = signer.captureSigner(wallet, 'receipt');
    assertWalletCurrent();
    if (receiptOperationsRef.current.has(receiptOperationKey(wallet, target.id))) {
      throw new Error('Check the existing receipt transfer status before starting another transfer');
    }
    if (receiptTransferInFlightRef.current) {
      throw new Error('A receipt transfer is already in progress');
    }

    receiptTransferInFlightRef.current = true;
    setReceiptTransferInFlight(true);
    let receiptTracker: ReturnType<typeof createReceiptOperationTracker> | null = null;
    let submittedSignature = '';
    try {
      const transferDrop = requireKnownDropConfig(target.dropId, 'receipt transfer');
      const transferConnection = getDropConnection(transferDrop.dropId);
      receiptTracker = createReceiptOperationTracker(receiptState, {
        wallet,
        assetId: target.id,
        dropId: transferDrop.dropId,
      });
      const requestTx = () => {
        assertWalletCurrent();
        return prepareReceiptTransferTx({
          owner: wallet,
          dropId: transferDrop.dropId,
          receiptAssetId: target.id,
          destination,
        });
      };
      const submitTransfer = (encodedTx: string) =>
        sendReceiptSubmission({
          encodedTx,
          connection: transferConnection,
          signAndSendPreparedViaConnection,
          assertWalletCurrent,
          onBroadcastAttempt: (signature, submittedTx) => {
            receiptTracker?.recordSubmission({ phase: 'in-flight', signature, transaction: submittedTx });
          },
          simulateBeforeSigning: true,
          onSubmitted: (signature, submittedTx) => {
            submittedSignature = signature;
            const applied = receiptTracker?.recordSubmission({ phase: 'hidden', signature, transaction: submittedTx }) ?? false;
            if (applied && connectedWalletRef.current === wallet) {
              showToast(`Receipt transfer submitted · ${shortAddress(signature)}`);
            }
          },
        });
      const finishPendingTransfer = (signature: string) => {
        if (connectedWalletRef.current === wallet && isReceiptOperationCurrent(receiptTracker?.operation ?? null)) {
          setReceiptTransferTarget(null);
          closeRevealOverlay();
          showToast(`Receipt transfer submitted · confirmation pending · ${shortAddress(signature)}`);
          void refetchInventory().catch((refreshErr) => {
            console.warn('[mons] failed to refresh inventory after pending receipt transfer', refreshErr);
          });
        }
        if (receiptTracker?.operation.signature && receiptTracker.operation.recentBlockhash) {
          reconcilePendingReceiptSubmission({
            connection: transferConnection,
            operation: receiptTracker.operation,
          });
        } else {
          console.warn('[mons] cannot reconcile pending receipt transfer without its recent blockhash', {
            signature,
            receiptId: target.id,
          });
        }
      };

      const submitWithBlockhashRetry = async (): Promise<string | null> => {
        for (let attempt = 0; ; attempt += 1) {
          const prepared = await requestTx();
          try {
            return await submitTransfer(prepared.encodedTx);
          } catch (err) {
            if (isPotentiallySubmittedTransactionError(err)) {
              submittedSignature = err.signature;
            }
            if (submittedSignature && !isSubmittedTransactionFailureError(err)) {
              finishPendingTransfer(submittedSignature);
              return null;
            }
            if (attempt > 0 || submittedSignature || !isRetryableBlockhashExpiry(err)) throw err;
            receiptTracker?.resetForRetry();
            if (connectedWalletRef.current === wallet && isReceiptOperationCurrent(receiptTracker?.operation ?? null)) {
              showToast('Prepared transaction expired. Preparing a fresh one…');
            }
          }
        }
      };

      const signature = await submitWithBlockhashRetry();
      if (!signature) return;

      if (connectedWalletRef.current === wallet && isReceiptOperationCurrent(receiptTracker?.operation ?? null)) {
        setReceiptTransferTarget(null);
        closeRevealOverlay();
        showToast(`Receipt transferred to ${shortAddress(destination)} · ${shortAddress(signature)}`);
        void refetchInventory().catch((err) => {
          console.warn('[mons] failed to refresh inventory after receipt transfer', err);
        });
      }
    } catch (err) {
      if (receiptTracker && (!submittedSignature || isSubmittedTransactionFailureError(err))) {
        updateReceiptOperation(receiptTracker.operation, () => null);
      }
      throw err;
    } finally {
      receiptTransferInFlightRef.current = false;
      setReceiptTransferInFlight(false);
      if (connectedWalletRef.current !== wallet) {
        setReceiptTransferTarget(null);
      }
    }
  };


  return { handleAdminIrlRedeem, handleReceiptTransfer, checkReceiptOperationStatus };
}
