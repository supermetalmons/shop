import { useCallback } from 'react';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import type { Connection, VersionedTransaction } from '@solana/web3.js';
import {
  confirmSubmittedTransactionByPolling,
  isSubmittedTransactionFailureError,
  sendSignedTransactionViaConnection,
} from '../../lib/solana';
import { payerSignature, TransactionFailure, transactionFailure, validSignature } from '../../lib/solanaTransaction';
import { isRetryableBlockhashExpiry, recoverConnectionSendError, type SendViaConnectionOptions } from './transactionSupport';

export function useWalletTransactions(wallet: WalletContextState, showToast: (message: string) => void) {
  const { sendTransaction } = wallet;
  const signAndSendViaConnection = useCallback(
    async (
      tx: VersionedTransaction,
      targetConnection: Connection,
      options?: SendViaConnectionOptions,
    ): Promise<string | null> => {
      if (wallet.signTransaction) {
        options?.assertWalletCurrent?.();
        let signed: VersionedTransaction;
        try {
          signed = await wallet.signTransaction(tx);
        } catch (error) {
          throw transactionFailure({ stage: 'signing' }, error);
        }
        options?.assertWalletCurrent?.();
        const sendOptions = { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 } as const;
        if (options?.signedSendTimeoutMs || options?.onBroadcastAttempt) {
          return sendSignedTransactionViaConnection(signed, targetConnection, {
            timeoutMs: options.signedSendTimeoutMs,
            sendOptions,
            onBroadcastAttempt: (signature) => {
              options.onBroadcastAttempt?.(signature, signed);
            },
          });
        }
        const raw = signed.serialize();
        const signature = payerSignature(signed);
        try {
          const reported = await targetConnection.sendRawTransaction(raw, sendOptions);
          return signature ?? reported;
        } catch (err) {
          return recoverConnectionSendError(signed, targetConnection, err, options);
        }
      }
      if (options?.onBroadcastAttempt) {
        throw new Error('This wallet cannot safely track the transaction before broadcast. Use a wallet with transaction signing support.');
      }
      options?.assertWalletCurrent?.();
      let reported: string;
      try {
        reported = await sendTransaction(tx, targetConnection, { skipPreflight: false });
      } catch (err) {
        return recoverConnectionSendError(tx, targetConnection, err, options);
      }
      const signature = payerSignature(tx) ?? reported;
      if (!validSignature(signature)) {
        throw new TransactionFailure('unresolved', 'Wallet did not return a valid signature. Check your wallet activity.', undefined);
      }
      return signature;
    },
    [sendTransaction, wallet],
  );

  async function sendAndConfirmViaConnection(
    tx: VersionedTransaction,
    targetConnection: Connection,
    options?: SendViaConnectionOptions,
  ): Promise<string | null> {
    const signature = await signAndSendViaConnection(tx, targetConnection, options);
    if (signature !== null) {
      await confirmSubmittedTransactionByPolling(targetConnection, signature);
    }
    return signature;
  }

  async function sendAndConfirmMintViaConnection(
    tx: VersionedTransaction,
    targetConnection: Connection,
    options?: SendViaConnectionOptions,
  ): Promise<boolean> {
    const signature = await signAndSendViaConnection(tx, targetConnection, options);
    if (signature === null) return false;
    try {
      await confirmSubmittedTransactionByPolling(targetConnection, signature);
      return false;
    } catch (error) {
      if (isSubmittedTransactionFailureError(error)) return true;
      throw error;
    }
  }

  const signAndSendPreparedViaConnection = useCallback(
    async (
      tx: VersionedTransaction,
      targetConnection: Connection,
      options?: Pick<
        SendViaConnectionOptions,
        'assertWalletCurrent' | 'signedSendTimeoutMs' | 'onBroadcastAttempt'
      >,
    ): Promise<string> => {
      const signature = await signAndSendViaConnection(tx, targetConnection, {
        surfaceSignedSubmissionImmediately: true,
        ...options,
      });
      if (!signature) {
        throw new Error('Wallet submitted the transaction but did not provide a recoverable signature');
      }
      return signature;
    },
    [signAndSendViaConnection],
  );

  async function retryAfterBlockhashExpiry<T>(sendOnce: () => Promise<T>, expiredMessage: string, canRetry: () => boolean): Promise<T> {
    try {
      return await sendOnce();
    } catch (err) {
      if (!canRetry() || !isRetryableBlockhashExpiry(err)) throw err;
      showToast(expiredMessage);
      return sendOnce();
    }
  }

  return {
    signAndSendViaConnection,
    sendAndConfirmViaConnection,
    sendAndConfirmMintViaConnection,
    signAndSendPreparedViaConnection,
    retryAfterBlockhashExpiry,
  };
}
