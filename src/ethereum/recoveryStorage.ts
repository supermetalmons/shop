// Normal writes own the canonical key. Retries append checkpoints valid only for the revision they observed.
// A deletion fence distinguishes a missing record from one retired after an outage began.
// Deletion checkpoints remain valid until their canonical revision changes.
const prefix = 'ethereum111k:';
const checkpoint = ':recovery:';
const deleted = ':retired:';
const metadataKey = /^ethereum111k:(?:drop-operation|confirmed-inventory):v1:.+:recovery:(\d{1,16}):(?:retired:)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const recoveryLifetime = 30 * 60_000;

type Snapshot = { canonical: string | null; revision: string; generation: number; value: unknown };
type Pending = { base: Snapshot; value: object | null; expires: number; superseded?: boolean; notify?: () => void };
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
        if (entry?.value === null && entry.canonical === snapshot(storage, key, keys(storage, key + checkpoint)).canonical) continue;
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

function snapshot(storage: Storage, key: string, candidates: string[]): Snapshot {
  const raw = storage.getItem(key);
  const retired = candidates.flatMap(id => {
    if (!Number.isSafeInteger(expiry(id))) return [];
    const marker = parse(storage.getItem(id))?.retired;
    if (typeof marker === 'string') return [`${id}:${marker}`];
    return id.includes(deleted) && expiry(id) > Date.now() ? [id] : [];
  }).sort();
  const canonical = raw ?? (retired.length ? retired.join('|') : null);
  const value = parse(raw);
  if (value) delete value.recoveryRevision;
  let latest: Snapshot = { canonical, revision: '', generation: 0, value };
  for (const revision of candidates) {
    const expires = expiry(revision);
    if (revision.includes(deleted) || !Number.isSafeInteger(expires)) continue;
    const entry = parse(storage.getItem(revision));
    if (!entry || (expires <= Date.now() && entry.value !== null) || entry.canonical !== canonical ||
      typeof entry.generation !== 'number' || !Number.isSafeInteger(entry.generation) || entry.generation < 1) continue;
    if (entry.generation > latest.generation || entry.generation === latest.generation && revision > latest.revision) {
      latest = { canonical, revision, generation: entry.generation, value: entry.value };
    }
  }
  return latest;
}

function same(a: Snapshot, b: Snapshot) {
  return a.canonical === b.canonical && a.revision === b.revision;
}

function remember(store: Store, key: string, state: Snapshot) {
  if (state.canonical === null && !state.revision) store.snapshots.delete(key);
  else store.snapshots.set(key, state);
}

function read(browser: Window, key: string, candidates?: string[], onReadError?: () => void): unknown {
  const store = storeFor(browser);
  const pending = store.pending.get(key);
  try {
    const storage = browser.localStorage;
    const state = snapshot(storage, key, candidates ?? keys(storage, key + checkpoint));
    remember(store, key, state);
    if (pending && !pending.superseded && !same(state, pending.base)) {
      pending.superseded = true;
      browser.queueMicrotask(() => {
        if (store.pending.get(key) === pending) {
          store.pending.delete(key);
          pending.notify?.();
        }
      });
    }
    return pending && !pending.superseded ? pending.value : state.value;
  } catch {
    onReadError?.();
    return pending && !pending.superseded ? pending.value : store.snapshots.get(key)?.value;
  }
}

export function readRecoveryValue(key: string) {
  return read(window, prefix + key);
}

export function recoveryRecords(start: string, onReadError?: () => void): Map<string, unknown> {
  const store = storeFor(window);
  const scoped = prefix + start;
  const groups = new Map<string, string[]>();
  let enumerated = false;
  for (const key of [...store.pending.keys(), ...store.snapshots.keys()]) {
    if (key.startsWith(scoped)) groups.set(key, []);
  }
  try {
    for (const physical of keys(window.localStorage, scoped)) {
      const suffix = metadataKey.test(physical);
      const key = suffix ? physical.slice(0, physical.lastIndexOf(checkpoint)) : physical;
      let candidates = groups.get(key);
      if (!candidates) groups.set(key, candidates = []);
      if (suffix) candidates.push(physical);
    }
    enumerated = true;
  } catch { onReadError?.(); }
  return new Map([...groups].map(([key, candidates]) => [key.slice(prefix.length), read(window, key, enumerated ? candidates : undefined, onReadError)]));
}

function persist(storage: Storage, key: string, raw: string) {
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error('Storage unavailable');
}

function flushRecord(browser: Window, store: Store, key: string, entry: Pending) {
  if (entry.superseded || Date.now() >= entry.expires) return;
  const storage = browser.localStorage;
  const candidates = keys(storage, key + checkpoint);
  let state = snapshot(storage, key, candidates);
  if (same(state, entry.base)) {
    const id = key + checkpoint + entry.expires + ':' + crypto.randomUUID();
    persist(storage, id, JSON.stringify({ canonical: state.canonical, generation: state.generation + 1,
      value: entry.value }));
    scheduleCleanup(browser, store, entry.expires);
    state = snapshot(storage, key, keys(storage, key + checkpoint));
  }
  remember(store, key, state);
}

function schedule(browser: Window, store: Store) {
  if (store.timer !== undefined) return;
  const flush = () => {
    for (const [key, entry] of store.pending) {
      try { flushRecord(browser, store, key, entry); } catch { continue; }
      store.pending.delete(key);
      entry.notify?.();
    }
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

export function saveRecoveryValue<T extends { submittedAt: number }>(name: string, value: T | null, notify?: () => void) {
  const browser = window;
  const key = prefix + name;
  const store = storeFor(browser);
  const prior = store.pending.get(key);
  let base = (prior && !prior.superseded ? prior.base : store.snapshots.get(key)) ??
    { canonical: null, revision: '', generation: 0, value: null };
  const expires = (value?.submittedAt ?? Date.now()) + recoveryLifetime;
  try {
    const storage = browser.localStorage;
    const candidates = keys(storage, key + checkpoint);
    base = snapshot(storage, key, candidates);
    const id = crypto.randomUUID();
    if (value === null) {
      const fence = key + checkpoint + expires + deleted + id;
      try {
        persist(storage, fence, '1');
      } catch {
        // Reuse a stored record's space while preserving a distinct retirement fence.
        const raw = JSON.stringify(id);
        try { persist(storage, key, raw); }
        catch (error) {
          if (!base.revision || storage.getItem(key) !== null) throw error;
          persist(storage, base.revision, JSON.stringify({ retired: id }));
        }
        remember(store, key, snapshot(storage, key, keys(storage, key + checkpoint)));
        store.pending.delete(key);
        return;
      }
      scheduleCleanup(browser, store, expires);
      storage.removeItem(key);
      if (storage.getItem(key) !== null) throw new Error('Storage unavailable');
      remember(store, key, snapshot(storage, key, keys(storage, key + checkpoint)));
    } else {
      const raw = JSON.stringify({ ...value, recoveryRevision: id });
      persist(storage, key, raw);
      remember(store, key, { canonical: raw, revision: '', generation: 0, value });
    }
    store.pending.delete(key);
  } catch {
    store.pending.set(key, { base, value, expires, notify });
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
