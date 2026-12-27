import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { markRouteLoadsInterrupted, RouteLoadError, routeLoader, scheduleRouteReload, trackDocumentRedirect } from '../../../src/lib/routeLoading.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
let now = 1_800_000_000_000;
const reloadKey = 'mons.shop.route-reload-at';
afterEach(() => window.sessionStorage.clear());
after(() => dom.window.close());

function clock(t: TestContext) {
  now += 120_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
}

test('prefetch and render share one retry when the browser stops a pending import', async () => {
  const first = Promise.withResolvers<object>();
  const module = { default: () => null };
  let calls = 0;
  const load = routeLoader(async () => ++calls === 1 ? first.promise : module);
  const prefetched = load();
  await Promise.resolve();
  assert.equal(calls, 1);
  markRouteLoadsInterrupted();
  first.reject(new TypeError('Module download interrupted'));
  assert.equal(load(), prefetched);
  assert.equal(await prefetched, module);
  assert.equal(load(), prefetched);
  assert.equal(calls, 2);
});

test('a second stop during a retry restarts the same pending import', async () => {
  const module = { default: () => null };
  let calls = 0;
  const load = routeLoader(async () => {
    if (++calls <= 2) {
      markRouteLoadsInterrupted();
      throw new TypeError('Module download interrupted');
    }
    return module;
  });
  const prefetched = load();
  assert.equal(await prefetched, module);
  assert.equal(load(), prefetched);
  assert.equal(calls, 3);
});

test('an import can recover once per redirect even when the browser never signals Stop', async t => {
  let finish = trackDocumentRedirect();
  t.after(() => finish());
  const second = Promise.withResolvers<void>();
  const retrying = Promise.withResolvers<void>();
  let calls = 0;
  const load = routeLoader(async () => {
    if (++calls === 1) throw new TypeError('First interruption');
    if (calls === 2) {
      retrying.resolve();
      await second.promise;
    }
    return 'loaded';
  });
  const pending = load();
  await retrying.promise;
  finish();
  finish = trackDocumentRedirect();
  second.reject(new TypeError('Second interruption'));
  assert.equal(await pending, 'loaded');
  assert.equal(load(), pending);
  assert.equal(calls, 3);
});

test('an active redirect allows only one fallback retry and leaves no retry after disposal', async t => {
  const finish = trackDocumentRedirect();
  t.after(finish);
  const failed = t.mock.fn(async () => { throw new TypeError('Missing module'); });
  await assert.rejects(routeLoader(failed)(), RouteLoadError);
  assert.equal(failed.mock.callCount(), 2);
  finish();
  await assert.rejects(routeLoader(failed)(), RouteLoadError);
  assert.equal(failed.mock.callCount(), 3);
});

test('multiple stop notifications during one attempt do not retry a subsequent genuine failure', async () => {
  const cause = new TypeError('Module still unavailable');
  let calls = 0;
  const load = routeLoader(async () => {
    if (++calls === 1) {
      markRouteLoadsInterrupted();
      markRouteLoadsInterrupted();
      throw new TypeError('Module download interrupted');
    }
    throw cause;
  });
  const prefetched = load();
  await assert.rejects(prefetched, error => error instanceof RouteLoadError && error.cause === cause);
  assert.equal(load(), prefetched);
  assert.equal(calls, 2);
});

test('prefetch and render share a failure without retrying a load started after a stop', async () => {
  const cause = new TypeError('Unable to preload CSS');
  let calls = 0;
  const load = routeLoader(async () => { calls++; throw cause; });
  markRouteLoadsInterrupted();
  const prefetched = load();
  assert.equal(load(), prefetched);
  await assert.rejects(prefetched, error => error instanceof RouteLoadError && error.cause === cause);
  assert.equal(load(), prefetched);
  assert.equal(calls, 1);
});

test('successful route imports stay cached', async () => {
  let calls = 0;
  const module = { default: () => null };
  const load = routeLoader(async () => { calls++; return module; });
  assert.equal(await load(), module);
  assert.equal(await load(), module);
  assert.equal(calls, 1);
});

test('an active failure refreshes automatically and records a cooldown before navigation', t => {
  clock(t);
  const reload = t.mock.fn(() => assert.equal(window.sessionStorage.getItem(reloadKey), String(Date.now())));
  const cancel = scheduleRouteReload(reload);
  t.mock.timers.tick(999);
  assert.equal(reload.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(reload.mock.callCount(), 1);
  cancel();
});

test('recovery waits offline and resumes automatically on reconnect', t => {
  clock(t);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
  const reload = t.mock.fn();
  const cancel = scheduleRouteReload(reload);
  t.mock.timers.tick(60_000);
  assert.equal(reload.mock.callCount(), 0);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  window.dispatchEvent(new window.Event('online'));
  t.mock.timers.tick(1_000);
  assert.equal(reload.mock.callCount(), 1);
  cancel();
});

test('the persisted cooldown prevents rapid reloads after another failed document load', t => {
  clock(t);
  window.sessionStorage.setItem(reloadKey, String(Date.now()));
  const reload = t.mock.fn();
  const cancel = scheduleRouteReload(reload);
  t.mock.timers.tick(1_000);
  assert.equal(reload.mock.callCount(), 0);
  t.mock.timers.tick(29_000);
  assert.equal(reload.mock.callCount(), 1);
  cancel();
});

test('unmounting cancels both the recovery timer and reconnect listener', t => {
  clock(t);
  const reload = t.mock.fn();
  const cancel = scheduleRouteReload(reload);
  cancel();
  window.dispatchEvent(new window.Event('online'));
  t.mock.timers.tick(60_000);
  assert.equal(reload.mock.callCount(), 0);
});

test('unavailable session storage still recovers without rapid reloads', t => {
  clock(t);
  t.mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Storage unavailable'); });
  const reload = t.mock.fn();
  const cancel = scheduleRouteReload(reload);
  t.mock.timers.tick(1_000);
  assert.equal(reload.mock.callCount(), 0);
  t.mock.timers.tick(29_000);
  assert.equal(reload.mock.callCount(), 1);
  cancel();
});

test('concurrent route failures share the document reload cooldown', t => {
  clock(t);
  const reload = t.mock.fn();
  const first = scheduleRouteReload(reload);
  const second = scheduleRouteReload(reload);
  t.mock.timers.tick(1_000);
  assert.equal(reload.mock.callCount(), 1);
  first();
  second();
});
