import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { Connection } from '@solana/web3.js';
import { createElement, type PropsWithChildren } from 'react';
import { getFrontendDrop, type FrontendDeploymentConfig } from '../../../src/config/deployment.ts';
import { rememberStripeCheckoutStarted } from '../../../src/lib/stripeCheckoutMarkers.ts';
import type { MintStats } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';

const { dom } = setupFrontendDom();
const { act, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useStripeCheckoutRecovery } = await import('../../../src/hooks/useStripeCheckoutRecovery.ts');
const { useShopPurchaseState, useEffectiveMintStats } = await import('../../../src/shop/purchase/useShopPurchaseState.ts');
const { anonymousSessionTestHooks } = await import('../../../src/lib/anonymousSession.ts');
after(() => dom.window.close());

const destination = { ...getFrontendDrop('drifella_shirt')!, forceSoldOut: false };
const previous = { ...getFrontendDrop('mi_note_cards')!, forceSoldOut: false };
const stale: MintStats = { total: 5, minted: 2, remaining: 3 };
const soldOut: MintStats = { total: 5, minted: 5, remaining: 0 };

function mount(t: TestContext, initialProps: FrontendDeploymentConfig | null, read: () => MintStats | Promise<MintStats>, cached?: MintStats) {
  const client = new QueryClient();
  const reads: unknown[] = [];
  client.setQueryDefaults<MintStats>(['mint-stats'], {
    persister: (_queryFn, { queryKey }) => {
      reads.push(queryKey[1]);
      return queryKey[1] === destination.dropId ? read() : stale;
    },
  });
  if (cached) client.setQueryData(['mint-stats', destination.dropId], cached);
  const connection = new Connection('https://rpc.invalid', { fetch: async () => assert.fail('Unexpected RPC') });
  const authSubject = 'anon:00000000-0000-4000-8000-000000000001';
  const sessionId = 'cs_test_shirt';
  rememberStripeCheckoutStarted({ authSubject, sessionId, dropId: destination.dropId, quantity: 1, remainingBeforeCheckout: 3 });
  mockMethod(t, globalThis, 'fetch', async input => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: authSubject, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (String(input) === '/api/profile/shipment-presence') return Response.json({ stripeSessionIds: [sessionId], deliveries: [] });
    assert.equal(String(input), '/api/profile/anonymous-stripe-delivery-history');
    return Response.json({ orders: [], nextCursor: null });
  });
  window.history.replaceState(null, '', '/' + (initialProps?.dropId ?? ''));
  const view = renderHook((routeDrop: FrontendDeploymentConfig | null) => {
    const purchase = useShopPurchaseState({ routeDrop, routeConnection: routeDrop ? connection : null, packStatusDropId: null });
    const recovery = useStripeCheckoutRecovery({
      routePath: '/' + (routeDrop?.dropId ?? ''), dropId: routeDrop?.dropId, connectedWallet: undefined,
      auth: { authSubject, authenticated: false, loading: false, sessionResolution: 'settled', sessionWallet: null,
        shipmentsRevision: 0, reconcileProfile: async () => null, refreshProfileState: async () => true },
      mintStats: purchase.mintStats, shouldFetchMintStats: purchase.shouldFetchMintStats, refetchStats: purchase.refetchStats,
      onStatus: () => undefined, onCompleted: () => undefined,
    });
    const effective = useEffectiveMintStats({
      routeDrop, mintStats: purchase.mintStats, stripeCheckoutOptimisticMintProgress: recovery.optimisticMintProgress,
    });
    return { ...purchase, effective };
  }, {
    initialProps, reactStrictMode: true,
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
  });
  t.after(() => {
    view.unmount();
    client.clear();
    anonymousSessionTestHooks.resetValidation();
    window.localStorage.clear();
  });
  const visitReturn = () => act(async () => {
    window.history.replaceState(null, '', '/' + destination.dropId + '?stripe_checkout=success&session_id=' + sessionId);
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    view.rerender(destination);
  });
  return { ...view, reads, visitReturn };
}

for (const from of [null, previous, { ...previous, forceSoldOut: true }]) {
  test(`a Stripe return from ${!from ? 'home' : from.forceSoldOut ? 'a sold-out drop' : 'another drop'} reads only the destination`, async t => {
    const view = mount(t, from, () => soldOut);
    if (from && !from.forceSoldOut) await waitFor(() => assert.deepEqual(view.result.current.mintStats, stale));
    view.reads.length = 0;
    await view.visitReturn();
    await waitFor(() => assert.equal(view.result.current.effective?.remaining, 0));
    assert.deepEqual(view.reads, [destination.dropId]);
  });
}

for (const cached of [stale, undefined]) {
  for (const navigateAway of [true, false]) {
    const scenario = `${cached ? 'cached' : 'uncached'}, ${navigateAway ? 'after navigation' : 'same drop'}`;
    test(`a Stripe return supersedes the pending pre-return read (${scenario})`, async t => {
      const delayed = Promise.withResolvers<MintStats>();
      let calls = 0;
      const view = mount(t, destination, () => ++calls === 1 ? delayed.promise : soldOut, cached);
      assert.equal(calls, 1);
      assert.deepEqual(view.result.current.mintStats, cached);
      if (navigateAway) {
        view.rerender(previous);
        await waitFor(() => assert.ok(view.reads.includes(previous.dropId)));
      }
      view.reads.length = 0;
      await view.visitReturn();
      assert.deepEqual(view.reads, [destination.dropId]);
      await waitFor(() => assert.equal(view.result.current.effective?.remaining, 0));
      await act(async () => { delayed.resolve(stale); });
      assert.deepEqual(view.result.current.mintStats, soldOut);
    });
  }
}
