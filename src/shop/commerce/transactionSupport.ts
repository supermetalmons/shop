import type { Connection, VersionedTransaction } from '@solana/web3.js';
import type { PendingSubmittedTransaction } from '../../lib/pendingPreparedTransactions';
import type { ReceiptOperation } from '../../lib/receiptTransfer';
import {
  classifySignedTransactionSendError,
  isBlockhashExpiredError,
  isSubmittedTransactionFailureError,
  PotentiallySubmittedTransactionError,
  reconcileSubmittedTransaction,
  recoverAlreadyProcessedSignature,
  SubmittedTransactionFailureError,
} from '../../lib/solana';
import { TransactionFailure, transactionMessage, unresolvedSubmission, walletRejected } from '../../lib/solanaTransaction';

export const PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS = 10_000;

export const RECEIPT_STATUS_CHECK_TIMEOUT_MS = 12_000;

export const RECEIPT_HIDDEN_OPERATION_PHASES = new Set<ReceiptOperation['phase']>(['hidden']);

export const DELIVERY_SHIPMENT_REFRESH_INITIAL_DELAY_MS = 2_000;

export const DELIVERY_SHIPMENT_REFRESH_MAX_DELAY_MS = 30_000;

export const DELIVERY_SHIPMENT_REFRESH_TIMEOUT_MS = 5 * 60_000;

export type PendingPreparedResolution = Awaited<ReturnType<typeof reconcileSubmittedTransaction>>;

export function pendingSubmittedTransactionKey(record: PendingSubmittedTransaction): string {
  return `${record.wallet}:${record.operationId}:${record.signature}`;
}

export function createPendingPreparedOperationId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const RECEIPT_TRANSFER_WALLET_UNSUPPORTED_MESSAGE =
  'This wallet cannot safely sign receipt transfers. Use a wallet with Solana v0 transaction support.';

export const RECEIPT_TRANSFER_WALLET_CHANGED_MESSAGE =
  'The connected wallet changed. Start the receipt transfer again.';

export const isRetryableBlockhashExpiry = isBlockhashExpiredError;

export function isUserRejectedError(error: unknown): boolean {
  if (error instanceof TransactionFailure) return error.kind === 'rejected';
  if (error instanceof PotentiallySubmittedTransactionError || error instanceof SubmittedTransactionFailureError) return false;
  return walletRejected(error);
}

export function openingFailureMessage(error: unknown, fallback: string): string | null {
  if (isUserRejectedError(error)) return null;
  const message = transactionMessage(error, fallback);
  return isSubmittedTransactionFailureError(error) && !message.includes(error.signature)
    ? `${message} (${error.signature})` : message;
}

export type SendViaConnectionOptions = {
  onAlreadyProcessedWithoutSignature?: () => Promise<boolean>;
  surfaceSignedSubmissionImmediately?: boolean;
  assertWalletCurrent?: () => void;
  signedSendTimeoutMs?: number;
  onBroadcastAttempt?: (signature: string, tx: VersionedTransaction) => void;
};

export async function recoverConnectionSendError(
  tx: VersionedTransaction | null,
  targetConnection: Connection,
  err: unknown,
  options?: SendViaConnectionOptions,
  source: 'wallet-send' | 'broadcast' = 'broadcast',
): Promise<string | null> {
  const failure = classifySignedTransactionSendError(tx, err, source);
  const submission = unresolvedSubmission(failure);
  if (!submission?.alreadyProcessed) throw failure;
  if (submission.signature) {
    if (options?.surfaceSignedSubmissionImmediately) throw failure;
    if (await recoverAlreadyProcessedSignature(targetConnection, submission.signature)) return submission.signature;
  }
  if (await options?.onAlreadyProcessedWithoutSignature?.()) return null;
  throw failure;
}
