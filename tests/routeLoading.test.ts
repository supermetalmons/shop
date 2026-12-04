import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { RouteLoadError, routeLoader, scheduleRouteReload } from '../src/lib/routeLoading.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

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

test('prefetch and render share a load, including failures requiring a fresh document', async () => {
  const cause = new TypeError('Unable to preload CSS');
  let calls = 0;
  const load = routeLoader(async () => { calls++; throw cause; });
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
