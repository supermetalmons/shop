import { randomInt } from 'crypto';
import { DMX_STRIPE_FULFILLMENT_MODE } from '../../../../../shared/ethereum/dmxStripe.js';
import type { PublicKey } from '@solana/web3.js';
import type Stripe from 'stripe';
import type { MintSelectionConfig, SolanaCluster } from '../dropConfig.js';
import type { DropFamily, DropSalesMode } from '../../../../../shared/deploymentCore.js';
import {
  buildStripeOffchainAddressSnapshot,
  stripeCheckoutSessionOrderHash,
  validateStripeCheckoutContract,
  type StripeAddressEncryptionResult,
} from './contract.js';
import { generateUniqueStripeReceiptClaimCodes } from '../../../../../shared/stripeReceiptClaims.js';
import { isStripeOffchainFulfillmentSession } from '../../../../../shared/stripeWebhook.js';
import {
  normalizeStripeCheckoutQuantity,
  resolveMintSelectionVariantIndex,
  STRIPE_CHECKOUT_OWNER_KIND_ANONYMOUS,
  STRIPE_CHECKOUT_OWNER_KIND_WALLET,
  STRIPE_OFFCHAIN_CURRENCY,
} from '../../../../../shared/stripeCheckoutSession.js';
import {
  isStripeCredentialError,
  selectStripeApiKeys,
  stripeApiKeyKindForLog,
  stripeCredentialErrorSummary,
  type StripeApiMode,
} from '../stripeProviderConfig.js';
import { stripeClientForKey } from './provider.js';
import {
  ensureAdminDeliveryOrder,
  type AdminDeliveryOrderDependencies,
  type StripeCheckoutOnchainConfig,
} from './adminDeliveryOrder.js';
import {
  classifyStripeCheckoutKind,
  stripeCheckoutModeForCluster,
  type StripeCheckoutKind as SharedStripeCheckoutKind,
} from '../../../../../shared/stripeCheckoutCore.js';
import {
  StaleStripeCheckoutProcessingAttemptError,
  StripeCheckoutFulfillmentError,
  StripeCheckoutProcessingAttemptOwnershipCheckError,
  StripeCheckoutFulfillmentPendingError,
} from './errors.js';
import {
  isRetryableStripeCheckoutFulfillmentError,
  normalizeFulfillmentCancellation,
  runStripeCheckoutFulfillmentWithRetry,
} from './retryPolicy.js';
import type { CommerceDocumentKey } from '../commerceRepository.js';
import type { StripeCheckoutCommerceContext, ValidatedStripeCheckoutRecord } from './commerce.js';
import {
  fetchStripeOffchainDeliveryOrderMarker,
  markStripeCheckoutFulfillmentFailed,
  markStripeCheckoutFulfillmentFulfilled,
  normalizedMetadataIds,
  publishStripeOffchainDeliveryOrder,
  releaseStripeCheckoutFulfillmentForRetry,
  startStripeCheckoutFulfillmentDocument,
  type StripeCheckoutFulfillmentCompletionFields,
  type StripeCheckoutFulfillmentStart,
  type StripeCheckoutFulfillmentStartSkippedReason,
  type StripeOffchainDeliveryOrderDraft,
  type StripeOffchainDeliveryOrderResult,
} from './store.js';

export type { StripeCheckoutOnchainConfig } from './adminDeliveryOrder.js';

type StripeCheckoutFulfillmentSkippedReason =
  | StripeCheckoutFulfillmentStartSkippedReason
  | 'stale_processing_attempt';

export type StripeCheckoutFulfillmentProcessResult =
  | {
      status: 'fulfilled';
      dropId: string;
      sessionId: string;
      deliveryId?: number;
      metadataId?: number;
      metadataIds?: number[];
      receiptTx?: string | null;
    }
  | {
      status: 'failed';
      dropId: string;
      sessionId: string;
      error: unknown;
    }
  | {
      status: 'ignored';
      dropId: string;
      sessionId: string;
      reason: StripeCheckoutFulfillmentSkippedReason;
    };

export type StripeCheckoutDropRuntime = {
  dropId: string;
  cluster: SolanaCluster;
  itemsPerBox: number;
  maxSupply?: number;
  boxMinterProgramId: PublicKey;
  boxMinterConfigPda: PublicKey;
  collectionMint: PublicKey;
  receiptsMerkleTree: PublicKey;
  receiptsMerkleTreeStr?: string;
  config: {
    collectionName?: string;
    displayName?: string;
    dropFamily: DropFamily;
    namePrefix?: string;
    mintSelection?: MintSelectionConfig;
    salesMode?: DropSalesMode;
    stripeCheckoutEnabled?: boolean;
    stripeLiveUnitAmountCents?: number;
    stripeProductTaxCode?: string;
  };
};

export type StripeCheckoutPackStatusRuntime = Pick<
  StripeCheckoutDropRuntime,
  'dropId' | 'cluster' | 'itemsPerBox' | 'maxSupply'
>;

type StripeCheckoutPackStatusCounter<Runtime extends StripeCheckoutPackStatusRuntime> = (params: {
  dropRuntime: Runtime;
  orderHashHex: string;
  quantity: number;
  deliveryId: number;
  checkoutSessionId: string;
}) => Promise<void>;

type StripeCheckoutPackStatusRepair<Runtime extends StripeCheckoutPackStatusRuntime> = (params: {
  dropRuntime: Runtime;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  sessionId: string;
}) => Promise<void>;

export class StripeCheckoutPackStatusProjectionError extends Error {
  constructor(readonly cause: unknown) {
    super('Stripe checkout pack-status projection failed');
    this.name = 'StripeCheckoutPackStatusProjectionError';
  }
}

export type StripeCheckoutKind = SharedStripeCheckoutKind;

type DropRuntimeDeps<Runtime extends StripeCheckoutDropRuntime> = {
  requireDropId: (rawDropId: unknown) => string;
  getDropRuntime: (dropId: string) => Runtime;
};

export type StripeCheckoutFlowDeps<
  Runtime extends StripeCheckoutDropRuntime,
  Config extends StripeCheckoutOnchainConfig,
> = DropRuntimeDeps<Runtime> & AdminDeliveryOrderDependencies<Runtime, Config> & {
  encryptAddress: (plaintext: string) => StripeAddressEncryptionResult | null;
  normalizeCountryCode: (country?: string) => string;
  isAlreadyExistsError: (err: unknown) => boolean;
  summarizeError: (err: unknown) => unknown;
  resolveWalletOwner?: (authSubject: string) => Promise<string | null>;
  countPackStatus?: StripeCheckoutPackStatusCounter<Runtime>;
  repairPackStatus?: StripeCheckoutPackStatusRepair<Runtime>;
  logPackStatusError?: (entry: Record<string, unknown>) => void;
};

const STRIPE_CHECKOUT_SESSION_ID_RE = /^[A-Za-z0-9_:-]{4,256}$/;
const STRIPE_CHECKOUT_PROVIDER_TIMEOUT_MS = 30_000;
const STRIPE_CHECKOUT_PROVIDER_MAX_NETWORK_RETRIES = 0;
const STRIPE_CHECKOUT_PROVIDER_REQUEST_OPTIONS: Stripe.RequestOptions = {
  maxNetworkRetries: STRIPE_CHECKOUT_PROVIDER_MAX_NETWORK_RETRIES,
  timeout: STRIPE_CHECKOUT_PROVIDER_TIMEOUT_MS,
};

export function stripeApiKeysForMode(apiKeys: readonly string[], mode: StripeApiMode): string[] {
  const keys = selectStripeApiKeys(apiKeys, mode);
  if (keys.length === 0) throw new StripeCheckoutFulfillmentError('failed-precondition', `Stripe ${mode} key is not configured.`);
  return keys;
}

export function stripeApiModeForCluster(cluster: SolanaCluster): StripeApiMode {
  const mode = stripeCheckoutModeForCluster(cluster);
  if (mode) return mode;
  throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout is only enabled for devnet and mainnet drops.');
}

function requireStripeCheckoutSessionId(rawSessionId: unknown): string {
  const sessionId = String(rawSessionId || '').trim();
  if (!STRIPE_CHECKOUT_SESSION_ID_RE.test(sessionId)) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout session id is invalid');
  }
  return sessionId;
}

function normalizeSizeStripeVariantKey(
  dropRuntime: StripeCheckoutDropRuntime,
  variantKey: string | undefined,
): string | undefined {
  const value = String(variantKey || '').trim();
  if (!value) return undefined;
  const selection = dropRuntime.config.mintSelection;
  if (selection?.kind !== 'size') {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout requires size variant minting.');
  }
  try {
    return selection.options[resolveMintSelectionVariantIndex(selection, value)].key;
  } catch {
    throw new StripeCheckoutFulfillmentError('invalid-argument', 'Invalid variantKey');
  }
}

export function stripeCheckoutKindForDrop(dropRuntime: StripeCheckoutDropRuntime): StripeCheckoutKind {
  const checkoutKind = classifyStripeCheckoutKind({
    itemsPerBox: dropRuntime.itemsPerBox,
    mintSelection: dropRuntime.config.mintSelection,
    salesMode: dropRuntime.config.salesMode,
  });
  if (checkoutKind) return checkoutKind;
  throw new StripeCheckoutFulfillmentError(
    'failed-precondition',
    'Stripe checkout is only enabled for direct-delivery size drops, receipt-only drops, or standard pack drops.',
  );
}

function normalizeStripeCheckoutVariantKey(
  dropRuntime: StripeCheckoutDropRuntime,
  rawVariantKey: string | undefined,
  checkoutKind: StripeCheckoutKind,
): string | undefined {
  const raw = String(rawVariantKey || '').trim();
  if (checkoutKind !== 'size_variant') {
    if (raw) throw new StripeCheckoutFulfillmentError('invalid-argument', 'variantKey is only supported for size Stripe checkout.');
    return undefined;
  }

  const variantKey = normalizeSizeStripeVariantKey(dropRuntime, raw);
  if (!variantKey) throw new StripeCheckoutFulfillmentError('invalid-argument', 'variantKey is required for Stripe checkout.');
  return variantKey;
}

export async function fetchStripeCheckoutLineItems(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  signal?: AbortSignal,
) {
  if (!session.id) throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout session id is missing');
  signal?.throwIfAborted();
  const lineItems = await stripe.checkout.sessions.listLineItems(
    session.id,
    { limit: 10, expand: ['data.price'] },
    STRIPE_CHECKOUT_PROVIDER_REQUEST_OPTIONS,
  );
  signal?.throwIfAborted();
  return lineItems;
}

export async function fetchStripeCheckoutSession(
  sessionId: string,
  apiKeys: readonly string[],
  mode: StripeApiMode,
  signal?: AbortSignal,
): Promise<{
  session: Stripe.Checkout.Session;
  stripe: Stripe;
}> {
  const normalizedSessionId = requireStripeCheckoutSessionId(sessionId);
  const keys = stripeApiKeysForMode(apiKeys, mode);
  let lastCredentialError: unknown;
  for (const apiKey of keys) {
    try {
      signal?.throwIfAborted();
      const stripe = await stripeClientForKey(apiKey, mode);
      signal?.throwIfAborted();
      const session = await stripe.checkout.sessions.retrieve(
        normalizedSessionId,
        {},
        STRIPE_CHECKOUT_PROVIDER_REQUEST_OPTIONS,
      );
      signal?.throwIfAborted();
      return { session, stripe };
    } catch (err) {
      if (!isStripeCredentialError(err)) throw err;
      lastCredentialError = err;
    }
  }
  throw new StripeCheckoutFulfillmentError('failed-precondition', `Stripe ${mode} key was rejected by Stripe.`, {
    mode,
    configuredKeyKinds: keys.map(stripeApiKeyKindForLog),
    stripeError: stripeCredentialErrorSummary(lastCredentialError),
  });
}

function requireStripeOffchainAddressSnapshot(params: {
  session: Stripe.Checkout.Session;
  encryptAddress: (plaintext: string) => StripeAddressEncryptionResult | null;
  normalizeCountryCode: (country?: string) => string;
  dropFamily: DropFamily;
}): Record<string, unknown> {
  try {
    return buildStripeOffchainAddressSnapshot(params);
  } catch (err) {
    if (err instanceof StripeCheckoutFulfillmentError) throw err;
    throw new StripeCheckoutFulfillmentError('failed-precondition', err instanceof Error ? err.message : String(err), {
      sessionId: params.session.id,
    });
  }
}

function requireStripeCheckoutFulfillmentContext<Runtime extends StripeCheckoutDropRuntime>(
  session: Stripe.Checkout.Session,
  deps: DropRuntimeDeps<Runtime>,
): { dropId: string; sessionId: string; dropRuntime: Runtime; checkoutKind: StripeCheckoutKind; variantKey?: string } {
  const sessionId = requireStripeCheckoutSessionId(session.id);
  if (!isStripeOffchainFulfillmentSession(session)) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout session is not app-created off-chain fulfillment', {
      sessionId,
    });
  }

  const dropIdRaw = session.metadata?.dropId;
  const variantKeyRaw = session.metadata?.variantKey;
  if (!dropIdRaw) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout session is missing off-chain fulfillment metadata', {
      sessionId,
    });
  }

  const dropId = deps.requireDropId(dropIdRaw);
  const dropRuntime = deps.getDropRuntime(dropId);
  const checkoutKind = stripeCheckoutKindForDrop(dropRuntime);
  const variantKey = normalizeStripeCheckoutVariantKey(dropRuntime, variantKeyRaw, checkoutKind);
  return { dropId, sessionId, dropRuntime, checkoutKind, ...(variantKey ? { variantKey } : {}) };
}

export async function createOrGetStripeOffchainDeliveryOrder<Runtime extends StripeCheckoutPackStatusRuntime = StripeCheckoutPackStatusRuntime>(params: {
  commerce: StripeCheckoutCommerceContext;
  dropRuntime?: Runtime;
  order: StripeOffchainDeliveryOrderDraft;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  isAlreadyExistsError: (err: unknown) => boolean;
  processingAttemptId?: string;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
  countPackStatus?: StripeCheckoutPackStatusCounter<Runtime>;
  logPackStatusError?: (entry: Record<string, unknown>) => void;
}): Promise<StripeOffchainDeliveryOrderResult> {
  const { commerce, order, checkoutKey } = params;
  const { dropId, orderHashHex } = order;
  if (params.dropRuntime && params.dropRuntime.dropId !== dropId) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout drop runtime does not match the delivery order drop.', {
      orderDropId: dropId,
      runtimeDropId: params.dropRuntime.dropId,
    });
  }
  const metadataIds = normalizedMetadataIds(order.metadataIds, order.metadataId);
  const quantity = normalizeStripeCheckoutQuantity(metadataIds.length);
  const MAX_DELIVERY_ID_ATTEMPTS = 16;
  const MAX_CLAIM_CODE_ATTEMPTS = 40;
  const maxAttempts = MAX_DELIVERY_ID_ATTEMPTS * MAX_CLAIM_CODE_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const candidate = randomInt(1, 2 ** 31);
    const claimCodes = order.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE ? [] : generateUniqueStripeReceiptClaimCodes(quantity);

    try {
      const result = await publishStripeOffchainDeliveryOrder({
        commerce,
        order,
        checkoutKey,
        deliveryId: candidate,
        claimCodes,
        processingAttemptId: params.processingAttemptId,
        fulfillmentCompletionFields: params.fulfillmentCompletionFields,
      });
      if (
        params.dropRuntime &&
        params.countPackStatus &&
        (result.checkoutStatus === 'fulfilled' || result.checkoutStatus === 'already_fulfilled') &&
        result.deliveryId
      ) {
        try {
          await params.countPackStatus({
            dropRuntime: params.dropRuntime,
            orderHashHex,
            quantity,
            deliveryId: result.deliveryId,
            checkoutSessionId: String(order.stripeSession.id || ''),
          });
        } catch (err) {
          params.logPackStatusError?.({
            event: 'stripe_checkout_pack_status_count_failed',
            dropId,
            orderHashHex,
            deliveryId: result.deliveryId,
            error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err),
          });
          throw new StripeCheckoutPackStatusProjectionError(err);
        }
      }
      return result;
    } catch (err) {
      if (params.isAlreadyExistsError(err)) continue;
      throw err;
    }
  }

  throw new StripeCheckoutFulfillmentError('unavailable', 'Failed to allocate off-chain delivery id or receipt claim code (try again)');
}

async function fulfillStripeCheckoutSession<
  Runtime extends StripeCheckoutDropRuntime,
  Config extends StripeCheckoutOnchainConfig,
>(params: {
  commerce: StripeCheckoutCommerceContext;
  session: Stripe.Checkout.Session;
  stripe: Stripe;
  checkout: ValidatedStripeCheckoutRecord;
  expectedDropId: string;
  expectedSessionId: string;
  expectedVariantKey?: string;
  processingAttemptId?: string;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
  deps: StripeCheckoutFlowDeps<Runtime, Config>;
}): Promise<{
  dropId: string;
  deliveryId?: number;
  metadataId?: number;
  metadataIds?: number[];
  receiptTx?: string | null;
}> {
  const { commerce, session, stripe, checkout, deps } = params;
  const sessionId = requireStripeCheckoutSessionId(session.id);
  if (sessionId !== params.expectedSessionId) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Fetched Stripe checkout session id does not match the pending fulfillment', {
      expectedSessionId: params.expectedSessionId,
      actualSessionId: sessionId,
    });
  }
  const metadataContext = requireStripeCheckoutFulfillmentContext(session, deps);
  const dropId = deps.requireDropId(params.expectedDropId);
  const dropRuntime = deps.getDropRuntime(dropId);
  const mode = stripeApiModeForCluster(dropRuntime.cluster);
  const expectedLivemode = mode === 'live';
  const checkoutKind = stripeCheckoutKindForDrop(dropRuntime);
  const variantKey = normalizeStripeCheckoutVariantKey(dropRuntime, params.expectedVariantKey, checkoutKind);
  if (metadataContext.dropId !== dropId || metadataContext.variantKey !== variantKey) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout metadata does not match the pending fulfillment', {
      sessionId,
      expectedDropId: dropId,
      actualDropId: metadataContext.dropId,
      expectedVariantKey: variantKey,
      actualVariantKey: metadataContext.variantKey,
    });
  }
  if (Boolean(session.livemode) !== expectedLivemode || checkout.livemode !== expectedLivemode) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe checkout mode does not match the drop cluster', {
      dropId,
      sessionId,
      cluster: dropRuntime.cluster,
      sessionLivemode: Boolean(session.livemode),
      checkoutLivemode: checkout.livemode,
    });
  }
  if (!dropRuntime.receiptsMerkleTreeStr) {
    throw new StripeCheckoutFulfillmentError('unavailable', 'Receipt cNFT tree is not configured', { dropId });
  }

  const variantIndex =
    checkoutKind === 'size_variant'
      ? resolveMintSelectionVariantIndex(dropRuntime.config.mintSelection, variantKey || '')
      : 0;
  const orderHash = stripeCheckoutSessionOrderHash(sessionId, Boolean(session.livemode));
  const orderHashHex = orderHash.toString('hex');
  const existingOrder = await fetchStripeOffchainDeliveryOrderMarker({ commerce, dropId, orderHashHex });
  if (existingOrder) {
    const markResult = await markStripeCheckoutFulfillmentFulfilled(commerce, checkout.key, {
      deliveryId: existingOrder.deliveryId,
      metadataId: existingOrder.metadataId,
      metadataIds: existingOrder.metadataIds,
      receiptTx: existingOrder.receiptTx,
      processingAttemptId: params.processingAttemptId,
      fulfillmentCompletionFields: params.fulfillmentCompletionFields,
    });
    if (markResult.status === 'stale_processing_attempt') {
      throw new StaleStripeCheckoutProcessingAttemptError();
    }
    return {
      dropId,
      deliveryId: existingOrder.deliveryId,
      metadataId: existingOrder.metadataId,
      metadataIds: existingOrder.metadataIds,
      receiptTx: existingOrder.receiptTx ?? null,
    };
  }

  const lineItems = await fetchStripeCheckoutLineItems(stripe, session, deps.signal);
  try {
    validateStripeCheckoutContract({
      session,
      lineItems,
      expectedUnitAmountCents: checkout.unitAmountCents,
      expectedQuantity: checkout.quantity,
      expectedCurrency: STRIPE_OFFCHAIN_CURRENCY,
      expectedLivemode,
    });
  } catch (err) {
    throw new StripeCheckoutFulfillmentError('failed-precondition', err instanceof Error ? err.message : String(err), {
      sessionId: session.id,
    });
  }
  const addressSnapshot = requireStripeOffchainAddressSnapshot({
    session,
    encryptAddress: deps.encryptAddress,
    normalizeCountryCode: deps.normalizeCountryCode,
    dropFamily: dropRuntime.config.dropFamily,
  });
  const { metadataId, metadataIds, receiptOwner, receiptTx } = await ensureAdminDeliveryOrder({
    dropId,
    dropRuntime,
    orderHash,
    variantIndex,
    quantity: checkout.quantity,
    deps,
  });
  const authSubject = checkout.ownerKind === STRIPE_CHECKOUT_OWNER_KIND_ANONYMOUS
    ? checkout.authSubject
    : undefined;
  const walletOwner = !authSubject || !deps.resolveWalletOwner
    ? null
    : await deps.resolveWalletOwner(authSubject);

  const order = await createOrGetStripeOffchainDeliveryOrder({
    commerce,
    dropRuntime,
    order: {
      dropId,
      orderHashHex,
      owner: walletOwner || checkout.owner,
      ownerKind: walletOwner ? STRIPE_CHECKOUT_OWNER_KIND_WALLET : checkout.ownerKind,
      ...(authSubject ? { authSubject } : {}),
      receiptOwner: receiptOwner.toBase58(),
      metadataId,
      metadataIds,
      ...(variantKey ? { variantKey } : {}),
      stripeSession: session,
      receiptTx,
      addressSnapshot,
    },
    checkoutKey: checkout.key,
    isAlreadyExistsError: deps.isAlreadyExistsError,
    processingAttemptId: params.processingAttemptId,
    fulfillmentCompletionFields: params.fulfillmentCompletionFields,
    countPackStatus: deps.countPackStatus,
    logPackStatusError: deps.logPackStatusError,
  });
  if (order.checkoutStatus === 'stale_processing_attempt') {
    throw new StaleStripeCheckoutProcessingAttemptError();
  }

  return {
    dropId,
    ...(order.deliveryId ? { deliveryId: order.deliveryId } : {}),
    metadataId,
    metadataIds,
    receiptTx,
  };
}

export async function processStripeCheckoutFulfillmentDocument<
  Runtime extends StripeCheckoutDropRuntime,
  Config extends StripeCheckoutOnchainConfig,
>(params: {
  commerce: StripeCheckoutCommerceContext;
  dropId: string;
  sessionId: string;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  apiKeys: readonly string[];
  deps: StripeCheckoutFlowDeps<Runtime, Config>;
  treatRetryableFailureAsTerminal?: boolean;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
}): Promise<StripeCheckoutFulfillmentProcessResult> {
  const { commerce, dropId, sessionId, checkoutKey, deps } = params;
  const dropRuntime = deps.getDropRuntime(dropId);
  const mode = stripeApiModeForCluster(dropRuntime.cluster);
  const expectedLivemode = mode === 'live';
  let checkoutSessionResult: Awaited<ReturnType<typeof fetchStripeCheckoutSession>> | undefined;
  return processStripeCheckoutFulfillmentOperation({
    ...params,
    expectedLivemode,
    fulfill: async (checkout, processingAttemptId) => {
      if (!checkoutSessionResult) {
        checkoutSessionResult = await fetchStripeCheckoutSession(sessionId, params.apiKeys, mode, deps.signal);
      }
      const { session, stripe } = checkoutSessionResult;
      return fulfillStripeCheckoutSession({
        commerce, session, stripe, checkout, expectedDropId: dropId, expectedSessionId: sessionId,
        expectedVariantKey: checkout.variantKey, processingAttemptId,
        fulfillmentCompletionFields: params.fulfillmentCompletionFields, deps,
      });
    },
    ...(deps.repairPackStatus ? { repairAlreadyFulfilled: () => deps.repairPackStatus!({ dropRuntime, checkoutKey, sessionId }) } : {}),
  });
}

export async function processStripeCheckoutFulfillmentOperation(params: {
  commerce: StripeCheckoutCommerceContext;
  dropId: string;
  sessionId: string;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  expectedLivemode: boolean;
  deps: { signal?: AbortSignal; summarizeError: (error: unknown) => unknown };
  treatRetryableFailureAsTerminal?: boolean;
  fulfill: (checkout: ValidatedStripeCheckoutRecord, processingAttemptId: string) => Promise<{
    dropId: string; deliveryId?: number; metadataId?: number; metadataIds?: number[]; receiptTx?: string | null;
  }>;
  repairAlreadyFulfilled?: () => Promise<void>;
}): Promise<StripeCheckoutFulfillmentProcessResult> {
  const { commerce, dropId, sessionId, checkoutKey, expectedLivemode, deps } = params;

  let started: StripeCheckoutFulfillmentStart;
  try {
    deps.signal?.throwIfAborted();
    started = await startStripeCheckoutFulfillmentDocument({ commerce, dropId, sessionId, checkoutKey, expectedLivemode });
  } catch (error) {
    const err = normalizeFulfillmentCancellation(error, deps.signal);
    if (isRetryableStripeCheckoutFulfillmentError(err) && (!params.treatRetryableFailureAsTerminal || err instanceof StripeCheckoutFulfillmentPendingError)) {
      throw err;
    }
    const markResult = await markStripeCheckoutFulfillmentFailed(commerce, checkoutKey, err, {
      summarizeError: deps.summarizeError,
      sessionIdentity: { dropId, sessionId },
    });
    if (markResult.status !== 'failed') {
      return { status: 'ignored', dropId, sessionId, reason: markResult.status };
    }
    return { status: 'failed', dropId, sessionId, error: deps.summarizeError(err) };
  }

  if (started.started === false) {
    if (started.reason === 'processing') {
      throw new StripeCheckoutFulfillmentError('aborted', 'Stripe checkout fulfillment processing lease is still active', {
        dropId,
        sessionId,
      });
    }
    if (started.reason === 'already_fulfilled' && params.repairAlreadyFulfilled) {
      await params.repairAlreadyFulfilled();
    }
    return { status: 'ignored', dropId, sessionId, reason: started.reason };
  }

  let fulfillmentAttempt = 0;
  try {
    const result = await runStripeCheckoutFulfillmentWithRetry(
      (attempt) => {
        fulfillmentAttempt = attempt;
        return params.fulfill(started.checkout, started.processingAttemptId);
      },
      {
        commerce,
        checkoutKey: started.checkoutKey,
        summarizeError: deps.summarizeError,
        processingAttemptId: started.processingAttemptId,
        signal: deps.signal,
      },
    );
    return { status: 'fulfilled', sessionId, ...result };
  } catch (error) {
    const err = normalizeFulfillmentCancellation(error, deps.signal);
    if (err instanceof StripeCheckoutPackStatusProjectionError) throw err;
    if (err instanceof StripeCheckoutProcessingAttemptOwnershipCheckError) {
      throw err;
    }
    if (err instanceof StaleStripeCheckoutProcessingAttemptError) {
      return { status: 'ignored', dropId, sessionId, reason: 'stale_processing_attempt' };
    }
    if (isRetryableStripeCheckoutFulfillmentError(err) && (!params.treatRetryableFailureAsTerminal || err instanceof StripeCheckoutFulfillmentPendingError)) {
      const releaseResult = await releaseStripeCheckoutFulfillmentForRetry(commerce, started.checkoutKey, err, {
        summarizeError: deps.summarizeError,
        processingAttemptId: started.processingAttemptId,
        attempt: fulfillmentAttempt,
      });
      if (releaseResult.status !== 'released') {
        return { status: 'ignored', dropId, sessionId, reason: releaseResult.status };
      }
      throw err;
    }
    const markResult = await markStripeCheckoutFulfillmentFailed(commerce, started.checkoutKey, err, {
      summarizeError: deps.summarizeError,
      sessionIdentity: { dropId, sessionId },
      processingAttemptId: started.processingAttemptId,
    });
    if (markResult.status !== 'failed') {
      return { status: 'ignored', dropId, sessionId, reason: markResult.status };
    }
    return { status: 'failed', dropId, sessionId, error: deps.summarizeError(err) };
  }
}
