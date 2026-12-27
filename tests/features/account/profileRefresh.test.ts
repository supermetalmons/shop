import assert from 'node:assert/strict';
import test from 'node:test';
import { createProfileRefreshController, startProfilePolling, startProfileReconciliation } from '../../../src/lib/profileRefresh.ts';
import { deferred, readyState, RuntimeHarness, WALLET_A } from '../../helpers/solanaAuth.ts';
import type { GetProfileStateResponse } from '../../../src/types.ts';

function fixture() {
  const harness = new RuntimeHarness();
  const controller = createProfileRefreshController();
  const applied: GetProfileStateResponse[] = [];
  const operation = {
    contextGeneration: 1,
    sessionRevision: 0,
    isCurrent: () => true,
    ensureAuthSubject: harness.runtime.ensureAuthenticated,
    applyProfileState: (response: GetProfileStateResponse) => { applied.push(response); return true; },
    onError: (error: unknown) => assert.fail(String(error)),
  };
  return { harness, controller, applied, operation };
}

test('a synchronous guest bootstrap cannot overwrite the replacement profile refresh', async () => {
  const { harness, controller, applied, operation } = fixture();
  harness.uid = null;
  const pending = deferred<GetProfileStateResponse>();
  harness.loadImpl = () => pending.promise;
  let replacement!: Promise<boolean>;
  const unsubscribe = harness.runtime.subscribeAuthSubject(() => {
    controller.invalidate();
    replacement = controller.refresh({ ...operation, contextGeneration: 2 }, harness.runtime);
  });
  await controller.refresh(operation, harness.runtime);
  unsubscribe();
  assert.equal(controller.getCurrentRun()?.promise, replacement);
  assert.equal(harness.loadCalls, 1);
  pending.resolve(harness.nextState);
  await replacement;
  assert.deepEqual(applied, [harness.nextState]);
  assert.equal(controller.getCurrentRun(), null);
});

test('a burst shares one refresh promise while the first attempt can finish separately', async () => {
  const { harness, controller, applied, operation } = fixture();
  const pending = deferred<GetProfileStateResponse>();
  harness.loadImpl = async () => harness.loadCalls === 1 ? harness.nextState : pending.promise;
  const refresh = () => controller.refresh(operation, harness.runtime);
  const completion = refresh();
  const first = controller.getCurrentRun()!.attempt;
  assert.equal(refresh(), completion);
  assert.equal(refresh(), completion);
  await first;
  assert.equal(applied.length, 1);
  assert.notEqual(controller.getCurrentRun()?.attempt, first);
  const next = readyState(WALLET_A);
  pending.resolve(next);
  await completion;
  assert.deepEqual(applied, [harness.nextState, next]);
  assert.equal(harness.loadCalls, 2);
});

for (const outcome of ['a retryable error', 'an incomplete response']) {
  test(`a burst of refresh events advances backoff once per shared run after ${outcome}`, async t => {
    const { harness, controller, operation } = fixture();
    let complete = false;
    const poll = () => controller.refresh({
      ...operation, onError: () => {}, applyProfileState: () => complete,
    }, harness.runtime);
    const pending = deferred<GetProfileStateResponse>();
    harness.loadImpl = () => pending.promise;
    t.after(startProfilePolling(harness.runtime, poll));
    const initial = controller.getCurrentRun()!.promise;
    await Promise.resolve();
    assert.equal(harness.loadCalls, 1);
    for (let i = 0; i < 5; i++) harness.emitRefresh();
    assert.equal(controller.getCurrentRun()!.promise, initial);
    if (outcome === 'a retryable error') {
      pending.reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
      await assert.rejects(initial, /offline/);
      assert.equal(harness.loadCalls, 1);
    } else {
      pending.resolve(harness.nextState);
      assert.equal(await initial, false);
      assert.equal(harness.loadCalls, 2);
    }
    assert.deepEqual(harness.timerDelays(), [400]);

    harness.loadImpl = async () => harness.nextState;
    harness.advance(400);
    await controller.getCurrentRun()!.promise;
    assert.deepEqual(harness.timerDelays(), [800]);
    complete = true;
    harness.advance(800);
    await controller.getCurrentRun()!.promise;
    assert.deepEqual(harness.timerDelays(), [60_000]);
    complete = false;
    harness.emitRefresh();
    await controller.getCurrentRun()!.promise;
    assert.deepEqual(harness.timerDelays(), [400]);
  });
}

test('a superseded profile read cannot replace the current retry timer', async t => {
  const harness = new RuntimeHarness();
  const earlier = deferred<boolean>();
  const latest = deferred<boolean>();
  let request = earlier;
  t.after(startProfilePolling(harness.runtime, () => request.promise));
  request = latest;
  harness.emitRefresh();
  latest.resolve(false);
  await latest.promise;
  assert.deepEqual(harness.timerDelays(), [400]);
  earlier.resolve(true);
  await earlier.promise;
  assert.deepEqual(harness.timerDelays(), [400]);
});

test('stopping polling and reconciliation discards pending retries and late failures', async () => {
  const harness = new RuntimeHarness();
  const pending = deferred<boolean>();
  const stopPolling = startProfilePolling(harness.runtime, () => pending.promise);
  const stopReconciling = startProfileReconciliation(harness.runtime, async () => {
    throw Object.assign(new Error('offline'), { code: 'unavailable' });
  });
  await Promise.resolve();
  assert.deepEqual(harness.timerDelays(), [400]);
  stopPolling();
  stopReconciling();
  pending.reject(new TypeError('fetch failed'));
  await Promise.resolve();
  assert.equal(harness.refreshListeners.size, 0);
  assert.deepEqual(harness.timerDelays(), []);
});
