import { commerceRoutes } from '../../../../shared/api/commerce.js';
import bs58 from 'bs58';
import { decodeSolanaSigner } from './solanaSigner.js';
import Stripe from 'stripe';
import { getApiDrop } from './dropConfig.js';
import {
  ADDRESS_CIPHER_SECRET_KEY_LENGTH,
} from '../../../../shared/addressCipher.js';
import {
  BoxMinterConfigCodecError,
  decodeBoxMinterConfigData,
} from '../../../../shared/boxMinterConfigCodec.js';
import {
  StripeCheckoutOperationUncertainError,
  StripeCheckoutSessionError,
  createStripeCheckoutIdentity,
  createStripeCheckoutSessionCore,
  type StripeCheckoutCreatedDocument,
  type StripeCheckoutOnchainConfig,
  type StripeCheckoutProviderRequest,
  type StripeCheckoutProviderResponse,
  type StripeCheckoutSessionDrop,
  type StripeCheckoutProduct,
} from '../../../../shared/stripeCheckoutSession.js';
import { DMX_STRIPE_QUOTE_HEADER, dmxStripeChainIdForDropId, isDmxStripeDropId, type DmxStripeChainId, type DmxStripeCheckoutProduct } from '../../../../shared/ethereum/dmxStripe.js';
import { dmxStripeProduct, dmxStripeSettings, type DmxStripeEnvironment } from './dmxStripeEnvironment.js';
import { DmxCheckoutNotReady, DmxCheckoutPaused, readDmxCheckoutAdmission, recoverDmxCheckout, requireDmxAllocationGas } from './dmxCheckoutAdmission.js';
import { isRetryableStripeCheckoutFulfillmentError } from './stripeCheckout/retryPolicy.js';
import { DMX_SEPOLIA_SALE_RELAYER } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { assertDmxGuestSubject, verifyDmxGuestRequestIdentity } from './requestIdentity.js';
import { saleConfig, readDmxSaleConfig } from './dmxSaleState.js';
import { ethereumCallBatch, withEthereumReadProvider } from './ethereumRuntime.js';
import type { EthereumProviderEnvironment } from './ethereumProvider.js';
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.js';
import {
  STRIPE_CHECKOUT_OPERATION_HEADER,
  STRIPE_CHECKOUT_RETRY_HEADER,
  STRIPE_CHECKOUT_RETRY_SAME_OPERATION,
} from '../../../../shared/contracts.js';
import type { StripeCheckoutMode } from '../../../../shared/stripeCheckoutCore.js';
import {
  isStripeCredentialError,
  STRIPE_API_VERSION,
  stripeApiKeyKindForLog,
  stripeCredentialErrorSummary,
  stripeKeysForMode,
} from './stripeProviderConfig.js';
import {
  type RequestAuthContext,
  RequestIdentityError,
  verifyRequestIdentity,
  type RequestIdentity,
} from './requestIdentity.js';
import { resolveD1AuthWalletBinding } from './authWalletBindingD1.js';
import { type ProfileProviderFetch } from './boundedResponse.js';
import {
  isRequestCancellationError,
  raceReadWithSignal,
  raceWithSignal,
  readBoundedRequestJson,
  runCriticalRequestOperation,
} from './boundedRequest.js';
import { classifyAuthenticatedRequestError, requestIdentityErrorDetails, withAuthenticatedRequest } from './authenticatedRequest.js';
import { isRecord, ProfileReadError } from './dataAccess.js';
import {
  D1CommerceRepository,
} from './commerceRepository.js';
import {
  createStripeCheckoutDocument,
  stripeCheckoutCreateInput,
  stripeCheckoutKeyFromPath,
} from './stripeCheckout/sessionStore.js';
import {
  rethrowDeferredWorkRegistrationError,
  type DeferredWork,
} from './deferredWork.js';
import {
  apiErrorBody,
  httpStatusForApiErrorCode,
  jsonResponse,
  type ApiErrorLike,
} from './httpResponse.js';
import {
  createSolanaProvider,
  parseSolanaRpcAccount,
  SolanaProviderError,
  type SolanaRetryPolicy,
} from './solanaProvider.js';

export const STRIPE_CHECKOUT_SESSION_PATH = commerceRoutes.checkout.path;

const CHECKOUT_REQUEST_MAX_BYTES = 4 * 1024;
const CHECKOUT_PROVIDER_MAX_BYTES = 256 * 1024;
const CHECKOUT_TIMEOUT_MS = 30_000;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

type CheckoutEnv = Pick<Env,
  | 'ADDRESS_DECRYPTION_SECRET'
  | 'COSIGNER_SECRET'
  | 'HELIUS_API_KEY'
  | 'STRIPE_RESTRICTED_KEY'
  | 'STRIPE_RESTRICTED_KEY_LIVE'
  | 'STRIPE_SECRET_KEY'
  | 'STRIPE_SECRET_KEY_LIVE'
> & Pick<Env, 'COMMERCE_DB'> & Partial<Pick<Env, 'OPS_DB' | 'DMX_STRIPE_ALLOCATOR'>> &
  EthereumProviderEnvironment & DmxStripeEnvironment;

type StripeCheckoutMetrics = {
  upstreamCalls: number;
  providerDurationMs: number;
};

export type StripeCheckoutResult = {
  response: Response;
  metrics: StripeCheckoutMetrics;
  authOutcome: 'accepted' | 'rejected' | 'provider-failure';
  dropId?: string;
  mode?: StripeCheckoutMode;
};

type CheckoutDependencies = {
  defer: DeferredWork;
  nowMs: () => number;
  providerFetch: ProfileProviderFetch;
  timeoutMs: number;
  verifyIdentity: typeof verifyRequestIdentity;
  createProviderSession?: (
    request: StripeCheckoutProviderRequest,
    mode: StripeCheckoutMode,
    env: CheckoutEnv,
    providerFetch: ProfileProviderFetch,
    signal: AbortSignal,
  ) => Promise<StripeCheckoutProviderResponse>;
  getDrop?: (dropId: string) => StripeCheckoutProduct | undefined;
  loadOnchainConfig?: (drop: StripeCheckoutSessionDrop) => Promise<StripeCheckoutOnchainConfig>;
  requireFulfillmentPrerequisites?: (config: StripeCheckoutOnchainConfig) => void;
  loadDmxSaleConfig?: (product: DmxStripeCheckoutProduct) => Promise<{ saleOpen: boolean; remaining: number; maxQuantity: number }>;
  requireDmxFulfillmentPrerequisites?: (product: DmxStripeCheckoutProduct) => void;
  persistCheckout?: (path: string, document: StripeCheckoutCreatedDocument) => Promise<void>;
  resolveAuthWalletBinding: typeof resolveD1AuthWalletBinding;
};

const defaultDependencies: CheckoutDependencies = {
  defer: () => undefined,
  nowMs: () => Date.now(),
  providerFetch: (input, init) => fetch(input, init),
  resolveAuthWalletBinding: resolveD1AuthWalletBinding,
  timeoutMs: CHECKOUT_TIMEOUT_MS,
  verifyIdentity: verifyRequestIdentity,
};

function checkoutErrorResponse(error: ApiErrorLike, retrySameOperation = false): Response {
  const response = jsonResponse(
    apiErrorBody(error),
    httpStatusForApiErrorCode(error.code, error instanceof DmxCheckoutNotReady ? 503 : 502),
  );
  if (retrySameOperation || error instanceof DmxCheckoutPaused) {
    response.headers.set(STRIPE_CHECKOUT_RETRY_HEADER, STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
  }
  return response;
}

function errorContainsCause(
  error: unknown,
  cause: unknown,
  seen = new Set<object>(),
  depth = 0,
): boolean {
  if (error === cause) return true;
  if (depth >= 5 || typeof error !== 'object' || error === null || seen.has(error)) return false;
  seen.add(error);
  const record = error as Record<string, unknown>;
  return ['cause', 'detail', 'exception', 'raw'].some((key) => (
    errorContainsCause(record[key], cause, seen, depth + 1)
  ));
}

function isNestedSignalCancellationError(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted && errorContainsCause(error, signal.reason);
}

function checkoutDrop(dropId: string): StripeCheckoutSessionDrop | undefined {
  const drop = getApiDrop(dropId);
  if (!drop) return undefined;
  return {
    dropId: drop.dropId,
    solanaCluster: drop.solanaCluster,
    dropFamily: drop.dropFamily,
    collectionName: drop.collectionName,
    ...(drop.displayName ? { displayName: drop.displayName } : {}),
    ...(drop.salesMode ? { salesMode: drop.salesMode } : {}),
    ...(drop.mintSelection ? { mintSelection: drop.mintSelection } : {}),
    ...(drop.stripeCheckoutEnabled === undefined ? {} : { stripeCheckoutEnabled: drop.stripeCheckoutEnabled }),
    ...(drop.stripeLiveUnitAmountCents === undefined ? {} : { stripeLiveUnitAmountCents: drop.stripeLiveUnitAmountCents }),
    ...(drop.stripeProductTaxCode ? { stripeProductTaxCode: drop.stripeProductTaxCode } : {}),
    itemsPerBox: drop.itemsPerBox,
    namePrefix: drop.namePrefix,
    boxMinterProgramId: drop.boxMinterProgramId,
    ...(drop.boxMinterConfigPda ? { boxMinterConfigPda: drop.boxMinterConfigPda } : {}),
    collectionMint: drop.collectionMint,
    receiptsMerkleTree: drop.receiptsMerkleTree,
  };
}

const CHECKOUT_CONFIG_RETRY_POLICY: SolanaRetryPolicy = {
  attempts: 2,
  delayMs: () => 100,
  shouldRetry: (error) => (error.kind === 'network' && error.bodyFailure === undefined) || (
    error.kind === 'http' && error.status !== undefined && TRANSIENT_HTTP_STATUSES.has(error.status)
  ),
};

async function fetchOnchainConfig(
  drop: StripeCheckoutSessionDrop,
  apiKey: string,
  providerFetch: ProfileProviderFetch,
  signal: AbortSignal,
): Promise<StripeCheckoutOnchainConfig> {
  const configPda = String(drop.boxMinterConfigPda || '').trim();
  if (!configPda) {
    throw new StripeCheckoutSessionError('failed-precondition', 'Box minter config PDA is not configured.');
  }
  const provider = createSolanaProvider({
    apiKey,
    attemptTimeoutMs: null,
    cluster: drop.solanaCluster,
    fetch: providerFetch,
    maxResponseBytes: CHECKOUT_PROVIDER_MAX_BYTES,
    requestId: () => 'stripe-checkout-config',
    retry: CHECKOUT_CONFIG_RETRY_POLICY,
    signal,
  });
  let result: unknown;
  try {
    result = await provider.rpc('getAccountInfo', [
      configPda,
      { commitment: 'confirmed', encoding: 'base64' },
    ], { errorMode: 'truthy', redirect: 'follow' });
  } catch (error) {
    if (isNestedSignalCancellationError(error, signal)) throw signal.reason;
    if (error instanceof SolanaProviderError && error.bodyFailure !== undefined) {
      throw new ProfileReadError('unavailable', 502, 'Profile data is temporarily unavailable.');
    }
    if (error instanceof SolanaProviderError && error.kind === 'invalid-response') {
      throw new StripeCheckoutSessionError('unavailable', 'On-chain checkout configuration returned an invalid response.');
    }
    throw new StripeCheckoutSessionError('unavailable', 'On-chain checkout configuration is temporarily unavailable.');
  }
  if (!isRecord(result)) {
    throw new StripeCheckoutSessionError('unavailable', 'On-chain checkout configuration returned an invalid response.');
  }
  const value = result.value;
  if (!isRecord(value) || value.owner !== drop.boxMinterProgramId || !Array.isArray(value.data)) {
    throw new StripeCheckoutSessionError('failed-precondition', 'Box minter config PDA is invalid.');
  }
  let accountData: Uint8Array;
  try {
    accountData = parseSolanaRpcAccount(value, { maxEncodedBytes: CHECKOUT_PROVIDER_MAX_BYTES }).data;
  } catch {
    throw new StripeCheckoutSessionError('unavailable', 'On-chain checkout configuration returned invalid data.');
  }
  let decoded;
  try {
    decoded = decodeBoxMinterConfigData(Buffer.from(accountData), { validateDiscriminator: true });
  } catch (error) {
    if (error instanceof BoxMinterConfigCodecError) {
      throw new StripeCheckoutSessionError('failed-precondition', error.message, error.details);
    }
    throw error;
  }
  return {
    admin: bs58.encode(decoded.admin),
    coreCollection: bs58.encode(decoded.coreCollection),
    maxSupply: decoded.maxSupply,
    maxPerTx: decoded.maxPerTx,
    itemsPerBox: decoded.itemsPerBox,
    minted: decoded.minted,
    started: decoded.started,
    mintVariantKind: decoded.mintVariantKind,
    mintVariantStartIds: decoded.mintVariantStartIds,
    mintVariantEndIds: decoded.mintVariantEndIds,
    mintVariantNextIds: decoded.mintVariantNextIds,
  };
}

export function requireFulfillmentPrerequisites(env: CheckoutEnv, config: StripeCheckoutOnchainConfig): void {
  const cosigner = decodeSolanaSigner(String(env.COSIGNER_SECRET || ''), () =>
    new StripeCheckoutSessionError('failed-precondition', 'COSIGNER_SECRET is not configured for Stripe checkout fulfillment'))
    .publicKey.toBase58();
  if (cosigner !== config.admin) {
    throw new StripeCheckoutSessionError('failed-precondition', 'COSIGNER_SECRET does not match on-chain admin', {
      expectedAdmin: config.admin,
      cosigner,
    });
  }
  requireAddressEncryption(env);
}

function requireAddressEncryption(env: Pick<CheckoutEnv, 'ADDRESS_DECRYPTION_SECRET'>): void {
  const addressKey = Buffer.from(String(env.ADDRESS_DECRYPTION_SECRET || '').trim(), 'base64');
  if (addressKey.length !== ADDRESS_CIPHER_SECRET_KEY_LENGTH) {
    throw new StripeCheckoutSessionError(
      'failed-precondition',
      'ADDRESS_DECRYPTION_SECRET is not configured correctly for Stripe checkout fulfillment',
    );
  }
}

function dmxAllocatorAddress(env: CheckoutEnv, chainId: DmxStripeChainId): string {
  try {
    if (!env.DMX_STRIPE_ALLOCATOR) throw new Error();
    const settings = dmxStripeSettings(env, chainId);
    const address = ethereumSignerAddress(settings.allocatorSecret?.trim() ?? '');
    if (chainId === 11155111 && address === DMX_SEPOLIA_SALE_RELAYER) throw new Error();
    const relayer = settings.relayerSecret?.trim();
    if (relayer && address === ethereumSignerAddress(relayer)) throw new Error();
    return address;
  } catch {
    throw new StripeCheckoutSessionError('failed-precondition', 'DMX card allocation is not configured.');
  }
}

function stripeSuccessBodyUncertain(error: unknown, status: number | undefined): boolean {
  const raw = error instanceof Stripe.errors.StripeAPIError && isRecord(error.raw)
    ? error.raw
    : null;
  return status !== undefined &&
    status >= 200 &&
    status < 300 &&
    raw !== null &&
    Object.hasOwn(raw, 'exception');
}

async function createStripeProviderSession(
  request: StripeCheckoutProviderRequest,
  mode: StripeCheckoutMode,
  env: CheckoutEnv,
  providerFetch: ProfileProviderFetch,
  signal: AbortSignal,
): Promise<StripeCheckoutProviderResponse> {
  const keys = stripeKeysForMode(env, mode);
  if (!keys.length) throw new StripeCheckoutSessionError('failed-precondition', `Stripe ${mode} key is not configured.`);
  let providerFailureRacingAbort: unknown;
  let settledProviderStatus: number | undefined;
  const stripeFetch: typeof fetch = async (input, init) => {
    settledProviderStatus = undefined;
    const stripeSignal = init?.signal;
    const combinedSignal = stripeSignal
      ? AbortSignal.any([signal, stripeSignal])
      : signal;
    try {
      combinedSignal.throwIfAborted();
      const response = await raceWithSignal(
        providerFetch(input, { ...init, signal: combinedSignal }),
        combinedSignal,
      );
      settledProviderStatus = response.status;
      return response;
    } catch (error) {
      if (isNestedSignalCancellationError(error, signal)) {
        const cancellation = new Error('Stripe request cancelled');
        Object.defineProperty(cancellation, 'cause', { value: signal.reason });
        throw cancellation;
      }
      if (signal.aborted && providerFailureRacingAbort === undefined) {
        providerFailureRacingAbort = error;
      }
      throw error;
    }
  };
  let lastCredentialError: unknown;
  for (const key of keys) {
    providerFailureRacingAbort = undefined;
    settledProviderStatus = undefined;
    try {
      if (signal.aborted) throw signal.reason;
      const stripe = new Stripe(key, {
        apiVersion: STRIPE_API_VERSION,
        httpClient: Stripe.createFetchHttpClient(stripeFetch),
        maxNetworkRetries: 1,
        timeout: 20_000,
      });
      if (signal.aborted) throw signal.reason;
      const session = await stripe.checkout.sessions.create({
        mode: request.mode,
        automatic_tax: { enabled: request.automaticTax },
        billing_address_collection: request.billingAddressCollection,
        success_url: request.successUrl,
        cancel_url: request.cancelUrl,
        client_reference_id: request.clientReferenceId,
        line_items: [{
          quantity: request.quantity,
          price_data: {
            currency: request.currency,
            unit_amount: request.unitAmountCents,
            tax_behavior: 'exclusive',
            product_data: { name: request.productName, tax_code: request.productTaxCode },
          },
        }],
        metadata: request.metadata,
        shipping_address_collection: { allowed_countries: [...request.allowedCountries] },
      }, { idempotencyKey: request.idempotencyKey });
      const id = typeof session.id === 'string' ? session.id : '';
      const url = typeof session.url === 'string' ? session.url : '';
      if (!/^cs_(?:test|live)_[A-Za-z0-9_]+$/.test(id) || !url) {
        throw new StripeCheckoutSessionError('unavailable', 'Stripe response did not include a checkout URL');
      }
      return { id, url, livemode: Boolean(session.livemode) };
    } catch (error) {
      const settledProviderFailure = settledProviderStatus !== undefined &&
        (settledProviderStatus < 200 || settledProviderStatus >= 300);
      if (
        providerFailureRacingAbort === undefined &&
        !settledProviderFailure &&
        isNestedSignalCancellationError(error, signal)
      ) {
        throw signal.reason;
      }
      if (error instanceof StripeCheckoutSessionError) throw error;
      if (!isStripeCredentialError(error)) {
        const record = isRecord(error) ? error : {};
        const raw = isRecord(record.raw) ? record.raw : {};
        console.warn({
          event: 'stripe_checkout_provider_error',
          mode,
          type: String(record.type || record.rawType || record.name || 'StripeProviderError'),
          statusCode: Number(record.statusCode ?? raw.statusCode) || undefined,
          code: typeof record.code === 'string' ? record.code : undefined,
        });
        const retryDmx = dmxStripeChainIdForDropId(request.metadata.dropId) === 1 &&
          isRetryableStripeCheckoutFulfillmentError({statusCode: settledProviderStatus});
        if (retryDmx || settledProviderStatus === 500 || stripeSuccessBodyUncertain(error, settledProviderStatus) ||
          (!settledProviderFailure && error instanceof Stripe.errors.StripeConnectionError)) {
          throw new StripeCheckoutOperationUncertainError('Stripe checkout is temporarily unavailable.', error);
        }
        throw new StripeCheckoutSessionError('unavailable', 'Stripe checkout is temporarily unavailable.');
      }
      lastCredentialError = error;
    }
  }
  throw new StripeCheckoutSessionError('failed-precondition', `Stripe ${mode} key was rejected by Stripe.`, {
    mode,
    configuredKeyKinds: keys.map(stripeApiKeyKindForLog),
    stripeError: stripeCredentialErrorSummary(lastCredentialError),
  });
}

export async function handleStripeCheckoutSession(
  request: Request,
  env: CheckoutEnv,
  authContext: RequestAuthContext = {},
  overrides: Partial<CheckoutDependencies> = {},
): Promise<StripeCheckoutResult> {
  const dependencies = { ...defaultDependencies, ...overrides };
  if (request.method !== 'POST') {
    await request.body?.cancel().catch(() => undefined);
    const response = checkoutErrorResponse(new StripeCheckoutSessionError('invalid-argument', 'Method not allowed.'));
    response.headers.set('Allow', 'POST, OPTIONS');
    return {
      response: new Response(response.body, { headers: response.headers, status: 405 }),
      metrics: { upstreamCalls: 0, providerDurationMs: 0 },
      authOutcome: 'rejected',
    };
  }
  return withAuthenticatedRequest<StripeCheckoutResult>(request, {
    authContext,
    opsDb: env.OPS_DB,
    timeoutMessage: 'Checkout request timed out',
    dependencies,
  }, async ({ deadline, metrics, trackedFetch, authenticate }) => {
    let identity: RequestIdentity | undefined;
    try {
      const body = await readBoundedRequestJson(request, {
        maxBytes: CHECKOUT_REQUEST_MAX_BYTES,
        signal: deadline.signal,
        createError: (failure) => new StripeCheckoutSessionError(
          'invalid-argument',
          failure === 'unsupported-media-type'
            ? 'Content-Type must be application/json.'
            : failure === 'too-large'
              ? 'Checkout request is too large.'
              : 'Invalid checkout request.',
        ),
      });
      const isDmx = isRecord(body) && typeof body.dropId === 'string' && isDmxStripeDropId(body.dropId.trim());
      identity = isDmx && !overrides.verifyIdentity
        ? await verifyDmxGuestRequestIdentity(request, env.OPS_DB, deadline.signal, dependencies.nowMs(), authContext)
        : await authenticate();
      if (isDmx) {
        if (identity.kind !== 'anonymous') throw new RequestIdentityError('invalid-token');
        assertDmxGuestSubject(request, identity.authSubject);
      }
      const heliusApiKey = String(env.HELIUS_API_KEY || '').trim();
      if (!isDmx && !heliusApiKey) {
        throw new StripeCheckoutSessionError('unavailable', 'Stripe checkout is temporarily unavailable.');
      }
      const resolvedWallet = isDmx ? null : identity.kind === 'staff-wallet'
        ? identity.wallet
        : env.OPS_DB
          ? (await raceReadWithSignal(
              dependencies.resolveAuthWalletBinding(
                env.OPS_DB,
                identity.authSubject,
                deadline.signal,
              ),
              deadline.signal,
            )).wallet
          : null;
      const result = await createStripeCheckoutSessionCore({
        identity: createStripeCheckoutIdentity(
          identity.kind === 'staff-wallet' ? identity.wallet : identity.authSubject,
          resolvedWallet || undefined,
        ),
        requestOrigin: request.headers.get('Origin') || undefined,
        allowedOrigins: request.headers.get('Origin') ? [request.headers.get('Origin')!] : [],
        body,
        operationId: request.headers.get(STRIPE_CHECKOUT_OPERATION_HEADER) || undefined,
        expectedUnitAmountCents: request.headers.get(DMX_STRIPE_QUOTE_HEADER) ?? undefined,
      }, {
        getDrop: dependencies.getDrop || ((dropId) => {
          const chainId = dmxStripeChainIdForDropId(dropId);
          return chainId === null ? checkoutDrop(dropId) : dmxStripeProduct(env, chainId) ?? undefined;
        }),
        loadOnchainConfig: dependencies.loadOnchainConfig ||
          ((drop) => fetchOnchainConfig(drop, heliusApiKey, trackedFetch, deadline.signal)),
        requireFulfillmentPrerequisites: dependencies.requireFulfillmentPrerequisites ||
          ((config) => requireFulfillmentPrerequisites(env, config)),
        loadDmxSaleConfig: product => readDmxCheckoutAdmission(product, deadline.signal, async () => {
          if (dependencies.loadDmxSaleConfig) return dependencies.loadDmxSaleConfig(product);
          const base = saleConfig({ ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: product.collectionAddress,
            ETHEREUM_DMX_MAINNET_SALE_ADDRESS: product.controllerAddress,
            ETHEREUM_DMX_MAINNET_SALE_VERSION: env.ETHEREUM_DMX_MAINNET_SALE_VERSION,
            ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: product.collectionAddress,
            ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS: product.controllerAddress }, product.chainId);
          return withEthereumReadProvider({ env: { ...env, ALCHEMY_MI_NOTE_API_KEY: env.ALCHEMY_MI_NOTE_API_KEY ?? '',
            ETHEREUM_111K_RPC_URL: env.ETHEREUM_111K_RPC_URL ?? '' }, signal: deadline.signal, fetch: trackedFetch,
            config: { chainId: product.chainId, contractAddress: product.collectionAddress, enabled: true } },
          async context => {
            const expectedOperator = dmxAllocatorAddress(env, product.chainId);
            const [config, [operator]] = await Promise.all([
              readDmxSaleConfig(context, base),
              ethereumCallBatch({ ...context, config: { ...context.config, contractAddress: product.controllerAddress } },
                [encodeCall('allocationOperator()', [], [])]),
            ]);
            if (config.controllerAddress !== product.controllerAddress) {
              throw new StripeCheckoutSessionError('failed-precondition', 'The active DMX sale does not match this checkout.');
            }
            if (decodeReturn(['address'], operator)[0] !== expectedOperator) {
              throw new StripeCheckoutSessionError('failed-precondition', 'DMX card allocator does not match the sale controller.');
            }
            return config;
          });
        }),
        requireDmxFulfillmentPrerequisites: dependencies.requireDmxFulfillmentPrerequisites || ((product) => {
          dmxAllocatorAddress(env, product.chainId);
          requireAddressEncryption(env);
        }),
        recoverDmxCheckout: input => recoverDmxCheckout(env, input, deadline.signal),
        requireDmxAllocationGas: (product, quantity) => readDmxCheckoutAdmission(product, deadline.signal,
          () => requireDmxAllocationGas(env, product, quantity)),
        createProviderSession: (providerRequest, mode) =>
          (dependencies.createProviderSession || createStripeProviderSession)(
            providerRequest,
            mode,
            env,
            trackedFetch,
            deadline.signal,
          ),
        persistCheckout: (path, document) => {
          return runCriticalRequestOperation(
            () => dependencies.persistCheckout
              ? dependencies.persistCheckout(path, document)
              : createStripeCheckoutDocument(
                  { repository: new D1CommerceRepository(env.COMMERCE_DB), nowMs: dependencies.nowMs() },
                  stripeCheckoutKeyFromPath(path),
                  stripeCheckoutCreateInput(document),
                ),
            { deadline, defer: dependencies.defer },
          );
        },
        nowMs: dependencies.nowMs,
      });
      return {
        response: jsonResponse(result.session, 200),
        metrics,
        authOutcome: 'accepted',
        dropId: result.dropId,
        mode: result.mode,
      };
    } catch (error) {
      rethrowDeferredWorkRegistrationError(error);
      if (isRequestCancellationError(request, error)) throw error;
      if (error instanceof RequestIdentityError) {
        const mapped = requestIdentityErrorDetails(error, {
          code: 'deadline-exceeded',
          message: 'Checkout request timed out.',
        });
        if (mapped.code === 'unauthenticated') {
          return {
            response: jsonResponse(apiErrorBody(mapped), 401),
            metrics,
            authOutcome: 'rejected',
          };
        }
        const checkoutError = new StripeCheckoutSessionError(mapped.code, mapped.message);
        return { response: checkoutErrorResponse(checkoutError), metrics, authOutcome: 'provider-failure' };
      }
      const timedOut = deadline.timedOut();
      const { error: checkoutError, authOutcome } = classifyAuthenticatedRequestError(error, {
        authenticated: Boolean(identity),
        fallbackAuthOutcome: timedOut ? undefined : 'provider-failure',
        timedOut,
        timeoutPrecedence: 'before-known-errors',
        timeoutMessage: 'Checkout request timed out.',
        internalMessage: 'Stripe checkout failed.',
        mapDomainError: (failure) => {
          if (failure instanceof StripeCheckoutOperationUncertainError) return { error: failure, authOutcome: 'provider-failure' };
          if (failure instanceof StripeCheckoutSessionError) {
            return {
              error: failure,
              authOutcome: failure.code === 'invalid-argument' || failure.code === 'failed-precondition'
                ? 'rejected' : 'provider-failure',
            };
          }
          if (failure instanceof ProfileReadError) {
            return {
              error: { code: 'unavailable', message: 'Stripe checkout is temporarily unavailable.' },
              authOutcome: 'provider-failure',
            };
          }
          return undefined;
        },
      });
      return {
        response: checkoutErrorResponse(checkoutError, timedOut || error instanceof StripeCheckoutOperationUncertainError),
        metrics,
        authOutcome,
      };
    }
  });
}
