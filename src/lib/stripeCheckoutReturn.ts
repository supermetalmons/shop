import { useSyncExternalStore } from 'react';
import { normalizePathname, subscribeToNavigation } from '../navigation';

export type StripeCheckoutReturn =
  | { status: 'success'; sessionId: string }
  | { status: 'cancel'; operationId?: string }
  | { status: 'unverified_success' };

const consumedEvent = 'mons:stripe-return-consumed';

function subscribe(listener: () => void) {
  const unsubscribe = subscribeToNavigation(listener);
  window.addEventListener(consumedEvent, listener);
  return () => {
    unsubscribe();
    window.removeEventListener(consumedEvent, listener);
  };
}

function stripeCheckoutStatus(params: URLSearchParams) {
  const status = params.get('stripe_checkout');
  return status === 'success' || status === 'cancel' ? status : null;
}

function pendingCheckoutPath() {
  const { pathname, search } = window.location;
  return search && stripeCheckoutStatus(new URLSearchParams(search)) ? normalizePathname(pathname) : null;
}

export function useStripeCheckoutPath() {
  return useSyncExternalStore(subscribe, pendingCheckoutPath, () => null);
}

export function consumeStripeCheckoutReturnFromUrl(options?: { dmx: boolean }): StripeCheckoutReturn | null {
  if (typeof window === 'undefined') return null;
  const parsed = new URL(window.location.href);
  const status = stripeCheckoutStatus(parsed.searchParams);
  if (!status) return null;
  const sessionId = parsed.searchParams.get('session_id')?.trim() || '';
  const operationId = options?.dmx && parsed.searchParams.get('dmx_checkout');
  if (options?.dmx) parsed.searchParams.delete('dmx_checkout');
  parsed.searchParams.delete('stripe_checkout');
  parsed.searchParams.delete('session_id');
  window.history.replaceState(window.history.state, '', `${parsed.pathname}${parsed.search}${parsed.hash}`);
  window.dispatchEvent(new window.Event(consumedEvent));
  if (status === 'cancel') return operationId ? { status, operationId } : { status };
  return sessionId ? { status, sessionId } : { status: 'unverified_success' };
}
