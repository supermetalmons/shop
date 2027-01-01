import { PublicKey, type Connection } from '@solana/web3.js';
import { claimStripeReceipt, requestClaimTx } from '../../api/commerce';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { sendPreparedTransaction, shortAddress } from '../../lib/solana';
import { pendingSubmittedClaim } from '../../lib/pendingPreparedTransactions';
import { hasAlphabeticClaimCodeCharacters, isStripeReceiptClaimCode } from '../../../shared/stripeReceiptClaims.ts';
import type { InventoryItem } from '../../types';
import { createPreparedTransactionCoordinator, runPreparedSubmission } from '../preparedSubmission';
import type { CommerceWalletContext, CommerceInventoryRefresh, PreparedTransactionSender, DropConnection } from './contracts';
import { SEPARATE_SIGNING_REQUIRED } from './preparedWallet';
import type { usePreparedTransactionState } from './usePreparedTransactionState';
import type { CommerceSession } from './useCommerceSession';
import type { useReceiptOperationState } from './useReceiptOperationState';
import type { usePreparedTransactionRecovery } from './usePreparedTransactionRecovery';
import type { useClaimPresentation } from './useClaimPresentation';
import { PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS, createPendingPreparedOperationId } from './transactionSupport';

type ClaimActionOptions = CommerceWalletContext & {
  prepared: ReturnType<typeof usePreparedTransactionState>;
  modals: Pick<CommerceSession['modals'], 'closeClaimModal'>;
  captureClaimPresentation: CommerceSession['captureClaimPresentation'];
  signer: CommerceSession['signer'];
  receiptState: Pick<ReturnType<typeof useReceiptOperationState>, 'receiptOperationGenerationRef' | 'clearAuthoritativelyReturnedReceiptOperations'>;
  recovery: ReturnType<typeof usePreparedTransactionRecovery>;
  presentConfirmedNumericClaim: ReturnType<typeof useClaimPresentation>;
  inventory: InventoryItem[];
  refetchInventory: CommerceInventoryRefresh;
  unhideAssetsForWallet: (wallet: string, ids: readonly string[]) => void;
  showToast: (message: string) => void;
  requireKnownDropConfig: (dropId: string | undefined, context: string) => FrontendDeploymentConfig;
  getDropConnection: DropConnection;
  signAndSendPreparedViaConnection: PreparedTransactionSender;
};

export function useClaimActions({
  prepared,
  modals,
  captureClaimPresentation,
  signer,
  receiptState,
  recovery,
  presentConfirmedNumericClaim,
  connectedWallet,
  publicKey,
  connectedWalletRef,
  owner,
  ownerRef,
  ensureSignedIn,
  blockViewerModeAction,
  inventory,
  refetchInventory,
  unhideAssetsForWallet,
  showToast,
  requireKnownDropConfig,
  getDropConnection,
  signAndSendPreparedViaConnection,
}: ClaimActionOptions) {
  const {
    pendingPreparedSubmissionKeysRef,
    readPendingPreparedTransaction,
    rememberPendingPreparedTransaction,
    submitPendingPreparedTransaction,
    forgetPendingPreparedTransaction,
  } = prepared;
  const { closeClaimModal } = modals;
  const { receiptOperationGenerationRef, clearAuthoritativelyReturnedReceiptOperations } = receiptState;
  const { reconcilePendingPreparedTransaction } = recovery;
  const handleClaim = async ({ code, recipient }: { code: string; recipient?: string }) => {
    if (blockViewerModeAction()) return { deferred: true };
    const claimUiIsCurrent = captureClaimPresentation();
    const receiptOperationCreatedGenerationAtClaimStart = receiptOperationGenerationRef.current;
    if (isStripeReceiptClaimCode(code)) {
      let recipientWallet: string;
      try {
        recipientWallet = new PublicKey(String(recipient || '').trim()).toBase58();
      } catch {
        throw new Error('Invalid receiver address');
      }

      const result = await claimStripeReceipt({ code, recipient: recipientWallet });
      const returnedReceiptAssetIds = result.receiptAssetIds || [];
      unhideAssetsForWallet(recipientWallet, returnedReceiptAssetIds);
      clearAuthoritativelyReturnedReceiptOperations(
        recipientWallet,
        returnedReceiptAssetIds,
        receiptOperationCreatedGenerationAtClaimStart,
      );
      const count = Math.max(0, Math.floor(Number(result.receiptsTransferred || 0)));
      const displayCount = count || 1;
      const receiptBaseLabel = result.receiptKind === 'figure' ? 'card receipt' : 'receipt';
      const receiptLabel = displayCount === 1 ? receiptBaseLabel : `${receiptBaseLabel}s`;
      if (claimUiIsCurrent()) {
        closeClaimModal();
        showToast(`Claim submitted · ${displayCount} ${receiptLabel} sent to ${shortAddress(recipientWallet)}`);
      }
      if (owner && (owner === recipientWallet || returnedReceiptAssetIds.length)) {
        void refetchInventory().catch((err) => {
          console.warn('[mons] failed to refresh inventory after receipt claim', err);
        });
      }
      return { deferred: true };
    }
    if (hasAlphabeticClaimCodeCharacters(code)) {
      throw new Error('Invalid receipt claim code');
    }
    const signedIn = await ensureSignedIn();
    if (!signedIn || !connectedWallet || !publicKey) return { deferred: true };
    if (!claimUiIsCurrent()) return { deferred: true };
    const previousReceiptIds = new Set(inventory.filter((item) => item.kind === 'certificate').map((item) => item.id));
    const claimWallet = publicKey.toBase58();
    const numericClaimUiIsCurrent = () => (
      claimUiIsCurrent() &&
      connectedWalletRef.current === claimWallet &&
      ownerRef.current === claimWallet
    );
    const claimTransaction = createPreparedTransactionCoordinator('claim', {
      wallet: claimWallet,
      isCurrent: () => numericClaimUiIsCurrent() && signer.matchesWallet(claimWallet),
      readPending: readPendingPreparedTransaction,
      persistReservation: rememberPendingPreparedTransaction,
      persistSubmission: submitPendingPreparedTransaction,
      forget: forgetPendingPreparedTransaction,
    });
    const {
      assertCurrent: assertClaimReservationCurrent,
      recordSubmitted: recordSubmittedClaim,
    } = claimTransaction;
    const existingPending = claimTransaction.readPending();
    const existingPendingClaim = pendingSubmittedClaim(existingPending, claimWallet);
    if (existingPendingClaim) {
      if (numericClaimUiIsCurrent()) {
        showToast(`Checking pending claim · ${shortAddress(existingPendingClaim.signature)}`);
      }
      const resolution = await reconcilePendingPreparedTransaction(existingPendingClaim, {
        claimUiIsCurrent: numericClaimUiIsCurrent,
        previousReceiptIds,
      });
      if (resolution === 'confirmed') {
        if (numericClaimUiIsCurrent()) {
          return presentConfirmedNumericClaim(
            existingPendingClaim,
            previousReceiptIds,
            numericClaimUiIsCurrent,
          );
        }
        return { deferred: true };
      }
      if (resolution === 'unknown') return { deferred: true };
      if (!numericClaimUiIsCurrent()) return { deferred: true };
    } else if (existingPending) {
      if (numericClaimUiIsCurrent()) showToast('Another wallet transaction is already pending');
      return { deferred: true };
    }
    if (!signer.receiptSigningSupported) throw new Error(SEPARATE_SIGNING_REQUIRED);
    const requestTx = async () => {
      assertClaimReservationCurrent();
      const prepared = await requestClaimTx(claimWallet, code);
      assertClaimReservationCurrent();
      return prepared;
    };
    const submitClaim = (encodedTx: string, connection: Connection) => sendPreparedTransaction(
      encodedTx,
      connection,
      (tx) => signAndSendPreparedViaConnection(tx, connection, {
        assertWalletCurrent: assertClaimReservationCurrent,
        signedSendTimeoutMs: PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS,
        onBroadcastAttempt: recordSubmittedClaim,
      }),
      {
        onSubmitted: recordSubmittedClaim,
      },
    );
    const result = await runPreparedSubmission<'claim', { encodedTx: string; connection: Connection }>({
      wallet: claimWallet,
      coordinator: claimTransaction,
      pendingSubmissionKeys: pendingPreparedSubmissionKeysRef.current,
      forgetSubmission: forgetPendingPreparedTransaction,
      prepare: async (attempt) => {
        const resp = await requestTx();
        if (!numericClaimUiIsCurrent()) return null;
        const claimDrop = requireKnownDropConfig(
          resp.dropId,
          attempt === 0 ? 'claim transaction response' : 'claim transaction retry response',
        );
        const connection = getDropConnection(claimDrop.dropId);
        return {
          context: { encodedTx: resp.encodedTx, connection },
          reservation: {
            kind: 'claim',
            phase: 'preparing',
            wallet: claimWallet,
            dropId: claimDrop.dropId,
            createdAt: Date.now(),
            operationId: createPendingPreparedOperationId(),
            blockhashContextSlot: resp.blockhashContextSlot,
            certificates: [...resp.certificates],
            certificateId: resp.certificateId,
          },
        };
      },
      send: ({ encodedTx, connection }) => submitClaim(encodedTx, connection),
      onPending: (pendingSubmission) => {
        if (numericClaimUiIsCurrent()) {
          showToast(`Claim submitted · confirmation pending · ${shortAddress(pendingSubmission.signature)}`);
        }
        void reconcilePendingPreparedTransaction(pendingSubmission, {
          claimUiIsCurrent: numericClaimUiIsCurrent,
          previousReceiptIds,
        });
      },
      beforeRetry: () => {
        if (!numericClaimUiIsCurrent()) return false;
        showToast('Prepared transaction expired before you approved it. Preparing a fresh one…');
        return true;
      },
    });
    if (result.status !== 'confirmed') return { deferred: true };
    const confirmedClaim = result.submission;
    if (!confirmedClaim) throw new Error('Claim confirmed without a recoverable submission');
    return presentConfirmedNumericClaim(confirmedClaim, previousReceiptIds, numericClaimUiIsCurrent);
  };

  return { handleClaim };
}
