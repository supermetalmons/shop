import bs58 from 'bs58';
import { decodeSolanaSigner } from './solanaSigner.js';
import nacl from 'tweetnacl';
import {
  type Connection,
  type Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { getApiDrop, type ApiDropConfig } from './dropConfig.js';
import { isDmxStripeDropId } from '../../../../shared/ethereum/dmxStripe.js';
import { requestDmxStripeAllocation, type DmxStripeAllocationNamespace } from './dmxStripeAllocation.js';
import { processDmxStripeCheckoutFulfillment } from './stripeCheckout/dmxFulfillment.js';
import {
  ADDRESS_CIPHER_SECRET_KEY_LENGTH,
  addressCipherHint,
  encryptAddressCipherText,
  serializeAddressCipherPayload,
} from '../../../../shared/addressCipher.js';
import {
  decodeBoxMinterConfigData,
  type DecodedBoxMinterConfigData,
} from '../../../../shared/boxMinterConfigCodec.js';
import { BOX_MINTER_CONFIG_SEED } from '../../../../shared/boxMinterProtocol.js';
import { normalizeCountryCode } from '../../../../shared/countryNormalization.js';
import {
  boxMinterMetadataBaseMatchesDrop,
  normalizeDropId,
} from '../../../../shared/deploymentCore.js';
import { isStripeOffchainDeliveryOrderSource } from '../../../../shared/fulfillmentSources.js';
import {
  packStatusCardsPerPack,
  shouldTrackPackStatusForDrop,
  type PackStatusEvent,
} from '../../../../shared/packStatus.js';
import {
  BUBBLEGUM_PROGRAM_ADDRESS,
  MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  MPL_CORE_CPI_SIGNER_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS,
  MPL_NOOP_PROGRAM_ADDRESS,
} from '../../../../shared/solanaProgramAddresses.js';
import {
  processStripeCheckoutFulfillmentDocument,
  type StripeCheckoutDropRuntime,
  type StripeCheckoutFlowDeps,
  type StripeCheckoutFulfillmentProcessResult,
  type StripeCheckoutOnchainConfig,
} from './stripeCheckout/service.js';
import type { StripeCheckoutFulfillmentCompletionFields } from './stripeCheckout/store.js';
import { StripeCheckoutFulfillmentError } from './stripeCheckout/errors.js';
import { stripeCheckoutSessionOrderHash } from './stripeCheckout/contract.js';
import {
  publishPendingStripeCheckoutTerminalNotifications,
  type StripeCheckoutTerminalPublicationResult,
} from './stripeCheckout/notificationOutbox.js';
import {
  STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR,
  type StripeCheckoutFulfillmentJobV1,
} from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import {
  CommerceWriteConflict,
  D1CommerceRepository,
  commerceKeys,
} from './commerceRepository.js';
import type { StripeCheckoutCommerceContext } from './stripeCheckout/commerce.js';
import { applyPackStatusProjection } from './packStatusProjection.js';
import { resolveD1AuthWalletBinding } from './authWalletBindingD1.js';
import { createSolanaConnection } from './solanaConnection.js';
import { pollSignatureConfirmation } from './signaturePolling.js';
import type { ProfileProviderFetch } from './boundedResponse.js';
import {
  createTimedAbortScope,
  isSignalCancellationError,
  raceWithSignal,
} from './boundedRequest.js';

const RPC_TIMEOUT_MS = 8_000;
const TX_SEND_TIMEOUT_MS = 12_000;
const TX_CONFIRM_TIMEOUT_MS = 25_000;

const BUBBLEGUM_PROGRAM_ID = new PublicKey(BUBBLEGUM_PROGRAM_ADDRESS);
const MPL_NOOP_PROGRAM_ID = new PublicKey(MPL_NOOP_PROGRAM_ADDRESS);
const MPL_ACCOUNT_COMPRESSION_PROGRAM_ID = new PublicKey(MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS);
const MPL_CORE_PROGRAM_ID = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const MPL_CORE_CPI_SIGNER = new PublicKey(MPL_CORE_CPI_SIGNER_ADDRESS);
const MPL_CORE_COLLECTION_V1_DISCRIMINATOR = 5;
const MPL_CORE_COLLECTION_V1_MIN_BYTES = 49;

type FulfillmentRuntime = StripeCheckoutDropRuntime & {
  config: ApiDropConfig;
};

type FulfillmentRpc = StripeCheckoutFlowDeps<FulfillmentRuntime, StripeCheckoutOnchainConfig>['runRpc'];

type FulfillmentEnv = Pick<Env,
  | 'ADDRESS_DECRYPTION_SECRET'
  | 'COSIGNER_SECRET'
  | 'HELIUS_API_KEY'
  | 'NOTIFICATION_EMAIL_QUEUE'
  | 'STRIPE_RESTRICTED_KEY'
  | 'STRIPE_RESTRICTED_KEY_LIVE'
  | 'STRIPE_SECRET_KEY'
  | 'STRIPE_SECRET_KEY_LIVE'
> & Pick<Env, 'COMMERCE_DB'> & Partial<Pick<Env, 'DATA_DB' | 'OPS_DB'>> & { DMX_STRIPE_ALLOCATOR?: DmxStripeAllocationNamespace };

type FulfillmentProcessingResult = {
  fulfillment: StripeCheckoutFulfillmentProcessResult;
  notifications: StripeCheckoutTerminalPublicationResult;
};


function fulfillmentError(
  code: ConstructorParameters<typeof StripeCheckoutFulfillmentError>[0],
  message: string,
  details?: unknown,
): StripeCheckoutFulfillmentError {
  return new StripeCheckoutFulfillmentError(code, message, details);
}

function configuredPublicKey(label: string, value: string | undefined): PublicKey {
  const normalized = String(value || '').trim();
  if (!normalized) throw fulfillmentError('failed-precondition', `${label} is not configured`);
  try {
    return new PublicKey(normalized);
  } catch {
    throw fulfillmentError('failed-precondition', `${label} is invalid`);
  }
}

export function fulfillmentRuntime(rawDropId: unknown): FulfillmentRuntime {
  const dropId = typeof rawDropId === 'string' ? normalizeDropId(rawDropId) : '';
  if (!dropId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(dropId)) {
    throw fulfillmentError('invalid-argument', 'Invalid dropId');
  }
  const config = getApiDrop(dropId);
  if (!config) throw fulfillmentError('invalid-argument', `Unsupported dropId: ${dropId}`);
  const cluster = config.solanaCluster;
  if (cluster !== 'devnet' && cluster !== 'mainnet-beta') {
    throw fulfillmentError('failed-precondition', 'Stripe checkout is only enabled for devnet and mainnet drops.');
  }
  const boxMinterProgramId = configuredPublicKey('BOX_MINTER_PROGRAM_ID', config.boxMinterProgramId);
  const boxMinterConfigPda = config.boxMinterConfigPda
    ? configuredPublicKey('BOX_MINTER_CONFIG_PDA', config.boxMinterConfigPda)
    : PublicKey.findProgramAddressSync([Buffer.from(BOX_MINTER_CONFIG_SEED)], boxMinterProgramId)[0];
  const collectionMint = configuredPublicKey('COLLECTION_MINT', config.collectionMint);
  const receiptsMerkleTree = configuredPublicKey('RECEIPTS_MERKLE_TREE', config.receiptsMerkleTree);
  return {
    dropId,
    cluster,
    itemsPerBox: config.itemsPerBox,
    maxSupply: config.maxSupply,
    boxMinterProgramId,
    boxMinterConfigPda,
    collectionMint,
    receiptsMerkleTree,
    receiptsMerkleTreeStr: receiptsMerkleTree.toBase58(),
    config,
  };
}

function createFulfillmentRpc(
  apiKey: string,
  signal: AbortSignal,
  providerFetch: ProfileProviderFetch,
): FulfillmentRpc {
  return async <T>(
    runtime: FulfillmentRuntime,
    operation: (rpc: Connection) => Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> => {
    signal.throwIfAborted();
    const normalized = apiKey.trim();
    if (!normalized) throw fulfillmentError('unavailable', 'HELIUS_API_KEY is not configured');
    const timeoutMessage = `${label} timed out after ${timeoutMs}ms`;
    const scope = createTimedAbortScope(signal, { timeoutMs, timeoutMessage });
    try {
      const rpc = createSolanaConnection({
        apiKey: normalized,
        cluster: runtime.cluster,
        fetch: providerFetch,
        signal: scope.signal,
        attemptTimeoutMs: timeoutMs,
        mapError: (error) => {
          const mapped = fulfillmentError(
            error.kind === 'timeout' ? 'deadline-exceeded' : 'unavailable',
            error.kind === 'timeout' ? timeoutMessage : error.message,
          );
          Object.defineProperty(mapped, 'cause', { value: error });
          return mapped;
        },
      });
      return await raceWithSignal(operation(rpc), scope.signal);
    } catch (error) {
      if (isSignalCancellationError(signal, error)) throw signal.reason;
      if (scope.timedOut() && isSignalCancellationError(scope.signal, error)) {
        const timeout = fulfillmentError('deadline-exceeded', timeoutMessage);
        Object.defineProperty(timeout, 'cause', { value: error });
        throw timeout;
      }
      throw error;
    } finally {
      scope.dispose();
    }
  };
}

function transactionErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function transactionLogs(error: unknown): string[] {
  const logs = error && typeof error === 'object' && 'logs' in error ? (error as { logs?: unknown }).logs : undefined;
  return Array.isArray(logs) ? logs.map(String) : [];
}

function rateLimitOrRpcError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('429') ||
    normalized.includes('rate limit') ||
    normalized.includes('too many requests') ||
    normalized.includes('timed out') ||
    normalized.includes('timeout') ||
    normalized.includes('fetch failed') ||
    normalized.includes('econnreset') ||
    normalized.includes('etimedout') ||
    normalized.includes('service unavailable') ||
    normalized.includes('gateway timeout') ||
    normalized.includes('rpc error')
  );
}

function blockhashOrAccountInUseError(message: string, logs: readonly string[]): boolean {
  const normalized = `${message}\n${logs.join('\n')}`.toLowerCase();
  return (
    normalized.includes('blockhash not found') ||
    normalized.includes('blockhash expired') ||
    normalized.includes('transaction expired') ||
    normalized.includes('block height exceeded') ||
    normalized.includes('account in use') ||
    normalized.includes('already in use')
  );
}

type SignatureConfirmationResult = { ok: true } | { ok: false; error: unknown; logs: string[] };

async function waitForSignature(
  runtime: FulfillmentRuntime,
  signature: string,
  timeoutMs: number,
  runRpc: FulfillmentRpc,
  signal: AbortSignal,
): Promise<SignatureConfirmationResult> {
  return pollSignatureConfirmation<SignatureConfirmationResult>({
    signal,
    timeoutMs,
    poll: async ({ searchTransactionHistory }) => {
      try {
        const result = await runRpc(
          runtime,
          (rpc) => rpc.getSignatureStatuses([signature], { searchTransactionHistory: searchTransactionHistory() }),
          RPC_TIMEOUT_MS,
          'getSignatureStatuses',
        );
        const status = result.value[0];
        if (status?.err) {
          const transaction = await runRpc(
            runtime,
            (rpc) => rpc.getTransaction(signature, { maxSupportedTransactionVersion: 0 }),
            RPC_TIMEOUT_MS,
            'getTransaction:failed',
          ).catch(() => null);
          return {
            ok: false,
            error: status.err,
            logs: Array.isArray(transaction?.meta?.logMessages) ? transaction.meta.logMessages : [],
          };
        }
        if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return { ok: true };
      } catch (error) {
        if (isSignalCancellationError(signal, error)) throw signal.reason;
      }
    },
    finalLookup: async () => {
      const transaction = await runRpc(
        runtime,
        (rpc) => rpc.getTransaction(signature, { maxSupportedTransactionVersion: 0 }),
        RPC_TIMEOUT_MS,
        'getTransaction:timeout',
      ).catch((error) => {
        if (isSignalCancellationError(signal, error)) throw signal.reason;
        return null;
      });
      if (transaction?.meta && !transaction.meta.err) return { ok: true };
      return {
        ok: false,
        error: transaction?.meta?.err || 'timeout',
        logs: Array.isArray(transaction?.meta?.logMessages) ? transaction.meta.logMessages : [],
      };
    },
  });
}

async function sendAndConfirmSignedTx(
  runtime: FulfillmentRuntime,
  transaction: VersionedTransaction,
  label: string,
  runRpc: FulfillmentRpc,
  signal: AbortSignal,
  options: { sendTimeoutMs?: number; confirmTimeoutMs?: number } = {},
): Promise<string> {
  signal.throwIfAborted();
  const signature = bs58.encode(transaction.signatures[0]);
  const preserveSubmittedCancellation = (error: unknown): never => {
    if (!isSignalCancellationError(signal, error)) throw error;
    const cancellation = fulfillmentError(
      signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'deadline-exceeded' : 'aborted',
      `${label} transaction submission status unknown (try again)`,
      { signature, lastError: transactionErrorMessage(signal.reason), maybeSubmitted: true },
    );
    Object.defineProperty(cancellation, 'cause', { value: signal.reason });
    throw cancellation;
  };
  let sendError: unknown;
  try {
    await runRpc(
      runtime,
      (rpc) => rpc.sendTransaction(transaction, { maxRetries: 2 }),
      options.sendTimeoutMs ?? TX_SEND_TIMEOUT_MS,
      `sendTransaction:${label}`,
    );
  } catch (error) {
    if (isSignalCancellationError(signal, error)) preserveSubmittedCancellation(error);
    sendError = error;
  }
  if (sendError) {
    const logs = transactionLogs(sendError);
    if (logs.length) {
      const message = transactionErrorMessage(sendError);
      const code = blockhashOrAccountInUseError(message, logs)
        ? 'aborted'
        : rateLimitOrRpcError(message) ? 'unavailable' : 'failed-precondition';
      throw fulfillmentError(code, `${label} transaction preflight failed`, {
        signature,
        lastError: message,
        lastLogs: logs.slice(0, 80),
      });
    }
    const confirmation = await waitForSignature(runtime, signature, 12_000, runRpc, signal)
      .catch(preserveSubmittedCancellation);
    if (confirmation.ok) return signature;
    throw fulfillmentError('unavailable', `${label} transaction submission status unknown (try again)`, {
      signature,
      lastError: transactionErrorMessage(sendError),
      maybeSubmitted: true,
    });
  }
  const confirmation = await waitForSignature(
    runtime,
    signature,
    options.confirmTimeoutMs ?? TX_CONFIRM_TIMEOUT_MS,
    runRpc,
    signal,
  ).catch(preserveSubmittedCancellation);
  if (confirmation.ok) return signature;
  const message = transactionErrorMessage(confirmation.error);
  throw fulfillmentError(/timeout/i.test(message) ? 'deadline-exceeded' : 'failed-precondition', `${label} transaction not confirmed (try again)`, {
    signature,
    lastError: message,
    lastLogs: confirmation.logs.slice(0, 80),
  });
}

export function validateOnchainConfig(
  runtime: FulfillmentRuntime,
  decoded: DecodedBoxMinterConfigData,
): StripeCheckoutOnchainConfig {
  const mismatch = (condition: boolean, message: string, details?: Record<string, unknown>) => {
    if (condition) throw fulfillmentError('failed-precondition', message, { dropId: runtime.dropId, ...details });
  };
  mismatch(decoded.itemsPerBox !== runtime.itemsPerBox, 'On-chain itemsPerBox does not match deployment config');
  mismatch(decoded.maxSupply !== runtime.maxSupply, 'On-chain maxSupply does not match deployment config');
  mismatch(
    decoded.discountMintsPerWallet !== runtime.config.discountMintsPerWallet,
    'On-chain discount limit does not match deployment config',
  );
  mismatch(
    !boxMinterMetadataBaseMatchesDrop(
      decoded.uriBase,
      runtime.config.metadataBase,
      runtime.config.metadataBaseAliases,
    ),
    'On-chain metadata base does not match deployment config',
  );
  const treasury = new PublicKey(decoded.treasury).toBase58();
  mismatch(treasury !== runtime.config.treasury, 'On-chain treasury does not match deployment config');
  const configuredRouting = runtime.config.paymentRouting;
  const onchainRouting = decoded.paymentRouting;
  if (!configuredRouting) {
    mismatch(onchainRouting?.schema !== 'legacy', 'On-chain payment routing does not match deployment config');
  } else {
    mismatch(onchainRouting?.schema !== 'split-payments-v1', 'On-chain payment routing does not match deployment config');
    if (onchainRouting?.schema === 'split-payments-v1') {
      mismatch(
        new PublicKey(onchainRouting.deliveryPaymentReceiver).toBase58() !== configuredRouting.deliveryPaymentReceiver ||
          onchainRouting.mintProceeds.length !== configuredRouting.mintProceeds.length,
        'On-chain payment routing does not match deployment config',
      );
      configuredRouting.mintProceeds.forEach((expected, index) => {
        const actual = onchainRouting.mintProceeds[index];
        mismatch(
          !actual || new PublicKey(actual.address).toBase58() !== expected.address || actual.percentage !== expected.percentage,
          'On-chain payment routing does not match deployment config',
          { recipientIndex: index },
        );
      });
    }
  }
  return {
    admin: new PublicKey(decoded.admin),
    coreCollection: new PublicKey(decoded.coreCollection),
  };
}

export function isMplCoreCollectionAccount(
  account: { data: Uint8Array; owner: PublicKey } | null,
): boolean {
  return account !== null &&
    account.owner.equals(MPL_CORE_PROGRAM_ID) &&
    account.data.length >= MPL_CORE_COLLECTION_V1_MIN_BYTES &&
    account.data[0] === MPL_CORE_COLLECTION_V1_DISCRIMINATOR;
}

async function onchainConfig(runtime: FulfillmentRuntime, runRpc: FulfillmentRpc): Promise<StripeCheckoutOnchainConfig> {
  const [collectionInfo, info] = await runRpc(
    runtime,
    (rpc) => rpc.getMultipleAccountsInfo([runtime.collectionMint, runtime.boxMinterConfigPda], { commitment: 'confirmed' }),
    RPC_TIMEOUT_MS,
    'getMultipleAccountsInfo:stripeCheckoutConfig',
  );
  if (!isMplCoreCollectionAccount(collectionInfo)) {
    throw fulfillmentError('failed-precondition', 'Collection account is missing or invalid');
  }
  if (!info?.data || !info.owner.equals(runtime.boxMinterProgramId)) {
    throw fulfillmentError('failed-precondition', 'Box minter config PDA is missing or invalid');
  }
  let decoded;
  try {
    decoded = decodeBoxMinterConfigData(Buffer.from(info.data), { validateDiscriminator: true });
  } catch (error) {
    throw fulfillmentError('failed-precondition', error instanceof Error ? error.message : String(error));
  }
  return validateOnchainConfig(runtime, decoded);
}

function signer(secret: string): Keypair {
  return decodeSolanaSigner(secret, failure => failure.kind === 'key-validation'
    ? failure.cause
    : fulfillmentError('unavailable', 'COSIGNER_SECRET is not configured'));
}

function addressEncryptor(secret: string): (plaintext: string) => { encrypted: string; hint: string } | null {
  const secretKey = Buffer.from(secret.trim(), 'base64');
  if (secretKey.length !== ADDRESS_CIPHER_SECRET_KEY_LENGTH) {
    throw fulfillmentError('unavailable', 'ADDRESS_DECRYPTION_SECRET is not configured for Stripe fulfillment');
  }
  const recipient = nacl.box.keyPair.fromSecretKey(secretKey).publicKey;
  return (plaintext) => {
    const normalized = plaintext.trim();
    if (!normalized) return null;
    const parts = encryptAddressCipherText(normalized, recipient);
    return {
      encrypted: serializeAddressCipherPayload(parts, (value) => Buffer.from(value).toString('base64')),
      hint: addressCipherHint(normalized),
    };
  };
}

export function lazyAddressEncryptor(secret: string): ReturnType<typeof addressEncryptor> {
  let encrypt: ReturnType<typeof addressEncryptor> | undefined;
  return (plaintext) => {
    if (!encrypt) encrypt = addressEncryptor(secret);
    return encrypt(plaintext);
  };
}

function summary(error: unknown): Record<string, unknown> {
  if (error instanceof StripeCheckoutFulfillmentError) {
    return { kind: error.name, code: error.code, message: error.message, details: error.details };
  }
  if (error instanceof Error) return { kind: error.name, message: error.message };
  return { kind: typeof error, message: String(error) };
}

function stripeKeys(env: FulfillmentEnv): string[] {
  return Array.from(new Set([
    env.STRIPE_SECRET_KEY,
    env.STRIPE_RESTRICTED_KEY,
    env.STRIPE_SECRET_KEY_LIVE,
    env.STRIPE_RESTRICTED_KEY_LIVE,
  ].map((value) => String(value || '').trim()).filter(Boolean)));
}

export function packStatusEventQuantity(runtime: Pick<FulfillmentRuntime, 'itemsPerBox'>, quantity: number): number {
  return quantity * packStatusCardsPerPack(runtime);
}

export function flowDependencies(
  env: FulfillmentEnv,
  commerce: StripeCheckoutCommerceContext,
  signal: AbortSignal,
  providerFetch: ProfileProviderFetch = (input, init) => fetch(input, init),
): StripeCheckoutFlowDeps<FulfillmentRuntime, StripeCheckoutOnchainConfig> {
  const runRpc = createFulfillmentRpc(env.HELIUS_API_KEY, signal, providerFetch);
  const countPackStatus = async ({
    dropRuntime,
    orderHashHex,
    quantity,
    deliveryId,
    checkoutSessionId,
  }: {
    dropRuntime: FulfillmentRuntime;
    orderHashHex: string;
    quantity: number;
    deliveryId: number;
    checkoutSessionId: string;
  }): Promise<void> => {
    if (!shouldTrackPackStatusForDrop(dropRuntime)) return;
    const event: PackStatusEvent = {
      dropId: dropRuntime.dropId,
      type: 'redeemedIrlStripe',
      eventKey: orderHashHex,
      quantity: packStatusEventQuantity(dropRuntime, quantity),
      increments: { redeemedIrlStripe: quantity },
      deliveryId,
      checkoutSessionId,
      createdAtMs: Date.now(),
    };
    await applyPackStatusProjection({
      dataDb: env.DATA_DB,
      event,
      log: (entry) => console.warn(entry),
    });
  };
  return {
    requireDropId: (dropId) => fulfillmentRuntime(dropId).dropId,
    getDropRuntime: fulfillmentRuntime,
    runRpc,
    ensureOnchainCoreConfig: (runtime) => onchainConfig(runtime, runRpc),
    requireStripeCheckoutCollectionMatchesConfig: (runtime, config, code = 'failed-precondition') => {
      if (!runtime.collectionMint.equals(config.coreCollection)) {
        throw fulfillmentError(code, 'COLLECTION_MINT does not match on-chain config', {
          configured: runtime.collectionMint.toBase58(),
          onchain: config.coreCollection.toBase58(),
          dropId: runtime.dropId,
        });
      }
    },
    cosigner: () => signer(env.COSIGNER_SECRET),
    encryptAddress: lazyAddressEncryptor(env.ADDRESS_DECRYPTION_SECRET),
    normalizeCountryCode,
    buildTx: (instructions, payer, blockhash, signers) => {
      const transaction = new VersionedTransaction(
        new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message(),
      );
      if (signers.length) transaction.sign(signers);
      return transaction;
    },
    sendAndConfirmSignedTx: (runtime, transaction, label, options) =>
      sendAndConfirmSignedTx(runtime, transaction, label, runRpc, signal, options),
    isAlreadyExistsError: (error) => error instanceof CommerceWriteConflict && error.code === 'already-exists',
    summarizeError: summary,
    programs: {
      bubblegumProgramId: BUBBLEGUM_PROGRAM_ID,
      mplNoopProgramId: MPL_NOOP_PROGRAM_ID,
      mplAccountCompressionProgramId: MPL_ACCOUNT_COMPRESSION_PROGRAM_ID,
      mplCoreProgramId: MPL_CORE_PROGRAM_ID,
      mplCoreCpiSigner: MPL_CORE_CPI_SIGNER,
    },
    rpcTimeoutMs: RPC_TIMEOUT_MS,
    txSendTimeoutMs: TX_SEND_TIMEOUT_MS,
    txConfirmTimeoutMs: TX_CONFIRM_TIMEOUT_MS,
    signal,
    resolveWalletOwner: async (authSubject) => {
      if (!env.OPS_DB) return null;
      try {
        return (await resolveD1AuthWalletBinding(env.OPS_DB, authSubject, signal)).wallet;
      } catch {
        throw fulfillmentError('unavailable', 'Wallet ownership is temporarily unavailable');
      }
    },
    countPackStatus,
    repairPackStatus: async ({ dropRuntime, checkoutKey, sessionId }) => {
      if (!shouldTrackPackStatusForDrop(dropRuntime)) return;
      commerce.signal?.throwIfAborted();
      const checkout = await commerce.repository.get(checkoutKey);
      commerce.signal?.throwIfAborted();
      const checkoutData = checkout?.data || {};
      const deliveryId = Math.floor(Number(checkoutData.deliveryId));
      if (
        !checkout ||
        checkoutData.dropId !== dropRuntime.dropId ||
        checkoutData.sessionId !== sessionId ||
        !Number.isSafeInteger(deliveryId) ||
        deliveryId <= 0
      ) {
        throw new Error('stripe_pack_status_repair_checkout_invalid');
      }
      commerce.signal?.throwIfAborted();
      const deliveryOrder = await commerce.repository.get(commerceKeys.deliveryOrder(dropRuntime.dropId, String(deliveryId)));
      commerce.signal?.throwIfAborted();
      const order = deliveryOrder?.data || {};
      const orderHashHex = typeof order.offchainOrderHash === 'string' ? order.offchainOrderHash.trim() : '';
      const expectedOrderHashHex = stripeCheckoutSessionOrderHash(
        sessionId,
        checkoutData.livemode === true,
      ).toString('hex');
      const rawMetadataIds = Array.isArray(order.metadataIds) ? order.metadataIds : null;
      const metadataIds = rawMetadataIds?.map(Number) || [];
      const legacyMetadataId = Math.floor(Number(order.metadataId));
      const legacyQuantity = Math.floor(Number(order.quantity));
      const quantity = rawMetadataIds
        ? metadataIds.length
        : Number.isSafeInteger(legacyMetadataId) && legacyMetadataId > 0 ? 1 : legacyQuantity;
      if (
        !deliveryOrder ||
        order.dropId !== dropRuntime.dropId ||
        Number(order.deliveryId) !== deliveryId ||
        !isStripeOffchainDeliveryOrderSource(order.source) ||
        order.stripeCheckoutSessionId !== sessionId ||
        orderHashHex !== expectedOrderHashHex ||
        (rawMetadataIds !== null && (
          metadataIds.length === 0 ||
          metadataIds.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
          new Set(metadataIds).size !== metadataIds.length
        )) ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      ) {
        throw new Error('stripe_pack_status_repair_order_invalid');
      }
      await countPackStatus({
        dropRuntime,
        orderHashHex,
        quantity,
        deliveryId,
        checkoutSessionId: sessionId,
      });
    },
    logPackStatusError: (entry) => console.warn(entry),
  };
}

export function workerFulfillmentCompletionFields(): StripeCheckoutFulfillmentCompletionFields {
  return {
    fulfillmentCompletedBy: STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR,
  };
}

export async function processStripeCheckoutFulfillmentJob(
  job: StripeCheckoutFulfillmentJobV1,
  env: FulfillmentEnv,
  signal: AbortSignal,
  options: { persistenceSignal?: AbortSignal; treatRetryableFailureAsTerminal?: boolean } = {},
): Promise<FulfillmentProcessingResult> {
  const commerce: StripeCheckoutCommerceContext = {
    repository: new D1CommerceRepository(env.COMMERCE_DB),
    nowMs: () => Date.now(),
    signal: options.persistenceSignal || signal,
  };
  const checkoutKey = commerceKeys.stripeCheckout(job.dropId, job.sessionId);
  const fulfillment = isDmxStripeDropId(job.dropId) ? await processDmxStripeCheckoutFulfillment({
    commerce, dropId: job.dropId, sessionId: job.sessionId, signal, apiKeys: stripeKeys(env),
    encryptAddress: lazyAddressEncryptor(env.ADDRESS_DECRYPTION_SECRET),
    requestAllocation: (input) => requestDmxStripeAllocation(env, input, job),
    isAlreadyExistsError: (error) => error instanceof CommerceWriteConflict && error.code === 'already-exists',
    summarizeError: summary,
    treatRetryableFailureAsTerminal: options.treatRetryableFailureAsTerminal,
    fulfillmentCompletionFields: workerFulfillmentCompletionFields(),
  }) : await processStripeCheckoutFulfillmentDocument({
    commerce,
    dropId: job.dropId,
    sessionId: job.sessionId,
    checkoutKey,
    apiKeys: stripeKeys(env),
    deps: flowDependencies(env, commerce, signal),
    treatRetryableFailureAsTerminal: options.treatRetryableFailureAsTerminal,
    fulfillmentCompletionFields: workerFulfillmentCompletionFields(),
  });
  if (fulfillment.status === 'ignored' && fulfillment.reason === 'not_pending') {
    throw fulfillmentError('aborted', 'Stripe checkout is not ready for fulfillment', {
      dropId: job.dropId,
      sessionId: job.sessionId,
    });
  }
  const notifications = await publishPendingStripeCheckoutTerminalNotifications({
    dropId: job.dropId,
    sessionId: job.sessionId,
    commerce,
    signal,
    queue: env.NOTIFICATION_EMAIL_QUEUE,
    initializeMissing: true,
    getDropName: (dropId) => {
      if (isDmxStripeDropId(dropId)) return 'Divination Machina X';
      const config = getApiDrop(dropId);
      return config?.displayName || config?.collectionName || dropId;
    },
  });
  const terminalExpected = fulfillment.status !== 'ignored' || (
    fulfillment.reason === 'already_fulfilled' || fulfillment.reason === 'failed'
  );
  if (
    terminalExpected &&
    (notifications.outcome === 'invalid' || notifications.outcome === 'not_terminal')
  ) {
    throw fulfillmentError('unavailable', 'Stripe checkout terminal notification could not be published', {
      outcome: notifications.outcome,
      reason: notifications.reason,
      dropId: job.dropId,
      sessionId: job.sessionId,
    });
  }
  return { fulfillment, notifications };
}
