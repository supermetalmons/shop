import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement, useState, type PropsWithChildren } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';
import { deferred, emptyState, readyState, RuntimeHarness, shipment, WALLET_A, WALLET_B, walletState } from '../../helpers/solanaAuth.ts';
import { completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted } from '../../../src/lib/stripeCheckoutMarkers.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useSolanaAuthWithRuntime } = await import('../../../src/hooks/useSolanaAuth.ts');
const { browserSolanaAuthRuntime } = await import('../../../src/lib/solanaAuthRuntime.ts');
const { useStripeCheckoutRecovery } = await import('../../../src/hooks/useStripeCheckoutRecovery.ts');
const { STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS } = await import('../../../src/shop/purchase/stripeReturn.ts');
const { useShopFeedback } = await import('../../../src/shop/ui/useShopFeedback.ts');
const { anonymousSessionTestHooks, ensureAnonymousSession } = await import('../../../src/lib/anonymousSession.ts');

const cached = 'anon:00000000-0000-4000-8000-000000000001';
const buyer = 'anon:00000000-0000-4000-8000-000000000002';
const other = 'anon:00000000-0000-4000-8000-000000000003';
const sessionId = 'cs_test_return';

function session(subject: string) {
  return { subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  anonymousSessionTestHooks.resetValidation();
});
after(() => dom.window.close());

async function mountCheckout(t: TestContext, { guest = false, connected = true, switchOnRefresh = false } = {}) {
  const harness = new RuntimeHarness();
  harness.uid = buyer;
  harness.nextState = guest ? emptyState() : readyState(WALLET_A);
  const logout = deferred<void>();
  harness.signOutImpl = () => logout.promise;
  const presence = deferred<void>();
  const lookups: unknown[] = [];
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    if (String(input) === '/api/auth/anonymous/session') return Response.json(session(buyer));
    assert.equal(String(input), '/api/profile/shipment-presence');
    lookups.push(JSON.parse(String(init?.body)));
    await presence.promise;
    return Response.json({ stripeSessionIds: [sessionId], deliveries: [] });
  });
  window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=' + sessionId);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  t.after(() => { logout.resolve(); client.clear(); });
  const { result } = renderHook(() => {
    const [address, setAddress] = useState<string | undefined>(connected ? WALLET_A : undefined);
    const auth = useSolanaAuthWithRuntime(walletState(address ?? null), harness.runtime);
    const feedback = useShopFeedback(false, address);
    const recovery = useStripeCheckoutRecovery({
      auth: switchOnRefresh
        ? { ...auth, refreshProfileState: async () => { setAddress(WALLET_B); return true; } }
        : auth,
      connectedWallet: address, dropId: undefined, mintStats: undefined, shouldFetchMintStats: false,
      refetchStats: async () => undefined, onStatus: feedback.showStripeStatus, onCompleted: feedback.showStripeSuccess,
    });
    return { auth, feedback, recovery, address, setAddress };
  }, {
    reactStrictMode: true,
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
  });

  await waitFor(() => assert.equal(lookups.length, 1));
  assert.deepEqual(lookups[0], {
    scope: guest ? 'anonymous' : 'wallet', ...(!guest && { expectedWallet: WALLET_A }),
    stripeSessionIds: [sessionId], deliveries: [],
  });
  await act(async () => { presence.resolve(); });
  if (!switchOnRefresh) {
    await waitFor(() => assert.equal(result.current.feedback.successAnnouncement, 'Stripe checkout completed.'));
  }
  return { result, harness };
}

for (const timing of ['during confirmation', 'after confirmation']) {
  test(`switching wallets ${timing} suppresses Stripe success while logout is pending`, async t => {
    const { result, harness } = await mountCheckout(t, { switchOnRefresh: timing === 'during confirmation' });
    if (timing === 'after confirmation') act(() => result.current.setAddress(WALLET_B));
    assert.equal(result.current.address, WALLET_B);
    assert.equal(harness.signOutCalls, 1);
    assert.equal(result.current.auth.authSubject, buyer);
    assert.equal(result.current.auth.sessionWallet, null);
    assert.equal(result.current.auth.sessionResolution, 'resolving');
    assert.equal(result.current.feedback.successHudPhase, null);
    assert.equal(result.current.feedback.successAnnouncement, '');
  });
}

test('a profile refresh rebinding the same subject to another signed wallet dismisses Stripe success', async t => {
  const { result, harness } = await mountCheckout(t, { connected: false });
  assert.equal(result.current.auth.sessionWallet, WALLET_A);
  harness.nextState = readyState(WALLET_B);
  await act(async () => { await result.current.auth.refreshProfileState(); });
  assert.equal(harness.signOutCalls, 0);
  assert.equal(result.current.auth.authSubject, buyer);
  assert.equal(result.current.auth.sessionWallet, WALLET_B);
  assert.equal(result.current.auth.sessionResolution, 'settled');
  assert.equal(result.current.feedback.successHudPhase, null);
  assert.equal(result.current.feedback.successAnnouncement, '');
});

test('a guest checkout still confirms with an unsigned wallet connected', async t => {
  const { result } = await mountCheckout(t, { guest: true });
  assert.equal(result.current.address, WALLET_A);
  assert.equal(result.current.auth.sessionWallet, null);
  assert.equal(result.current.recovery.anonymousHistory.visible, false);
});

for (const connected of [false, true]) {
  test(`${connected ? 'disconnecting' : 'connecting'} the restored wallet during a Stripe merge keeps recovery active`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const harness = new RuntimeHarness();
    harness.uid = buyer;
    const first = deferred<void>();
    let merges = 0;
    let found = false;
    harness.runtime.reconcileProfileState = async options => {
      if (!options?.mergeStripeDeliveryOrders) return { mergedStripeDeliveryOrders: 0 };
      if (++merges === 1) {
        await first.promise;
        return { mergedStripeDeliveryOrders: 0 };
      }
      found = true;
      return { mergedStripeDeliveryOrders: 1 };
    };
    mockMethod(t, globalThis, 'fetch', async input => {
      if (String(input) === '/api/auth/anonymous/session') return Response.json(session(buyer));
      assert.equal(String(input), '/api/profile/shipment-presence');
      return Response.json({ stripeSessionIds: found ? [sessionId] : [], deliveries: [] });
    });
    rememberStripeCheckoutStarted({ sessionId, authSubject: buyer, dropId: 'drop' });
    window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=' + sessionId);
    const client = new QueryClient();
    t.after(() => client.clear());
    const completed = t.mock.fn();
    const { result, rerender } = renderHook((isConnected: boolean) => {
      const connectedWallet = isConnected ? WALLET_A : undefined;
      const auth = useSolanaAuthWithRuntime(walletState(connectedWallet ?? null), harness.runtime);
      return useStripeCheckoutRecovery({
        auth, connectedWallet, dropId: undefined, mintStats: undefined, shouldFetchMintStats: false,
        refetchStats: async () => undefined, onStatus: () => undefined, onCompleted: completed,
      });
    }, {
      initialProps: connected,
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    await act(async () => undefined);
    assert.equal(merges, 1);
    rerender(!connected);
    await act(async () => { first.resolve(); });
    await act(async () => { t.mock.timers.tick(3_000); });
    assert.equal(merges, 2);
    assert.equal(completed.mock.callCount(), 1);
    assert.equal(result.current.recoveredProfile?.owner, WALLET_A);
    assert.deepEqual(loadStripeCheckoutMarkers(), []);
  });
}

for (const reload of [true, false]) {
  const scenario = reload ? 'a reload with a saved marker' : 'cancellation during a markerless return';
  test(`empty guest history expires at the original deadline after ${scenario}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const returnedAt = Date.now() - (reload ? 30_000 : 0);
    if (reload) {
      rememberStripeCheckoutStarted({ sessionId, authSubject: buyer, dropId: 'drop', createdAt: returnedAt });
      completeStripeCheckoutMarker({ sessionId, authSubject: buyer, completedAt: returnedAt });
    }
    window.history.replaceState(null, '', reload ? '/' : '/?stripe_checkout=success&session_id=' + sessionId);
    mockMethod(t, globalThis, 'fetch', async input => {
      const path = String(input);
      if (path === '/api/auth/anonymous/session') return Response.json(session(buyer));
      if (path === '/api/profile/shipment-presence') return Response.json({ stripeSessionIds: [], deliveries: [] });
      assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
      return Response.json({ orders: [], nextCursor: null });
    });
    const harness = new RuntimeHarness();
    harness.uid = buyer;
    harness.nextState = emptyState();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    t.after(() => client.clear());
    const { result } = renderHook(() => {
      const auth = useSolanaAuthWithRuntime(walletState(null), harness.runtime);
      return useStripeCheckoutRecovery({
        auth, connectedWallet: undefined, dropId: undefined, mintStats: undefined, shouldFetchMintStats: false,
        refetchStats: async () => undefined, onStatus: () => undefined, onCompleted: () => undefined,
      }).anonymousHistory;
    }, {
      reactStrictMode: true,
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
    await act(async () => undefined);
    await tick(1_000);
    await tick(1_000);
    assert.ok(result.current.updatedAt);
    if (!reload) {
      await act(async () => {
        window.history.replaceState(null, '', '/?stripe_checkout=cancel');
        window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
      });
      assert.equal(window.location.search, '');
    }
    await tick(returnedAt + STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS - Date.now() - 1);
    assert.equal(result.current.visible, true);
    await tick(1);
    assert.equal(result.current.visible, false);
  });
}

for (const scenario of ['remounting', 'switching buyers and back']) {
  test(`a guest match refreshes cached history after ${scenario} within ten seconds`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
    const completed = t.mock.fn();
    const earlier = scenario === 'remounting' ? [] : [shipment(1)];
    const returned = { ...shipment(2), stripeCheckoutSessionId: sessionId };
    let subject = buyer;
    let matched = false;
    mockMethod(t, globalThis, 'fetch', async input => {
      const path = String(input);
      if (path === '/api/auth/anonymous/session') return Response.json(session(subject));
      if (path === '/api/profile/state') return Response.json(emptyState());
      if (path === '/api/profile/shipment-presence') {
        return Response.json({ stripeSessionIds: matched ? [sessionId] : [], deliveries: [] });
      }
      assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
      assert.equal(subject, buyer);
      return Response.json({ orders: matched ? [returned, ...earlier] : earlier, nextCursor: null });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    t.after(() => client.clear());
    const mount = () => {
      window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=' + sessionId);
      return renderHook(() => {
        const auth = useSolanaAuthWithRuntime(walletState(null), browserSolanaAuthRuntime);
        return useStripeCheckoutRecovery({
          auth, connectedWallet: undefined, dropId: undefined, mintStats: undefined, shouldFetchMintStats: false,
          refetchStats: async () => undefined, onStatus: () => undefined, onCompleted: completed,
        }).anonymousHistory;
      }, { wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children) });
    };
    let view = mount();
    await act(async () => undefined);
    await tick(1);
    await tick(1);
    assert.ok(view.result.current.updatedAt);
    assert.deepEqual(view.result.current.orders, earlier);
    if (scenario === 'remounting') {
      view.unmount();
      view = mount();
    } else {
      subject = other;
      await act(async () => { await ensureAnonymousSession(true); });
      assert.equal(view.result.current.visible, false);
      assert.deepEqual(view.result.current.orders, []);
      subject = buyer;
      await act(async () => { await ensureAnonymousSession(true); });
    }
    await act(async () => undefined);
    await tick(1_000);
    assert.deepEqual(view.result.current.orders, earlier);
    assert.equal(completed.mock.callCount(), 0);
    matched = true;
    await tick(3_000);
    await tick(1);
    await tick(1);
    assert.equal(completed.mock.callCount(), 1);
    assert.deepEqual(view.result.current.orders, [returned, ...earlier]);
  });
}

for (const scope of ['anonymous', 'wallet'] as const) {
  for (const switchBuyer of [false, true]) {
    const behavior = switchBuyer ? 'ignores a late match after switching accounts' : 'confirms under the validated identity';
    test(`a markerless ${scope} return with stale cached identity ${behavior}`, async t => {
      window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify(session(cached)));
      window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=' + sessionId);
      const validation = deferred<void>();
      const presence = deferred<void>();
      const lookups: unknown[] = [];
      const completed = t.mock.fn();
      let subject = buyer;
      mockMethod(t, globalThis, 'fetch', async (input, init) => {
        switch (String(input)) {
          case '/api/auth/anonymous/session':
            await validation.promise;
            return Response.json(session(subject));
          case '/api/profile/state':
            return Response.json(scope === 'wallet' ? readyState(subject === buyer ? WALLET_A : WALLET_B) : emptyState());
          case '/api/profile/reconcile':
            return Response.json({ mergedStripeDeliveryOrders: 0 });
          case '/api/profile/shipment-presence':
            lookups.push({ subject, ...JSON.parse(String(init?.body)) });
            await presence.promise;
            return Response.json({ stripeSessionIds: [sessionId], deliveries: [] });
          case '/api/profile/anonymous-stripe-delivery-history':
            return Response.json({ orders: [], nextCursor: null });
          default:
            throw new Error(`Unexpected request: ${String(input)}`);
        }
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
      t.after(() => client.clear());
      const startup = ensureAnonymousSession();
      const { result } = renderHook(() => {
        const auth = useSolanaAuthWithRuntime({ connected: false, publicKey: null }, browserSolanaAuthRuntime);
        const recovery = useStripeCheckoutRecovery({
          auth, connectedWallet: undefined, dropId: undefined, mintStats: undefined, shouldFetchMintStats: false,
          refetchStats: async () => undefined, onStatus: () => undefined, onCompleted: completed,
        });
        return { auth, recovery };
      }, {
        reactStrictMode: true,
        wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
      });

      assert.equal(result.current.auth.authSubject, cached);
      assert.equal(result.current.auth.sessionResolution, 'resolving');
      assert.equal(window.location.search, '');
      assert.equal(lookups.length, 0);
      await act(async () => { validation.resolve(); await startup; });
      await waitFor(() => assert.equal(result.current.auth.sessionResolution, 'settled'));
      assert.equal(result.current.auth.authSubject, buyer);
      await waitFor(() => assert.equal(lookups.length, 1));
      assert.deepEqual(lookups[0], {
        subject: buyer, scope, ...(scope === 'wallet' && { expectedWallet: WALLET_A }),
        stripeSessionIds: [sessionId], deliveries: [],
      });
      assert.equal(completed.mock.callCount(), 0);

      if (switchBuyer) {
        subject = other;
        await act(async () => { await ensureAnonymousSession(true); });
        await waitFor(() => assert.equal(result.current.auth.sessionResolution, 'settled'));
        assert.equal(result.current.auth.authSubject, other);
      }
      await act(async () => { presence.resolve(); });
      if (switchBuyer) {
        assert.equal(result.current.recovery.anonymousHistory.visible, false);
        assert.equal(result.current.recovery.recoveredProfile, null);
        assert.equal(completed.mock.callCount(), 0);
      } else {
        await waitFor(() => assert.equal(completed.mock.callCount(), 1));
        if (scope === 'wallet') assert.equal(result.current.recovery.recoveredProfile?.owner, WALLET_A);
        else assert.equal(result.current.recovery.anonymousHistory.visible, true);
      }
      assert.equal(lookups.length, 1);
    });
  }
}
