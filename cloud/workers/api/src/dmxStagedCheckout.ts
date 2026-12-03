import { z } from 'zod';
import { createStripeCheckoutIdentity } from '../../../../shared/checkoutIdentity.js';
import { DMX_MAINNET_COLLECTION } from '../../../../shared/ethereum/dmxSale.js';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS, parseDmxStripeIdentity } from '../../../../shared/ethereum/dmxStripe.js';
import { buildStripeCheckoutSessionMetadata, normalizeStripeCheckoutReturnUrl, STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES } from '../../../../shared/stripeCheckoutSession.js';
import { D1CommerceRepository, commerceKeys } from './commerceRepository.js';
import { fetchStripeCheckoutLineItems, fetchStripeCheckoutSession } from './stripeCheckout/service.js';
import { stripeKeysForMode } from './stripeProviderConfig.js';

const dropId = DMX_MAINNET_STRIPE_DROP_ID;
const origin = 'https://mons.shop';
const requestSchema = z.object({
  action: z.enum(['inspect', 'expire']),
  subject: z.string().regex(/^anon:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  operationId: z.uuidv4(),
  sessionId: z.string().max(256).regex(/^cs_live_[A-Za-z0-9_]+$/),
}).strict();

export async function checkDmxStagedCheckout(env: Pick<Env, 'COMMERCE_DB' | 'ETHEREUM_DMX_MAINNET_SALE_ADDRESS' |
  'STRIPE_SECRET_KEY_LIVE' | 'STRIPE_RESTRICTED_KEY_LIVE'>, input: unknown,
  provider = {fetchSession: fetchStripeCheckoutSession, fetchLines: fetchStripeCheckoutLineItems}) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return {ok: false, reason: 'invalid-request'} as const;
  const {action, subject, operationId, sessionId} = parsed.data;
  const identity = createStripeCheckoutIdentity(subject);
  const returnUrl = `${origin}/${dropId}?dmx_checkout=${operationId}&dmx_smoke=1`;
  const signal = AbortSignal.timeout(55_000);
  try {
    const document = (await new D1CommerceRepository(env.COMMERCE_DB).get(commerceKeys.stripeCheckout(dropId, sessionId)))?.data;
    const dmx = parseDmxStripeIdentity(document?.dmx);
    if (!document || document.operationId !== operationId || document.sessionId !== sessionId || document.dropId !== dropId ||
      document.livemode !== true || document.ownerKind !== 'anonymous' || document.authSubject !== subject || document.owner !== identity.owner ||
      document.deliveryId != null || document.paymentStatus === 'paid' ||
      document.quantity !== 1 || dmx?.chainId !== 1 || dmx.collectionAddress !== DMX_MAINNET_COLLECTION ||
      dmx.controllerAddress !== env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS) return {ok: false, reason: 'checkout-identity-mismatch'} as const;
    const keys = stripeKeysForMode(env, 'live');
    const {session, stripe} = await provider.fetchSession(sessionId, keys, 'live', signal);
    const metadata = buildStripeCheckoutSessionMetadata({dropId, identity, quantity: 1, dmx});
    const returnMatches = (status: 'success' | 'cancel') =>
      session[`${status}_url`] === normalizeStripeCheckoutReturnUrl({requestOrigin: origin, rawReturnUrl: returnUrl, status});
    if (session.id !== sessionId || session.livemode !== true || session.mode !== 'payment' ||
      session.payment_status !== 'unpaid' || !['open', 'expired'].includes(session.status ?? '') ||
      session.client_reference_id !== `${operationId}:${identity.owner}:${dropId}` ||
      !Object.entries(metadata).every(([name, value]) => session.metadata?.[name] === value) ||
      !returnMatches('success') || !returnMatches('cancel')) return {ok: false, reason: 'provider-identity-mismatch'} as const;
    const lines = await provider.fetchLines(stripe, session, signal);
    const line = lines.data[0];
    const countries = session.shipping_address_collection?.allowed_countries ?? [];
    const settingsMatch = session.currency === 'usd' && session.amount_subtotal === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS &&
      session.automatic_tax.enabled === true && !lines.has_more && lines.data.length === 1 && line?.quantity === 1 &&
      line.price?.unit_amount === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS && line.price?.currency === 'usd' &&
      line.price.tax_behavior === 'exclusive' && document.unitAmountCents === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS &&
      countries.length === STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES.length && STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES.every(code => countries.includes(code));
    let status = session.status;
    if (action === 'expire' && status === 'open') {
      signal.throwIfAborted();
      const result = await stripe.checkout.sessions.expire(sessionId, {}, {idempotencyKey: `dmx-staged-expire:${operationId}`,
        maxNetworkRetries: 0, timeout: 20_000});
      if (result.id !== sessionId || result.livemode !== true || result.status !== 'expired' || result.payment_status !== 'unpaid')
        return {ok: false, reason: 'expiration-unconfirmed'} as const;
      status = result.status;
    }
    if (!settingsMatch) return {ok: false, reason: 'checkout-settings-mismatch'} as const;
    if (status !== 'open' && status !== 'expired') return {ok: false, reason: 'unexpected-checkout-status'} as const;
    return {ok: true, status, paymentStatus: 'unpaid', unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS, automaticTax: true,
      returnVerified: true, shippingVerified: true} as const;
  } catch {
    return {ok: false, reason: 'checkout-inspection-unavailable'} as const;
  }
}
