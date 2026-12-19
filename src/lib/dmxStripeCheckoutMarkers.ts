import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId } from '../../shared/ethereum/dmxStripe';
import {
  completedStripeCheckoutMarker, loadStripeCheckoutMarkers, saveStripeCheckoutMarkers, type StripeCheckoutMarker, type StripeCheckoutMarkerStorage,
} from './stripeCheckoutMarkers';

export const dmxStripeMarkerStorage: StripeCheckoutMarkerStorage = {
  getItem: key => { try { return window.localStorage.getItem(`dmx:${key}`); } catch { return null; } },
  setItem: (key, value) => window.localStorage.setItem(`dmx:${key}`, value),
  removeItem: key => { try { window.localStorage.removeItem(`dmx:${key}`); } catch {} },
};

type MarkerUpdate =
  | { status: 'success'; sessionId: string; receivedAt: number }
  | { status: 'cancel'; operationId: string; receivedAt: number };

function matches(marker: StripeCheckoutMarker, update: MarkerUpdate) {
  return update.status === 'success' ? marker.sessionId === update.sessionId : marker.operationId === update.operationId;
}

export function createDmxMarkerUpdates(chainId: DmxStripeChainId) {
  const { dropId } = dmxStripeNetwork(chainId);
  let pending: { update: MarkerUpdate; before: StripeCheckoutMarker[]; subject?: string }[] = [];

  function add(update: MarkerUpdate) {
    const before = loadStripeCheckoutMarkers(dmxStripeMarkerStorage).filter(marker => matches(marker, update));
    pending.push({ update, before });
  }

  function apply(subject: string) {
    if (!pending.length) return;
    const saved = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
    const markers = [...saved];
    for (const entry of pending) {
      if (entry.subject && entry.subject !== subject) continue;
      const { update, before } = entry;
      const index = saved.findIndex(marker => marker.authSubject === subject && marker.dropId === dropId &&
        isDmxStripeSessionId(marker.sessionId, chainId) && matches(marker, update));
      if (index < 0) continue;
      entry.subject = subject;
      const current = saved[index];
      const original = before.find(marker => marker.authSubject === subject && marker.sessionId === current.sessionId);
      if (original?.completedAt !== current.completedAt || original?.cancelledAt !== current.cancelledAt) continue;
      markers[index] = update.status === 'success' ? completedStripeCheckoutMarker(markers[index], update.receivedAt)
        : { ...markers[index], cancelledAt: update.receivedAt };
    }
    const changed = markers.some((marker, index) => marker !== saved[index]);
    const result = changed ? saveStripeCheckoutMarkers(markers, dmxStripeMarkerStorage) : null;
    if (!result || result.saved) pending = pending.filter(entry => entry.subject !== subject);
    return result?.markers;
  }

  return { add, apply, hasPending: () => pending.length > 0 };
}
