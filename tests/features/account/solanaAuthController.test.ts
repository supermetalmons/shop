import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createSolanaAuthController } from '../../../src/lib/solanaAuthController.ts';
import type { GetProfileStateResponse, ReconcileProfileStateResponse } from '../../../src/types.ts';
import { RuntimeHarness, WALLET_A, WALLET_B, deferred, emptyState, readyState, shipment, walletState } from '../../helpers/solanaAuth.ts';

test('a detached controller cancels restoration and ignores the previous attachment’s late profile', async t => {
  const harness = new RuntimeHarness();
  const first = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => first.promise;
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  const initial = auth.getSnapshot();
  assert.equal(auth.getSnapshot(), initial);
  assert.equal(harness.authSubjectListeners.size, 0);
  assert.equal(harness.refreshListeners.size, 0);
  assert.equal(harness.loadCalls, 0);

  const detach = auth.attach();
  await flush();
  assert.equal(harness.loadCalls, 1);
  const original = auth.getSnapshot().intentCancellationSignal;
  const gate = auth.awaitWalletSessionRestoration(WALLET_A);
  detach();
  assert.equal(await gate, 'cancelled');
  assert.equal(original.aborted, true);
  assert.equal(harness.authSubjectListeners.size, 0);
  assert.equal(harness.refreshListeners.size, 0);
  assert.deepEqual(harness.timerDelays(), []);

  harness.loadImpl = async () => readyState(WALLET_A, [shipment(2)]);
  t.after(auth.attach());
  await flush();
  const restored = auth.getSnapshot();
  assert.equal(restored.intentCancellationSignal.aborted, false);
  assert.equal(restored.sessionWallet, WALLET_A);
  assert.deepEqual(restored.shipments, [shipment(2)]);
  assert.equal(harness.authSubjectListeners.size, 1);
  assert.equal(harness.refreshListeners.size, 1);
  first.resolve(readyState(WALLET_A, [shipment(1)]));
  await flush();
  assert.equal(auth.getSnapshot(), restored);
  assert.deepEqual(harness.timerDelays(), [60_000]);
});

test('aborting one caller leaves the other restoration waiter and its profile read intact', async t => {
  const harness = new RuntimeHarness();
  const response = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => response.promise;
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  const caller = new AbortController();
  const interrupted = auth.awaitWalletSessionRestoration(WALLET_A, caller.signal);
  const continuing = auth.awaitWalletSessionRestoration(WALLET_A);
  caller.abort();
  assert.equal(await interrupted, 'cancelled');
  assert.equal(auth.getSnapshot().intentCancellationSignal.aborted, false);
  assert.equal(harness.loadCalls, 1);
  response.resolve(readyState(WALLET_A));
  assert.equal(await continuing, 'restored');
  assert.equal(harness.authenticateCalls, 0);
  await flush();
  assert.deepEqual(harness.timerDelays(), [60_000]);
});

test('subscribers never observe the previous profile under a replacement subject for the same wallet', async t => {
  const harness = new RuntimeHarness();
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  const before = auth.getSnapshot();
  const oldUpdate = auth.beginDeliveryRecoveryScheduleUpdate();
  const snapshots: Array<typeof before> = [];
  const unsubscribe = auth.subscribe(() => snapshots.push(auth.getSnapshot()));
  harness.nextState = readyState(WALLET_A, [], 'replacement@example.com');
  harness.emitAuthSubject('replacement');
  assert.equal(before.intentCancellationSignal.aborted, true);
  assert.equal(auth.hasAuthenticatedWalletSession(WALLET_A), false);
  assert.equal(oldUpdate(1_000), false);
  await flush();
  assert.equal(auth.hasAuthenticatedWalletSession(WALLET_A), true);
  assert.equal(oldUpdate(1_000), false);
  const latest = auth.getSnapshot();
  assert.equal(snapshots.at(-1), latest);
  assert.equal(latest.authSubject, 'replacement');
  assert.equal(latest.profile?.email, 'replacement@example.com');
  for (const state of snapshots) {
    if (state.authSubject === 'replacement' && state.profile) assert.equal(state.profile.email, latest.profile.email);
  }
  unsubscribe();
  const count = snapshots.length;
  assert.equal(auth.beginDeliveryRecoveryScheduleUpdate()(3_000), true);
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 3_000);
  harness.emitAuthSubject(before.authSubject);
  await flush();
  assert.equal(auth.hasAuthenticatedWalletSession(WALLET_A), true);
  assert.equal(oldUpdate(1_000), false);
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, null);
  assert.equal(snapshots.length, count);
});

test('connecting the restored wallet keeps its delivery updates valid while reconciliation restarts', async t => {
  const harness = new RuntimeHarness();
  const pending = deferred<ReconcileProfileStateResponse>();
  harness.reconcileImpl = () => pending.promise;
  const auth = createSolanaAuthController(harness.runtime, walletState(null));
  t.after(auth.attach());
  await flush();
  const commit = auth.beginDeliveryRecoveryScheduleUpdate();
  assert.equal(harness.reconcileCalls, 1);
  auth.setWallet(walletState(WALLET_A));
  await flush();
  assert.equal(harness.reconcileCalls, 2);
  assert.equal(commit(5_000), true);
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 5_000);
  pending.resolve({ mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 7_000 } });
  await flush();
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 7_000);
});

for (const first of ['reconciliation', 'delivery recovery']) {
  test(`delivery recovery started during sign-in keeps its schedule when ${first} finishes first`, async t => {
    const harness = new RuntimeHarness();
    harness.nextState = emptyState();
    const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
    t.after(auth.attach());
    await flush();

    const profile = deferred<GetProfileStateResponse>();
    const reconciliation = deferred<ReconcileProfileStateResponse>();
    harness.loadImpl = () => profile.promise;
    harness.reconcileImpl = () => reconciliation.promise;
    const signIn = auth.signIn();
    await flush();
    assert.equal(auth.getSnapshot().sessionWallet, WALLET_A);
    assert.equal(harness.reconcileCalls, 0);
    const commit = auth.beginDeliveryRecoveryScheduleUpdate();
    profile.resolve(readyState(WALLET_A));
    await signIn;
    await flush();
    assert.equal(harness.reconcileCalls, 1);

    const retryAt = harness.nowMs + 30_000;
    if (first === 'delivery recovery') assert.equal(commit(retryAt), true);
    reconciliation.resolve({ mergedStripeDeliveryOrders: 0 });
    await flush();
    if (first === 'reconciliation') assert.equal(commit(retryAt), true);
    assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, retryAt);
  });
}

test('an automatic reconciliation retry preserves a newer delivery schedule', async t => {
  const harness = new RuntimeHarness();
  harness.reconcileImpl = async () => {
    if (harness.reconcileCalls === 1) throw Object.assign(new Error('offline'), { code: 'unavailable' });
    return { mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 7_000 } };
  };
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  assert.equal(harness.reconcileCalls, 1);
  assert.equal(auth.beginDeliveryRecoveryScheduleUpdate()(3_000), true);
  harness.advance(400);
  await flush();
  assert.equal(harness.reconcileCalls, 2);
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 3_000);

  await auth.reconcileProfile();
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 7_000);
});

test('a newer delivery schedule wins over older reconciliation and unrelated profile refreshes', async t => {
  const harness = new RuntimeHarness();
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  const result = deferred<ReconcileProfileStateResponse>();
  harness.reconcileImpl = () => result.promise;
  const earlier = auth.reconcileProfile();
  const write = auth.beginDeliveryRecoveryScheduleUpdate();
  assert.equal(write(8_000), true);
  assert.equal(write(null), false);
  result.resolve({ mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 2_000 } });
  await earlier;
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 8_000);
  await auth.reconcileProfile({ includeDeliveryRecovery: false });
  assert.equal(auth.getSnapshot().deliveryRecoveryNextCheckAt, 8_000);
});

function deferSignOut(harness: RuntimeHarness) {
  const logout = deferred<void>();
  const signOut = harness.signOutImpl;
  harness.signOutImpl = () => logout.promise.then(signOut);
  return logout.resolve;
}

test('a subscriber cannot start sign-in when sign-out publishes the unauthenticated snapshot', async t => {
  const harness = new RuntimeHarness();
  const finishLogout = deferSignOut(harness);
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  assert.equal(auth.getSnapshot().authenticated, true);
  let signIn!: ReturnType<typeof auth.signIn>;
  const unsubscribe = auth.subscribe(() => {
    if (auth.getSnapshot().authenticated) return;
    unsubscribe();
    signIn = auth.signIn();
  });
  const signOut = auth.signOut();
  const blocked = assert.rejects(signIn, /Sign-out is in progress/);
  await flush();
  finishLogout();
  await Promise.all([signOut, blocked]);
  assert.equal(harness.authenticateCalls, 0);
});

test('returning to the original wallet during mismatch logout gives the waiting action a fresh signal', async t => {
  const harness = new RuntimeHarness();
  const finishLogout = deferSignOut(harness);
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  assert.equal(auth.getSnapshot().sessionWallet, WALLET_A);
  auth.setWallet(walletState(WALLET_B));
  assert.equal(harness.signOutCalls, 1);
  const previous = auth.getSnapshot().intentCancellationSignal;
  auth.setWallet(walletState(WALLET_A));
  const signal = auth.getSnapshot().intentCancellationSignal;
  let completed = false;
  const action = auth.awaitWalletSessionRestoration(WALLET_A, signal).finally(() => { completed = true; });
  try {
    assert.equal(previous.aborted, true);
    assert.notEqual(signal, previous);
    assert.equal(signal.aborted, false);
    await flush();
    assert.equal(completed, false);
  } finally {
    finishLogout();
  }
  assert.equal(await action, 'sign-in-required');
  assert.equal(signal.aborted, false);
  assert.equal(harness.signOutCalls, 1);
});

for (const followUp of ['reconciliation’s second read', 'a queued refresh']) {
  test(`sign-in waits for the initial profile and releases before ${followUp}`, async t => {
    const harness = new RuntimeHarness();
    harness.nextState = emptyState();
    const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
    t.after(auth.attach());
    await flush();
    const first = deferred<GetProfileStateResponse>();
    const second = deferred<GetProfileStateResponse>();
    let reads = 0;
    harness.loadImpl = () => ++reads === 1 ? first.promise : second.promise;
    let settled = false;
    let refresh: Promise<boolean> | undefined;
    const signIn = auth.signIn().then(() => { settled = true; });
    try {
      await flush();
      assert.equal(reads, 1);
      assert.equal(settled, false);
      assert.equal(harness.reconcileCalls, 0);
      if (followUp === 'a queued refresh') refresh = auth.refreshProfileState();
      first.resolve(readyState(WALLET_A, [shipment(1)]));
      await flush();
      assert.equal(harness.reconcileCalls, 1);
      assert.equal(reads, 2);
      assert.equal(settled, true);
      assert.deepEqual(auth.getSnapshot().shipments, [shipment(1)]);
    } finally {
      first.resolve(readyState(WALLET_A));
      second.resolve(readyState(WALLET_A, [shipment(2)]));
      await Promise.all([signIn, refresh]);
    }
    await flush();
    assert.deepEqual(auth.getSnapshot().shipments, [shipment(2)]);
  });
}

test('reconciliation recovers a failed initial sign-in profile read without waiting for polling', async t => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.reconcileImpl = async () => ({ mergedStripeDeliveryOrders: 0, deliveryRecovery: { nextCheckAt: 5_000 } });
  const auth = createSolanaAuthController(harness.runtime, walletState(WALLET_A));
  t.after(auth.attach());
  await flush();
  let reads = 0;
  harness.loadImpl = async () => {
    if (++reads === 1) throw Object.assign(new Error('offline'), { code: 'unavailable' });
    return readyState(WALLET_A, [shipment(3)]);
  };
  assert.deepEqual(await auth.signIn(), { wallet: WALLET_A });
  await flush();
  const state = auth.getSnapshot();
  assert.equal(harness.reconcileCalls, 1);
  assert.equal(state.deliveryRecoveryNextCheckAt, 5_000);
  assert.equal(reads, 2);
  assert.equal(state.profileReady, true);
  assert.equal(state.shipmentsReady, true);
  assert.equal(state.profileError, null);
  assert.equal(state.shipmentsError, null);
  assert.deepEqual(state.shipments, [shipment(3)]);
});

test('replacing the signer for the same wallet uses the latest signer without restarting profile polling', async t => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  harness.runtime.signInDomain = () => 'shop.example';
  const previous = t.mock.fn(async () => new Uint8Array(64));
  const current = t.mock.fn(async (_message: Uint8Array) => new Uint8Array(64));
  const auth = createSolanaAuthController(harness.runtime, { ...walletState(WALLET_A), signMessage: previous });
  t.after(auth.attach());
  await flush();
  const snapshot = auth.getSnapshot();
  const timers = [...harness.timers];
  const loads = harness.loadCalls;
  auth.setWallet({ ...walletState(WALLET_A), signMessage: current });
  await flush();
  assert.equal(auth.getSnapshot(), snapshot);
  assert.equal(harness.loadCalls, loads);
  assert.deepEqual([...harness.timers], timers);

  assert.deepEqual(await auth.signIn(), { wallet: WALLET_A });
  assert.equal(previous.mock.callCount(), 0);
  assert.equal(current.mock.callCount(), 1);
  assert.equal(new TextDecoder().decode(current.mock.calls[0].arguments[0]),
    `Sign in to mons.shop as ${WALLET_A}\nDomain: shop.example\nTimestamp: 1970-01-01T00:00:01.000Z\nSession: auth-a`);
});

for (const step of ['guest authentication', 'staff challenge']) {
  for (const change of ['replaced', 'removed']) {
    test(`sign-in skips the old signer when it is ${change} during ${step} for the same address`, async t => {
      const harness = new RuntimeHarness();
      harness.nextState = emptyState();
      const original = t.mock.fn(async () => new Uint8Array(64));
      const replacement = t.mock.fn(async () => new Uint8Array(64));
      const auth = createSolanaAuthController(harness.runtime, { ...walletState(WALLET_A), signMessage: original });
      t.after(auth.attach());
      await flush();

      const waiting = deferred<void>();
      const gate = deferred<void>();
      async function pause() {
        waiting.resolve();
        await gate.promise;
      }
      const staff = step === 'staff challenge';
      const exchange = t.mock.fn(async () => {
        harness.nextState = readyState(WALLET_A);
        return { wallet: WALLET_A, token: 'test', refreshedAt: 1_000, expiresAt: 20_000 };
      });
      if (staff) {
        harness.runtime.isStaffWallet = wallet => wallet === WALLET_A;
        harness.runtime.createStaffChallenge = async () => {
          await pause();
          return { challengeId: 'challenge', message: 'Sign in', expiresAt: 20_000 };
        };
        harness.runtime.authenticateStaffWallet = exchange;
      } else {
        const ensure = harness.runtime.ensureAuthenticated;
        harness.runtime.ensureAuthenticated = () => pause().then(ensure);
      }

      const pending = auth.signIn();
      assert.equal(auth.signIn(), pending);
      await waiting.promise;
      const replaced = change === 'replaced';
      auth.setWallet({ ...walletState(WALLET_A), signMessage: replaced ? replacement : undefined });
      assert.equal(auth.signIn(), pending);
      gate.resolve();
      if (replaced) assert.deepEqual(await pending, { wallet: WALLET_A });
      else await assert.rejects(pending, /Wallet cannot sign messages/);
      assert.equal(original.mock.callCount(), 0);
      assert.equal(replacement.mock.callCount(), replaced ? 1 : 0);
      assert.equal(harness.authenticateCalls, replaced && !staff ? 1 : 0);
      assert.equal(exchange.mock.callCount(), replaced && staff ? 1 : 0);
      assert.equal(auth.getSnapshot().authenticated, replaced);
      assert.equal(auth.getSnapshot().loading, false);
    });
  }
}

for (const mode of ['guest', 'staff']) {
  test(`concurrent ${mode} sign-ins share the pending exchange if signing support disappears`, async t => {
    const harness = new RuntimeHarness();
    harness.nextState = emptyState();
    const reply = deferred<void>();
    const signMessage = t.mock.fn(async () => new Uint8Array(64));
    const exchange = t.mock.fn(async () => {
      await reply.promise;
      harness.nextState = readyState(WALLET_A);
      return { wallet: WALLET_A, token: 'test', refreshedAt: 1_000, expiresAt: 20_000 };
    });
    if (mode === 'staff') {
      harness.runtime.isStaffWallet = wallet => wallet === WALLET_A;
      harness.runtime.createStaffChallenge = async () => ({ challengeId: 'challenge', message: 'Sign in', expiresAt: 20_000 });
      harness.runtime.authenticateStaffWallet = exchange;
    } else harness.authenticateImpl = exchange;
    const auth = createSolanaAuthController(harness.runtime, { ...walletState(WALLET_A), signMessage });
    t.after(auth.attach());
    await flush();

    const first = auth.signIn();
    await flush();
    assert.equal(exchange.mock.callCount(), 1);
    auth.setWallet({ ...walletState(WALLET_A), signMessage: undefined });
    const second = auth.signIn();
    reply.resolve();
    assert.deepEqual(await Promise.all([first, second]), [{ wallet: WALLET_A }, { wallet: WALLET_A }]);
    assert.equal(second, first);
    assert.equal(signMessage.mock.callCount(), 1);
    assert.equal(exchange.mock.callCount(), 1);
    await assert.rejects(auth.signIn(), /Wallet cannot sign messages/);
  });
}

test('a late signature cannot authenticate after switching wallets or disturb the new owner', async t => {
  const harness = new RuntimeHarness();
  harness.nextState = emptyState();
  const signature = deferred<Uint8Array>();
  const sign = t.mock.fn(() => signature.promise);
  const auth = createSolanaAuthController(harness.runtime, { ...walletState(WALLET_A), signMessage: sign });
  t.after(auth.attach());
  await flush();
  const first = auth.signIn();
  assert.equal(auth.signIn(), first);
  await flush();
  assert.equal(sign.mock.callCount(), 1);
  auth.setWallet(walletState(WALLET_B));
  await flush();
  assert.deepEqual(await auth.signIn(), { wallet: WALLET_B });
  signature.resolve(new Uint8Array(64));
  await assert.rejects(first, { code: 'wallet-changed' });
  assert.equal(harness.authenticateCalls, 1);
  assert.equal(auth.getSnapshot().sessionWallet, WALLET_B);
  assert.equal(auth.getSnapshot().error, null);
});
