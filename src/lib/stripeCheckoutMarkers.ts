import { isRecord } from '../../shared/api/validation';
import { isPositiveSafeInteger } from '../../shared/positiveInteger';
import type { MintStats } from '../types';

export type StripeCheckoutMarker = {
  sessionId: string;
  dropId: string;
  authSubject: string;
  status: 'started' | 'completed';
  createdAt: number;
  completedAt?: number;
  operationId?: string;
  cancelledAt?: number;
  quantity?: number;
  remainingBeforeCheckout?: number;
  variantKey?: string;
  variantRemainingBeforeCheckout?: number;
};

export type StripeCheckoutMintProgress = Pick<StripeCheckoutMarker,
  'dropId' | 'remainingBeforeCheckout' | 'variantKey' | 'variantRemainingBeforeCheckout'> & { quantity: number };

export type StripeCheckoutMarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const STRIPE_CHECKOUT_MARKERS_STORAGE_KEY = 'monsStripeCheckoutMarkers:v2';
const LEGACY_STRIPE_CHECKOUT_MARKERS_STORAGE_KEY = 'monsStripeCheckoutMarkers:v1';

export const MAX_STRIPE_CHECKOUT_MARKERS = 50;

export function stripeCheckoutMarkerStorage(prefix: string, area: 'localStorage' | 'sessionStorage' = 'localStorage'): StripeCheckoutMarkerStorage {
  return {
    getItem: key => window[area].getItem(prefix + key),
    setItem: (key, value) => window[area].setItem(prefix + key, value),
    removeItem: key => window[area].removeItem(prefix + key),
  };
}

const defaultStorage = stripeCheckoutMarkerStorage('');

function normalizedString(value: unknown): string {
  return String(value || '').trim();
}

function normalizeTimestamp(value: unknown, fallback: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function normalizeMarker(raw: unknown): StripeCheckoutMarker | null {
  if (!isRecord(raw)) return null;
  const sessionId = normalizedString(raw.sessionId);
  const dropId = normalizedString(raw.dropId).toLowerCase();
  const authSubject = normalizedString(raw.authSubject);
  const { status, quantity, cancelledAt, remainingBeforeCheckout, variantRemainingBeforeCheckout } = raw;
  if (!sessionId || !dropId || !authSubject || (status !== 'started' && status !== 'completed')) return null;
  const createdAt = normalizeTimestamp(raw.createdAt, Date.now());
  const marker: StripeCheckoutMarker = { sessionId, dropId, authSubject, status, createdAt };
  if (status === 'completed') marker.completedAt = normalizeTimestamp(raw.completedAt, createdAt);
  const operationId = normalizedString(raw.operationId);
  if (operationId) marker.operationId = operationId;
  if (isPositiveSafeInteger(cancelledAt)) marker.cancelledAt = cancelledAt;
  if (isPositiveSafeInteger(quantity)) marker.quantity = quantity;
  if (remainingBeforeCheckout === 0 || isPositiveSafeInteger(remainingBeforeCheckout)) {
    marker.remainingBeforeCheckout = remainingBeforeCheckout;
  }
  const variantKey = normalizedString(raw.variantKey);
  if (variantKey) marker.variantKey = variantKey;
  if (variantRemainingBeforeCheckout === 0 || isPositiveSafeInteger(variantRemainingBeforeCheckout)) {
    marker.variantRemainingBeforeCheckout = variantRemainingBeforeCheckout;
  }
  return marker;
}

function markerActivityAt(marker: StripeCheckoutMarker): number {
  return marker.completedAt ?? marker.createdAt;
}

export function markerIdentity(marker: Pick<StripeCheckoutMarker, 'authSubject' | 'sessionId'>): string {
  return `${marker.authSubject}:${marker.sessionId}`;
}

function isMarkerForSession(marker: StripeCheckoutMarker, sessionId: string, authSubject: string): boolean {
  return marker.sessionId === sessionId && marker.authSubject === authSubject;
}

export function compactStripeCheckoutMarkers(markers: readonly unknown[]): StripeCheckoutMarker[] {
  const byKey = new Map<string, StripeCheckoutMarker>();
  for (const value of markers) {
    const marker = normalizeMarker(value);
    if (!marker) continue;
    const key = markerIdentity(marker);
    const existing = byKey.get(key);
    if (!existing || markerActivityAt(marker) >= markerActivityAt(existing)) {
      byKey.set(key, marker);
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => markerActivityAt(b) - markerActivityAt(a))
    .slice(0, MAX_STRIPE_CHECKOUT_MARKERS);
}

export function parseStripeCheckoutMarkers(raw: string | null | undefined): {
  markers: StripeCheckoutMarker[];
  needsCleanup: boolean;
} {
  if (!raw) return { markers: [], needsCleanup: false };
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { markers: [], needsCleanup: true };
    const markers = compactStripeCheckoutMarkers(parsed);
    return { markers, needsCleanup: JSON.stringify(markers) !== raw };
  } catch {
    return { markers: [], needsCleanup: true };
  }
}

export function saveStripeCheckoutMarkers(
  markers: readonly StripeCheckoutMarker[],
  storage: StripeCheckoutMarkerStorage | null = defaultStorage,
): { markers: StripeCheckoutMarker[]; saved: boolean } {
  const compacted = compactStripeCheckoutMarkers(markers);
  if (!storage) return { markers: compacted, saved: false };
  try {
    if (compacted.length) {
      storage.setItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY, JSON.stringify(compacted));
    } else {
      storage.removeItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY);
    }
    return { markers: compacted, saved: true };
  } catch {
    return { markers: compacted, saved: false };
  }
}

export function readStripeCheckoutMarkers(storage: StripeCheckoutMarkerStorage | null, cleanup = false): StripeCheckoutMarker[] | null {
  if (!storage) return null;
  if (cleanup) try { storage.removeItem(LEGACY_STRIPE_CHECKOUT_MARKERS_STORAGE_KEY); } catch {}
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const parsed = parseStripeCheckoutMarkers(storage.getItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY));
      if (cleanup && parsed.needsCleanup) saveStripeCheckoutMarkers(parsed.markers, storage);
      return parsed.markers;
    } catch {}
  }
  return null;
}

function markerSnapshot(storage: StripeCheckoutMarkerStorage | null, fallback: StripeCheckoutMarker[]) {
  const stored = readStripeCheckoutMarkers(storage, true);
  const markers = stored ?? fallback;
  let restored = false;
  for (const [index, marker] of (stored ?? []).entries()) {
    if (marker.status !== 'started' || marker.cancelledAt !== undefined) continue;
    const previous = fallback.find(entry => isMarkerForSession(entry, marker.sessionId, marker.authSubject));
    if (previous?.status !== 'completed' || !previous.completedAt || previous.dropId !== marker.dropId) continue;
    markers[index] = completedStripeCheckoutMarker(marker, previous.completedAt);
    restored = true;
  }
  function commit(next = markers) {
    if (next === markers && !restored) return markers;
    return saveStripeCheckoutMarkers(next, stored ? storage : null).markers;
  }
  return { markers, commit };
}

export function loadStripeCheckoutMarkers(
  storage: StripeCheckoutMarkerStorage | null = defaultStorage,
  fallback: StripeCheckoutMarker[] = [],
): StripeCheckoutMarker[] {
  return markerSnapshot(storage, fallback).commit();
}

export type StripeCheckoutStart = Omit<StripeCheckoutMarker, 'status' | 'createdAt' | 'completedAt' | 'cancelledAt'> & { createdAt?: number };

export function mergeStripeCheckoutStart(markers: StripeCheckoutMarker[], marker: StripeCheckoutStart) {
  const started = normalizeMarker({ ...marker, status: 'started', cancelledAt: undefined });
  if (!started) return markers;
  const matches = (entry: StripeCheckoutMarker) => isMarkerForSession(entry, started.sessionId, started.authSubject);
  const existing = markers.find(matches);
  const next = existing ? { ...existing, ...started, status: existing.status } : started;
  return [next, ...markers.filter(entry => !matches(entry))];
}

export function rememberStripeCheckoutStarted(
  marker: StripeCheckoutStart,
  storage: StripeCheckoutMarkerStorage | null = defaultStorage,
  fallback: StripeCheckoutMarker[] = [],
): StripeCheckoutMarker[] {
  const { markers, commit } = markerSnapshot(storage, fallback);
  return commit(mergeStripeCheckoutStart(markers, marker));
}

export function completedStripeCheckoutMarker(marker: StripeCheckoutMarker, completedAt: number): StripeCheckoutMarker {
  const { cancelledAt: _cancelledAt, ...rest } = marker;
  return { ...rest, status: 'completed', completedAt };
}

export function completeStripeCheckoutMarker(
  args: { sessionId: string; authSubject: string; completedAt?: number },
  storage: StripeCheckoutMarkerStorage | null = defaultStorage,
  fallback: StripeCheckoutMarker[] = [],
): { markers: StripeCheckoutMarker[]; completed: boolean } {
  const sessionId = normalizedString(args.sessionId);
  const authSubject = normalizedString(args.authSubject);
  const { markers, commit } = markerSnapshot(storage, fallback);
  if (!sessionId || !authSubject) return { markers: commit(), completed: false };

  let completed = false;
  const completedAt = normalizeTimestamp(args.completedAt, Date.now());
  const nextMarkers = markers.map((marker) => {
    if (!isMarkerForSession(marker, sessionId, authSubject)) return marker;
    completed = true;
    return completedStripeCheckoutMarker(marker, completedAt);
  });
  return { markers: commit(completed ? nextMarkers : undefined), completed };
}

export function forgetCompletedStripeCheckoutMarkersForAuthSubject(
  args: { authSubject: string | null | undefined; sessionIds: readonly string[] },
  storage: StripeCheckoutMarkerStorage | null = defaultStorage,
  fallback: StripeCheckoutMarker[] = [],
): { markers: StripeCheckoutMarker[]; removed: boolean; removedSessionIds: string[] } {
  const authSubject = normalizedString(args.authSubject);
  const sessionIds = new Set(args.sessionIds.map(normalizedString).filter(Boolean));
  const { markers, commit } = markerSnapshot(storage, fallback);
  const removedSessionIds: string[] = [];
  const kept: StripeCheckoutMarker[] = [];
  for (const marker of markers) {
    if (authSubject && marker.authSubject === authSubject && marker.status === 'completed' && sessionIds.has(marker.sessionId)) {
      removedSessionIds.push(marker.sessionId);
    } else kept.push(marker);
  }
  const removed = removedSessionIds.length > 0;
  return { markers: commit(removed ? kept : markers), removed, removedSessionIds };
}

export function stripeCheckoutMintProgressForSession(
  authSubject: string | null | undefined,
  sessionId: string | null | undefined,
  markers: readonly StripeCheckoutMarker[],
): StripeCheckoutMintProgress | null {
  const normalizedAuthSubject = normalizedString(authSubject);
  const normalizedSessionId = normalizedString(sessionId);
  if (!normalizedAuthSubject || !normalizedSessionId) return null;
  const marker = markers.find(entry => isMarkerForSession(entry, normalizedSessionId, normalizedAuthSubject));
  if (!marker) return null;
  const { dropId, quantity, remainingBeforeCheckout, variantKey, variantRemainingBeforeCheckout } = marker;
  return {
    dropId, quantity: quantity || 1,
    ...(remainingBeforeCheckout != null && { remainingBeforeCheckout }),
    ...(variantKey && { variantKey }),
    ...(variantRemainingBeforeCheckout != null && { variantRemainingBeforeCheckout }),
  };
}

function mintTargets(stats: MintStats, progress: StripeCheckoutMintProgress) {
  const { quantity, remainingBeforeCheckout, variantKey, variantRemainingBeforeCheckout } = progress;
  const afterSale = (before: number) => Math.max(0, before - quantity);
  const remaining = remainingBeforeCheckout == null ? undefined : afterSale(remainingBeforeCheckout);
  const variant = variantKey && variantRemainingBeforeCheckout != null
    ? { key: variantKey, current: stats.mintSelectionAvailability?.[variantKey], remaining: afterSale(variantRemainingBeforeCheckout) }
    : undefined;
  return { remaining, variant };
}

export function applyOptimisticStripeCheckoutMintProgress(
  stats: MintStats | undefined,
  progress: StripeCheckoutMintProgress | null | undefined,
): MintStats | undefined {
  if (!stats || !progress) return stats;
  const { remaining, variant } = mintTargets(stats, progress);
  let result = stats;
  if (remaining != null && stats.remaining > remaining) {
    result = { ...stats, remaining, minted: Math.max(stats.minted, stats.total - remaining) };
  }
  if (variant && variant.current != null && variant.current > variant.remaining) {
    result = { ...result, mintSelectionAvailability: { ...stats.mintSelectionAvailability, [variant.key]: variant.remaining } };
  }
  return result;
}

export function isStripeCheckoutMintProgressSettled(
  stats: MintStats | undefined,
  progress: StripeCheckoutMintProgress | null | undefined,
): boolean {
  if (!stats || !progress) return false;
  const { remaining, variant } = mintTargets(stats, progress);
  if (remaining == null && !variant) return false;
  if (remaining != null && stats.remaining > remaining) return false;
  return !variant || (variant.current != null && variant.current <= variant.remaining);
}

export function completedStripeCheckoutMarkerSummaryForAuthSubject(
  authSubject: string | null | undefined,
  markers: readonly StripeCheckoutMarker[],
  retired?: ReadonlySet<string>,
): { markerKey: string; sessionIds: string[]; latestCompletedAt: number } {
  const subject = normalizedString(authSubject);
  const sessionIds: string[] = [];
  let latestCompletedAt = 0;
  for (const marker of markers) {
    if (!subject || marker.authSubject !== subject || marker.status !== 'completed' || retired?.has(marker.sessionId)) continue;
    sessionIds.push(marker.sessionId);
    latestCompletedAt = Math.max(latestCompletedAt, marker.completedAt || marker.createdAt || 0);
  }
  sessionIds.sort();
  return { markerKey: sessionIds.join('|'), sessionIds, latestCompletedAt };
}
