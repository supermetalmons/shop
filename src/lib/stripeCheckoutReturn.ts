export type StripeCheckoutReturn =
  | { status: 'success'; sessionId: string }
  | { status: 'cancel' | 'unverified_success'; sessionId?: undefined };

export function consumeStripeCheckoutReturnFromUrl(): StripeCheckoutReturn | null {
  if (typeof window === 'undefined') return null;
  const parsed = new URL(window.location.href);
  const status = parsed.searchParams.get('stripe_checkout');
  if (status !== 'success' && status !== 'cancel') return null;
  const sessionId = parsed.searchParams.get('session_id')?.trim() || '';
  parsed.searchParams.delete('stripe_checkout');
  parsed.searchParams.delete('session_id');
  window.history.replaceState(window.history.state, '', `${parsed.pathname}${parsed.search}${parsed.hash}`);
  if (status === 'success' && !sessionId) return { status: 'unverified_success' };
  return status === 'success' ? { status, sessionId } : { status };
}
