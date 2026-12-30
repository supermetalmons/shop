import { ETHEREUM_CHECKOUT_ID } from '../../shared/ethereum/checkoutId.ts';

const RETIRED_PREORDER_KEY = /^mons:preorder(?:-recovery:v[1-4]|:v1):/;
const RESERVATION_PREFIX = 'mons.shop.ethereum-checkout-reservation:';

function isRetiredReservationKey(key: string): boolean {
  if (!key.startsWith(RESERVATION_PREFIX)) return false;
  const parts = key.slice(RESERVATION_PREFIX.length).split(':');
  return parts.length === 2 && ETHEREUM_CHECKOUT_ID.test(parts[0]) &&
    (parts[1] === 'unknown' || ETHEREUM_CHECKOUT_ID.test(parts[1]));
}

export function discardLegacyBrowserState(): void {
  if (typeof window === 'undefined') return;
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const storage = window[name];
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
      for (const key of keys) {
        if (!key) continue;
        try {
          if (RETIRED_PREORDER_KEY.test(key) || isRetiredReservationKey(key)) storage.removeItem(key);
        } catch {}
      }
    } catch {}
  }
}
