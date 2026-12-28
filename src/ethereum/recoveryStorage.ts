// Normal writes own the canonical key. Retries append checkpoints valid only for the revision they observed.
// A deletion fence distinguishes a missing record from one retired after an outage began.
// Deletion checkpoints remain valid until their canonical revision changes.
const prefix = 'ethereum111k:';
const checkpoint = ':recovery:';
const deleted = ':retired:';
const metadataKey = /^ethereum111k:(?:drop-operation|confirmed-inventory):v1:.+:recovery:(\d{1,16}):(?:retired:)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const recoveryLifetime = 30 * 60_000;

type Snapshot = { canonical: string | null; revision: string; generation: number; value: unknown; replaced?: unknown };
type Pending = {
  base: Snapshot;
  value: object | null;
  expires: number;
  notify?: () => void;
  fallback?: object;
  replaced?: string;
  superseded?: boolean;
};
type Store = { snapshots: Map<string, Snapshot>; pending: Map<string, Pending>; timer?: number; cleanupAt?: number; cleanupTimer?: number };
const stores = new WeakMap<Window, Store>();

function storeFor(browser: Window): Store {
  let store = stores.get(browser);
  if (!store) {
    stores.set(browser, store = { snapshots: new Map(), pending: new Map() });
    browser.queueMicrotask(() => cleanCheckpoints(browser));
  }
  return store;
}

function keys(storage: Storage, start: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(start)) result.push(key);
  }
  return result;
}

function expiry(key: string) {
  const match = metadataKey.exec(key);
  return match ? Number(match[1]) : NaN;
}

function scheduleCleanup(browser: Window, store: Store, at: number) {
  if (store.cleanupAt !== undefined && store.cleanupAt <= at) return;
  browser.clearTimeout(store.cleanupTimer);
  store.cleanupAt = at;
  store.cleanupTimer = browser.setTimeout(() => {
    store.cleanupAt = undefined;
    cleanCheckpoints(browser);
  }, Math.min(recoveryLifetime, Math.max(0, at - Date.now())));
}

function cleanCheckpoints(browser: Window) {
  const now = Date.now();
  let next = Infinity;
  try {
    const storage = browser.localStorage;
    for (const id of keys(storage, prefix)) {
      const expires = expiry(id);
      if (!Number.isSafeInteger(expires)) continue;
      if (expires <= now) {
        const entry = parse(storage.getItem(id));
        if (typeof entry?.retired === 'string') continue;
        const key = id.slice(0, id.lastIndexOf(checkpoint));
        if (entry?.value === null && entry.canonical === snapshot(storage, key).canonical) continue;
        storage.removeItem(id);
      } else next = Math.min(next, expires);
    }
  } catch { return; }
  if (Number.isFinite(next)) scheduleCleanup(browser, storeFor(browser), next);
}

function parse(raw: string | null): Record<string, unknown> | null {
  try {
    const value: unknown = raw && JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function snapshot(storage: Storage, key: string, candidates = keys(storage, key + checkpoint)): Snapshot {
  const raw = storage.getItem(key);
  const retired: string[] = [];
  const entries = new Map<string, Record<string, unknown>>();
  const now = Date.now();
  let replaced: unknown;
  for (const id of candidates) {
    const expires = expiry(id);
    if (!Number.isSafeInteger(expires)) continue;
    const entry = parse(storage.getItem(id));
    if (typeof entry?.retired === 'string') retired.push(`${id}:${entry.retired}`);
    else if (id.includes(deleted) && expires > now) retired.push(id);
    else {
      if (entry && (expires > now || entry.value === null)) entries.set(id, entry);
      continue;
    }
    if (expires > now && entry?.replaced) replaced = entry.replaced;
  }
  const canonical = raw ?? (retired.length ? retired.sort().join('|') : null);
  const value = parse(raw);
  if (value) delete value.recoveryRevision;
  if (raw !== null) replaced = value?.retired && value.replaced;
  let latest: Snapshot = { canonical, revision: '', generation: 0, value, replaced };
  for (const [revision, entry] of entries) {
    if (entry.canonical !== canonical || typeof entry.generation !== 'number' ||
      !Number.isSafeInteger(entry.generation) || entry.generation < 1) continue;
    if (entry.generation > latest.generation || entry.generation === latest.generation && revision > latest.revision) {
      latest = { canonical, revision, generation: entry.generation, value: entry.value, replaced: entry.replaced };
    }
  }
  return latest;
}

function same(a: Snapshot, b: Snapshot) {
  return a.canonical === b.canonical && a.revision === b.revision;
}

function matchesPending(state: Snapshot, pending: Pending) {
  // The original submission may have been saved even though its readback failed.
  return same(state, pending.base) ||
    (pending.fallback !== undefined && JSON.stringify(state.value) === JSON.stringify(pending.fallback));
}

function remember(store: Store, key: string, state: Snapshot) {
  if (state.canonical === null && !state.revision) store.snapshots.delete(key);
  else store.snapshots.set(key, state);
}

function activePending(store: Store, key: string) {
  const pending = store.pending.get(key);
  return pending?.superseded ? undefined : pending;
}

function read(browser: Window, key: string, candidates?: string[], onReadError?: () => void): unknown {
  const store = storeFor(browser);
  const pending = activePending(store, key);
  try {
    const state = snapshot(browser.localStorage, key, candidates);
    remember(store, key, state);
    if (pending) {
      if (matchesPending(state, pending)) return pending.value;
      pending.superseded = true;
      browser.queueMicrotask(() => {
        if (store.pending.get(key) === pending) {
          store.pending.delete(key);
          pending.notify?.();
        }
      });
    }
    return state.value;
  } catch {
    onReadError?.();
    if (pending) return pending.value;
    const cached = store.snapshots.get(key);
    if (cached) return cached.value;
    if (candidates?.length) {
      try {
        // An unreadable checkpoint may have retired the transaction. Keep only its reservation.
        const reservation = snapshot(browser.localStorage, key, []).value;
        if (reservation && typeof reservation === 'object' && 'hash' in reservation) delete reservation.hash;
        return reservation;
      } catch {}
    }
  }
}

export function readRecoveryValue(key: string, onReadError?: () => void) {
  return read(window, prefix + key, undefined, onReadError);
}

export function wasRecoveryValueReplaced(name: string, hash: string) {
  const store = storeFor(window);
  const key = prefix + name;
  return (activePending(store, key) ?? store.snapshots.get(key))?.replaced === hash;
}

function recoveryKeys(browser: Window, start: string) {
  const store = storeFor(browser);
  const scoped = prefix + start;
  const groups = new Map<string, string[]>();
  for (const key of [...store.pending.keys(), ...store.snapshots.keys()]) {
    if (key.startsWith(scoped)) groups.set(key, []);
  }
  try {
    for (const physical of keys(browser.localStorage, scoped)) {
      const suffix = metadataKey.test(physical);
      const key = suffix ? physical.slice(0, physical.lastIndexOf(checkpoint)) : physical;
      let candidates = groups.get(key);
      if (!candidates) groups.set(key, candidates = []);
      if (suffix) candidates.push(physical);
    }
    return { groups, enumerated: true };
  } catch { return { groups, enumerated: false }; }
}

export function recoveryRecords(start: string, onReadError?: () => void): Map<string, unknown> {
  const { groups, enumerated } = recoveryKeys(window, start);
  if (!enumerated) onReadError?.();
  return new Map([...groups].map(([key, candidates]) => [key.slice(prefix.length), read(window, key, enumerated ? candidates : undefined, onReadError)]));
}

export function queueRecoveryUpdate(name: string, update: (current: unknown) => { submittedAt: number } | undefined, notify: () => void) {
  const store = storeFor(window);
  const key = prefix + name;
  const pending = activePending(store, key);
  const base = pending?.base ?? store.snapshots.get(key);
  if (!base) return;
  const value = update(pending ? pending.value : base.value);
  if (!value) return;
  store.pending.set(key, { base, value, expires: value.submittedAt + recoveryLifetime, notify,
    fallback: pending?.value ?? undefined });
}

function persist(storage: Storage, key: string, raw: string) {
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error('Storage unavailable');
}

function flushRecord(browser: Window, store: Store, key: string, entry: Pending, candidates: string[]) {
  const storage = browser.localStorage;
  const state = snapshot(storage, key, candidates);
  if (!matchesPending(state, entry)) { remember(store, key, state); return; }
  const revision = key + checkpoint + entry.expires + ':' + crypto.randomUUID();
  const next = { canonical: state.canonical, generation: state.generation + 1, value: entry.value, replaced: entry.replaced };
  try { persist(storage, revision, JSON.stringify(next)); }
  catch (error) {
    if (!entry.fallback || storage.getItem(revision) !== null) throw error;
    next.value = entry.fallback;
    persist(storage, revision, JSON.stringify(next));
  }
  scheduleCleanup(browser, store, entry.expires);
  remember(store, key, { ...next, revision });
}

export function flushRecoveryUpdates(browser: Window = window) {
  const store = storeFor(browser);
  if (!store.pending.size) return;
  const { groups, enumerated } = recoveryKeys(browser, '');
  const notifications = new Set<() => void>();
  for (const [key, entry] of store.pending) {
    if (!entry.superseded && entry.expires > Date.now()) {
      if (!enumerated) continue;
      try { flushRecord(browser, store, key, entry, groups.get(key) ?? []); } catch { continue; }
    }
    store.pending.delete(key);
    if (entry.notify) notifications.add(entry.notify);
  }
  if (store.pending.size) schedule(browser, store);
  for (const notify of notifications) notify();
}

function schedule(browser: Window, store: Store) {
  if (store.timer !== undefined) return;
  const flush = () => {
    flushRecoveryUpdates(browser);
    if (!store.pending.size) {
      browser.clearInterval(store.timer);
      store.timer = undefined;
      browser.removeEventListener('focus', flush);
      browser.removeEventListener('pagehide', flush);
    }
  };
  store.timer = browser.setInterval(flush, 4_000);
  browser.addEventListener('focus', flush);
  browser.addEventListener('pagehide', flush);
}

function retire(storage: Storage, key: string, base: Snapshot, expires: number, replaced?: string) {
  const id = crypto.randomUUID();
  const fence = key + checkpoint + expires + deleted + id;
  try {
    persist(storage, fence, replaced ? JSON.stringify({ replaced }) : '1');
    const others = keys(storage, key + checkpoint).filter(candidate => candidate !== fence);
    if (!same(snapshot(storage, key, others), base)) {
      storage.removeItem(fence);
      return;
    }
  } catch {
    storage.removeItem(fence);
    if (!same(snapshot(storage, key), base)) return;
    const raw = storage.getItem(key);
    if (base.revision && raw === null) {
      persist(storage, base.revision, JSON.stringify({ retired: id, replaced }));
    } else if (raw === base.canonical) {
      persist(storage, key, JSON.stringify(replaced ? { retired: id, replaced } : id));
    }
    return;
  }
  if (base.canonical !== null && storage.getItem(key) === base.canonical) {
    storage.removeItem(key);
    if (storage.getItem(key) !== null) throw new Error('Storage unavailable');
  }
}

export function saveRecoveryValue<T extends { submittedAt: number }>(name: string, value: T | null, notify?: () => void,
  replacement?: { hash: string; submittedAt: number }) {
  const browser = window;
  const key = prefix + name;
  const store = storeFor(browser);
  const pending = activePending(store, key);
  const conflicts = (record: unknown) => replacement && record !== null &&
    (typeof record !== 'object' || !('submittedAt' in record) || record.submittedAt !== replacement.submittedAt ||
      'hash' in record && record.hash !== undefined && record.hash !== replacement.hash);
  if (pending && conflicts(pending.value)) return;
  let base = pending?.base ?? store.snapshots.get(key) ?? { canonical: null, revision: '', generation: 0, value: null };
  const expires = (value?.submittedAt ?? Date.now()) + recoveryLifetime;
  try {
    const storage = browser.localStorage;
    base = snapshot(storage, key);
    if (conflicts(base.value)) { remember(store, key, base); return; }
    if (value === null) {
      retire(storage, key, base, expires, replacement?.hash);
      scheduleCleanup(browser, store, expires);
      remember(store, key, snapshot(storage, key));
    } else {
      const raw = JSON.stringify({ ...value, recoveryRevision: crypto.randomUUID() });
      persist(storage, key, raw);
      remember(store, key, { canonical: raw, revision: '', generation: 0, value });
    }
    store.pending.delete(key);
  } catch {
    if (conflicts(base.value)) return;
    store.pending.set(key, { base, value, expires, notify, replaced: replacement?.hash });
    schedule(browser, store);
  }
}

export function purgeExpiredRecoveryValue(name: string, now: number) {
  const key = prefix + name;
  const store = storeFor(window);
  try {
    const storage = window.localStorage;
    for (const candidate of keys(storage, key + checkpoint)) {
      if (expiry(candidate) <= now) storage.removeItem(candidate);
    }
    const raw = storage.getItem(key);
    const submitted = parse(raw)?.submittedAt;
    if (typeof submitted === 'number' && submitted + recoveryLifetime <= now) {
      storage.removeItem(key);
      store.snapshots.delete(key);
    }
  } catch {}
}
