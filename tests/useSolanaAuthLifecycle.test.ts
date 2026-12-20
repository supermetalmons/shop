import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement, StrictMode, useLayoutEffect, useState, type ReactNode } from 'react';
import { PublicKey } from '@solana/web3.js';
import { WalletContext } from '@solana/wallet-adapter-react';
import type { DeliveryOrderSummary, GetProfileStateResponse, ReconcileProfileStateResponse } from '../src/types.ts';
import {
  useSolanaAuthWithRuntime,
  useSolanaAuth,
  type SolanaAuthRuntime,
  type SolanaAuthWalletState,
} from '../src/hooks/useSolanaAuth.ts';
import {
  ensureStaffWalletSession,
  installStaffWalletSessionIfUnchanged,
  readStaffWalletSession,
  saveStaffWalletSession,
  staffWalletSessionTestHooks,
  subscribeStaffWalletSession,
  type StaffWalletSession,
} from '../src/lib/staffWalletSession.ts';
import { useShopSignIn } from '../src/shop/account/useShopSignIn.ts';
import { logoutSolanaSessions } from '../src/lib/logoutSolanaSessions.ts';
import {
  anonymousSessionTestHooks,
  currentAnonymousSubject,
  ensureAnonymousSession,
  subscribeAnonymousSession,
} from '../src/lib/anonymousSession.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mons.shop' });
Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: dom.window.MutationObserver });
Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: dom.window.getComputedStyle });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });

const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { useHeaderWallet } = await import('../src/shop/account/useHeaderWallet.ts');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

afterEach(() => cleanup());

const WALLET_A = '11111111111111111111111111111111';
const WALLET_B = 'So11111111111111111111111111111111111111112';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function shipment(deliveryId: number, status = 'processing'): DeliveryOrderSummary {
  return { dropId: 'drop', deliveryId, status, items: [] };
}

function readyState(
  wallet: string,
  shipments: DeliveryOrderSummary[] = [],
  email = 'owner@example.com',
): GetProfileStateResponse {
  return {
    responseMode: 'profile-state',
    sessionWallet: wallet,
    profile: { status: 'ready', value: { wallet, email } },
    shipments: { status: 'ready', value: shipments },
    nextCursor: null,
  };
}

function emptyState(): GetProfileStateResponse {
  return {
    responseMode: 'profile-state',
    sessionWallet: null,
    profile: null,
    shipments: null,
    nextCursor: null,
  };
}

class RuntimeHarness {
  uid: string | null = 'auth-a';
  staffSession: StaffWalletSession | null = null;
  anonymousUidCounter = 0;
  nowMs = 1_000;
  visible = true;
  signOutCalls = 0;
  loadCalls = 0;
  reconcileCalls = 0;
  authenticateCalls = 0;
  nextState: GetProfileStateResponse = readyState(WALLET_A, [shipment(1)]);
  loadImpl: () => Promise<GetProfileStateResponse> = async () => this.nextState;
  reconcileImpl: () => Promise<ReconcileProfileStateResponse> = async () => ({ mergedStripeDeliveryOrders: 0 });
  signOutImpl: () => Promise<void> = async () => {
    this.nextState = emptyState();
    this.emitAuthSubject(null);
  };
  authenticateImpl: (wallet: string) => Promise<{ wallet: string }> = async (wallet) => {
    this.nextState = readyState(wallet);
    return { wallet };
  };
  authSubjectListeners = new Set<(uid: string | null, reason?: 'credential-expired' | 'session-renewed') => void>();
  refreshListeners = new Set<() => void>();
  nextTimerId = 1;
  timers = new Map<number, { at: number; callback: () => void; delay: number }>();

  runtime: SolanaAuthRuntime = {
    currentAuthSubject: () => this.uid,
    subscribeAuthSubject: (listener) => {
      this.authSubjectListeners.add(listener);
      return () => this.authSubjectListeners.delete(listener);
    },
    ensureAuthenticated: async () => {
      if (!this.uid) {
        this.anonymousUidCounter += 1;
        this.emitAuthSubject(`auth-anonymous-${this.anonymousUidCounter}`);
      }
      return this.uid!;
    },
    loadProfileState: async () => {
      this.loadCalls += 1;
      return this.loadImpl();
    },
    reconcileProfileState: async () => {
      this.reconcileCalls += 1;
      return this.reconcileImpl();
    },
    authenticateWallet: async (wallet) => {
      this.authenticateCalls += 1;
      return this.authenticateImpl(wallet);
    },
    signOut: async () => {
      this.signOutCalls += 1;
      await this.signOutImpl();
    },
    subscribeRefreshEvents: (listener) => {
      this.refreshListeners.add(listener);
      return () => this.refreshListeners.delete(listener);
    },
    isPageVisible: () => this.visible,
    now: () => this.nowMs,
    setTimer: (callback, delay) => {
      const id = this.nextTimerId++;
      this.timers.set(id, { at: this.nowMs + delay, callback, delay });
      return id;
    },
    clearTimer: (timer) => {
      if (typeof timer === 'number') this.timers.delete(timer);
    },
    currentStaffSession: () => this.staffSession,
    installStaffSession: async (session, expectedToken, isCurrent) => {
      if (isCurrent && !isCurrent()) return null;
      if ((this.staffSession?.token || null) !== expectedToken) return this.staffSession;
      this.staffSession = session;
      this.emitAuthSubject(session.wallet);
      return session;
    },
  };

  emitAuthSubject(uid: string | null, reason?: 'credential-expired' | 'session-renewed') {
    this.uid = uid;
    this.authSubjectListeners.forEach((listener) => listener(uid, reason));
  }

  emitRefresh() {
    this.refreshListeners.forEach((listener) => listener());
  }

  advance(ms: number) {
    const target = this.nowMs + ms;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.nowMs = timer.at;
      timer.callback();
    }
    this.nowMs = target;
  }

  timerDelays() {
    return [...this.timers.values()].map((timer) => timer.delay);
  }
}

function walletState(wallet: string | null): SolanaAuthWalletState {
  return {
    connected: Boolean(wallet),
    publicKey: wallet ? { toBase58: () => wallet } : null,
    signMessage: async () => new Uint8Array(64),
  };
}

test('disconnected sessions restore complete profile state through the API', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  assert.equal(result.current.sessionResolution, 'settled');
  assert.deepEqual(result.current.profile, { wallet: WALLET_A, email: 'owner@example.com' });
  assert.deepEqual(result.current.shipments, [shipment(1)]);
  assert.equal(result.current.profileReady, true);
  assert.equal(result.current.shipmentsReady, true);
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
  assert.deepEqual(harness.timerDelays(), [60_000]);
});

test('an authenticated Auth user without a wallet session settles signed out', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  assert.equal(result.current.sessionWallet, null);
  assert.equal(result.current.loading, false);
});

test('the auth subject observes identities created after render', async () => {
  const harness = new RuntimeHarness();
  harness.uid = null;
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  assert.match(result.current.authSubject || '', /^auth-anonymous-/);
  await act(async () => harness.emitAuthSubject('auth-replacement'));
  assert.equal(result.current.authSubject, 'auth-replacement');
});

for (const initialSubject of [null, 'auth-a']) {
  test(`a guest resolved between render and subscription corrects a ${initialSubject ? 'stale' : 'missing'} subject with one profile request`, async () => {
    const harness = new RuntimeHarness();
    harness.uid = initialSubject;
    const profile = deferred<GetProfileStateResponse>();
    harness.loadImpl = () => profile.promise;
    const { result } = renderHook(() => {
      useLayoutEffect(() => harness.emitAuthSubject('auth-b', 'session-renewed'), []);
      return useSolanaAuthWithRuntime(walletState(null), harness.runtime);
    });
    assert.equal(result.current.authSubject, 'auth-b');
    await act(async () => profile.resolve(emptyState()));
    assert.equal(result.current.sessionResolution, 'settled');
    assert.equal(harness.loadCalls, 1);
  });
}

test('a connected-wallet mismatch clears state and signs Auth out once', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_B), harness.runtime));
  await waitFor(() => assert.equal(harness.signOutCalls, 1));
  await waitFor(() => assert.equal(result.current.sessionWallet, null));
});

test('switching the connected extension account begins logout before refresh effects', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.signOutImpl = () => new Promise(() => {});
  const layoutSignOutCalls: number[] = [];
  const { result, rerender } = renderHook(
    ({ wallet }: { wallet: string | null }) => {
      const authState = useSolanaAuthWithRuntime(walletState(wallet), harness.runtime);
      useLayoutEffect(() => {
        layoutSignOutCalls.push(harness.signOutCalls);
      }, [wallet]);
      return authState;
    },
    { initialProps: { wallet: null as string | null } },
  );
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const loadCalls = harness.loadCalls;

  rerender({ wallet: WALLET_B });
  assert.equal(result.current.sessionWallet, null);
  assert.equal(layoutSignOutCalls.at(-1), 1);
  await act(async () => Promise.resolve());
  assert.equal(harness.loadCalls, loadCalls);
});

test('partial API failures retain state and recover section-by-section', async () => {
  const harness = new RuntimeHarness();
  const first = shipment(1);
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.shipmentsReady, true));
  harness.nextState = {
    responseMode: 'profile-state',
    sessionWallet: WALLET_A,
    profile: { status: 'error', error: { code: 'unavailable', message: 'profile unavailable' } },
    shipments: { status: 'error', error: { code: 'deadline-exceeded', message: 'shipments timed out' } },
  };
  await act(async () => assert.equal(await result.current.refreshProfileState(), false));
  assert.deepEqual(result.current.shipments, [first]);
  assert.equal(result.current.profileError, 'profile unavailable');
  assert.equal(result.current.shipmentsError, 'shipments timed out');
  assert.equal(result.current.sessionResolution, 'settled');

  harness.nextState = readyState(WALLET_A, [shipment(2)], 'new@example.com');
  await act(async () => result.current.refreshProfileState());
  assert.deepEqual(result.current.profile, { wallet: WALLET_A, email: 'new@example.com' });
  assert.deepEqual(result.current.shipments, [shipment(2)]);
  assert.equal(result.current.profileError, null);
  assert.equal(result.current.shipmentsError, null);
});

test('steady polling waits sixty seconds and refresh events run immediately', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  await waitFor(() => assert.equal(harness.reconcileCalls, 1));
  const baseline = harness.loadCalls;
  await act(async () => harness.advance(59_999));
  assert.equal(harness.loadCalls, baseline);
  await act(async () => harness.advance(1));
  await waitFor(() => assert.equal(harness.loadCalls, baseline + 1));
  harness.nextState = readyState(WALLET_A, [shipment(3)]);
  await act(async () => harness.emitRefresh());
  await waitFor(() => assert.deepEqual(result.current.shipments, [shipment(3)]));
});

test('steady polling pauses while hidden and resumes from a visibility event', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  await waitFor(() => assert.equal(harness.reconcileCalls, 1));
  const baseline = harness.loadCalls;
  harness.visible = false;
  await act(async () => harness.advance(60_000));
  assert.equal(harness.loadCalls, baseline);
  assert.deepEqual(harness.timerDelays(), []);
  harness.visible = true;
  await act(async () => harness.emitRefresh());
  await waitFor(() => assert.equal(harness.loadCalls, baseline + 1));
});

test('default auth browser events refresh only while visible and unsubscribe on unmount', async t => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  anonymousSessionTestHooks.resetValidation();
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  t.after(() => {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
    else Reflect.deleteProperty(document, 'visibilityState');
    window.localStorage.clear();
    window.sessionStorage.clear();
    anonymousSessionTestHooks.resetValidation();
  });
  let loads = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const pathname = new URL(String(input), 'https://mons.shop').pathname;
    if (pathname === '/api/auth/anonymous/session') return Response.json({
      subject: 'anon:123e4567-e89b-42d3-a456-426614174000',
      refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000,
    });
    assert.equal(pathname, '/api/profile/state');
    loads++;
    return Response.json(emptyState());
  });
  const wallet = {
    autoConnect: false, wallets: [], wallet: null, publicKey: null,
    connecting: false, connected: false, disconnecting: false,
    select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  };
  const wrapper = ({ children }: { children: ReactNode }) => createElement(WalletContext.Provider, { value: wallet }, children);
  const view = renderHook(() => useSolanaAuth(), { wrapper });
  await waitFor(() => assert.equal(view.result.current.sessionResolution, 'settled'));
  await act(async () => { await view.result.current.refreshProfileState(); });
  for (const [target, event] of [
    [window, 'focus'], [window, 'online'], [document, 'visibilitychange'],
  ] as const) {
    const baseline = loads;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => { target.dispatchEvent(new dom.window.Event(event)); });
    assert.equal(loads, baseline);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => { target.dispatchEvent(new dom.window.Event(event)); });
    assert.equal(loads, baseline + 1);
  }
  view.unmount();
  const baseline = loads;
  await act(async () => {
    window.dispatchEvent(new dom.window.Event('focus'));
    window.dispatchEvent(new dom.window.Event('online'));
    document.dispatchEvent(new dom.window.Event('visibilitychange'));
  });
  assert.equal(loads, baseline);
});

test('transient failures use the bounded retry schedule', async () => {
  const harness = new RuntimeHarness();
  harness.loadImpl = async () => {
    throw Object.assign(new Error('offline'), { code: 'unavailable' });
  };
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.deepEqual(harness.timerDelays(), [400]));
  assert.equal(result.current.sessionResolution, 'resolving');
  const expectedNext = [800, 1_600, 5_000, 30_000, 60_000, 60_000];
  for (const [index, delay] of [400, 800, 1_600, 5_000, 30_000, 60_000].entries()) {
    await act(async () => harness.advance(delay));
    await waitFor(() => assert.equal(harness.loadCalls, index + 2));
    assert.deepEqual(harness.timerDelays(), [expectedNext[index]]);
  }
});

test('reconciliation awaits a fresh profile state before resolving', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  await waitFor(() => assert.equal(harness.reconcileCalls, 1));
  const baseline = harness.reconcileCalls;
  harness.nextState = readyState(WALLET_A, [shipment(4)]);
  await act(async () => {
    assert.deepEqual(await result.current.reconcileProfile({ includeDeliveryRecovery: true }), {
      mergedStripeDeliveryOrders: 0,
    });
  });
  assert.equal(harness.reconcileCalls, baseline + 1);
  assert.deepEqual(result.current.shipments, [shipment(4)]);
});

test('concurrent refreshes share one request and queue one follow-up', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const first = deferred<GetProfileStateResponse>();
  let calls = 0;
  harness.loadImpl = () => {
    calls += 1;
    return calls === 1 ? first.promise : Promise.resolve(readyState(WALLET_A, [shipment(5)]));
  };
  await act(async () => {
    const firstRefresh = result.current.refreshProfileState();
    const secondRefresh = result.current.refreshProfileState();
    assert.equal(firstRefresh, secondRefresh);
    first.resolve(readyState(WALLET_A, [shipment(4)]));
    await firstRefresh;
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.current.shipments, [shipment(5)]);
});

test('stale in-flight responses cannot restore a replaced Auth user', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  const stale = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => stale.promise;
  await act(async () => {
    void result.current.refreshProfileState();
  });
  harness.loadImpl = async () => emptyState();
  await act(async () => harness.emitAuthSubject('auth-b'));
  await act(async () => stale.resolve(readyState(WALLET_A)));
  await waitFor(() => assert.equal(result.current.sessionWallet, null));
});

test('sign-in establishes and refreshes API-backed profile state', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  await act(async () => result.current.signIn());
  assert.equal(harness.authenticateCalls, 1);
  assert.equal(result.current.sessionWallet, WALLET_A);
  assert.deepEqual(result.current.profile, { wallet: WALLET_A, email: 'owner@example.com' });
});

test('restored Auth staff sessions are discarded before wallet-only sign-in', async () => {
  const harness = new RuntimeHarness();
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = () => false;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(harness.signOutCalls, 1));
  await waitFor(() => assert.equal(result.current.sessionWallet, null));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  assert.equal(result.current.loading, false);
});

test('allowlisted staff sign-in uses the server challenge without Auth wallet binding', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  let staffChallengeCalls = 0;
  let staffSessionCalls = 0;
  let signedMessage = '';
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.uid === wallet;
  harness.runtime.createStaffChallenge = async () => {
    staffChallengeCalls += 1;
    return { challengeId: 'challenge', message: 'server staff challenge', expiresAt: 10_000 };
  };
  harness.runtime.authenticateStaffWallet = async (_challengeId, signature) => {
    staffSessionCalls += 1;
    assert.deepEqual(signature, new Uint8Array(64).fill(9));
    harness.nextState = readyState(WALLET_A);
    return {
      wallet: WALLET_A,
      token: 'staff-token',
      refreshedAt: 1_000,
      expiresAt: 100_000,
    };
  };
  const wallet: SolanaAuthWalletState = {
    ...walletState(WALLET_A),
    signMessage: async (message) => {
      signedMessage = new TextDecoder().decode(message);
      return new Uint8Array(64).fill(9);
    },
  };
  const { result } = renderHook(() => useSolanaAuthWithRuntime(wallet, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  const baselineAuthAuthentications = harness.anonymousUidCounter;
  await act(async () => result.current.signIn());
  assert.equal(staffChallengeCalls, 1);
  assert.equal(staffSessionCalls, 1);
  assert.equal(signedMessage, 'server staff challenge');
  assert.equal(harness.authenticateCalls, 0);
  assert.equal(harness.anonymousUidCounter, baselineAuthAuthentications);
  assert.equal(result.current.sessionWallet, WALLET_A);
  assert.equal(result.current.authenticated, true);
  assert.equal(result.current.authSubject, WALLET_A);
});

test('wallet switching during staff exchange cannot install the stale credential', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.staffSession?.wallet === wallet;
  harness.runtime.createStaffChallenge = async () => ({
    challengeId: 'challenge',
    message: 'server staff challenge',
    expiresAt: 10_000,
  });
  const exchange = deferred<StaffWalletSession>();
  harness.runtime.authenticateStaffWallet = async () => exchange.promise;
  const { result, rerender } = renderHook(
    ({ wallet }: { wallet: string | null }) => useSolanaAuthWithRuntime(walletState(wallet), harness.runtime),
    { initialProps: { wallet: WALLET_A as string | null } },
  );
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  let signIn!: Promise<{ wallet: string }>;
  await act(async () => {
    signIn = result.current.signIn();
    await Promise.resolve();
  });
  rerender({ wallet: WALLET_B });
  const rejected = assert.rejects(signIn, /Wallet changed during sign-in/);
  await act(async () => exchange.resolve({
    wallet: WALLET_A,
    token: 'stale-staff-token',
    refreshedAt: 1_000,
    expiresAt: 100_000,
  }));
  await rejected;
  assert.equal(harness.staffSession, null);
  assert.notEqual(result.current.authSubject, WALLET_A);
});

test('same-wallet cross-tab replacement wins over an in-flight staff exchange', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.staffSession?.wallet === wallet;
  harness.runtime.createStaffChallenge = async () => ({
    challengeId: 'challenge',
    message: 'server staff challenge',
    expiresAt: 10_000,
  });
  const exchange = deferred<StaffWalletSession>();
  harness.runtime.authenticateStaffWallet = async () => exchange.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  let signIn!: Promise<{ wallet: string }>;
  await act(async () => {
    signIn = result.current.signIn();
    await Promise.resolve();
  });
  const replacement: StaffWalletSession = {
    wallet: WALLET_A,
    token: 'replacement-staff-token',
    refreshedAt: 1_001,
    expiresAt: 100_001,
  };
  await act(async () => {
    harness.staffSession = replacement;
    harness.nextState = readyState(WALLET_A);
    harness.emitAuthSubject(WALLET_A);
  });
  await act(async () => exchange.resolve({
    wallet: WALLET_A,
    token: 'stale-staff-token',
    refreshedAt: 1_000,
    expiresAt: 100_000,
  }));
  assert.deepEqual(await signIn, { wallet: WALLET_A });
  assert.deepEqual(harness.staffSession, replacement);
});

test('terminal unauthenticated refreshes clear state and reset Auth auth', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  harness.loadImpl = async () => {
    throw Object.assign(new Error('authentication expired'), { code: 'unauthenticated' });
  };
  harness.signOutImpl = async () => {
    harness.loadImpl = async () => emptyState();
    harness.emitAuthSubject(null);
  };
  await act(async () => assert.rejects(result.current.refreshProfileState(), /authentication expired/));
  assert.equal(harness.signOutCalls, 1);
  assert.equal(result.current.sessionWallet, null);
});

test('partial reads do not turn successful reconciliation into a failed mutation', async () => {
  const harness = new RuntimeHarness();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(null), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  await waitFor(() => assert.equal(harness.reconcileCalls, 1));
  harness.nextState = {
    responseMode: 'profile-state',
    sessionWallet: WALLET_A,
    profile: { status: 'error', error: { code: 'unavailable', message: 'profile unavailable' } },
    shipments: { status: 'ready', value: [shipment(6)] },
    nextCursor: null,
  };
  const baseline = harness.reconcileCalls;
  await act(async () => {
    assert.deepEqual(await result.current.reconcileProfile(), { mergedStripeDeliveryOrders: 0 });
  });
  assert.equal(harness.reconcileCalls, baseline + 1);
  assert.deepEqual(result.current.shipments, [shipment(6)]);
});

test('same-wallet connectivity changes restart an invalidated initial reconciliation', async () => {
  const harness = new RuntimeHarness();
  const first = deferred<ReconcileProfileStateResponse>();
  let calls = 0;
  harness.reconcileImpl = () => {
    calls += 1;
    return calls === 1
      ? first.promise
      : Promise.resolve({ mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 5_000 } });
  };
  const { result, rerender } = renderHook(
    ({ wallet }: { wallet: string | null }) => useSolanaAuthWithRuntime(walletState(wallet), harness.runtime),
    { initialProps: { wallet: null as string | null } },
  );
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  await waitFor(() => assert.equal(calls, 1));
  rerender({ wallet: WALLET_A });
  await waitFor(() => assert.equal(calls, 2));
  await act(async () => first.resolve({ mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 1_000 } }));
  await waitFor(() => assert.equal(result.current.deliveryRecoveryNextCheckAt, 5_000));
});

test('an action joins restoration without waiting for queued profile refreshes', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  const followUp = deferred<GetProfileStateResponse>();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.loadImpl = () => harness.loadCalls === 1 ? initial.promise : followUp.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(harness.loadCalls, 1));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  let refresh!: Promise<boolean>;
  act(() => {
    gate = result.current.awaitWalletSessionRestoration(WALLET_A);
    refresh = result.current.refreshProfileState();
  });
  await act(async () => {
    initial.resolve(readyState(WALLET_A));
    assert.equal(await gate, 'restored');
  });
  assert.equal(harness.loadCalls, 2);
  assert.equal(harness.authenticateCalls, 0);
  await act(async () => {
    followUp.resolve(readyState(WALLET_A));
    await refresh;
  });
});

test('an action accepts a restored wallet when profile sections are unavailable', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.loadImpl = () => initial.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => {
    initial.resolve({
      responseMode: 'profile-state',
      sessionWallet: WALLET_A,
      profile: { status: 'error', error: { code: 'unavailable', message: 'profile unavailable' } },
      shipments: { status: 'error', error: { code: 'unavailable', message: 'shipments unavailable' } },
    });
    assert.equal(await gate, 'restored');
  });
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
  assert.equal(harness.authenticateCalls, 0);
});

test('failed restoration permits sign-in without displaying its internal error', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => initial.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => {
    initial.reject(Object.assign(new Error('internal restoration error'), { code: 'unavailable' }));
    assert.equal(await gate, 'sign-in-required');
  });
  assert.equal(result.current.error, null);
  assert.equal(result.current.sessionResolution, 'resolving');
  assert.deepEqual(harness.timerDelays(), [400]);
  harness.loadImpl = async () => harness.nextState;
  await act(async () => result.current.signIn());
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
});

test('a settled missing session permits sign-in without an extra restore request', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  const loadCalls = harness.loadCalls;
  assert.equal(await result.current.awaitWalletSessionRestoration(WALLET_A), 'sign-in-required');
  assert.equal(harness.loadCalls, loadCalls);
});

test('anonymous identity bootstrap does not cancel an action waiting for restoration', async () => {
  const harness = new RuntimeHarness();
  harness.uid = null;
  harness.nextState = emptyState();
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => { assert.equal(await gate, 'sign-in-required'); });
  assert.match(result.current.authSubject || '', /^auth-anonymous-/);
});

test('anonymous cookie renewal preserves a pending action when cached metadata has an old subject', async () => {
  const harness = new RuntimeHarness();
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const oldSubject = 'anon:123e4567-e89b-42d3-a456-426614174000';
  const nextSubject = 'anon:223e4567-e89b-42d3-a456-426614174000';
  anonymousSessionTestHooks.resetValidation();
  dom.window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify({
    subject: oldSubject, refreshedAt: now, expiresAt: now + 86_400_000,
  }));
  const renewal = deferred<void>();
  globalThis.fetch = async () => {
    await renewal.promise;
    return Response.json({ subject: nextSubject, refreshedAt: now, expiresAt: now + 86_400_000 });
  };
  harness.nextState = emptyState();
  harness.runtime.currentAuthSubject = currentAnonymousSubject;
  harness.runtime.subscribeAuthSubject = subscribeAnonymousSession;
  harness.runtime.ensureAuthenticated = async () => (await ensureAnonymousSession()).subject;
  let signatures = 0;
  const wallet = {
    ...walletState(WALLET_A),
    signMessage: async () => { signatures += 1; return new Uint8Array(64); },
  };
  const { result, unmount } = renderHook(() => useSolanaAuthWithRuntime(wallet, harness.runtime));
  try {
    assert.equal(result.current.authSubject, oldSubject);
    const originalSignal = result.current.intentCancellationSignal;
    let action!: Promise<{ wallet: string }>;
    act(() => {
      action = result.current.awaitWalletSessionRestoration(WALLET_A).then((outcome) => {
        assert.equal(outcome, 'sign-in-required');
        return result.current.signIn();
      });
    });
    await act(async () => {
      renewal.resolve();
      assert.deepEqual(await action, { wallet: WALLET_A });
    });
    assert.equal(result.current.authSubject, nextSubject);
    assert.equal(originalSignal.aborted, false);
    assert.equal(signatures, 1);
    assert.equal(harness.authenticateCalls, 1);
    assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
  } finally {
    unmount();
    globalThis.fetch = originalFetch;
    dom.window.localStorage.removeItem(anonymousSessionTestHooks.storageKey);
    anonymousSessionTestHooks.resetValidation();
  }
});

test('an expired session resets and signs in within the same action', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.loadImpl = () => initial.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(harness.loadCalls, 1));
  let action!: Promise<{ wallet: string }>;
  act(() => {
    action = result.current.awaitWalletSessionRestoration(WALLET_A).then((outcome) => {
      assert.equal(outcome, 'sign-in-required');
      return result.current.signIn();
    });
  });
  await act(async () => {
    harness.loadImpl = async () => harness.nextState;
    initial.reject(Object.assign(new Error('expired session'), { code: 'unauthenticated' }));
    assert.deepEqual(await action, { wallet: WALLET_A });
  });
  assert.equal(harness.signOutCalls, 1);
  assert.equal(harness.authenticateCalls, 1);
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
});

test('local staff credential expiry during bootstrap permits a fresh staff sign-in', async (t) => {
  for (const expiry of ['http-401', 'timestamp'] as const) {
    await t.test(expiry, async () => {
      const harness = new RuntimeHarness();
      const staffWallet = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
      const token = `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`;
      const originalNow = Date.now;
      const now = Date.now();
      const storedSession = { wallet: staffWallet, token, refreshedAt: now - 86_400_001, expiresAt: now + 100_000 };
      await saveStaffWalletSession(storedSession);
      harness.uid = staffWallet;
      harness.nextState = emptyState();
      harness.reconcileImpl = () => new Promise(() => {});
      harness.runtime.isStaffWallet = (wallet) => wallet === staffWallet;
      harness.runtime.hasStaffSession = (wallet) => readStaffWalletSession()?.wallet === wallet;
      harness.runtime.currentStaffSession = readStaffWalletSession;
      harness.runtime.installStaffSession = installStaffWalletSessionIfUnchanged;
      const bootstrap = deferred<void>();
      const originalFetch = globalThis.fetch;
      let refreshCalls = 0;
      globalThis.fetch = async () => {
        refreshCalls += 1;
        return Response.json({ error: { message: 'Staff authentication is required.' } }, { status: 401 });
      };
      const unsubscribe = subscribeStaffWalletSession((wallet, reason) => harness.emitAuthSubject(wallet, reason));
      const ensureAuthenticated = harness.runtime.ensureAuthenticated;
      harness.runtime.ensureAuthenticated = async () => {
        await bootstrap.promise;
        const staffSession = await ensureStaffWalletSession();
        return staffSession?.wallet || ensureAuthenticated();
      };
      let challengeCalls = 0;
      harness.runtime.createStaffChallenge = async () => {
        challengeCalls += 1;
        return { challengeId: 'challenge', message: 'fresh staff challenge', expiresAt: 10_000 };
      };
      harness.runtime.authenticateStaffWallet = async () => {
        harness.nextState = readyState(staffWallet);
        return { ...storedSession, refreshedAt: Date.now(), expiresAt: Date.now() + 100_000 };
      };
      try {
        const { result, unmount } = renderHook(() => useSolanaAuthWithRuntime(walletState(staffWallet), harness.runtime));
        const originalSignal = result.current.intentCancellationSignal;
        let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
        act(() => { gate = result.current.awaitWalletSessionRestoration(staffWallet); });
        await act(async () => {
          if (expiry === 'timestamp') Date.now = () => storedSession.expiresAt;
          bootstrap.resolve();
          assert.equal(await gate, 'sign-in-required');
        });
        assert.equal(originalSignal.aborted, false);
        assert.equal(refreshCalls, expiry === 'timestamp' ? 0 : 1);
        await act(async () => result.current.signIn());
        assert.equal(challengeCalls, 1);
        assert.equal(result.current.hasAuthenticatedWalletSession(staffWallet), true);
        assert.equal(originalSignal.aborted, false);
        unmount();
      } finally {
        unsubscribe();
        globalThis.fetch = originalFetch;
        Date.now = originalNow;
        dom.window.localStorage.removeItem(staffWalletSessionTestHooks.storageKey);
      }
    });
  }
});

test('shop actions continue through wallet selection and real auth restoration', async (t) => {
  for (const outcome of ['restored', 'signed-out', 'expired', 'failed'] as const) {
    await t.test(outcome, async () => {
      const harness = new RuntimeHarness();
      harness.nextState = emptyState();
      harness.reconcileImpl = () => new Promise(() => {});
      const initial = deferred<GetProfileStateResponse>();
      const signature = deferred<Uint8Array>();
      let signatureCalls = 0;
      const messages: string[] = [];
      const { result, rerender, unmount } = renderHook(
        ({ wallet, modalVisible }: { wallet: string | null; modalVisible: boolean }) => {
          const auth = useSolanaAuthWithRuntime({
            ...walletState(wallet),
            signMessage: () => { signatureCalls += 1; return signature.promise; },
          }, harness.runtime);
          const shopSignIn = useShopSignIn({
            auth,
            connectedWallet: wallet || undefined,
            publicKey: wallet ? new PublicKey(wallet) : null,
            wallet: { connecting: false, disconnecting: false },
            walletModalVisible: modalVisible,
            setVisible: () => undefined,
            showToast: (message) => { messages.push(message); },
            isUserRejectedError: () => false,
          });
          return { auth, shopSignIn };
        },
        { initialProps: { wallet: null as string | null, modalVisible: true } },
      );
      await waitFor(() => assert.equal(result.current.auth.sessionResolution, 'settled'));
      const intentSignal = result.current.auth.intentCancellationSignal;
      let action!: Promise<boolean>;
      act(() => { action = result.current.shopSignIn.ensureSignedIn(); });
      harness.loadImpl = () => initial.promise;
      await act(async () => rerender({ wallet: WALLET_A, modalVisible: false }));
      assert.equal(harness.loadCalls, 2);
      await act(async () => {
        harness.loadImpl = async () => harness.nextState;
        if (outcome === 'expired' || outcome === 'failed') {
          initial.reject(Object.assign(new Error('internal restoration failure'), {
            code: outcome === 'expired' ? 'unauthenticated' : 'unavailable',
          }));
        } else {
          initial.resolve(outcome === 'restored' ? readyState(WALLET_A) : emptyState());
        }
      });
      if (outcome !== 'restored') {
        await waitFor(() => assert.equal(signatureCalls, 1));
        await act(async () => { signature.resolve(new Uint8Array(64)); });
      }
      assert.equal(await action, true);
      assert.equal(signatureCalls, outcome === 'restored' ? 0 : 1);
      assert.equal(result.current.auth.hasAuthenticatedWalletSession(WALLET_A), true);
      assert.equal(intentSignal.aborted, false);
      assert.deepEqual(messages, []);
      unmount();
    });
  }
});

test('an action waits for mismatched-session logout before permitting sign-in', async () => {
  const harness = new RuntimeHarness();
  const logout = deferred<void>();
  harness.signOutImpl = async () => {
    await logout.promise;
    harness.nextState = emptyState();
    harness.emitAuthSubject(null);
  };
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_B), harness.runtime));
  await waitFor(() => assert.equal(harness.signOutCalls, 1));
  let finished = false;
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => {
    gate = result.current.awaitWalletSessionRestoration(WALLET_B).then((value) => {
      finished = true;
      return value;
    });
  });
  await act(async () => Promise.resolve());
  assert.equal(finished, false);
  await act(async () => {
    logout.resolve();
    assert.equal(await gate, 'sign-in-required');
  });
  assert.equal(harness.signOutCalls, 1);
});

test('a new action waits for an explicit logout already in progress', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const logout = deferred<void>();
  harness.signOutImpl = async () => {
    await logout.promise;
    harness.nextState = emptyState();
    harness.emitAuthSubject(null);
  };
  let signOut!: Promise<void>;
  act(() => { signOut = result.current.signOut(); });
  const newIntent = result.current.intentCancellationSignal;
  let finished = false;
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => {
    gate = result.current.awaitWalletSessionRestoration(WALLET_A).then((value) => {
      finished = true;
      return value;
    });
  });
  await act(async () => Promise.resolve());
  assert.equal(finished, false);
  assert.equal(harness.authenticateCalls, 0);
  await act(async () => {
    logout.resolve();
    await signOut;
    assert.equal(await gate, 'sign-in-required');
  });
  assert.equal(newIntent.aborted, false);
  assert.equal(harness.signOutCalls, 1);
});

test('explicit logout blocks fresh profile reads and signing until revocation completes', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const logout = deferred<void>();
  harness.signOutImpl = async () => {
    await logout.promise;
    harness.nextState = emptyState();
    harness.emitAuthSubject(null);
  };
  const previousLoads = harness.loadCalls;
  let signOut!: Promise<void>;
  let refresh!: Promise<boolean>;
  act(() => {
    signOut = result.current.signOut();
    refresh = result.current.refreshProfileState();
    harness.emitRefresh();
  });
  await act(async () => {
    await assert.rejects(result.current.signIn(), /Sign-out is in progress/);
  });
  assert.equal(harness.loadCalls, previousLoads);
  assert.equal(harness.authenticateCalls, 0);
  assert.equal(result.current.sessionWallet, null);
  assert.equal(result.current.authenticated, false);
  await act(async () => {
    logout.resolve();
    await Promise.all([signOut, refresh]);
  });
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  assert.equal(result.current.sessionWallet, null);
  assert.equal(result.current.authenticated, false);
});

test('a profile read that finishes during explicit logout cannot restore the old owner', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const profile = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => profile.promise;
  const previousLoads = harness.loadCalls;
  let refresh!: Promise<boolean>;
  await act(async () => { refresh = result.current.refreshProfileState(); });
  assert.equal(harness.loadCalls, previousLoads + 1);
  const logout = deferred<void>();
  harness.signOutImpl = async () => {
    await logout.promise;
    harness.nextState = emptyState();
    harness.emitAuthSubject(null);
  };
  let signOut!: Promise<void>;
  act(() => { signOut = result.current.signOut(); });
  await act(async () => {
    profile.resolve(readyState(WALLET_A));
    await refresh;
  });
  assert.equal(result.current.sessionWallet, null);
  assert.equal(result.current.profile, null);
  harness.loadImpl = async () => harness.nextState;
  await act(async () => { logout.resolve(); await signOut; });
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  assert.equal(result.current.sessionWallet, null);
});

test('failed explicit logout revalidates the retained session after pending refreshes were blocked', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  const logout = deferred<void>();
  harness.signOutImpl = () => logout.promise;
  const previousLoads = harness.loadCalls;
  let signOut!: Promise<void>;
  act(() => {
    signOut = result.current.signOut();
    harness.emitRefresh();
  });
  const rejected = assert.rejects(signOut, /Logout unavailable/);
  await act(async () => Promise.resolve());
  assert.equal(harness.loadCalls, previousLoads);
  assert.equal(result.current.sessionWallet, null);
  await act(async () => {
    logout.reject(new Error('Logout unavailable'));
    await rejected;
  });
  assert.equal(result.current.sessionWallet, WALLET_A);
  assert.equal(result.current.authenticated, true);
  assert.equal(result.current.sessionResolution, 'settled');
});

test('logout invalidates queued staff installation without delaying session revocation', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.staffSession?.wallet === wallet;
  harness.runtime.createStaffChallenge = async () => ({
    challengeId: 'challenge', message: 'Staff challenge', expiresAt: 10_000,
  });
  const session: StaffWalletSession = {
    wallet: WALLET_A, token: 'pending-staff-token', refreshedAt: 1_000, expiresAt: 100_000,
  };
  harness.runtime.authenticateStaffWallet = async () => session;
  const install = deferred<void>();
  let installStarted = false;
  harness.runtime.installStaffSession = async (_session, _expectedToken, isCurrent) => {
    installStarted = true;
    await install.promise;
    assert.ok(isCurrent);
    if (!isCurrent()) return null;
    harness.staffSession = session;
    harness.emitAuthSubject(WALLET_A);
    return session;
  };
  let revokedToken: string | undefined;
  harness.signOutImpl = async () => {
    revokedToken = harness.staffSession?.token;
    harness.staffSession = null;
    harness.emitAuthSubject(null);
  };
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  let signIn!: Promise<{ wallet: string }>;
  await act(async () => { signIn = result.current.signIn(); });
  const rejected = assert.rejects(signIn, /Wallet changed during sign-in/);
  assert.equal(installStarted, true);
  let signOut!: Promise<void>;
  act(() => { signOut = result.current.signOut(); });
  assert.equal(harness.signOutCalls, 1);
  await act(async () => {
    install.resolve();
    await Promise.all([signOut, rejected]);
  });
  assert.equal(harness.signOutCalls, 1);
  assert.equal(revokedToken, undefined);
  assert.equal(harness.staffSession, null);
  assert.equal(result.current.sessionWallet, null);
  assert.equal(result.current.authenticated, false);
});

test('a new action waits through anonymous and staff logout without an intermediate identity', async () => {
  const harness = new RuntimeHarness();
  harness.uid = WALLET_A;
  harness.staffSession = { wallet: WALLET_A, token: 'staff-token', refreshedAt: 1, expiresAt: 10_000 };
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.staffSession?.wallet === wallet;
  harness.reconcileImpl = () => new Promise(() => {});
  const anonymousLogout = deferred<void>();
  const staffLogout = deferred<void>();
  let anonymousSubject: string | null = 'retained-anonymous-subject';
  let staffLogoutStarted = false;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  harness.signOutImpl = () => logoutSolanaSessions({
    readStaffWalletSession: () => harness.staffSession,
    logoutAnonymousSession: async () => {
      await anonymousLogout.promise;
      anonymousSubject = null;
      harness.emitAuthSubject(harness.staffSession?.wallet || anonymousSubject);
    },
    logoutStaffWalletSession: async (captured) => {
      staffLogoutStarted = true;
      await staffLogout.promise;
      if (harness.staffSession?.token === captured?.token) harness.staffSession = null;
      harness.nextState = emptyState();
      harness.emitAuthSubject(harness.staffSession?.wallet || anonymousSubject);
    },
  });
  let signOut!: Promise<void>;
  act(() => { signOut = result.current.signOut(); });
  const newIntent = result.current.intentCancellationSignal;
  let finished = false;
  let restoration!: Promise<unknown>;
  act(() => {
    restoration = result.current.awaitWalletSessionRestoration(WALLET_A).then((value) => {
      finished = true;
      return value;
    });
  });
  assert.equal(staffLogoutStarted, false);
  await act(async () => { anonymousLogout.resolve(); });
  assert.equal(staffLogoutStarted, true);
  assert.equal(finished, false);
  assert.equal(newIntent.aborted, false);
  await act(async () => {
    staffLogout.resolve();
    await signOut;
    assert.equal(await restoration, 'sign-in-required');
  });
  assert.equal(newIntent.aborted, false);
  assert.equal(result.current.sessionWallet, null);
});

test('partial staff logout disconnects the wallet and keeps the failed-session retry', async () => {
  const harness = new RuntimeHarness();
  harness.uid = WALLET_A;
  harness.staffSession = { wallet: WALLET_A, token: 'staff-token', refreshedAt: 1, expiresAt: 10_000 };
  harness.runtime.isStaffWallet = (wallet) => wallet === WALLET_A;
  harness.runtime.hasStaffSession = (wallet) => harness.staffSession?.wallet === wallet;
  harness.reconcileImpl = () => new Promise(() => {});
  let anonymousSubject: string | null = 'retained-anonymous-subject';
  harness.runtime.currentAnonymousSubject = () => anonymousSubject;
  const staffLogout = deferred<void>();
  let anonymousFailure = true;
  let anonymousLogouts = 0;
  let disconnects = 0;
  harness.signOutImpl = () => logoutSolanaSessions({
    readStaffWalletSession: () => harness.staffSession,
    logoutAnonymousSession: async () => {
      anonymousLogouts += 1;
      if (anonymousFailure) throw new TypeError('Failed to fetch');
      anonymousSubject = null;
      harness.emitAuthSubject(harness.staffSession?.wallet || anonymousSubject);
    },
    logoutStaffWalletSession: async () => {
      await staffLogout.promise;
      harness.staffSession = null;
      harness.nextState = emptyState();
      harness.emitAuthSubject(anonymousSubject);
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { result, unmount } = renderHook(() => {
    const [connected, setConnected] = useState(true);
    const auth = useSolanaAuthWithRuntime(walletState(connected ? WALLET_A : null), harness.runtime);
    const header = useHeaderWallet({
      auth,
      wallet: {
        connected, connecting: false, disconnecting: false, wallet: null,
        publicKey: connected ? new PublicKey(WALLET_A) : null,
        disconnect: async () => { disconnects += 1; setConnected(false); },
      },
      signIn: async () => true,
      showToast: () => undefined,
    });
    return { auth, header };
  }, { wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children) });
  try {
    await waitFor(() => assert.equal(result.current.auth.sessionWallet, WALLET_A));
    let completion!: Promise<void>;
    act(() => { completion = result.current.header.disconnect(); });
    await act(async () => { staffLogout.resolve(); await completion; });
    assert.equal(disconnects, 1);
    assert.equal(result.current.header.open, true);
    assert.match(result.current.header.disconnectError || '', /session could not be signed out/);
    anonymousFailure = false;
    await act(async () => { await result.current.header.disconnect(); });
    assert.equal(anonymousLogouts, 2);
    assert.equal(disconnects, 1);
    assert.equal(result.current.header.open, false);
    assert.equal(result.current.header.disconnectError, null);
  } finally {
    unmount();
    client.clear();
  }
});

test('signing in again with the same wallet resets a failed adapter-disconnect retry', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let disconnects = 0;
  let failDisconnect = true;
  const { result, unmount } = renderHook(() => {
    const [connected, setConnected] = useState(true);
    const auth = useSolanaAuthWithRuntime(walletState(connected ? WALLET_A : null), harness.runtime);
    const header = useHeaderWallet({
      auth,
      wallet: {
        connected, connecting: false, disconnecting: false, wallet: null,
        publicKey: connected ? new PublicKey(WALLET_A) : null,
        disconnect: async () => {
          disconnects += 1;
          if (failDisconnect) throw new Error('Wallet unavailable');
          setConnected(false);
        },
      },
      signIn: async () => Boolean(await auth.signIn()),
      showToast: () => undefined,
    });
    return { auth, header };
  }, { wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children) });
  try {
    await waitFor(() => assert.equal(result.current.auth.sessionWallet, WALLET_A));
    await act(async () => { await result.current.header.disconnect(); });
    assert.equal(harness.signOutCalls, 1);
    assert.match(result.current.header.disconnectError || '', /wallet could not be disconnected/);
    await waitFor(() => assert.equal(result.current.auth.sessionResolution, 'settled'));
    const intent = result.current.auth.intentCancellationSignal;
    await act(async () => { await result.current.auth.signIn(); });
    assert.equal(result.current.auth.intentCancellationSignal, intent);
    assert.equal(result.current.auth.authenticated, true);
    assert.equal(result.current.header.disconnectError, null);
    assert.equal(result.current.header.open, false);
    failDisconnect = false;
    await act(async () => { await result.current.header.disconnect(); });
    assert.equal(harness.signOutCalls, 2);
    assert.equal(disconnects, 2);
    assert.equal(result.current.auth.authenticated, false);
    assert.equal(result.current.auth.sessionWallet, null);
    assert.equal(result.current.header.disconnectError, null);
  } finally {
    unmount();
    client.clear();
  }
});

test('pending logout still cancels intent for a different anonymous identity', async () => {
  const harness = new RuntimeHarness();
  harness.runtime.currentAnonymousSubject = () => 'original-anonymous-subject';
  harness.reconcileImpl = () => new Promise(() => {});
  const logout = deferred<void>();
  harness.signOutImpl = () => logout.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionWallet, WALLET_A));
  let completion!: Promise<void>;
  act(() => { completion = result.current.signOut(); });
  const intent = result.current.intentCancellationSignal;
  act(() => { harness.emitAuthSubject('replacement-anonymous-subject'); });
  assert.equal(intent.aborted, true);
  await act(async () => { logout.resolve(); await completion; });
});

test('failed mismatched-session cleanup rejects the action gate', async () => {
  const harness = new RuntimeHarness();
  const logout = deferred<void>();
  harness.signOutImpl = () => logout.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_B), harness.runtime));
  await waitFor(() => assert.equal(harness.signOutCalls, 1));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_B); });
  const rejected = assert.rejects(gate, /Unable to sign in/);
  await act(async () => {
    logout.reject(new Error('logout failed'));
    await rejected;
  });
  assert.equal(result.current.error, null);
  assert.equal(harness.authenticateCalls, 0);
});

test('a timed-out restoration cannot overwrite a subsequently signed-in session', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  harness.reconcileImpl = () => new Promise(() => {});
  harness.loadImpl = () => initial.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(harness.loadCalls, 1));
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => {
    harness.advance(20_000);
    assert.equal(await gate, 'sign-in-required');
  });
  harness.loadImpl = async () => harness.nextState;
  await act(async () => result.current.signIn());
  await act(async () => initial.resolve(emptyState()));
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
  assert.equal(result.current.sessionWallet, WALLET_A);
});

test('a profile read started during signing cannot overwrite the newly authenticated session', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  const signature = deferred<Uint8Array>();
  let signatureCalls = 0;
  const { result } = renderHook(() => useSolanaAuthWithRuntime({
    ...walletState(WALLET_A),
    signMessage: () => { signatureCalls += 1; return signature.promise; },
  }, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  let signedIn = false;
  let signIn!: Promise<{ wallet: string }>;
  await act(async () => { signIn = result.current.signIn().then((value) => { signedIn = true; return value; }); });
  assert.equal(signatureCalls, 1);
  const stale = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => stale.promise;
  const previousLoadCalls = harness.loadCalls;
  await act(async () => harness.emitRefresh());
  await waitFor(() => assert.equal(harness.loadCalls, previousLoadCalls + 1));
  harness.loadImpl = async () => harness.nextState;
  await act(async () => signature.resolve(new Uint8Array(64)));
  await waitFor(() => assert.equal(signedIn, true));
  assert.deepEqual(await signIn, { wallet: WALLET_A });
  await act(async () => stale.resolve(emptyState()));
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
});

test('action restoration waits cancel promptly when their context ends', async (t) => {
  for (const reason of ['abort', 'wallet-switch', 'disconnect', 'sign-out', 'unmount'] as const) {
    await t.test(reason, async () => {
      const harness = new RuntimeHarness();
      const initial = deferred<GetProfileStateResponse>();
      const controller = new AbortController();
      harness.loadImpl = () => initial.promise;
      const { result, rerender, unmount } = renderHook(
        ({ wallet }: { wallet: string | null }) => useSolanaAuthWithRuntime(walletState(wallet), harness.runtime),
        { initialProps: { wallet: WALLET_A as string | null } },
      );
      let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
      act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A, controller.signal); });
      await act(async () => {
        if (reason === 'abort') controller.abort();
        if (reason === 'wallet-switch') rerender({ wallet: WALLET_B });
        if (reason === 'disconnect') rerender({ wallet: null });
        if (reason === 'sign-out') await result.current.signOut();
        if (reason === 'unmount') unmount();
      });
      assert.equal(await gate, 'cancelled');
      assert.equal(harness.authenticateCalls, 0);
      await act(async () => initial.resolve(emptyState()));
      unmount();
    });
  }
});

test('external same-wallet auth replacement cancels the original intent and restoration wait', async () => {
  const harness = new RuntimeHarness();
  const initial = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => initial.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  await waitFor(() => assert.equal(harness.loadCalls, 1));
  const originalSignal = result.current.intentCancellationSignal;
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => harness.emitAuthSubject('auth-replacement'));
  assert.equal(await gate, 'cancelled');
  assert.equal(originalSignal.aborted, true);
  assert.notEqual(result.current.intentCancellationSignal, originalSignal);
  assert.equal(result.current.intentCancellationSignal.aborted, false);
  await act(async () => initial.resolve(emptyState()));
});

test('external logout cancels an action even while auth bootstrap is in flight', async () => {
  const harness = new RuntimeHarness();
  const bootstrap = deferred<string>();
  harness.runtime.ensureAuthenticated = () => bootstrap.promise;
  const { result } = renderHook(() => useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime));
  const originalSignal = result.current.intentCancellationSignal;
  let gate!: ReturnType<typeof result.current.awaitWalletSessionRestoration>;
  act(() => { gate = result.current.awaitWalletSessionRestoration(WALLET_A); });
  await act(async () => harness.emitAuthSubject(null));
  assert.equal(await gate, 'cancelled');
  assert.equal(originalSignal.aborted, true);
  assert.equal(result.current.intentCancellationSignal.aborted, false);
  assert.equal(harness.authenticateCalls, 0);
  await act(async () => bootstrap.resolve('auth-a'));
  assert.equal(harness.loadCalls, 0);
});

test('sign-in rejects if its final profile refresh outlives the connected wallet', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result, rerender } = renderHook(
    ({ wallet }: { wallet: string | null }) => useSolanaAuthWithRuntime(walletState(wallet), harness.runtime),
    { initialProps: { wallet: WALLET_A as string | null } },
  );
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  const finalRefresh = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => finalRefresh.promise;
  let signIn!: Promise<{ wallet: string }>;
  await act(async () => { signIn = result.current.signIn(); });
  const rejected = assert.rejects(signIn, /changed during sign-in/);
  assert.equal(harness.authenticateCalls, 1);
  rerender({ wallet: null });
  await act(async () => {
    finalRefresh.resolve(readyState(WALLET_A));
    await rejected;
  });
});

test('an authenticated action skips restoration and signing during a stalled profile refresh', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  let signatures = 0;
  let restorations = 0;
  const messages: string[] = [];
  const { result } = renderHook(() => {
    const auth = useSolanaAuthWithRuntime({
      ...walletState(WALLET_A),
      signMessage: async () => { signatures += 1; return new Uint8Array(64); },
    }, harness.runtime);
    const shopSignIn = useShopSignIn({
      auth: {
        ...auth,
        awaitWalletSessionRestoration: (...args) => {
          restorations += 1;
          return auth.awaitWalletSessionRestoration(...args);
        },
      },
      connectedWallet: WALLET_A,
      publicKey: new PublicKey(WALLET_A),
      wallet: { connecting: false, disconnecting: false },
      walletModalVisible: false,
      setVisible: () => undefined,
      showToast: (message) => { messages.push(message); },
      isUserRejectedError: () => false,
    });
    return { auth, shopSignIn };
  });
  await waitFor(() => assert.equal(result.current.auth.shipmentsReady, true));
  const profile = result.current.auth.profile;
  const shipments = result.current.auth.shipments;
  const background = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => background.promise;
  const previousLoads = harness.loadCalls;
  let refresh!: Promise<boolean>;
  await act(async () => { refresh = result.current.auth.refreshProfileState(); });
  assert.equal(harness.loadCalls, previousLoads + 1);

  let completed = false;
  await act(async () => {
    void result.current.shopSignIn.ensureSignedIn().then((signedIn) => { completed = signedIn; });
  });
  assert.equal(completed, true);
  assert.equal(result.current.auth.loading, false);
  assert.equal(result.current.auth.sessionResolution, 'settled');
  assert.equal(result.current.auth.profile, profile);
  assert.equal(result.current.auth.shipments, shipments);
  assert.equal(restorations, 0);
  assert.equal(signatures, 0);
  assert.equal(harness.authenticateCalls, 0);
  assert.equal(harness.loadCalls, previousLoads + 1);
  assert.deepEqual(messages, []);
  await act(async () => {
    background.resolve(harness.nextState);
    await refresh;
  });
});

test('concurrent direct sign-ins share one promise, signature and wallet exchange', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  const signature = deferred<Uint8Array>();
  let signatures = 0;
  const { result } = renderHook(() => useSolanaAuthWithRuntime({
    ...walletState(WALLET_A),
    signMessage: () => { signatures += 1; return signature.promise; },
  }, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  let first!: Promise<{ wallet: string }>;
  let second!: Promise<{ wallet: string }>;
  await act(async () => {
    first = result.current.signIn();
    second = result.current.signIn();
  });
  assert.equal(first, second);
  assert.equal(signatures, 1);
  await act(async () => {
    signature.resolve(new Uint8Array(64));
    assert.deepEqual(await Promise.all([first, second]), [{ wallet: WALLET_A }, { wallet: WALLET_A }]);
  });
  assert.equal(signatures, 1);
  assert.equal(harness.authenticateCalls, 1);
});

test('same-wallet sign-ins reuse a signature through two minutes and renew it after expiry', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  let signatures = 0;
  const { result } = renderHook(() => useSolanaAuthWithRuntime({
    ...walletState(WALLET_A),
    signMessage: async () => { signatures += 1; return new Uint8Array(64).fill(signatures); },
  }, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  await act(async () => { await result.current.signIn(); });
  harness.nowMs += 120_000;
  await act(async () => { await result.current.signIn(); });
  assert.equal(signatures, 1);
  assert.equal(harness.authenticateCalls, 2);
  harness.nowMs += 1;
  await act(async () => { await result.current.signIn(); });
  assert.equal(signatures, 2);
  assert.equal(harness.authenticateCalls, 3);
});

test('a changed auth subject cannot reuse the previous subject sign-in signature', async () => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  const messages: string[] = [];
  const { result } = renderHook(() => useSolanaAuthWithRuntime({
    ...walletState(WALLET_A),
    signMessage: async (message) => {
      messages.push(new TextDecoder().decode(message));
      return new Uint8Array(64);
    },
  }, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  await act(async () => { await result.current.signIn(); });
  await act(async () => harness.emitAuthSubject('auth-b'));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  await act(async () => { await result.current.signIn(); });
  assert.equal(messages.length, 2);
  assert.notEqual(messages[0], messages[1]);
  assert.equal(harness.authenticateCalls, 2);
  assert.equal(result.current.authSubject, 'auth-b');
  assert.equal(result.current.hasAuthenticatedWalletSession(WALLET_A), true);
});

test('an invalid-signature response clears the cached signature before retrying sign-in', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = () => new Promise(() => {});
  let signatures = 0;
  const { result } = renderHook(() => useSolanaAuthWithRuntime({
    ...walletState(WALLET_A),
    signMessage: async () => { signatures += 1; return new Uint8Array(64).fill(signatures); },
  }, harness.runtime));
  await waitFor(() => assert.equal(result.current.sessionResolution, 'settled'));
  await act(async () => { await result.current.signIn(); });
  const authenticate = harness.authenticateImpl;
  harness.authenticateImpl = async () => {
    throw Object.assign(new Error('Invalid signature'), { code: 'invalid-argument' });
  };
  await act(async () => { await assert.rejects(result.current.signIn(), /Invalid signature/); });
  assert.equal(signatures, 1);
  harness.authenticateImpl = authenticate;
  await act(async () => { await result.current.signIn(); });
  assert.equal(signatures, 2);
  assert.equal(harness.authenticateCalls, 3);
});

test('StrictMode and unrelated rerenders preserve polling and clean up subscriptions and late refreshes', async () => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = () => new Promise(() => {});
  const { result, rerender, unmount } = renderHook(
    ({ revision }: { revision: number }) => ({
      auth: useSolanaAuthWithRuntime(walletState(WALLET_A), harness.runtime),
      revision,
    }),
    {
      initialProps: { revision: 0 },
      wrapper: ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children),
    },
  );
  await waitFor(() => assert.equal(result.current.auth.shipmentsReady, true));
  await waitFor(() => assert.deepEqual(harness.timerDelays(), [60_000]));
  assert.equal(harness.authSubjectListeners.size, 1);
  assert.equal(harness.refreshListeners.size, 1);
  const loads = harness.loadCalls;
  const timers = [...harness.timers.entries()];
  const authListeners = [...harness.authSubjectListeners];
  const refreshListeners = [...harness.refreshListeners];
  rerender({ revision: 1 });
  await act(async () => undefined);
  assert.equal(harness.loadCalls, loads);
  assert.deepEqual([...harness.timers.entries()], timers);
  assert.deepEqual([...harness.authSubjectListeners], authListeners);
  assert.deepEqual([...harness.refreshListeners], refreshListeners);

  await act(async () => harness.advance(60_000));
  await waitFor(() => assert.equal(harness.loadCalls, loads + 1));
  assert.deepEqual(harness.timerDelays(), [60_000]);
  const background = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => background.promise;
  await act(async () => harness.emitRefresh());
  assert.equal(harness.loadCalls, loads + 2);
  unmount();
  assert.equal(harness.authSubjectListeners.size, 0);
  assert.equal(harness.refreshListeners.size, 0);
  assert.deepEqual(harness.timerDelays(), []);
  await act(async () => {
    background.resolve(harness.nextState);
    harness.emitRefresh();
    harness.advance(60_000);
  });
  assert.equal(harness.loadCalls, loads + 2);
  assert.deepEqual(harness.timerDelays(), []);
});
