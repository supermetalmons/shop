import { isRecord } from '../../shared/api/validation';
import { dmxStripeNetwork, isDmxStripeSessionId, type DmxStripeChainId } from '../../shared/ethereum/dmxStripe';
import { isPositiveSafeInteger } from '../../shared/positiveInteger';
import { abortScope } from './abortScope';
import {
  compactStripeCheckoutMarkers, completedStripeCheckoutMarker, markerIdentity, MAX_STRIPE_CHECKOUT_MARKERS,
  mergeStripeCheckoutStart, normalizeMarker, readStripeCheckoutMarkers, saveStripeCheckoutMarkers,
  stripeCheckoutMarkerStorage, STRIPE_CHECKOUT_MARKERS_STORAGE_KEY as key,
  type StripeCheckoutMarker as Marker, type StripeCheckoutStart,
} from './stripeCheckoutMarkers';

export const dmxStripeMarkerStorage = stripeCheckoutMarkerStorage('dmx:');

async function withMarkerLock<T>(commit: (locked: boolean) => T): Promise<T> {
  const scope = abortScope([], 3_000);
  let granted = false;
  try {
    const locks = globalThis.navigator?.locks;
    if (locks?.request) return await locks.request(`dmx:${key}`, { signal: scope.signal }, () => {
      granted = true;
      return commit(true);
    });
  } catch (error) {
    if (granted) throw error;
  } finally { scope.dispose(); }
  return commit(false);
}

type MarkerUpdate =
  | { status: 'success'; sessionId: string; receivedAt: number }
  | { status: 'cancel'; operationId: string; receivedAt: number };

type StripeReturn = MarkerUpdate & { before: Marker[]; subject?: string; incomplete: boolean; sequence: number };
type Action = { start: Marker } | StripeReturn;
// One start plus success and cancellation before and after guest validation.
const MAX_ACTIONS = 5 * MAX_STRIPE_CHECKOUT_MARKERS;

function reference(action: StripeReturn) {
  return action.status === 'success' ? action.sessionId : action.operationId;
}

function mergeActions(actions: Action[]) {
  const order = (a: Action) => 'start' in a ? 0 : a.sequence;
  const copies = new Map<string, Action>();
  for (const action of actions) {
    const id = 'start' in action ? markerIdentity(action.start) : JSON.stringify([action.status, reference(action), action.sequence]);
    if ('start' in action || action.subject || !copies.has(id)) copies.set(id, action);
  }
  return compactActions([...copies.values()].sort((a, b) => order(a) - order(b)));
}

function compactActions(actions: Action[]) {
  const latest = new Map<string, Action>();
  const counts = new Map<string, number>();
  for (let i = actions.length - 1; i >= 0; i--) {
    const action = actions[i];
    const group = 'start' in action ? 'start' : action.subject ? action.status : `pending-${action.status}`;
    const count = counts.get(group) ?? 0;
    if (count >= MAX_STRIPE_CHECKOUT_MARKERS) continue;
    const id = 'start' in action ? markerIdentity(action.start)
      : JSON.stringify([action.subject, action.status, reference(action)]);
    if (latest.has(id)) continue;
    latest.set(id, action);
    counts.set(group, count + 1);
  }
  return [...latest.values()].reverse();
}

function matches(marker: Marker, update: MarkerUpdate) {
  return update.status === 'success' ? marker.sessionId === update.sessionId : marker.operationId === update.operationId;
}

function applyReturn(marker: Marker, action: StripeReturn, stored: Marker | undefined) {
  const seen = action.before.find(row => row.authSubject === marker.authSubject && row.sessionId === marker.sessionId);
  if (seen) {
    if (seen.createdAt !== marker.createdAt || seen.operationId !== marker.operationId) return marker;
  } else if (!action.incomplete || stored && marker.createdAt > action.receivedAt) return marker;

  // Local returns already replay in sequence, even when the clock moves backward.
  const paidAt = stored?.completedAt;
  if (paidAt && paidAt === marker.completedAt && paidAt !== seen?.completedAt) {
    if (paidAt >= action.receivedAt || (action.status === 'cancel' && seen)) return marker;
  }
  if (action.status === 'success') return completedStripeCheckoutMarker(marker, action.receivedAt);
  if (marker.cancelledAt && marker.cancelledAt >= action.receivedAt) return marker;
  return { ...marker, cancelledAt: action.receivedAt };
}

export function createDmxMarkerUpdates(chainId: DmxStripeChainId) {
  const { dropId } = dmxStripeNetwork(chainId);
  const scoped = (m: Marker) => m.dropId === dropId && isDmxStripeSessionId(m.sessionId, chainId);
  const tab = stripeCheckoutMarkerStorage(`dmxPending:${chainId}:`, 'sessionStorage');
  const backupKey = `dmxReturns:${chainId}`;
  let shared: Marker[] = [];
  let actions: Action[] = [];
  let tabSource: string | null | undefined;
  let historyRead = false;
  let sequence = 0;

  function decode(raw: unknown): Action[] {
    if (typeof raw !== 'string') return [];
    try {
      const rows: unknown = JSON.parse(raw);
      if (!Array.isArray(rows)) return [];
      return rows.slice(-MAX_ACTIONS).flatMap((row): Action[] => {
        if (!isRecord(row)) return [];
        const start = normalizeMarker(row.start);
        if (start && scoped(start) && start.status === 'started') return [{ start }];
        const { status, sessionId, operationId, receivedAt, subject, sequence } = row;
        if (!isPositiveSafeInteger(receivedAt) || !isPositiveSafeInteger(sequence) || !Array.isArray(row.before) ||
          subject !== undefined && (typeof subject !== 'string' || !subject)) return [];
        const before = row.before.slice(0, MAX_STRIPE_CHECKOUT_MARKERS).map(normalizeMarker).filter((m): m is Marker => !!m && scoped(m));
        const common = { receivedAt, before, subject, sequence, incomplete: row.incomplete === true };
        if (status === 'success' && isDmxStripeSessionId(sessionId, chainId)) return [{ ...common, status, sessionId }];
        if (status === 'cancel' && typeof operationId === 'string' && operationId) return [{ ...common, status, operationId }];
        return [];
      });
    } catch { return []; }
  }

  function read(locked = false) {
    const saved = readStripeCheckoutMarkers(dmxStripeMarkerStorage, locked);
    if (saved) shared = saved;
    let raw;
    try { raw = tab.getItem(key); } catch {}
    if (!historyRead || raw !== undefined && raw !== tabSource) {
      const backup = historyRead ? [] : decode(globalThis.window?.history?.state?.[backupKey]);
      actions = mergeActions([...backup, ...decode(raw), ...actions]);
      for (const action of actions) if (!('start' in action)) sequence = Math.max(sequence, action.sequence);
      historyRead = true;
      tabSource = raw;
    }
    return { sharedReadable: !!saved, tabReadable: raw !== undefined };
  }

  function checkpoint(tabReadable: boolean) {
    actions = compactActions(actions);
    const raw = actions.length ? JSON.stringify(actions) : null;
    let saved = false;
    if (tabReadable) try {
      if (raw !== tabSource) {
        if (raw) tab.setItem(key, raw);
        else try { tab.removeItem(key); } catch { tab.setItem(key, '[]'); }
        tabSource = raw;
      }
      saved = true;
    } catch {}
    const history = globalThis.window?.history;
    if (history && (history.state?.[backupKey] || !saved && raw)) {
      const state = { ...history.state };
      const returns = saved ? [] : actions.filter(action => !('start' in action));
      if (returns.length) state[backupKey] = JSON.stringify(returns);
      else delete state[backupKey];
      try { history.replaceState(Object.keys(state).length ? state : null, ''); } catch {}
    }
    return saved;
  }

  function replay(batch: Action[]) {
    if (!batch.length) return shared;
    const markers = shared.slice();
    for (const action of batch) {
      if ('start' in action) {
        const id = markerIdentity(action.start);
        if (!markers.some(m => markerIdentity(m) === id)) markers.push(action.start);
      } else if (action.subject) {
        const index = markers.findIndex(m => m.authSubject === action.subject && scoped(m) && matches(m, action));
        if (index >= 0) markers[index] = applyReturn(markers[index], action, shared[index]);
      }
    }
    return markers.every((m, i) => m === shared[i]) ? shared : markers;
  }

  function visibleMarkers() {
    const markers = replay(actions);
    return markers === shared ? shared : compactStripeCheckoutMarkers(markers);
  }

  function add(update: MarkerUpdate) {
    const { sharedReadable, tabReadable } = read();
    const before = visibleMarkers().filter(m => scoped(m) && matches(m, update));
    const incomplete = !sharedReadable || !tabReadable;
    if (!before.length && !incomplete) return;
    sequence = Math.max(sequence + 1, update.receivedAt);
    actions.push({ ...update, before, incomplete, sequence });
    checkpoint(tabReadable);
  }

  function commit(locked: boolean, subject?: string, start?: StripeCheckoutStart) {
    const { sharedReadable, tabReadable } = read(locked);
    if (locked && sharedReadable) {
      // Publishing a start must leave us able to clear the tab copy.
      let canPromote = tabReadable;
      if (tabReadable && tabSource && actions.some(a => 'start' in a)) {
        try { tab.setItem(key, tabSource); } catch { canPromote = false; }
      }
      const batch = actions.filter(action => {
        if ('start' in action) return canPromote;
        if (!action.subject || subject && action.subject !== subject) return false;
        return canPromote || shared.some(m => scoped(m) && m.authSubject === action.subject && matches(m, action));
      });
      if (batch.length || start) {
        const next = replay(batch);
        const markers = start ? mergeStripeCheckoutStart(next, start) : next;
        const result = markers === shared ? { saved: true, markers } : saveStripeCheckoutMarkers(markers, dmxStripeMarkerStorage);
        if (result.saved) {
          shared = result.markers;
          // Keep the cancellation in order with any earlier returns still unreadable in this tab.
          actions = actions.filter(action => !batch.includes(action) ||
            !tabReadable && 'status' in action && action.status === 'cancel');
        }
      }
    }
    const stored = (m: Marker) => start && markerIdentity(m) === markerIdentity(start) &&
      m.dropId === start.dropId && m.operationId === start.operationId && m.quantity === start.quantity;
    const needsTab = start && !(sharedReadable && shared.some(stored));
    if (needsTab && !actions.some(a => 'start' in a && stored(a.start))) {
      const [marker] = mergeStripeCheckoutStart([], start);
      actions.push({ start: marker });
    }
    const saved = checkpoint(tabReadable);
    const visible = visibleMarkers();
    if (needsTab && (!saved || !visible.some(stored))) {
      throw new Error('Could not save your checkout. Free up browser storage or close other shop tabs, then try again.');
    }
    return visible;
  }

  return {
    preview: () => { read(); return visibleMarkers(); },
    add,
    hasPending: () => actions.length > 0,
    hasReturns: () => actions.some(a => !('start' in a)),
    refresh: () => withMarkerLock(locked => commit(locked)),
    remember: (start: StripeCheckoutStart) => withMarkerLock(locked => commit(locked, start.authSubject, start)),
    apply: async (subject: string, isCurrent?: () => boolean) => {
      if (isCurrent && !isCurrent()) return;
      const { tabReadable } = read();
      if (!actions.length) return;
      if (actions.some(action => !('start' in action) && !action.subject)) {
        for (const action of actions) if (!('start' in action)) action.subject ??= subject;
        checkpoint(tabReadable);
      }
      return withMarkerLock(locked => {
        if (isCurrent && !isCurrent()) return;
        if (actions.some(a => ('start' in a ? a.start.authSubject : a.subject) === subject)) return commit(locked, subject);
      });
    },
  };
}
