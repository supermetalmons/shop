import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { useLayoutEffect, useMemo } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
const { createStripeReturn, STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS } = await import('../../../src/shop/purchase/stripeReturn.ts');
const { stripeRecoveryClock } = await import('../../../src/shop/purchase/stripeRecoveryRuntime.ts');
const { consumeStripeCheckoutReturnFromUrl, useStripeCheckoutPath } = await import('../../../src/lib/stripeCheckoutReturn.ts');
const { TOAST_FADE_MS, TOAST_VISIBLE_MS } = await import('../../../src/shop/ui/feedback.ts');
const { useShopFeedback } = await import('../../../src/shop/ui/useShopFeedback.ts');

afterEach(cleanup);
after(() => dom.window.close());

type Buyer = { authSubject: string; wallet: string | null; suspended?: boolean };
const buyer: Buyer = { authSubject: 'buyer-a', wallet: 'wallet-a' };

function mount() {
  window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_first');
  return renderHook(({ authSubject, wallet, suspended = false }: Buyer) => {
    const feedback = useShopFeedback(suspended, wallet ?? undefined);
    const checkout = useMemo(() => createStripeReturn(stripeRecoveryClock), []);
    const path = useStripeCheckoutPath();
    useLayoutEffect(() => checkout.stop, [checkout]);
    useLayoutEffect(() => {
      checkout.update({
        authSubject, wallet, authReady: true,
        onStatus: feedback.showStripeStatus, onCompleted: feedback.showStripeSuccess,
      }, path ? consumeStripeCheckoutReturnFromUrl() : null);
    });
    return { checkout, feedback };
  }, { initialProps: buyer });
}

function visit(url: string) {
  window.history.replaceState(null, '', url);
  window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
}

function feedbackFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let hidden = false;
  t.mock.getter(document, 'visibilityState', () => hidden ? 'hidden' : 'visible');
  const { result, rerender } = mount();
  const tick = (ms: number) => act(() => { t.mock.timers.tick(ms); });
  const setHidden = (value: boolean) => act(() => {
    hidden = value;
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  const setModal = (suspended: boolean) => rerender({ ...buyer, suspended });
  const assertNoSuccess = () => {
    assert.equal(result.current.feedback.successHudPhase, null);
    assert.equal(result.current.feedback.successAnnouncement, '');
  };
  return { result, rerender, tick, setHidden, setModal, assertNoSuccess };
}

for (const [scope, ...blockers] of [
  ['wallet', 'wallet picker'],
  ['anonymous', 'hidden tab'],
  ['wallet', 'vending'],
  ['wallet', 'wallet picker', 'hidden tab'],
  ['anonymous', 'hidden tab', 'wallet picker'],
] as const) {
  test(`${scope} Stripe success gets one full interval after clearing ${blockers.join(' then ')}`, t => {
    const { result, tick, setHidden, setModal, assertNoSuccess } = feedbackFixture(t);
    const toggle = {
      'wallet picker': setModal,
      'hidden tab': setHidden,
      vending: (open: boolean) => act(() => { result.current.feedback.dmxPurchaseNotices.setVendingOpen(open); }),
    };
    for (const blocker of blockers) toggle[blocker](true);
    act(() => { result.current.checkout.confirm(scope); });
    for (const blocker of blockers) {
      tick(1);
      assertNoSuccess();
      tick(60_000);
      toggle[blocker](false);
    }
    assert.equal(result.current.feedback.successHudPhase, 'visible');
    tick(2_300 - 1);
    assert.equal(result.current.feedback.successHudPhase, 'visible');
    assert.equal(result.current.feedback.successAnnouncement, 'Stripe checkout completed.');
    tick(1);
    assert.equal(result.current.feedback.successHudPhase, 'fading');
    tick(260);
    assertNoSuccess();
    for (const blocker of blockers) {
      toggle[blocker](true);
      toggle[blocker](false);
      tick(1);
      assertNoSuccess();
    }
  });
}

test('queued Stripe success waits for the Notify me announcement to finish', t => {
  const { result, tick } = feedbackFixture(t);
  act(() => result.current.feedback.setStripeDialogOpen(true));
  act(() => result.current.checkout.confirm('wallet'));
  act(() => {
    result.current.feedback.setStripeDialogOpen(false);
    result.current.feedback.showSuccessHud('You’re on the list.');
  });
  tick(1);
  assert.equal(result.current.feedback.successAnnouncement, 'You’re on the list.');
  tick(2_300 - 1);
  assert.equal(result.current.feedback.successHudPhase, 'fading');
  tick(260);
  tick(1);
  assert.equal(result.current.feedback.successAnnouncement, 'Stripe checkout completed.');
});

test('two wallet matches in the same update preserve the checkout confirmation', t => {
  const { result, tick } = feedbackFixture(t);
  act(() => {
    result.current.checkout.confirm('wallet');
    result.current.checkout.confirm('wallet');
  });
  tick(1);
  assert.equal(result.current.feedback.successAnnouncement, 'Stripe checkout completed.');
});

test('cancellation in the render that closes the wallet picker discards the queued Stripe success', t => {
  const { result, tick, setModal, assertNoSuccess } = feedbackFixture(t);
  setModal(true);
  act(() => { result.current.checkout.confirm('wallet'); });
  assertNoSuccess();
  window.history.replaceState(null, '', '/?stripe_checkout=cancel');
  setModal(false);
  assert.equal(window.location.search, '');
  tick(1);
  assertNoSuccess();
});

for (const change of ['cancellation', 'a newer return', 'a wallet switch', 'an auth subject switch']) {
  test(`${change} discards a queued Stripe success`, t => {
    const { result, rerender, tick, setHidden, assertNoSuccess } = feedbackFixture(t);
    setHidden(true);
    act(() => { result.current.checkout.confirm(change === 'an auth subject switch' ? 'anonymous' : 'wallet'); });
    tick(1);
    assertNoSuccess();
    if (change === 'cancellation') act(() => { visit('/?stripe_checkout=cancel'); });
    else if (change === 'a newer return') act(() => { visit('/?stripe_checkout=success&session_id=cs_next'); });
    else if (change === 'a wallet switch') rerender({ ...buyer, wallet: 'wallet-b' });
    else rerender({ ...buyer, authSubject: 'buyer-b' });
    setHidden(false);
    tick(1);
    assertNoSuccess();
    rerender(buyer);
    tick(1);
    assertNoSuccess();
  });
}

for (const pause of ['hidden tab', 'open modal', 'modal opened mid-warning']) {
  test(`an unresolved Stripe return gets a full warning interval (${pause})`, t => {
    const { result, tick, setHidden, setModal } = feedbackFixture(t);
    const suspend = pause === 'hidden tab' ? setHidden : setModal;
    const midWarning = pause === 'modal opened mid-warning';
    if (!midWarning) suspend(true);
    tick(STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS);
    if (midWarning) {
      assert.match(result.current.feedback.toast ?? '', /check your email/i);
      tick(TOAST_VISIBLE_MS - 1);
      suspend(true);
    }
    tick(60_000);
    assert.equal(result.current.feedback.toast, null);
    suspend(false);
    assert.match(result.current.feedback.toast ?? '', /check your email/i);
    tick(TOAST_VISIBLE_MS - 1);
    assert.equal(result.current.feedback.toastVisible, true);
    tick(1);
    assert.equal(result.current.feedback.toastVisible, false);
    tick(TOAST_FADE_MS);
    assert.equal(result.current.feedback.toast, null);
  });
}

for (const outcome of ['late confirmation', 'cancellation', 'a newer return']) {
  test(`${outcome} clears the queued Stripe warning before returning to the tab`, t => {
    const { result, tick, setHidden } = feedbackFixture(t);
    setHidden(true);
    tick(STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS);
    act(() => {
      if (outcome === 'late confirmation') result.current.checkout.confirm('wallet');
      else if (outcome === 'a newer return') visit('/?stripe_checkout=success&session_id=cs_next');
      else visit('/?stripe_checkout=cancel');
    });
    setHidden(false);
    tick(1_000);
    assert.equal(result.current.feedback.toast, null);
  });
}

test('an invalid Stripe return waits for the modal to close and its warning survives ordinary toasts', t => {
  const { result, tick, setModal } = feedbackFixture(t);
  setModal(true);
  act(() => { visit('/?stripe_checkout=success'); });
  tick(TOAST_VISIBLE_MS);
  assert.equal(result.current.feedback.toast, null);
  setModal(false);
  act(() => { result.current.feedback.showToast('Unrelated notice'); });
  assert.match(result.current.feedback.toast ?? '', /unable to verify/i);
  act(() => { visit('/?stripe_checkout=cancel'); });
  assert.equal(result.current.feedback.toast, null);
});

for (const timing of ['before', 'during']) {
  test(`a dialog opened ${timing} a Stripe warning can still show transfer errors`, t => {
    const { result, tick } = feedbackFixture(t);
    const dialog = (open: boolean) => act(() => result.current.feedback.setStripeDialogOpen(open));
    if (timing === 'before') dialog(true);
    tick(STRIPE_CHECKOUT_HISTORY_POLL_WINDOW_MS);
    if (timing === 'during') dialog(true);
    act(() => result.current.feedback.showToast('Transfer failed'));
    assert.equal(result.current.feedback.toast, 'Transfer failed');
    tick(TOAST_VISIBLE_MS);
    dialog(false);
    assert.match(result.current.feedback.toast ?? '', /check your email/i);
    tick(TOAST_VISIBLE_MS - 1);
    assert.equal(result.current.feedback.toastVisible, true);
  });
}

for (const scope of ['wallet', 'anonymous'] as const) {
  for (const change of ['cancellation', 'account switch']) {
    test(`${scope} confirmation is superseded by ${change} in the same React update`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { result, rerender } = mount();
      assert.equal(result.current.checkout.active()?.sessionId, 'cs_first');
      await act(async () => {
        result.current.checkout.confirm(scope);
        if (change === 'cancellation') visit('/?stripe_checkout=cancel&session_id=cs_other');
        else rerender({ authSubject: 'buyer-b', wallet: 'wallet-a' });
      });
      await act(async () => { t.mock.timers.tick(1); });
      assert.equal(window.location.search, '');
      assert.equal(result.current.feedback.successHudPhase, null);
      assert.equal(result.current.feedback.successAnnouncement, '');

      await act(async () => { visit('/?stripe_checkout=success&session_id=cs_next'); });
      assert.equal(result.current.checkout.active()?.sessionId, 'cs_next');
      await act(async () => { result.current.checkout.confirm(scope); });
      await act(async () => { t.mock.timers.tick(1); });
      assert.equal(result.current.feedback.successHudPhase, 'visible');
      assert.equal(result.current.feedback.successAnnouncement, 'Stripe checkout completed.');
    });
  }
}

for (const wallet of [null, 'wallet-b']) {
  test(`a wallet confirmation cannot cross a same-subject switch to ${wallet ?? 'an unresolved session'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { result, rerender } = mount();
    await act(async () => {
      result.current.checkout.confirm('wallet');
      rerender({ authSubject: 'buyer-a', wallet });
    });
    await act(async () => { t.mock.timers.tick(1); });
    assert.equal(result.current.feedback.successHudPhase, null);
    assert.equal(result.current.feedback.successAnnouncement, '');
  });
}
