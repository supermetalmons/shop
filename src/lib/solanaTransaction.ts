import bs58 from 'bs58';
import { SIGNATURE_LENGTH_IN_BYTES, SolanaJSONRPCErrorCode, type VersionedTransaction } from '@solana/web3.js';
import { isNonZeroBase58Bytes } from '../../shared/solanaRpcProxy.ts';

type TransactionStage =
  | { stage: 'preflight' | 'signing' }
  | { stage: 'wallet-send'; signature?: string | null }
  | { stage: 'broadcast' | 'submitted'; signature: string };

export class TransactionFailure extends Error {
  constructor(
    readonly kind: 'rejected' | 'expired' | 'failed' | 'unresolved',
    message: string,
    cause: unknown,
    readonly alreadyProcessed = false,
  ) {
    super(message, { cause });
  }
}

export function validSignature(value: unknown): value is string {
  return isNonZeroBase58Bytes(value, SIGNATURE_LENGTH_IN_BYTES);
}

export function validSignatureBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length === SIGNATURE_LENGTH_IN_BYTES && value.some(byte => byte !== 0);
}

function signatureOf(value: unknown): string | null {
  if (validSignature(value)) return value;
  return validSignatureBytes(value) ? bs58.encode(value) : null;
}

export function payerSignature(tx: VersionedTransaction): string | null {
  return signatureOf(tx.signatures?.[0]);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function messageOf(value: unknown): string {
  const message = record(value)?.message;
  return typeof value === 'string' ? value : typeof message === 'string' ? message : '';
}

export function transactionMessage(error: unknown, fallback = 'Unexpected error'): string {
  return messageOf(error) || messageOf(record(error)?.error) || fallback;
}

export function statusMessage(error: unknown): string {
  if (!error) return 'Unknown transaction error';
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function references(message: string): string[] {
  return (message.match(/\b[1-9A-HJ-NP-Za-km-z]{64,88}\b/g) ?? []).filter(validSignature);
}

export function withoutTransactionLogs(message: string): string {
  return message.split(/\s+Logs:\s*\n|\s+Catch the `SendTransactionError`/, 1)[0];
}

function walletDetail(message: string): string {
  if (SDK_STATUS.test(message) || message.includes('`SendTransactionError`')) return '';
  return withoutTransactionLogs(message);
}

export class PotentiallySubmittedTransactionError extends Error {
  readonly name = 'PotentiallySubmittedTransactionError';

  constructor(readonly signature: string, cause: unknown, detail = transactionMessage(cause, ''), readonly alreadyProcessed = false) {
    detail = walletDetail(detail);
    if (references(detail).some(value => value !== signature)) detail = '';
    const reference = detail.includes(signature) ? '' : ` (${signature})`;
    super(`Transaction may have been submitted, but its status is uncertain${reference}${detail ? ': ' + detail : ''}`, { cause });
  }
}

export class SubmittedTransactionFailureError extends Error {
  readonly name = 'SubmittedTransactionFailureError';

  constructor(readonly signature: string, readonly transactionError: unknown) {
    super(`Transaction failed: ${statusMessage(transactionError)}`);
  }
}

export function isPotentiallySubmittedTransactionError(error: unknown): error is PotentiallySubmittedTransactionError {
  const value = record(error);
  return value?.name === 'PotentiallySubmittedTransactionError' && validSignature(value.signature);
}

export function unresolvedSubmission(error: unknown) {
  if (isPotentiallySubmittedTransactionError(error)) return error;
  if (!(error instanceof TransactionFailure) || error.kind !== 'unresolved') return null;
  return { signature: null, message: error.message, alreadyProcessed: error.alreadyProcessed };
}

export function isSubmittedTransactionFailureError(error: unknown): error is SubmittedTransactionFailureError {
  const value = record(error);
  return value?.name === 'SubmittedTransactionFailureError' && validSignature(value.signature);
}

type Submission = PotentiallySubmittedTransactionError | SubmittedTransactionFailureError;
type Failure = TransactionFailure | Submission;

const EXPIRY = /^(?:transaction simulation failed:\s*)?(?:blockhash[\s_-]*not[\s_-]*found|blockhash expired|expired blockhash)\.?$/i;
const PREFLIGHT_FAILURE = SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE;
const DUPLICATE = /already (?:been )?processed|AlreadyProcessed/i;
const USER_REFUSAL = /user (?:rejected|denied|declined)|^cancell?ed$/i;
const GENERIC_REJECTION = /rejected the (?:request|transaction)|(?:request|transaction) was rejected/i;
const CONFIRMATION = /TransactionExpired(?:BlockheightExceeded|Timeout|NonceInvalid)Error|block height exceeded|signature .*has expired|transaction was not confirmed|transaction [1-9A-HJ-NP-Za-km-z]{64,88} resulted in an error|transaction may have been submitted/i;
const SDK_STATUS = /\bStatus:\s*\(\s*\{\s*"err"\s*:/i;
const SIGNATURE_CONFLICT = 'The wallet reported conflicting transaction signatures. Check your wallet activity before trying again.';
const ALREADY_PROCESSED = 'This transaction has already been processed. Check your wallet activity before trying again.';
const UNRESOLVED = 'Transaction status is uncertain. Check your wallet activity before trying again.';

export function walletSendSignature(tx: VersionedTransaction, reported: string): string {
  const inPlace = payerSignature(tx);
  if (!validSignature(reported)) {
    if (inPlace) return inPlace;
    throw new TransactionFailure('unresolved', 'Wallet did not return a valid signature. Check your wallet activity.', undefined);
  }
  if (inPlace && inPlace !== reported) throw new TransactionFailure('unresolved', SIGNATURE_CONFLICT, undefined);
  return reported;
}

function refusal(value: Record<string, unknown> | undefined, message: string) {
  const code = value?.code;
  return code === 4001 || code === 'ACTION_REJECTED' || code === 'USER_REJECTED' || code === 'Rejected' ||
    (typeof value?.name === 'string' && /wallet.*rejected/i.test(value.name)) || USER_REFUSAL.test(message);
}

function walletErrorParts(error: unknown) {
  const nodes = new Map<unknown, unknown[]>();
  const simulation = new Set<unknown>();
  const queue = new Set([error]);
  for (const item of queue) {
    if (nodes.size === 32) return null;
    const value = record(item);
    const children: unknown[] = [];
    nodes.set(item, children);
    if (!value || isPotentiallySubmittedTransactionError(item) || isSubmittedTransactionFailureError(item)) continue;
    for (const key of ['error', 'cause', 'data', 'transactionError', 'simulationError']) {
      const nested = value[key];
      if (!nested || (typeof nested !== 'string' && typeof nested !== 'object')) continue;
      if (key === 'simulationError') simulation.add(nested);
      children.push(nested);
      queue.add(nested);
    }
  }
  for (const item of simulation) {
    for (const child of nodes.get(item) ?? []) simulation.add(child);
  }
  return { items: nodes.keys(), simulation };
}

export function walletRejected(error: unknown): boolean {
  return readWalletError(error, { stage: 'wallet-send' })?.rejected ?? false;
}

// web3.js prefixes even provider timeouts with "Simulation failed" when preflight is enabled.
function rpcReason(value: Record<string, unknown> | undefined, message: string) {
  if (typeof value?.transactionMessage === 'string') return value.transactionMessage;
  const sdkMessage = /^Simulation failed\.\s*Message:\s*([^\n]+?)\.\s*(?:Logs:|Catch the |$)/i.exec(message);
  return sdkMessage?.[1] ?? (value?.cause || value?.error ? '' : message);
}

function conflictsWithExpiry(value: Record<string, unknown> | undefined) {
  if (!value) return false;
  if (value.DuplicateInstruction != null || value.InstructionError != null ||
      value.InsufficientFundsForRent != null || value.ProgramExecutionTemporarilyRestricted != null) return true;
  if (value.code != null && value.code !== PREFLIGHT_FAILURE) return true;
  for (const detail of [value.err, value.transactionMessage, value.transactionError]) {
    if (detail != null && !EXPIRY.test(messageOf(detail).trim())) return true;
  }
  return false;
}

function readWalletError(error: unknown, step: TransactionStage) {
  const parts = walletErrorParts(error);
  if (!parts) return null;
  const { stage } = step;
  const reported = new Set<string>();
  const mentioned = new Set<string>();
  let expiry: 'nested' | 'direct' | undefined;
  let otherReason = false, providerFailure = false, refusedByRpc = false;
  let explicitRefusal = false, genericRejection = false, duplicate = false, unsafeToRetry = false;
  let signing: string | undefined;
  let warning: unknown;
  let submission: Submission | undefined;
  for (const item of parts.items) {
    const value = record(item);
    const message = withoutTransactionLogs(messageOf(item));
    const signature = signatureOf(value?.signature);
    const confirmed = CONFIRMATION.test(message) || SDK_STATUS.test(message) || /^TransactionExpired/.test(String(value?.name ?? ''));
    unsafeToRetry ||= Boolean(signature || confirmed) || conflictsWithExpiry(value);
    if (parts.simulation.has(item)) {
      unsafeToRetry ||= !EXPIRY.test(rpcReason(value, message).trim() || messageOf(value?.err));
      continue;
    }
    if (isPotentiallySubmittedTransactionError(item) || isSubmittedTransactionFailureError(item)) {
      submission ??= item;
      reported.add(item.signature);
      continue;
    }
    explicitRefusal ||= refusal(value, confirmed ? '' : message);
    genericRejection ||= !confirmed && GENERIC_REJECTION.test(message);
    if (value?.name === 'WalletSignTransactionError') signing ??= message;
    duplicate ||= value?.err === 'AlreadyProcessed' || DUPLICATE.test(message);
    if (confirmed && (!warning || signature)) warning = item;

    let reason = rpcReason(value, message).trim();
    if (stage === 'preflight' && item === error) reason = reason.replace(/^failed to simulate transaction:\s*/i, '');
    const preflightExpiry = EXPIRY.test(reason) || EXPIRY.test(message.trim());
    const hasSdkDetails = typeof value?.transactionMessage === 'string';
    if (preflightExpiry) {
      if (item === error || hasSdkDetails) expiry = 'direct';
      else expiry ??= 'nested';
    } else {
      otherReason ||= Boolean(reason || message.trim());
    }
    const simulationMessage = !confirmed && /simulation failed|preflight fail/i.test(message) && !value?.cause && !value?.error;
    providerFailure ||= value?.code === -32098 || value?.code === -32099 || /provider (timeout|unavailable)/i.test(reason || message);
    refusedByRpc ||= value?.simulationError != null || value?.code === PREFLIGHT_FAILURE || value?.code === 4100 ||
      (typeof value?.code === 'number' && [-32005, -32096, -32097].includes(value.code)) ||
      /"code"\s*:\s*(-32005|-32096|-32097)(?=\s*[,}])/.test(message) ||
      /^(rate limit exceeded|origin not allowed|rate limit unavailable)$/i.test(reason.trim()) ||
      /simulation failed|preflight fail|signature verification failure|invalid params|invalid request|method not found|parse error|unsupported transaction version/i.test(reason) ||
      (simulationMessage && preflightExpiry) || (Array.isArray(value?.logs) && value.logs.length > 0);
    if (signature && !(simulationMessage && hasSdkDetails)) reported.add(signature);
    if (simulationMessage) continue;
    for (const reference of references(message)) mentioned.add(reference);
  }
  const [reportedSignature] = reported;
  const inPlace = step.stage === 'wallet-send' ? step.signature : null;
  const signatures = new Set([...reported, ...mentioned]);
  if (inPlace) signatures.add(inPlace);
  const sendAttempted = signing === undefined && (stage === 'wallet-send' || stage === 'broadcast');
  const submissionEvidence = Boolean(warning || duplicate || reported.size || mentioned.size);
  const ambiguousSend = sendAttempted && (submissionEvidence || providerFailure || ((stage === 'broadcast' || inPlace) && !refusedByRpc));
  const mixedExpiry = expiry !== undefined && otherReason;
  return {
    signing, duplicate, warning, submission, signature: reportedSignature ?? inPlace, conflict: signatures.size > 1,
    rejected: explicitRefusal || (genericRejection && !ambiguousSend),
    expired: expiry === 'direct' && !otherReason && !providerFailure && !unsafeToRetry && !submissionEvidence,
    refusedByRpc: refusedByRpc && !providerFailure && !(mixedExpiry && !reportedSignature),
  };
}

export async function prepareTransaction<T>(build: () => Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (error) {
    throw transactionFailure({ stage: 'preflight' }, error);
  }
}

export function transactionFailure(step: TransactionStage, cause: unknown): Failure {
  if (step.stage === 'submitted') {
    if ((isSubmittedTransactionFailureError(cause) || isPotentiallySubmittedTransactionError(cause)) &&
        cause.signature === step.signature) return cause;
    return new PotentiallySubmittedTransactionError(step.signature, cause);
  }
  const beforeSend = step.stage === 'preflight' || step.stage === 'signing';
  if (cause instanceof TransactionFailure) {
    return beforeSend && cause.kind === 'unresolved' ? new TransactionFailure('failed', cause.message, cause) : cause;
  }
  const local = step.stage === 'broadcast' ? step.signature : null;
  const facts = readWalletError(cause, step);
  const message = transactionMessage(cause);
  if (!facts) return local ? new PotentiallySubmittedTransactionError(local, cause, '')
    : new TransactionFailure(beforeSend ? 'failed' : 'unresolved', UNRESOLVED, cause);
  if (facts.rejected) return new TransactionFailure('rejected', message, cause);
  if (facts.expired) return new TransactionFailure('expired', message, cause);
  if (beforeSend || facts.signing !== undefined) {
    const detail = facts.signing || message;
    return new TransactionFailure('failed', CONFIRMATION.test(detail) || SDK_STATUS.test(detail) ? 'Wallet could not sign the transaction.' : detail, cause);
  }
  if (facts.conflict) return local ? new PotentiallySubmittedTransactionError(local, cause, '')
    : new TransactionFailure('unresolved', SIGNATURE_CONFLICT, cause);
  const signature = local ?? facts.signature;
  if (facts.submission && signature === facts.submission.signature) return facts.submission;
  if (facts.duplicate) return signature ? new PotentiallySubmittedTransactionError(signature, cause, ALREADY_PROCESSED, true)
    : new TransactionFailure('unresolved', ALREADY_PROCESSED, cause, true);
  const warning = messageOf(facts.warning);
  if (facts.refusedByRpc && !warning && !facts.submission) return new TransactionFailure('failed', message, cause);
  if (signature) {
    const conflict = facts.signature && facts.signature !== signature;
    return new PotentiallySubmittedTransactionError(signature, local ? cause : facts.warning ?? cause, conflict ? '' : warning || message);
  }
  const [reference] = references(withoutTransactionLogs(warning));
  const guidance = reference ? walletDetail(warning) || `${UNRESOLVED} (${reference})` : UNRESOLVED;
  return new TransactionFailure('unresolved', guidance, cause);
}
