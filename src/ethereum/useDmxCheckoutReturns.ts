import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId } from '../../shared/ethereum/dmxStripe';
import { currentDmxGuestSubject, ensureDmxGuestSession, subscribeDmxGuestSession } from '../lib/dmxGuestSession';
import { createDmxMarkerUpdates, dmxStripeMarkerStorage } from '../lib/dmxStripeCheckoutMarkers';
import { loadStripeCheckoutMarkers, type StripeCheckoutMarker } from '../lib/stripeCheckoutMarkers';
import { consumeStripeCheckoutReturnFromUrl, useStripeCheckoutPath } from '../lib/stripeCheckoutReturn';

type Payment = { chainId: DmxStripeChainId; sessionId: string; receivedAt: number; lookupId: number };

const listeners = new Set<(markers: StripeCheckoutMarker[]) => void>();
const readMarkers = () => loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
function publishMarkers(markers: StripeCheckoutMarker[]) {
  for (const listener of listeners) listener(markers);
}

export function useDmxCheckoutReturns(chainId: DmxStripeChainId) {
  const client = useQueryClient();
  const pending = useStripeCheckoutPath() === '/' + dmxStripeNetwork(chainId).dropId;
  const [markers, setMarkers] = useState(readMarkers);
  const [payment, setPayment] = useState<Payment>();
  const [dismissed, setDismissed] = useState<Payment>();
  const dismissReveal = useCallback(() => setDismissed(payment), [payment]);
  const updates = useMemo(() => createDmxMarkerUpdates(chainId), [chainId]);

  const apply = useCallback((subject: string) => {
    if (currentDmxGuestSubject() !== subject) return;
    const saved = updates.apply(subject);
    if (saved) publishMarkers(saved);
  }, [updates]);
  const sync = useCallback(() => {
    if (updates.hasPending()) void ensureDmxGuestSession().then(session => apply(session.subject), () => {});
  }, [updates, apply]);

  useLayoutEffect(() => {
    listeners.add(setMarkers);
    const unsubscribe = subscribeDmxGuestSession((subject, reason) => {
      if (subject && reason === 'session-renewed') apply(subject);
    });
    const refresh = () => { setMarkers(readMarkers()); sync(); };
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      listeners.delete(setMarkers);
      unsubscribe();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [apply, sync]);

  useLayoutEffect(() => {
    if (!pending) return;
    const result = consumeStripeCheckoutReturnFromUrl({ dmx: true });
    const receivedAt = Date.now();
    if (result?.status === 'success' && isDmxStripeSessionId(result.sessionId, chainId)) {
      const queryKey = ['dmx-stripe-orders', chainId];
      void client.cancelQueries({ queryKey });
      void client.invalidateQueries({ queryKey, refetchType: 'none' });
      updates.add({ ...result, receivedAt });
      setPayment(previous => ({ chainId, sessionId: result.sessionId, receivedAt, lookupId: (previous?.lookupId ?? 0) + 1 }));
    } else if (result?.status === 'cancel' && result.operationId) {
      updates.add({ status: 'cancel', operationId: result.operationId, receivedAt });
      setPayment(undefined);
    }
    sync();
  }, [chainId, client, pending, sync, updates]);

  const current = payment?.chainId === chainId ? payment : undefined;
  return { markers, setMarkers: publishMarkers, pending, payment: current,
    revealSession: current !== dismissed ? current?.sessionId : undefined, dismissReveal };
}
