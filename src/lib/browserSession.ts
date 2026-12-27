import type { BrowserSession } from '../../shared/api/browserSession';
import type { ApiRoute } from '../../shared/api/validatedRoute';
import { AUTHENTICATED_API_ORIGIN } from './authenticatedApiOrigin';
import { readSessionJson } from './sessionResponse';

const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

type BrowserSessionListener = (subject: string | null, reason?: 'session-renewed') => void;

export function createBrowserSessionClient(options: {
  storageKey: string;
  lockName: string;
  route: ApiRoute<string, number, BrowserSession>;
  logoutPath?: string;
}) {
  const STORAGE_KEY = options.storageKey;
  const LOCK_NAME = options.lockName;
  const listeners = new Set<BrowserSessionListener>();
  let ensurePromise: Promise<BrowserSession> | null = null;
  let fallbackMutationTail: Promise<unknown> = Promise.resolve();
  let validatedSubject: string | null = null;
  let memorySession: BrowserSession | null = null;

  function parseSession(value: unknown, nowMs = Date.now()): BrowserSession | null {
    return options.route.decode(value, nowMs);
  }

  function storedValue(): string | null {
    try {
      return typeof window === 'undefined' ? null : window.localStorage?.getItem(STORAGE_KEY) || null;
    } catch {
      return null;
    }
  }

  function sessionFromStoredValue(raw: string | null, nowMs = Date.now()): BrowserSession | null {
    if (!raw) return null;
    try {
      return parseSession(JSON.parse(raw), nowMs);
    } catch {
      return null;
    }
  }

  function readSession(nowMs = Date.now()): BrowserSession | null {
    const inMemory = parseSession(memorySession, nowMs);
    if (inMemory) return inMemory;
    memorySession = sessionFromStoredValue(storedValue(), nowMs);
    syncStorageListener();
    return memorySession;
  }

  function notify(session: BrowserSession | null, reason?: 'session-renewed'): void {
    syncStorageListener();
    for (const listener of listeners) listener(session?.subject || null, reason);
  }

  function writeSession(session: BrowserSession): BrowserSession {
    memorySession = session;
    try {
      window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(session));
    } catch {}
    validatedSubject = session.subject;
    notify(session, 'session-renewed');
    return session;
  }

  function removeSession(): void {
    validatedSubject = null;
    memorySession = null;
    try {
      if (typeof window !== 'undefined') window.localStorage?.removeItem(STORAGE_KEY);
    } catch {}
    notify(null);
  }

  async function withSessionLock<T>(operation: () => T | Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(LOCK_NAME, operation);
    }
    const result = fallbackMutationTail.then(operation, operation);
    fallbackMutationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  function invalidResponseError(): Error {
    return Object.assign(new Error('Authentication returned an invalid response'), { code: 'unavailable' });
  }

  function responseError(payload: unknown, response: Response): Error {
    const status = response.status;
    const raw = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as { error?: { code?: unknown; message?: unknown; retryAfterMs?: unknown } }
      : null;
    const error = new Error(
      typeof raw?.error?.message === 'string' ? raw.error.message : 'Authentication failed.',
    ) as Error & { code?: string; responseReceived?: boolean; retryAfterMs?: number };
    error.code = status >= 500 ? 'unavailable'
      : status === 401 ? 'unauthenticated'
        : status === 403 ? 'permission-denied'
          : status === 429 ? 'resource-exhausted'
            : typeof raw?.error?.code === 'string' ? raw.error.code : `http-${status}`;
    const retryAfter = response.headers.get('Retry-After')?.trim();
    const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1_000 : raw?.error?.retryAfterMs;
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      error.retryAfterMs = retryAfterMs;
    } else if (status === 429) {
      error.retryAfterMs = 60_000;
    }
    error.responseReceived = true;
    return error;
  }

  async function call(path: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
      options.route.timeoutMs,
    );
    let responseReceived = false;
    try {
      const response = await fetch(`${AUTHENTICATED_API_ORIGIN}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mons-CSRF': '1',
        },
        body: '{}',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      responseReceived = true;
      const payload = await readSessionJson(response, invalidResponseError).catch((error) => {
        if (!response.ok) throw responseError(null, response);
        throw error;
      });
      if (!response.ok) throw responseError(payload, response);
      return payload;
    } catch (error) {
      if (error instanceof Error) {
        (error as Error & { responseReceived?: boolean }).responseReceived ||= responseReceived;
        throw error;
      }
      const normalized = new Error(String(error)) as Error & { responseReceived?: boolean };
      normalized.responseReceived = responseReceived;
      throw normalized;
    } finally {
      clearTimeout(timeout);
    }
  }

  function responseSession(payload: unknown): BrowserSession {
    const session = parseSession(payload, Date.now());
    if (!session) throw invalidResponseError();
    return session;
  }

  function currentSession(nowMs = Date.now()): BrowserSession | null {
    return readSession(nowMs);
  }

  function currentSubject(nowMs = Date.now()): string | null {
    return readSession(nowMs)?.subject || null;
  }

  function onStorage(event: StorageEvent) {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    memorySession = sessionFromStoredValue(event.newValue);
    validatedSubject = null;
    notify(memorySession);
  }

  function syncStorageListener() {
    if (typeof window === 'undefined') return;
    if (memorySession || listeners.size) window.addEventListener('storage', onStorage);
    else window.removeEventListener('storage', onStorage);
  }

  function subscribe(listener: BrowserSessionListener): () => void {
    listeners.add(listener);
    syncStorageListener();
    return () => {
      listeners.delete(listener);
      syncStorageListener();
    };
  }

  async function ensureSession(forceRefresh = false): Promise<BrowserSession> {
    const existing = readSession();
    if (
      !forceRefresh &&
      existing &&
      validatedSubject === existing.subject &&
      Date.now() - existing.refreshedAt < REFRESH_INTERVAL_MS
    ) return existing;
    if (!ensurePromise) {
      ensurePromise = withSessionLock(async () => {
        const lockedExisting = readSession();
        if (
          !forceRefresh &&
          lockedExisting &&
          validatedSubject === lockedExisting.subject &&
          Date.now() - lockedExisting.refreshedAt < REFRESH_INTERVAL_MS
        ) {
          return lockedExisting;
        }
        const session = responseSession(await call(options.route.path));
        return writeSession(session);
      }).finally(() => {
        ensurePromise = null;
      });
    }
    return ensurePromise;
  }

  async function logoutSession(beforeLogout?: (session: BrowserSession | null) => Promise<void>): Promise<void> {
    await withSessionLock(async () => {
      if (!options.logoutPath) throw new Error('Session logout is unavailable.');
      await beforeLogout?.(readSession());
      try {
        await call(options.logoutPath);
        removeSession();
      } catch (error) {
        if ((error as { responseReceived?: unknown } | null)?.responseReceived === true) removeSession();
        throw error;
      }
    });
  }

  const testHooks = {
    parseSession,
    resetValidation: () => {
      validatedSubject = null;
      memorySession = null;
      syncStorageListener();
    },
    storageKey: STORAGE_KEY,
  };

  return { currentSession, currentSubject, subscribe, ensureSession, logoutSession, testHooks };
}
