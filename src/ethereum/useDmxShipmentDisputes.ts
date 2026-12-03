import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';

const fallback = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function dmxAssignmentFingerprint(sessionId: string, cardIds: readonly number[]) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([sessionId, cardIds]))));
}

export function useDmxShipmentDisputes(chainId: DmxSaleChainId, subject: string | null) {
  const key = `dmx:shipment-disputes:${chainId}:${subject}`;
  const read = useCallback(() => {
    const cached = fallback.get(key);
    if (cached !== undefined || !subject) return cached ?? '';
    try { return window.sessionStorage.getItem(key) ?? ''; } catch { return ''; }
  }, [key, subject]);
  const stored = useSyncExternalStore(subscribe, read, () => '');
  const disputed = useMemo(() => new Set(stored.split(' ').filter(Boolean)), [stored]);
  const save = useCallback((next: ReadonlySet<string>) => {
    if (!subject || disputed === next) return;
    const value = [...next].join(' ');
    try {
      if (value) window.sessionStorage.setItem(key, value);
      else window.sessionStorage.removeItem(key);
      fallback.delete(key);
    } catch { fallback.set(key, value); }
    for (const listener of listeners) listener();
  }, [disputed, key, subject]);
  return { disputed, save };
}
