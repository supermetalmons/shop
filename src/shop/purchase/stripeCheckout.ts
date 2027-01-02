import { type createStripeCheckoutSession, stripeCheckoutOperationState } from '../../api/commerce';
import { blockRouteReload } from '../../lib/routeLoading';
import { watchStripeRedirect } from '../../lib/stripeRedirect';
import { APP_NAVIGATION_EVENT, subscribeToNavigation, watchPurchaseDeparture } from '../../navigation';
import { transitionCheckout, type CheckoutEvent, type StripeCheckoutState } from './stripeCheckoutState';

type CreateSession = typeof createStripeCheckoutSession;
type CheckoutSession = Awaited<ReturnType<CreateSession>>;
type CheckoutLaunch = {
  authSubject: string | null;
  request: Parameters<CreateSession>[0];
  prepare?: () => Promise<void>;
  createSession: CreateSession;
  remember: (session: CheckoutSession, operationId: string, isActive: () => boolean) => void | Promise<void>;
  redirect: (session: CheckoutSession) => void;
};

const SHOW_STOP_WAITING_MS = 10_000;
type CheckoutView = { busy: boolean; stopWaiting?: () => void };
const ready: CheckoutView = { busy: false };
const busy: CheckoutView = { busy: true };

// Stopping a document redirect can also abort another drop's pending POST.
const pendingSessions = new Set<Promise<CheckoutSession>>();

export function createStripeCheckout(owner: 'drop' | 'storefront') {
  let state: StripeCheckoutState = { phase: 'idle' };
  let view: CheckoutView = ready;
  let notify: ((view: CheckoutView) => void) | undefined;
  let leaveAttempt: (() => void) | undefined;

  function attach(listener: (view: CheckoutView) => void) {
    notify = listener;
    listener(view);
    const unsubscribe = subscribeToNavigation(event => {
      state = transitionCheckout(state, { type: 'navigate', history: event.type === 'popstate', href: window.location.href });
    }, { skipInitialPageShow: true });
    return () => {
      notify = undefined;
      unsubscribe();
      if (owner === 'drop' && state.phase !== 'redirecting') leaveAttempt?.();
    };
  }

  async function launch({ authSubject, request, prepare, createSession, remember, redirect }: CheckoutLaunch) {
    if (!notify || state.attempt) return;
    const attempt = Symbol();
    const isCurrent = () => state.attempt === attempt;
    const unblockReload = blockRouteReload();
    const departure = watchPurchaseDeparture(
      event => leave(event.type === APP_NAVIGATION_EVENT),
      fragmentChanged => redirectWatch?.onSamePage(fragmentChanged),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelWait: (() => void) | undefined;
    let redirectWatch: ReturnType<typeof watchStripeRedirect> | undefined;
    const stoppable = { busy: true, stopWaiting };
    const send = (event: CheckoutEvent) => {
      const next = transitionCheckout(state, event);
      if (next === state) return false;
      state = next;
      const nextView = !next.attempt ? ready : 'canStop' in next && next.canStop ? stoppable : busy;
      if (!next.attempt) {
        leaveAttempt = undefined;
        clearTimeout(timer);
        cancelWait?.();
        departure.dispose();
        redirectWatch?.dispose();
      }
      if (view !== nextView) {
        view = nextView;
        notify?.(view);
      }
      return true;
    };
    function leave(stopRedirect = false) {
      if (send({ type: 'leave', attempt }) && stopRedirect) redirectWatch?.cancelRedirect();
    }
    function stopWaiting() {
      if (notify && send({ type: 'stop', attempt, href: window.location.href })) redirectWatch?.cancelRedirect();
    }

    const previous = state.operation ?? null;
    leaveAttempt = leave;
    send({ type: 'start', attempt });
    try {
      if (prepare) await prepare();
      if (!isCurrent()) return;
      const operation = stripeCheckoutOperationState(previous, request, authSubject);
      send({ type: 'request', attempt, operation });
      const recording = createSession(operation.request, operation.operationId, subject => {
        if (!send({ type: 'credential', attempt, subject })) throw new Error('Checkout cancelled.');
      }).then(async session => {
        await remember(session, operation.operationId, () => !!notify && isCurrent());
        return session;
      });
      pendingSessions.add(recording);
      const session = await recording.finally(() => pendingSessions.delete(recording));
      if (!isCurrent()) return;
      timer = setTimeout(() => send({ type: 'timeout', attempt }), SHOW_STOP_WAITING_MS);
      if (pendingSessions.size) {
        const cancelled = new Promise<void>(resolve => { cancelWait = resolve; });
        send({ type: 'wait', attempt });
        await Promise.race([Promise.allSettled(pendingSessions), cancelled]);
        cancelWait = undefined;
        if (!isCurrent()) return;
      }
      departure.stopWatchingDocument();
      redirectWatch = watchStripeRedirect(session.url, () => send({ type: 'interrupted', attempt, href: window.location.href }));
      send({ type: 'redirect', attempt });
      redirect(session);
    } catch (error) {
      if (send({ type: 'failure', attempt, error, href: window.location.href })) throw error;
    } finally {
      unblockReload();
    }
  }

  return { attach, launch, getView: () => view };
}
