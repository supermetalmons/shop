import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId } from '../../shared/ethereum/dmxStripe';
import { currentDmxGuestSubject, ensureDmxGuestSession, subscribeDmxGuestSession } from '../lib/dmxGuestSession';
import { createDmxMarkerUpdates } from '../lib/dmxStripeCheckoutMarkers';
import type { StripeCheckoutMarker } from '../lib/stripeCheckoutMarkers';
import { consumeStripeCheckoutReturnFromUrl, useStripeCheckoutPath } from '../lib/stripeCheckoutReturn';

type Payment = { chainId: DmxStripeChainId; sessionId: string; receivedAt: number; lookupId: number };

function createStore(chainId: DmxStripeChainId) {
  const listeners = new Set<(markers: StripeCheckoutMarker[]) => void>();
  const publish = (markers: StripeCheckoutMarker[]) => {
    for (const listener of listeners) listener(markers);
  };
  return { ...createDmxMarkerUpdates(chainId), listeners, publish };
}

const stores = new WeakMap<Window, Partial<Record<DmxStripeChainId, ReturnType<typeof createStore>>>>();
function markerStore(chainId: DmxStripeChainId) {
  if (typeof window === 'undefined') return createStore(chainId);
  const page = stores.get(window) ?? {};
  stores.set(window, page);
  return page[chainId] ??= createStore(chainId);
}

export function useDmxCheckoutReturns(chainId: DmxStripeChainId) {
  const client = useQueryClient();
  const pending = useStripeCheckoutPath() === '/' + dmxStripeNetwork(chainId).dropId;
  const updates = useMemo(() => markerStore(chainId), [chainId]);
  const [markers, setMarkers] = useState(updates.preview);
  const [payment, setPayment] = useState<Payment>();
  const [dismissed, setDismissed] = useState<Payment>();
  const dismissReveal = useCallback(() => setDismissed(payment), [payment]);

  const apply = useCallback(async (subject: string) => {
    const saved = await updates.apply(subject, () => currentDmxGuestSubject() === subject);
    if (saved) updates.publish(saved);
  }, [updates]);
  const sync = useCallback(() => {
    if (!updates.hasPending()) return;
    if (updates.hasReturns()) void ensureDmxGuestSession().then(session => apply(session.subject), () => {});
    else void updates.refresh().then(updates.publish);
  }, [updates, apply]);

  useLayoutEffect(() => {
    updates.listeners.add(setMarkers);
    const unsubscribe = subscribeDmxGuestSession((subject, reason) => {
      if (subject && reason === 'session-renewed') void apply(subject);
    });
    const refresh = () => { setMarkers(updates.preview()); sync(); };
    sync();
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      updates.listeners.delete(setMarkers);
      unsubscribe();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [apply, sync, updates]);

  useLayoutEffect(() => {
    if (!pending) return;
    consumeStripeCheckoutReturnFromUrl(result => {
      const receivedAt = Date.now();
      if (result.status === 'success' && isDmxStripeSessionId(result.sessionId, chainId)) {
        updates.add({ ...result, receivedAt });
        const queryKey = ['dmx-stripe-orders', chainId];
        void client.cancelQueries({ queryKey });
        void client.invalidateQueries({ queryKey, refetchType: 'none' });
        setPayment(previous => ({ chainId, sessionId: result.sessionId, receivedAt, lookupId: (previous?.lookupId ?? 0) + 1 }));
      } else if (result.status === 'cancel' && result.operationId) {
        updates.add({ status: 'cancel', operationId: result.operationId, receivedAt });
        setPayment(undefined);
      }
    });
    sync();
  }, [chainId, client, pending, sync, updates]);

  const current = payment?.chainId === chainId ? payment : undefined;
  return { markers, rememberMarker: updates.remember, setMarkers: updates.publish, pending, payment: current,
    revealSession: current !== dismissed ? current?.sessionId : undefined, dismissReveal };
}
