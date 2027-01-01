import type { MintStats } from '../types';

type StripeCheckoutMarkerStatus = 'started' | 'completed';

export type StripeCheckoutMintProgress = {
  dropId: string;
  quantity: number;
  remainingBeforeCheckout?: number;
  variantKey?: string;
  variantRemainingBeforeCheckout?: number;
};

export type StripeCheckoutMarker = {
  sessionId: string;
  dropId: string;
  authSubject: string;
  status: StripeCheckoutMarkerStatus;
  createdAt: number;
  completedAt?: number;
  operationId?: string;
  cancelledAt?: number;
  quantity?: number;
  remainingBeforeCheckout?: number;
  variantKey?: string;
  variantRemainingBeforeCheckout?: number;
};

export type StripeCheckoutMarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const STRIPE_CHECKOUT_MARKERS_STORAGE_KEY = 'monsStripeCheckoutMarkers:v2';
const LEGACY_STRIPE_CHECKOUT_MARKERS_STORAGE_KEY = 'monsStripeCheckoutMarkers:v1';

const MAX_STRIPE_CHECKOUT_MARKERS = 50;

function defaultStorage(): StripeCheckoutMarkerStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage || null;
  } catch {
    return null;
  }
}

function normalizedString(value: unknown): string {
  return String(value || '').trim();
}

function normalizeTimestamp(value: unknown, fallback: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizePositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function normalizeNonnegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function normalizeMarker(value: unknown): StripeCheckoutMarker | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const sessionId = normalizedString(raw.sessionId);
  const dropId = normalizedString(raw.dropId).toLowerCase();
  const authSubject = normalizedString(raw.authSubject);
  const status = raw.status === 'completed' ? 'completed' : raw.status === 'started' ? 'started' : null;
  if (!sessionId || !dropId || !authSubject || !status) return null;
  const createdAt = normalizeTimestamp(raw.createdAt, Date.now());
  const completedAt = status === 'completed' ? normalizeTimestamp(raw.completedAt, createdAt) : undefined;
  const operationId = normalizedString(raw.operationId) || undefined;
  const cancelledAt = normalizePositiveInteger(raw.cancelledAt);
  const quantity = normalizePositiveInteger(raw.quantity);
  const remainingBeforeCheckout = normalizeNonnegativeInteger(raw.remainingBeforeCheckout);
  const variantKey = normalizedString(raw.variantKey) || undefined;
  const variantRemainingBeforeCheckout = normalizeNonnegativeInteger(raw.variantRemainingBeforeCheckout);
  return {
    sessionId,
    dropId,
    authSubject,
    status,
    createdAt,
    ...(completedAt ? { completedAt } : {}),
    ...(operationId ? { operationId } : {}),
    ...(cancelledAt ? { cancelledAt } : {}),
    ...(quantity ? { quantity } : {}),
    ...(remainingBeforeCheckout != null ? { remainingBeforeCheckout } : {}),
    ...(variantKey ? { variantKey } : {}),
    ...(variantRemainingBeforeCheckout != null
      ? { variantRemainingBeforeCheckout }
      : {}),
  };
}

function markerActivityAt(marker: StripeCheckoutMarker): number {
  return marker.completedAt ?? marker.createdAt;
}

function markerIdentity(marker: Pick<StripeCheckoutMarker, 'authSubject' | 'sessionId'>): string {
  return `${marker.authSubject}:${marker.sessionId}`;
}

function isMarkerForSession(marker: StripeCheckoutMarker, sessionId: string, authSubject: string): boolean {
  return marker.sessionId === sessionId && marker.authSubject === authSubject;
}

function serializeStripeCheckoutMarkers(markers: readonly StripeCheckoutMarker[]): string {
  return JSON.stringify(markers);
}

function compactStripeCheckoutMarkers(markers: readonly unknown[]): StripeCheckoutMarker[] {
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
    return { markers, needsCleanup: serializeStripeCheckoutMarkers(markers) !== raw };
  } catch {
    return { markers: [], needsCleanup: true };
  }
}

export function saveStripeCheckoutMarkers(
  markers: readonly StripeCheckoutMarker[],
  storage: StripeCheckoutMarkerStorage | null = defaultStorage(),
): { markers: StripeCheckoutMarker[]; saved: boolean } {
  const compacted = compactStripeCheckoutMarkers(markers);
  if (!storage) return { markers: compacted, saved: false };
  try {
    if (compacted.length) {
      storage.setItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY, serializeStripeCheckoutMarkers(compacted));
    } else {
      storage.removeItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY);
    }
    return { markers: compacted, saved: true };
  } catch {
    return { markers: compacted, saved: false };
  }
}

function readMarkers(storage: StripeCheckoutMarkerStorage | null, retry = true): StripeCheckoutMarker[] | null {
  if (!storage) return null;
  try {
    storage.removeItem(LEGACY_STRIPE_CHECKOUT_MARKERS_STORAGE_KEY);
    const parsed = parseStripeCheckoutMarkers(storage.getItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY));
    if (parsed.needsCleanup) saveStripeCheckoutMarkers(parsed.markers, storage);
    return parsed.markers;
  } catch {
    return retry ? readMarkers(storage, false) : null;
  }
}

function markerSnapshot(storage: StripeCheckoutMarkerStorage | null, fallback: StripeCheckoutMarker[]) {
  const stored = readMarkers(storage);
  const markers = stored ?? fallback;
  let restored = false;
  for (const [index, marker] of (stored ?? []).entries()) {
    if (marker.status !== 'started' || marker.cancelledAt !== undefined) continue;
    const previous = fallback.find(entry => isMarkerForSession(entry, marker.sessionId, marker.authSubject));
    if (previous?.status !== 'completed' || !previous.completedAt || previous.dropId !== marker.dropId) continue;
    markers[index] = completedStripeCheckoutMarker(marker, previous.completedAt);
    restored = true;
  }
  function commit(next?: StripeCheckoutMarker[]) {
    if (!next && !restored) return markers;
    return saveStripeCheckoutMarkers(next ?? markers, stored ? storage : null).markers;
  }
  return { markers, commit };
}

export function loadStripeCheckoutMarkers(
  storage: StripeCheckoutMarkerStorage | null = defaultStorage(),
  fallback: StripeCheckoutMarker[] = [],
): StripeCheckoutMarker[] {
  return markerSnapshot(storage, fallback).commit();
}

export function rememberStripeCheckoutStarted(
  marker: Pick<StripeCheckoutMarker, 'sessionId' | 'dropId' | 'authSubject'> & {
    createdAt?: number;
    operationId?: string;
    quantity?: number;
    remainingBeforeCheckout?: number;
    variantKey?: string;
    variantRemainingBeforeCheckout?: number;
  },
  storage: StripeCheckoutMarkerStorage | null = defaultStorage(),
  fallback: StripeCheckoutMarker[] = [],
): StripeCheckoutMarker[] {
  const sessionId = normalizedString(marker.sessionId);
  const dropId = normalizedString(marker.dropId).toLowerCase();
  const authSubject = normalizedString(marker.authSubject);
  if (!sessionId || !dropId || !authSubject) {
    return loadStripeCheckoutMarkers(storage, fallback);
  }
  const { markers, commit } = markerSnapshot(storage, fallback);
  const existing = markers.find((entry) => isMarkerForSession(entry, sessionId, authSubject));
  const operationId = normalizedString(marker.operationId) || existing?.operationId;
  const quantity = normalizePositiveInteger(marker.quantity) || existing?.quantity;
  const remainingBeforeCheckout =
    normalizeNonnegativeInteger(marker.remainingBeforeCheckout) ?? existing?.remainingBeforeCheckout;
  const variantKey = normalizedString(marker.variantKey) || existing?.variantKey;
  const variantRemainingBeforeCheckout =
    normalizeNonnegativeInteger(marker.variantRemainingBeforeCheckout) ??
    existing?.variantRemainingBeforeCheckout;
  const nextMarker: StripeCheckoutMarker = {
    sessionId,
    dropId,
    authSubject,
    status: existing?.status === 'completed' ? 'completed' : 'started',
    createdAt: normalizeTimestamp(marker.createdAt, Date.now()),
    ...(existing?.completedAt ? { completedAt: existing.completedAt } : {}),
    ...(operationId ? { operationId } : {}),
    ...(existing?.cancelledAt ? { cancelledAt: existing.cancelledAt } : {}),
    ...(quantity ? { quantity } : {}),
    ...(remainingBeforeCheckout != null ? { remainingBeforeCheckout } : {}),
    ...(variantKey ? { variantKey } : {}),
    ...(variantRemainingBeforeCheckout != null
      ? { variantRemainingBeforeCheckout }
      : {}),
  };
  return commit([nextMarker, ...markers.filter((entry) => !isMarkerForSession(entry, sessionId, authSubject))]);
}

export function completedStripeCheckoutMarker(marker: StripeCheckoutMarker, completedAt: number): StripeCheckoutMarker {
  const { cancelledAt: _cancelledAt, ...rest } = marker;
  return { ...rest, status: 'completed', completedAt };
}

export function completeStripeCheckoutMarker(
  args: { sessionId: string; authSubject: string; completedAt?: number },
  storage: StripeCheckoutMarkerStorage | null = defaultStorage(),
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
  storage: StripeCheckoutMarkerStorage | null = defaultStorage(),
  fallback: StripeCheckoutMarker[] = [],
): { markers: StripeCheckoutMarker[]; removed: boolean; removedSessionIds: string[] } {
  const authSubject = normalizedString(args.authSubject);
  const sessionIds = new Set(args.sessionIds.map(normalizedString).filter(Boolean));
  const { markers, commit } = markerSnapshot(storage, fallback);
  if (!authSubject || !sessionIds.size) {
    return { markers: commit(), removed: false, removedSessionIds: [] };
  }

  const removedSessionIds: string[] = [];
  const nextMarkers = markers.filter((marker) => {
    if (marker.authSubject !== authSubject || marker.status !== 'completed' || !sessionIds.has(marker.sessionId)) {
      return true;
    }
    removedSessionIds.push(marker.sessionId);
    return false;
  });

  const removed = removedSessionIds.length > 0;
  return {
    markers: commit(removed ? nextMarkers : undefined),
    removed,
    removedSessionIds,
  };
}

export function stripeCheckoutMintProgressForSession(
  authSubject: string | null | undefined,
  sessionId: string | null | undefined,
  markers: readonly StripeCheckoutMarker[],
): StripeCheckoutMintProgress | null {
  const normalizedAuthSubject = normalizedString(authSubject);
  const normalizedSessionId = normalizedString(sessionId);
  if (!normalizedAuthSubject || !normalizedSessionId) return null;
  const marker = markers.find(
    (entry) =>
      entry.authSubject === normalizedAuthSubject &&
      entry.sessionId === normalizedSessionId,
  );
  if (!marker) return null;
  return {
    dropId: marker.dropId,
    quantity: marker.quantity || 1,
    ...(marker.remainingBeforeCheckout != null
      ? { remainingBeforeCheckout: marker.remainingBeforeCheckout }
      : {}),
    ...(marker.variantKey ? { variantKey: marker.variantKey } : {}),
    ...(marker.variantRemainingBeforeCheckout != null
      ? { variantRemainingBeforeCheckout: marker.variantRemainingBeforeCheckout }
      : {}),
  };
}

function optimisticRemaining(baseline: number, quantity: number): number {
  return Math.max(0, baseline - quantity);
}

export function applyOptimisticStripeCheckoutMintProgress(
  stats: MintStats | undefined,
  progress: StripeCheckoutMintProgress | null | undefined,
): MintStats | undefined {
  if (!stats || !progress) return stats;
  const totalRemaining =
    progress.remainingBeforeCheckout == null
      ? stats.remaining
      : Math.min(
          stats.remaining,
          optimisticRemaining(
            progress.remainingBeforeCheckout,
            progress.quantity,
          ),
        );
  const variantRemaining =
    progress.variantKey && progress.variantRemainingBeforeCheckout != null
      ? stats.mintSelectionAvailability?.[progress.variantKey]
      : undefined;
  const optimisticVariantTarget =
    progress.variantRemainingBeforeCheckout == null
      ? undefined
      : optimisticRemaining(
          progress.variantRemainingBeforeCheckout,
          progress.quantity,
        );
  const optimisticVariantRemaining =
    variantRemaining == null || optimisticVariantTarget == null
      ? undefined
      : Math.min(variantRemaining, optimisticVariantTarget);
  const totalChanged = totalRemaining !== stats.remaining;
  const variantChanged =
    optimisticVariantRemaining != null &&
    optimisticVariantRemaining !== variantRemaining;
  if (!totalChanged && !variantChanged) return stats;
  return {
    ...stats,
    ...(totalChanged
      ? {
          minted: Math.max(stats.minted, stats.total - totalRemaining),
          remaining: totalRemaining,
        }
      : {}),
    ...(variantChanged && progress.variantKey
      ? {
          mintSelectionAvailability: {
            ...stats.mintSelectionAvailability,
            [progress.variantKey]: optimisticVariantRemaining,
          },
        }
      : {}),
  };
}

export function isStripeCheckoutMintProgressSettled(
  stats: MintStats | undefined,
  progress: StripeCheckoutMintProgress | null | undefined,
): boolean {
  if (!stats || !progress) return false;
  let tracksProgress = false;
  if (progress.remainingBeforeCheckout != null) {
    tracksProgress = true;
    if (
      stats.remaining >
      optimisticRemaining(progress.remainingBeforeCheckout, progress.quantity)
    ) {
      return false;
    }
  }
  if (progress.variantKey && progress.variantRemainingBeforeCheckout != null) {
    tracksProgress = true;
    const variantRemaining =
      stats.mintSelectionAvailability?.[progress.variantKey];
    if (
      variantRemaining == null ||
      variantRemaining >
        optimisticRemaining(
          progress.variantRemainingBeforeCheckout,
          progress.quantity,
        )
    ) {
      return false;
    }
  }
  return tracksProgress;
}

export function completedStripeCheckoutMarkerSummaryForAuthSubject(
  authSubject: string | null | undefined,
  markers: readonly StripeCheckoutMarker[],
  retired?: ReadonlySet<string>,
): { markerKey: string; sessionIds: string[]; latestCompletedAt: number } {
  const subject = normalizedString(authSubject);
  if (!subject) return { markerKey: '', sessionIds: [], latestCompletedAt: 0 };

  const sessionIds: string[] = [];
  let latestCompletedAt = 0;
  markers.forEach((marker) => {
    if (marker.authSubject !== subject || marker.status !== 'completed' || retired?.has(marker.sessionId)) return;
    sessionIds.push(marker.sessionId);
    latestCompletedAt = Math.max(latestCompletedAt, marker.completedAt || marker.createdAt || 0);
  });

  sessionIds.sort();
  return {
    markerKey: sessionIds.join('|'),
    sessionIds,
    latestCompletedAt,
  };
}
