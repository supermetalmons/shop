import { focusManager, onlineManager, type QueryClient } from '@tanstack/react-query';
import { DEFAULT_SHIPMENT_PAGE_LIMIT, type ShipmentHistoryPage, type ShipmentPresenceRequest,
  type ShipmentPresenceResponse } from '../../../shared/shipmentHistory';
import { getAnonymousStripeDeliveryHistory, getShipmentPresence } from '../../api/profile';
import type { StripeCheckoutMarkerStorage } from '../../lib/stripeCheckoutMarkers';

export type StripeRecoveryClock = {
  now(): number;
  schedule(run: () => void, delayMs: number): () => void;
};

export type StripeRecoveryRuntime = StripeRecoveryClock & {
  storage?: StripeCheckoutMarkerStorage | null;
  presence(request: ShipmentPresenceRequest, subject: string, signal: AbortSignal): Promise<ShipmentPresenceResponse>;
  history(subject: string, signal: AbortSignal): Promise<ShipmentHistoryPage>;
  cachedHistory(subject: string): { page: ShipmentHistoryPage; updatedAt: number } | undefined;
  saveHistory(subject: string, page: ShipmentHistoryPage, updatedAt: number): void;
  clearHistory(subject: string): void;
  available(): boolean;
  subscribeAvailability(run: () => void): () => void;
};

export const stripeRecoveryClock: StripeRecoveryClock = {
  now: () => Date.now(),
  schedule(run, delayMs) {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
};

export function browserStripeRecoveryRuntime(client: QueryClient): StripeRecoveryRuntime {
  const key = (subject: string) => ['anonymousStripeDeliveryHistory', subject, 'orders'];
  return {
    ...stripeRecoveryClock,
    presence: getShipmentPresence,
    history: (subject, signal) => getAnonymousStripeDeliveryHistory({ limit: DEFAULT_SHIPMENT_PAGE_LIMIT }, subject, signal),
    cachedHistory(subject) {
      const cached = client.getQueryState<ShipmentHistoryPage>(key(subject));
      return cached?.data && { page: cached.data, updatedAt: cached.dataUpdatedAt };
    },
    saveHistory(subject, page, updatedAt) {
      client.setQueryData(key(subject), page, { updatedAt });
    },
    clearHistory: subject => client.removeQueries({ queryKey: key(subject), exact: true }),
    available: () => focusManager.isFocused() && onlineManager.isOnline(),
    subscribeAvailability(run) {
      const unsubscribeFocus = focusManager.subscribe(run);
      const unsubscribeOnline = onlineManager.subscribe(run);
      return () => { unsubscribeFocus(); unsubscribeOnline(); };
    },
  };
}
