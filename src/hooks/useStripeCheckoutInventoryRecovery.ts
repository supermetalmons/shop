import { useLayoutEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { IncompleteDevnetInventoryError } from '../lib/inventoryQuery';
import type { OwnerRecoveryKey } from '../lib/profileClientLifecycle';
import { invalidateWalletQuery } from '../lib/walletInventoryPolling';
import { inventoryQueryKeyPrefix } from './useInventory';
import { pendingOpenBoxesQueryKeyPrefix } from './usePendingOpenBoxes';

const STRIPE_CHECKOUT_INVENTORY_RETRY_MS = 5_000;

type StripeCheckoutInventoryRecoveryOptions = {
  recoveredProfile: OwnerRecoveryKey | null;
  owner: string | undefined;
};

export function useStripeCheckoutInventoryRecovery({ recoveredProfile, owner }: StripeCheckoutInventoryRecoveryOptions) {
  const client = useQueryClient();
  const [completed, setCompleted] = useState<OwnerRecoveryKey | null>(null);
  const buyer = recoveredProfile?.owner;
  const key = recoveredProfile?.key;
  const pending = !!buyer && (completed?.owner !== buyer || completed.key !== key);

  useLayoutEffect(() => {
    if (!pending || !buyer || key === undefined) return;
    const cache = client.getQueryCache();
    const keys = [inventoryQueryKeyPrefix(buyer), pendingOpenBoxesQueryKeyPrefix(buyer)];
    const stale = new Set(keys.flatMap(queryKey => cache.findAll({ queryKey }))
      .filter(query => query.state.fetchStatus !== 'idle').map(query => query.promise));
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;

    function stop() {
      stopped = true;
      clearTimeout(retry);
      unsubscribe?.();
    }
    function refresh() {
      for (const queryKey of keys) void invalidateWalletQuery(client, queryKey);
    }

    // Snapshot old reads before wallet subscriptions mount, then share the new reads after StrictMode replay.
    queueMicrotask(() => {
      if (stopped) return;
      if (stale.size) void client.cancelQueries({ predicate: query => !!query.promise && stale.has(query.promise) });
      unsubscribe = cache.subscribe(event => {
        if (event.type !== 'updated') return;
        const { query, action } = event;
        if (query.queryKey[0] !== 'inventory' || query.queryKey[1] !== buyer || !query.isActive()) return;

        if (action.type === 'fetch') clearTimeout(retry);
        const mainnetOnly = action.type === 'error' && action.error instanceof IncompleteDevnetInventoryError;
        if (mainnetOnly || (action.type === 'success' && !action.manual)) {
          stop();
          setCompleted({ owner: buyer, key });
        } else if (action.type === 'error') {
          console.warn('[mons] failed to refresh inventory after Stripe checkout', action.error);
          clearTimeout(retry);
          retry = setTimeout(refresh, STRIPE_CHECKOUT_INVENTORY_RETRY_MS);
        }
      });
      refresh();
    });
    return stop;
  }, [client, buyer, key, pending]);

  return pending && owner === buyer;
}
