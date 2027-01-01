import type { StripeCheckoutReturn } from '../../lib/stripeCheckoutReturn';
import type { StripeRecoveryClock } from './stripeRecoveryRuntime';

export const STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS = 2 * 60_000;
export type StripeCheckoutStatusHandler = (message: string | null) => void;

type Buyer = {
  authSubject: string | null;
  authReady: boolean;
  wallet: string | null;
  onStatus: StripeCheckoutStatusHandler;
  onCompleted: (message: string) => void | (() => void);
};

type Attempt = {
  id: number;
  sessionId: string;
  subject: string | null;
  deadline: number;
  phase: 'checking' | 'unresolved' | 'background' | 'confirmed';
};

type Completion = { subject: string; wallet: string | null; dismiss?: () => void };

export function createStripeReturn(clock: StripeRecoveryClock) {
  let buyer: Buyer;
  let sequence = 0;
  let request: Attempt | null = null;
  let cancelDeadline: (() => void) | undefined;
  let completion: Completion | undefined;
  let hasNotice = false;

  function stop() {
    cancelDeadline?.();
    cancelDeadline = undefined;
  }

  function update(next: Buyer, result?: StripeCheckoutReturn | null, markerOwner?: string) {
    buyer = next;
    if (completion && (result || completion.subject !== buyer.authSubject ||
      (completion.wallet && completion.wallet !== buyer.wallet))) {
      const previous = completion;
      completion = undefined;
      previous.dismiss?.();
    }
    if (result) {
      stop();
      if (hasNotice) buyer.onStatus(null);
      hasNotice = result.status !== 'cancel';
      if (result.status === 'success') {
        request = { id: ++sequence, sessionId: result.sessionId, subject: markerOwner ?? null,
          deadline: clock.now() + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS, phase: 'checking' };
      } else {
        if (request) request.phase = 'background';
        if (result.status === 'unverified_success') {
          buyer.onStatus('Unable to verify this checkout. Check your email before retrying.');
        }
      }
    }
    if (request && !request.subject && buyer.authReady) request.subject = buyer.authSubject;
    if (request?.phase === 'checking' && !cancelDeadline) {
      const attempt = request;
      cancelDeadline = clock.schedule(() => {
        if (request !== attempt || attempt.phase !== 'checking') return;
        attempt.phase = 'unresolved';
        buyer.onStatus('Order confirmation is still pending. Check your email before retrying.');
      }, Math.max(0, attempt.deadline - clock.now()));
    }
  }

  function active() {
    return request?.subject && request.subject === buyer.authSubject ? request : null;
  }

  function confirm(scope: 'wallet' | 'anonymous') {
    const current = active();
    if (!current || !buyer.authSubject || (scope === 'wallet' && !buyer.wallet)) return;
    if (scope === 'wallet') request = null;
    if (current.phase === 'background' || current.phase === 'confirmed') return;
    current.phase = 'confirmed';
    stop();
    const notice: Completion = { subject: buyer.authSubject, wallet: scope === 'wallet' ? buyer.wallet : null };
    completion = notice;
    buyer.onStatus(null);
    if (completion !== notice) return;
    const dismiss = buyer.onCompleted('Stripe checkout completed.');
    if (!dismiss) return;
    if (completion === notice) notice.dismiss = dismiss;
    else dismiss();
  }

  return { update, active, confirm, stop };
}
