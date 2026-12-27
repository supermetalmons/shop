import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  anonymousSessionTestHooks,
  currentAnonymousSession,
  ensureAnonymousSession,
  logoutAnonymousSession,
  subscribeAnonymousSession,
} from '../../../src/lib/anonymousSession.ts';

const dom = new JSDOM('', { url: 'https://mons.shop' });
Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
Object.defineProperty(globalThis, 'StorageEvent', { configurable: true, value: dom.window.StorageEvent });

const NOW_MS = Date.parse('2026-08-25T12:00:00.000Z');
const SUBJECT = 'anon:123e4567-e89b-42d3-a456-426614174000';

test.beforeEach(() => {
  dom.window.localStorage.clear();
  anonymousSessionTestHooks.resetValidation();
  globalThis.fetch = async () => { throw new Error('Unexpected fetch'); };
});

test('anonymous session creates, persists non-secret metadata, and reuses the cached identity', async () => {
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  const calls: Array<{ input: string; headers: Headers; credentials: RequestCredentials | undefined }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), headers: new Headers(init?.headers), credentials: init?.credentials });
    return Response.json({
      subject: SUBJECT,
      refreshedAt: NOW_MS,
      expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
    });
  };
  try {
    const [session, concurrent] = await Promise.all([
      ensureAnonymousSession(),
      ensureAnonymousSession(),
    ]);
    assert.equal(session.subject, SUBJECT);
    assert.deepEqual(concurrent, session);
    assert.deepEqual(currentAnonymousSession(NOW_MS), session);
    assert.equal((await ensureAnonymousSession()).subject, SUBJECT);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, '/api/auth/anonymous/session');
    assert.equal(calls[0].headers.get('x-mons-csrf'), '1');
    assert.equal(calls[0].headers.get('authorization'), null);
    assert.equal(calls[0].credentials, 'same-origin');
    const stored = dom.window.localStorage.getItem(anonymousSessionTestHooks.storageKey) || '';
    assert.equal(stored.includes('mons_anon_v1'), false);
  } finally {
    Date.now = originalNow;
  }
});

test('anonymous session marks local renewals without marking external changes or logout', async () => {
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  const seen: Array<{ subject: string | null; reason?: 'session-renewed' }> = [];
  const unsubscribe = subscribeAnonymousSession((subject, reason) => seen.push({ subject, reason }));
  let subject = SUBJECT;
  globalThis.fetch = async () => Response.json({
    subject,
    refreshedAt: NOW_MS,
    expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
  });
  try {
    await ensureAnonymousSession(true);
    subject = 'anon:223e4567-e89b-42d3-a456-426614174000';
    await ensureAnonymousSession(true);
    window.dispatchEvent(new dom.window.StorageEvent('storage', {
      key: anonymousSessionTestHooks.storageKey,
      newValue: JSON.stringify({ subject: SUBJECT, refreshedAt: NOW_MS, expiresAt: NOW_MS + 86_400_000 }),
    }));
    await logoutAnonymousSession();
    assert.deepEqual(seen, [
      { subject: SUBJECT, reason: 'session-renewed' },
      { subject, reason: 'session-renewed' },
      { subject: SUBJECT, reason: undefined },
      { subject: null, reason: undefined },
    ]);
  } finally {
    unsubscribe();
    Date.now = originalNow;
  }
});

test('a warmed guest follows cross-tab changes before subscription and after unmount', async () => {
  const key = anonymousSessionTestHooks.storageKey;
  const original = { subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
  const replacement = { ...original, subject: 'anon:223e4567-e89b-42d3-a456-426614174000' };
  let calls = 0;
  globalThis.fetch = async () => Response.json(++calls === 1 ? original : replacement);
  await ensureAnonymousSession();
  const newValue = JSON.stringify(replacement);
  window.localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
  assert.deepEqual(currentAnonymousSession(), replacement);
  const seen: Array<string | null> = [];
  const unsubscribe = subscribeAnonymousSession(subject => seen.push(subject));
  try {
    await Promise.all([ensureAnonymousSession(), ensureAnonymousSession()]);
    assert.equal(calls, 2);
    assert.deepEqual(seen, [replacement.subject]);
  } finally {
    unsubscribe();
  }
  window.localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
  assert.equal(currentAnonymousSession(), null);
  assert.deepEqual(seen, [replacement.subject]);
});

test('anonymous session validates cached metadata against the HttpOnly cookie', async () => {
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  const replacement = 'anon:223e4567-e89b-42d3-a456-426614174000';
  dom.window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify({
    subject: SUBJECT,
    refreshedAt: NOW_MS,
    expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
  }));
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({
      subject: replacement,
      refreshedAt: NOW_MS,
      expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
    });
  };
  try {
    assert.equal((await ensureAnonymousSession()).subject, replacement);
    assert.equal(calls, 1);
    assert.equal(currentAnonymousSession(NOW_MS)?.subject, replacement);
  } finally {
    Date.now = originalNow;
  }
});

test('anonymous session remains usable when metadata storage is unavailable', async () => {
  const originalStorage = Object.getOwnPropertyDescriptor(dom.window, 'localStorage');
  Object.defineProperty(dom.window, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => null,
      removeItem: () => undefined,
      setItem: () => { throw new DOMException('blocked', 'SecurityError'); },
    },
  });
  const nowMs = Date.now();
  globalThis.fetch = async () => Response.json({
    subject: SUBJECT,
    refreshedAt: nowMs,
    expiresAt: nowMs + 30 * 24 * 60 * 60 * 1000,
  });
  try {
    assert.equal((await ensureAnonymousSession(true)).subject, SUBJECT);
    globalThis.fetch = async () => { throw new Error('Unexpected second session request'); };
    assert.equal((await ensureAnonymousSession()).subject, SUBJECT);
    assert.equal(currentAnonymousSession(nowMs)?.subject, SUBJECT);
  } finally {
    if (originalStorage) Object.defineProperty(dom.window, 'localStorage', originalStorage);
  }
});

test('anonymous logout retains local state when remote revocation fails', async () => {
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  globalThis.fetch = async () => Response.json({
    subject: SUBJECT,
    refreshedAt: NOW_MS,
    expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
  });
  try {
    await ensureAnonymousSession(true);
    globalThis.fetch = async () => { throw new TypeError('offline'); };
    await assert.rejects(logoutAnonymousSession(), /offline/);
    assert.equal(currentAnonymousSession(NOW_MS)?.subject, SUBJECT);
  } finally {
    Date.now = originalNow;
  }
});

test('anonymous refresh preserves its session through gateway and malformed-response failures', async () => {
  const session = { subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 };
  globalThis.fetch = async () => Response.json(session);
  await ensureAnonymousSession(true);
  for (const response of [
    () => new Response('<html>Bad gateway</html>', { status: 502 }),
    () => Response.json({ error: 'internal' }, { status: 503 }),
    () => new Response('{', { status: 200 }),
    () => Response.json({ subject: 'invalid' }),
  ]) {
    globalThis.fetch = async () => response();
    await assert.rejects(ensureAnonymousSession(true), (error) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'unavailable');
      return true;
    });
    assert.deepEqual(currentAnonymousSession(), session);
    globalThis.fetch = async () => Response.json(session);
    assert.deepEqual(await ensureAnonymousSession(true), session);
  }
});

test('anonymous refresh accepts 8 KiB and cancels an oversized stream without replacing the session', async () => {
  const session = { subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 };
  const json = JSON.stringify(session).padEnd(8192);
  globalThis.fetch = async () => new Response(json);
  assert.deepEqual(await ensureAnonymousSession(true), session);

  let canceled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of [json, ' ', '\n']) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() { canceled = true; },
  }));
  await assert.rejects(ensureAnonymousSession(true), {
    message: 'Authentication returned an invalid response', code: 'unavailable', responseReceived: true,
  });
  assert.equal(canceled, true);
  assert.deepEqual(currentAnonymousSession(), session);
});

test('anonymous credential rejection remains terminal regardless of response format', async () => {
  for (const status of [401, 403]) {
    for (const json of [true, false]) {
      globalThis.fetch = async () => json
        ? Response.json({ error: { code: 'unavailable' } }, { status })
        : new Response('<html>Denied</html>', { status });
      await assert.rejects(ensureAnonymousSession(true), (error) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, status === 401 ? 'unauthenticated' : 'permission-denied');
        return true;
      });
      assert.equal(currentAnonymousSession(), null);
    }
  }
});

test('anonymous authentication preserves service retry delays and normalizes rate limits', async () => {
  for (const scenario of [
    {
      response: () => Response.json({ error: { code: 'unavailable' } }, { status: 503, headers: { 'Retry-After': '7' } }),
      code: 'unavailable', retryAfterMs: 7_000,
    },
    {
      response: () => Response.json({ error: { code: 'unavailable', retryAfterMs: 12_000 } }, { status: 503 }),
      code: 'unavailable', retryAfterMs: 12_000,
    },
    {
      response: () => Response.json({ error: { code: 'unavailable', retryAfterMs: 30_000 } }, { status: 429 }),
      code: 'resource-exhausted', retryAfterMs: 30_000,
    },
    {
      response: () => new Response('<html>Too many requests</html>', { status: 429, headers: { 'Retry-After': '60' } }),
      code: 'resource-exhausted', retryAfterMs: 60_000,
    },
    {
      response: () => Response.json({ error: { code: 'resource-exhausted' } }, { status: 429, headers: { 'Retry-After': '120' } }),
      code: 'resource-exhausted', retryAfterMs: 120_000,
    },
    {
      response: () => new Response('{', { status: 429 }),
      code: 'resource-exhausted', retryAfterMs: 60_000,
    },
  ]) {
    globalThis.fetch = async () => scenario.response();
    await assert.rejects(ensureAnonymousSession(true), (error) => {
      assert.ok(error instanceof Error);
      const failure = error as Error & { code?: string; retryAfterMs?: number };
      assert.equal(failure.code, scenario.code);
      assert.equal(failure.retryAfterMs, scenario.retryAfterMs);
      return true;
    });
    assert.equal(currentAnonymousSession(), null);
  }
});

test('anonymous logout clears local state when the server responds with an error', async () => {
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  globalThis.fetch = async () => Response.json({
    subject: SUBJECT,
    refreshedAt: NOW_MS,
    expiresAt: NOW_MS + 30 * 24 * 60 * 60 * 1000,
  });
  try {
    await ensureAnonymousSession(true);
    globalThis.fetch = async () => Response.json({
      ok: false,
      error: { code: 'unavailable', message: 'Authentication is temporarily unavailable.' },
    }, { status: 503 });
    await assert.rejects(logoutAnonymousSession(), /temporarily unavailable/);
    assert.equal(currentAnonymousSession(NOW_MS), null);
  } finally {
    Date.now = originalNow;
  }
});
