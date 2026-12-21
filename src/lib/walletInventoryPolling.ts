import type { QueryClient } from '@tanstack/react-query';

export type WalletQueryPrefix = readonly ['inventory' | 'pendingOpenBoxes', string | undefined];

const ACTIVE_WINDOW_MS = 2 * 60_000;
const deadlines = new WeakMap<QueryClient, Map<string, number>>();

export function startWalletPollingWindow(client: QueryClient, [family, owner]: WalletQueryPrefix, startedAt = Date.now()) {
  if (!owner) return;
  let windows = deadlines.get(client);
  if (!windows) {
    windows = new Map();
    deadlines.set(client, windows);
  }
  for (const [key, until] of windows) {
    if (until <= startedAt) windows.delete(key);
  }
  const key = `${family}:${owner}`;
  windows.set(key, Math.max(windows.get(key) ?? 0, startedAt + ACTIVE_WINDOW_MS));
}

export function walletPollingActive(client: QueryClient, [family, owner]: WalletQueryPrefix) {
  return !!owner && (deadlines.get(client)?.get(`${family}:${owner}`) ?? 0) > Date.now();
}

export function invalidateWalletQuery(client: QueryClient, queryKey: WalletQueryPrefix) {
  startWalletPollingWindow(client, queryKey);
  return client.invalidateQueries({ queryKey }, { cancelRefetch: false });
}
