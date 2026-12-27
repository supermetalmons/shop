import { useSyncExternalStore } from 'react';
import { isShipmentStripeSessionId } from '../../shared/shipmentHistory';
import { normalizePathname, replaceStripeReturnUrl, subscribeToNavigation } from '../navigation';

export type StripeCheckoutReturn =
  | { status: 'success'; sessionId: string }
  | { status: 'cancel'; operationId?: string }
  | { status: 'unverified_success' };

function stripeCheckoutStatus(params: URLSearchParams) {
  const status = params.get('stripe_checkout');
  return status === 'success' || status === 'cancel' ? status : null;
}

function pendingCheckoutPath() {
  const { pathname, search } = window.location;
  return search && stripeCheckoutStatus(new URLSearchParams(search)) ? normalizePathname(pathname) : null;
}

export function useStripeCheckoutPath() {
  return useSyncExternalStore(subscribeToNavigation, pendingCheckoutPath, () => null);
}

export function consumeStripeCheckoutReturnFromUrl(options?: { dmx: boolean }): StripeCheckoutReturn | null {
  if (typeof window === 'undefined') return null;
  const parsed = new URL(window.location.href);
  const status = stripeCheckoutStatus(parsed.searchParams);
  if (!status) return null;
  const sessions = parsed.searchParams.getAll('session_id');
  const sessionId = sessions.length === 1 ? sessions[0].trim() : undefined;
  const operationId = options?.dmx && parsed.searchParams.get('dmx_checkout');
  if (options?.dmx) parsed.searchParams.delete('dmx_checkout');
  parsed.searchParams.delete('stripe_checkout');
  parsed.searchParams.delete('session_id');
  replaceStripeReturnUrl(parsed);
  if (status === 'cancel') return operationId ? { status, operationId } : { status };
  return isShipmentStripeSessionId(sessionId) ? { status, sessionId } : { status: 'unverified_success' };
}
