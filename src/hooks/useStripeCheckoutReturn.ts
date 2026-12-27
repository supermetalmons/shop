import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { isDmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import { completeStripeCheckoutMarker, loadStripeCheckoutMarkers, type StripeCheckoutMarker } from '../lib/stripeCheckoutMarkers';
import { consumeStripeCheckoutReturnFromUrl, useStripeCheckoutPath } from '../lib/stripeCheckoutReturn';

export const STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS = 2 * 60_000;
export type StripeCheckoutStatusHandler = (message: string | null) => void;

type CheckoutReturn = {
  attempt: string;
  sessionId: string;
  authSubject: string | null;
  pollUntil: number;
};

type ConfirmationOwner = { subject: string; wallet: string | null };

type ReturnState =
  | { phase: 'idle' }
  | { phase: 'checking' | 'unresolved' | 'background'; request: CheckoutReturn }
  | { phase: 'confirmed'; request: CheckoutReturn; owner: ConfirmationOwner };

type Options = {
  routePath?: string;
  authSubject: string | null;
  authReady: boolean;
  wallet: string | null;
  onMarkers: (markers: StripeCheckoutMarker[]) => void;
  onStatus: StripeCheckoutStatusHandler;
  onCompleted: (message: string) => void | (() => void);
};

function recoveryRequest(state: ReturnState) {
  if (!('request' in state) || (state.phase === 'confirmed' && state.owner.wallet !== null)) return;
  return state.request;
}

function matchesOwner(owner: ConfirmationOwner, subject: string | null, wallet: string | null) {
  return owner.subject === subject && (owner.wallet === null || owner.wallet === wallet);
}

export function useStripeCheckoutReturn({ routePath, authSubject, authReady, wallet, onMarkers, onStatus, onCompleted }: Options) {
  const checkoutPath = useStripeCheckoutPath();
  const [state, setState] = useState<ReturnState>({ phase: 'idle' });
  const pendingMarkers = useRef(new Map<string, number>());
  const noticeAttempt = useRef<string | null>(null);
  const completion = useRef<{ owner: ConfirmationOwner; dismiss: () => void } | null>(null);
  const showStatus = useEffectEvent(onStatus);
  const buyer = authReady ? authSubject : null;

  useLayoutEffect(() => {
    if (completion.current && !matchesOwner(completion.current.owner, authSubject, wallet)) {
      completion.current.dismiss();
      completion.current = null;
    }
    if (!checkoutPath || (routePath && checkoutPath !== routePath)) return;
    const dmx = isDmxStripeDropId(checkoutPath.slice(1));
    const result = dmx ? null : consumeStripeCheckoutReturnFromUrl();
    if (!dmx && !result) return;

    // A previous confirmation effect can still be queued in this commit.
    if (noticeAttempt.current) showStatus(null);
    noticeAttempt.current = null;
    completion.current?.dismiss();
    completion.current = null;
    if (result?.status !== 'success') {
      if (result?.status === 'unverified_success') {
        noticeAttempt.current = crypto.randomUUID();
        showStatus('Unable to verify this checkout. Check your email before retrying.');
      }
      setState(current => {
        const request = recoveryRequest(current);
        return request ? { phase: 'background', request } : { phase: 'idle' };
      });
      return;
    }
    const attempt = crypto.randomUUID();
    noticeAttempt.current = attempt;
    const { sessionId } = result;
    const returnedAt = Date.now();
    const marker = loadStripeCheckoutMarkers().find(entry => entry.sessionId === sessionId);
    if (marker) pendingMarkers.current.set(sessionId, returnedAt);
    setState({ phase: 'checking', request: {
      attempt, sessionId, authSubject: marker?.authSubject ?? buyer,
      pollUntil: returnedAt + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS,
    } });
  }, [checkoutPath, routePath, authSubject, buyer, wallet]);

  const request = recoveryRequest(state);
  useLayoutEffect(() => {
    if (!buyer || !request || request.authSubject) return;
    setState(current => 'request' in current && current.request === request
      ? { ...current, request: { ...request, authSubject: buyer } } : current);
  }, [buyer, request]);

  useEffect(() => {
    if (!authSubject) return;
    for (const [sessionId, returnedAt] of pendingMarkers.current) {
      const result = completeStripeCheckoutMarker({ sessionId, authSubject, completedAt: returnedAt });
      if (result.completed) onMarkers(result.markers);
      if (result.completed || !result.markers.some(marker => marker.sessionId === sessionId)) {
        pendingMarkers.current.delete(sessionId);
      }
    }
  }, [authSubject, state, onMarkers]);

  const active = request?.authSubject && request.authSubject === authSubject ? request : undefined;
  const phase = state.phase;
  const attempt = 'request' in state ? state.request.attempt : null;
  const pollUntil = request?.pollUntil ?? 0;
  const announceCompletion = useEffectEvent(() => {
    if (state.phase !== 'confirmed') return;
    showStatus(null);
    if (!matchesOwner(state.owner, authSubject, wallet)) return;
    const dismiss = onCompleted('Stripe checkout completed.');
    if (dismiss) completion.current = { owner: state.owner, dismiss };
  });
  useEffect(() => {
    if (!attempt || noticeAttempt.current !== attempt) return;
    if (phase === 'confirmed') {
      announceCompletion();
    } else if (phase === 'unresolved') {
      showStatus('Order confirmation is still pending. Check your email before retrying.');
    } else if (phase === 'checking') {
      const deadline = setTimeout(() => {
        setState(current => current.phase === 'checking' && current.request.attempt === attempt
          ? { ...current, phase: 'unresolved' } : current);
      }, Math.max(0, pollUntil - Date.now()));
      return () => clearTimeout(deadline);
    }
  }, [phase, attempt, pollUntil]);

  const confirm = useCallback((scope: 'wallet' | 'anonymous') => {
    if (!active || !authSubject || (scope === 'wallet' && !wallet)) return;
    const owner = { subject: authSubject, wallet: scope === 'wallet' ? wallet : null };
    setState(current => {
      if (recoveryRequest(current) !== active) return current;
      if (current.phase === 'confirmed' || current.phase === 'background') {
        return scope === 'wallet' ? { phase: 'idle' } : current;
      }
      return { phase: 'confirmed', request: active, owner };
    });
  }, [active, authSubject, wallet]);
  return { sessionId: active?.sessionId ?? null, pollUntil: active?.pollUntil ?? 0, attempt: active?.attempt, confirm };
}
