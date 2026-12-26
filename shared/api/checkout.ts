import type { StripeCheckoutSessionRequest, StripeCheckoutSessionResponse } from '../contracts.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, isDmxStripeSessionId } from '../ethereum/dmxStripe.ts';
import { isStorefrontOrigin } from '../storefrontOrigin.ts';
import { validatedRoute } from './validatedRoute.ts';
import { hasExactKeys, isRecord } from './validation.ts';

export function formatCheckoutReturn(url: URL, status: 'success' | 'cancel', sessionId = '{CHECKOUT_SESSION_ID}'): string {
  url.searchParams.set('stripe_checkout', status);
  url.searchParams.delete('session_id');
  if (status === 'success') url.searchParams.set('session_id', sessionId);
  return url.toString().replace('%7BCHECKOUT_SESSION_ID%7D', '{CHECKOUT_SESSION_ID}');
}

function checkoutSession(value: unknown, request?: StripeCheckoutSessionRequest): StripeCheckoutSessionResponse | null {
  if (!isRecord(value) || !hasExactKeys(value, ['id', 'url', 'livemode'])) return null;
  if (
    typeof value.id !== 'string' || !/^cs_(?:test|live)_[A-Za-z0-9_]+$/.test(value.id) ||
    typeof value.url !== 'string' || !value.url ||
    typeof value.livemode !== 'boolean'
  ) return null;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:') {
      if (url.protocol !== 'http:' || !isStorefrontOrigin(url.origin) || url.username || url.password ||
        request?.dropId !== DMX_MAINNET_STRIPE_DROP_ID || !request.returnUrl ||
        !value.livemode || !isDmxStripeSessionId(value.id, 1) ||
        value.url !== formatCheckoutReturn(new URL(request.returnUrl), 'success', value.id)) return null;
    }
  } catch {
    return null;
  }
  return { id: value.id, url: value.url, livemode: value.livemode };
}

export function decodeHostedCheckoutSession(value: unknown) {
  return checkoutSession(value);
}

export const checkoutRoute = validatedRoute('/checkout/session', (value, request: StripeCheckoutSessionRequest) =>
  checkoutSession(value, request), 35_000);
