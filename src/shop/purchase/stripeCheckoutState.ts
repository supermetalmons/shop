import {
  stripeCheckoutOperationAfterFailure,
  stripeCheckoutOperationWithCredential,
  type StripeCheckoutOperationState as Operation,
} from '../../api/commerce';
import { onlyFragmentChanged } from '../../navigation';

export type StripeCheckoutState =
  | { phase: 'idle'; attempt?: never; operation?: never }
  | { phase: 'retryable'; attempt?: never; operation: Operation; href: string }
  | { phase: 'preparing'; attempt: symbol; operation: Operation | null }
  | { phase: 'creating'; attempt: symbol; operation: Operation }
  | { phase: 'waiting' | 'redirecting'; attempt: symbol; operation: Operation; canStop: boolean };

export type CheckoutEvent =
  | { type: 'start'; attempt: symbol }
  | { type: 'navigate'; history: boolean; href: string }
  | { type: 'request'; attempt: symbol; operation: Operation }
  | { type: 'credential'; attempt: symbol; subject: string }
  | { type: 'wait' | 'redirect' | 'timeout' | 'leave'; attempt: symbol }
  | { type: 'stop' | 'interrupted'; attempt: symbol; href: string }
  | { type: 'failure'; attempt: symbol; href: string; error: unknown };

const idle = { phase: 'idle' } as const;

export function transitionCheckout(state: StripeCheckoutState, event: CheckoutEvent): StripeCheckoutState {
  if (event.type === 'start') {
    return state.attempt ? state : { phase: 'preparing', attempt: event.attempt, operation: state.operation ?? null };
  }
  if (event.type === 'navigate') {
    if (state.phase !== 'retryable') return state;
    return event.history && onlyFragmentChanged(state.href, event.href) ? { ...state, href: event.href } : idle;
  }
  // A retry can reuse the Stripe operation ID. Only the attempt owns callbacks.
  if (event.attempt !== state.attempt) return state;
  switch (event.type) {
    case 'request':
      return state.phase === 'preparing' ? { phase: 'creating', attempt: event.attempt, operation: event.operation } : state;
    case 'credential':
      return state.phase === 'creating'
        ? { ...state, operation: stripeCheckoutOperationWithCredential(state.operation, event.subject) } : state;
    case 'wait':
      return state.phase === 'creating' ? { ...state, phase: 'waiting', canStop: false } : state;
    case 'redirect':
      if (state.phase === 'waiting') return { ...state, phase: 'redirecting' };
      return state.phase === 'creating' ? { ...state, phase: 'redirecting', canStop: false } : state;
    case 'timeout':
      return state.phase === 'waiting' || state.phase === 'redirecting' ? { ...state, canStop: true } : state;
    case 'stop':
      if ((state.phase !== 'waiting' && state.phase !== 'redirecting') || !state.canStop) return state;
      return { phase: 'retryable', operation: state.operation, href: event.href };
    case 'interrupted':
      return state.phase === 'redirecting' ? { phase: 'retryable', operation: state.operation, href: event.href } : state;
    case 'failure': {
      const operation = stripeCheckoutOperationAfterFailure(state.operation, event.error);
      return operation ? { phase: 'retryable', operation, href: event.href } : idle;
    }
    case 'leave':
      return idle;
  }
}
