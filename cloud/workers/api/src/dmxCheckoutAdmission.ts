import { toHex } from 'viem';
import v2 from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with { type: 'json' };
import {DMX_STRIPE_PRICE_CHANGED, isDmxStripeSessionId, parseDmxStripeIdentity, type DmxStripeCheckoutProduct} from '../../../../shared/ethereum/dmxStripe.js';
import {buildStripeCheckoutSessionMetadata, StripeCheckoutOperationUncertainError, StripeCheckoutSessionError, type DmxCheckoutReplayRequest} from '../../../../shared/stripeCheckoutSession.js';
import {D1CommerceRepository} from './commerceRepository.js';
import {CommerceRepositoryError} from './commerceRepositoryTypes.js';
import {dmxStripeAllocatorName} from './dmxStripeAllocation.js';
import type {DmxCheckoutReadiness} from './dmxStripeAllocationChain.js';
import {mainnetCheckoutPaused, type DmxStripeEnvironment} from './dmxStripeEnvironment.js';
import {EthereumApiError} from './ethereumError.js';
import {isRetryableStripeCheckoutFulfillmentError} from './stripeCheckout/retryPolicy.js';
import {fetchStripeCheckoutSession} from './stripeCheckout/service.js';
import {stripeKeysForMode} from './stripeProviderConfig.js';

type AdmissionEnv = DmxStripeEnvironment & Partial<Pick<Env, 'OPS_DB' | 'DMX_STRIPE_ALLOCATOR'>>;
type ReplayEnv = AdmissionEnv & Pick<Env, 'COMMERCE_DB' | 'STRIPE_SECRET_KEY' | 'STRIPE_RESTRICTED_KEY' | 'STRIPE_SECRET_KEY_LIVE' | 'STRIPE_RESTRICTED_KEY_LIVE'>;

export class DmxCheckoutPaused extends StripeCheckoutSessionError {
  constructor() {
    super('failed-precondition', 'DMX Stripe checkout is temporarily unavailable.');
  }
}

async function requireCheckoutOpen(env: AdmissionEnv, product: DmxStripeCheckoutProduct) {
  if (!product.enabled || await mainnetCheckoutPaused(env)) throw new DmxCheckoutPaused();
}

export class DmxCheckoutNotReady extends StripeCheckoutOperationUncertainError {
  constructor(reason: Extract<DmxCheckoutReadiness, {ready: false}>['reason']) {
    super(reason === 'funding' ? 'Card checkout is waiting for Ethereum gas funding.'
      : reason === 'fees' ? 'DMX allocation fees are temporarily too high.' : 'DMX allocation is temporarily unavailable.');
  }
}

export async function readDmxCheckoutAdmission<T>(product: DmxStripeCheckoutProduct, signal: AbortSignal, read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    if (product.chainId !== 1 || error instanceof StripeCheckoutOperationUncertainError) throw error;
    if ((error instanceof EthereumApiError || error instanceof StripeCheckoutSessionError) &&
      (error.code === 'failed-precondition' || error.code === 'invalid-argument')) {
      throw error instanceof StripeCheckoutSessionError ? error : new StripeCheckoutSessionError(error.code, error.message);
    }
    throw new StripeCheckoutOperationUncertainError('DMX checkout is temporarily unavailable.', error);
  }
}

export async function recoverDmxCheckout(env: ReplayEnv, input: DmxCheckoutReplayRequest, signal: AbortSignal, read = fetchStripeCheckoutSession) {
  const {product, identity, operationId, quantity, successUrl, cancelUrl} = input;
  const lookupFailed = (error: unknown): never => {
    signal.throwIfAborted();
    const retryable = error instanceof CommerceRepositoryError ? error.code === 'unavailable' : isRetryableStripeCheckoutFulfillmentError(error);
    if (retryable) throw new StripeCheckoutOperationUncertainError('Stripe checkout is temporarily unavailable.', error);
    throw error;
  };
  const record = await new D1CommerceRepository(env.COMMERCE_DB)
    .stripeCheckouts.getByOperation(product.dropId, identity.owner, operationId).catch(lookupFailed);
  if (!record) {
    await requireCheckoutOpen(env, product);
    return null;
  }
  const order = record.metadata;
  const dmx = parseDmxStripeIdentity(order.dmx);
  if (order.authSubject !== identity.authSubject || order.ownerKind !== identity.ownerKind || order.owner !== identity.owner ||
    order.operationId !== operationId || order.dropId !== product.dropId || order.sessionId !== record.key.documentId ||
    order.livemode !== true || !isDmxStripeSessionId(order.sessionId, 1) || order.quantity !== quantity ||
    dmx?.chainId !== 1 || dmx.collectionAddress !== product.collectionAddress ||
    (dmx.controllerAddress !== product.controllerAddress && dmx.controllerAddress !== v2.controller)) {
    throw new StripeCheckoutSessionError('failed-precondition', 'This checkout operation identifies a different card order.');
  }
  const {session} = await read(order.sessionId, stripeKeysForMode(env, 'live'), 'live', signal).catch(lookupFailed);
  const metadata = buildStripeCheckoutSessionMetadata({dropId: product.dropId, identity, quantity, dmx});
  if (session.id !== order.sessionId || session.livemode !== true || session.mode !== 'payment' ||
    session.client_reference_id !== `${operationId}:${identity.owner}:${product.dropId}`.slice(0, 200) ||
    session.success_url !== successUrl || session.cancel_url !== cancelUrl ||
    !Object.entries(metadata).every(([key, value]) => session.metadata?.[key] === value)) {
    throw new StripeCheckoutSessionError('failed-precondition', 'This checkout operation identifies a different card order.');
  }
  if (session.status === 'open' && session.url && new URL(session.url).protocol === 'https:') {
    if (dmx.controllerAddress !== product.controllerAddress) {
      throw new StripeCheckoutSessionError('failed-precondition', 'DMX Stripe checkout is unavailable.');
    }
    if (input.expectedUnitAmountCents !== undefined && input.expectedUnitAmountCents !== String(order.unitAmountCents)) {
      throw new StripeCheckoutSessionError('failed-precondition', DMX_STRIPE_PRICE_CHANGED);
    }
    await requireCheckoutOpen(env, product);
    return {id: session.id, url: session.url, livemode: true};
  }
  if (session.status === 'complete') {
    const url = new URL(successUrl);
    url.searchParams.set('session_id', session.id);
    return {id: session.id, url: url.toString(), livemode: true};
  }
  throw new StripeCheckoutSessionError('failed-precondition', 'This card checkout has expired. Choose Checkout again.');
}

export async function requireDmxAllocationGas(env: AdmissionEnv, product: DmxStripeCheckoutProduct, quantity: number) {
  const allocator = env.DMX_STRIPE_ALLOCATOR?.getByName(dmxStripeAllocatorName(1));
  if (!allocator) throw new DmxCheckoutNotReady('unavailable');
  const orderId = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const result = await allocator.checkoutReadiness({controllerAddress: product.controllerAddress, quantity, orderId});
  if (!result.ready) throw new DmxCheckoutNotReady(result.reason);
  await requireCheckoutOpen(env, product);
}
