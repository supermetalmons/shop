import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  type createStripeCheckoutSession,
  stripeCheckoutOperationAfterFailure,
  stripeCheckoutOperationState,
  stripeCheckoutOperationWithCredential,
  type StripeCheckoutOperationState,
} from '../api/commerce';
import { blockRouteReload, markRouteLoadsInterrupted, trackDocumentRedirect } from '../lib/routeLoading';
import { APP_NAVIGATION_EVENT, onlyFragmentChanged, subscribeToNavigation, watchPurchaseDeparture } from '../navigation';

type CreateSession = typeof createStripeCheckoutSession;
type CheckoutSession = Awaited<ReturnType<CreateSession>>;
type CheckoutLaunch = {
  authSubject: string | null;
  request: Parameters<CreateSession>[0];
  prepare?: () => Promise<void>;
  createSession: CreateSession;
  remember: (session: CheckoutSession, operationId: string, active: boolean) => void;
  redirect: (session: CheckoutSession) => void;
};

type PendingCheckout = { stopWaiting?: () => void };
type CheckoutScope = {
  active: boolean;
  pending: PendingCheckout | null;
  operation: StripeCheckoutOperationState | null;
  retryHref?: string;
};

const SHOW_STOP_WAITING_MS = 10_000;

// window.stop() cancels every fetch in this document, including other drops' checkout requests.
const pendingSessions = new Set<Promise<CheckoutSession>>();

async function recordSession(request: Promise<CheckoutSession>, remember: (session: CheckoutSession) => void) {
  pendingSessions.add(request);
  try {
    const session = await request;
    remember(session);
    return session;
  } finally {
    pendingSessions.delete(request);
  }
}

function trackPendingImages() {
  const pending = new Map<HTMLImageElement, string>();
  const capture = () => {
    for (const image of document.images) {
      if (image.complete || image.srcset) continue;
      const src = image.getAttribute('src');
      if (src) pending.set(image, src);
    }
  };
  const retry = () => {
    for (const [image, src] of pending) {
      if (image.isConnected && image.complete && !image.naturalWidth && !image.srcset && image.getAttribute('src') === src) {
        image.src = src;
      }
    }
  };
  capture();
  return { capture, retry };
}

function watchStripeRedirect(url: string, onInterrupted: () => void) {
  const navigation = window.navigation;
  const target = new URL(url).href;
  const images = trackPendingImages();
  const endRedirect = trackDocumentRedirect();
  let signal: AbortSignal | undefined;
  let interruption: ReturnType<typeof setTimeout> | undefined;
  let historyEdit = false;
  const onEntryChange = (event: NavigationCurrentEntryChangeEvent) => {
    historyEdit = event.navigationType === 'push' || event.navigationType === 'replace';
    if (historyEdit) clearTimeout(interruption);
  };
  const interrupted = () => {
    onInterrupted();
    images.retry();
  };
  const onAbort = () => {
    markRouteLoadsInterrupted();
    images.capture();
    // History edits can abort the signal and emit popstate without stopping the document load.
    interruption = setTimeout(interrupted, 0);
  };
  const onNavigate = (event: NavigateEvent) => {
    if (event.destination.url !== target) return;
    signal = event.signal;
    signal.addEventListener('abort', onAbort, { once: true });
  };
  navigation?.addEventListener('navigate', onNavigate, { once: true });
  navigation?.addEventListener('currententrychange', onEntryChange);
  return {
    onSamePage(fragmentChanged: boolean) {
      if (navigation ? historyEdit : fragmentChanged) return;
      interrupted();
    },
    cancelRedirect() {
      images.capture();
      markRouteLoadsInterrupted();
      window.stop();
      queueMicrotask(images.retry);
    },
    dispose() {
      endRedirect();
      clearTimeout(interruption);
      navigation?.removeEventListener('navigate', onNavigate);
      navigation?.removeEventListener('currententrychange', onEntryChange);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export function useStripeCheckoutLaunch(activeDropId?: string) {
  const [pending, setPending] = useState<PendingCheckout | null>(null);
  const scope = useMemo<CheckoutScope>(() => ({ active: false, pending: null, operation: null }), [activeDropId]);
  useLayoutEffect(() => {
    scope.active = true;
    setPending(scope.pending);
    const unsubscribe = subscribeToNavigation(event => {
      if (scope.pending || !scope.operation) return;
      const previous = scope.retryHref;
      scope.retryHref = window.location.href;
      if (event.type === 'popstate' && onlyFragmentChanged(previous, scope.retryHref)) return;
      scope.operation = null;
    }, { skipInitialPageShow: true });
    return () => {
      scope.active = false;
      unsubscribe();
    };
  }, [scope]);

  const launch = useCallback(async ({ authSubject, request, prepare, createSession, remember, redirect }: CheckoutLaunch) => {
    if (!scope.active || scope.pending) return;
    const update = (next: PendingCheckout | null) => {
      scope.pending = next;
      if (scope.active) setPending(next);
    };
    update({});
    let departed = false;
    const leftDrop = () => departed || (activeDropId !== undefined && !scope.active);
    const unblockReload = blockRouteReload();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelWait: (() => void) | undefined;
    let redirectWatch: ReturnType<typeof watchStripeRedirect> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      cancelWait?.();
      departure.dispose();
      redirectWatch?.dispose();
      unblockReload();
      if (!departed) {
        scope.retryHref = window.location.href;
        update(null);
      }
    };
    const departure = watchPurchaseDeparture(event => {
      if (departed) return;
      departed = true;
      scope.operation = null;
      update(null);
      if (!redirectWatch && !cancelWait) return;
      release();
      if (event.type === APP_NAVIGATION_EVENT) redirectWatch?.cancelRedirect();
    }, fragmentChanged => redirectWatch?.onSamePage(fragmentChanged));
    const stopWaiting = () => {
      if (released || departed || !scope.active) return;
      release();
      redirectWatch?.cancelRedirect();
    };
    try {
      if (prepare) await prepare();
      if (leftDrop()) return release();
      const operation = stripeCheckoutOperationState(scope.operation, request, authSubject);
      scope.operation = operation;
      const response = createSession(operation.request, operation.operationId, subject => {
        if (leftDrop() || scope.operation?.operationId !== operation.operationId) throw new Error('Checkout cancelled.');
        scope.operation = stripeCheckoutOperationWithCredential(scope.operation, subject);
      });
      const session = await recordSession(response, value => {
        remember(value, operation.operationId, scope.active && !departed);
      });
      if (leftDrop()) return release();
      timer = setTimeout(() => update({ stopWaiting }), SHOW_STOP_WAITING_MS);
      if (pendingSessions.size) {
        const cancelled = new Promise<void>(resolve => { cancelWait = resolve; });
        await Promise.race([Promise.allSettled(pendingSessions), cancelled]);
        cancelWait = undefined;
        if (released || leftDrop()) return release();
      }
      departure.stopWatchingDocument();
      redirectWatch = watchStripeRedirect(session.url, release);
      redirect(session);
    } catch (error) {
      if (!departed) scope.operation = stripeCheckoutOperationAfterFailure(scope.operation, error);
      release();
      if (!leftDrop()) throw error;
    }
  }, [activeDropId, scope]);

  return { launch, busy: pending !== null, stopWaiting: pending?.stopWaiting };
}
