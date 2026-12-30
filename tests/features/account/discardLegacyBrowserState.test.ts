import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { discardLegacyBrowserState } from '../../../src/lib/discardLegacyBrowserState.ts';

class MemoryStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

function fixture(context: TestContext) {
  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  const browser = { localStorage, sessionStorage };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return browser;
}

const checkoutId = '11111111-1111-4111-8111-111111111111';
const attemptId = '22222222-2222-4222-8222-222222222222';
const revision = '33333333-3333-4333-8333-333333333333';
const reservation = `mons.shop.ethereum-checkout-reservation:${checkoutId}:${attemptId}`;
const pendingKey = 'mons:preorder:v1:devnet:collection:buyer';
const pending = '{"requestId":"request","orderId":"known-order","cardIds":[1],"submittedAttempt":true}';

test('startup discards only retired browser records from both storage areas without reading values', context => {
  const browser = fixture(context);
  const retired = [
    ...[1, 2, 3, 4].map(version => `mons:preorder-recovery:v${version}:scope`),
    reservation,
    `mons.shop.ethereum-checkout-reservation:${checkoutId}:unknown`,
    `${pendingKey}:malformed`,
  ];
  const retained = [
    'mons:preorder-recovery:v5:scope',
    'mons:preorder-recovery:v40:scope',
    'mons:preorder:v2:scope',
    'mons:preorder:v10:scope',
    `${reservation}:${revision}`,
    `mons.shop.ethereum-checkout-reservation:${checkoutId}:unknown:${revision}`,
    'unrelated',
  ].map(key => [key, '{current bytes}']);
  const reads = Object.values(browser).map(storage => {
    for (const key of retired) storage.setItem(key, '{');
    storage.setItem(pendingKey, pending);
    for (const [key, value] of retained) storage.setItem(key, value);
    return context.mock.method(storage, 'getItem');
  });
  for (let pass = 0; pass < 2; pass++) {
    discardLegacyBrowserState();
    for (const storage of Object.values(browser)) assert.deepEqual([...storage.values], retained);
  }
  for (const read of reads) assert.equal(read.mock.callCount(), 0);
});

test('failed removals do not prevent other retired records from being discarded', context => {
  const browser = fixture(context);
  browser.localStorage.setItem(reservation, '{}');
  browser.localStorage.setItem(pendingKey, pending);
  browser.sessionStorage.setItem(pendingKey, pending);
  const remove = browser.localStorage.removeItem.bind(browser.localStorage);
  mockMethod(context, browser.localStorage, 'removeItem', key => {
    if (key === reservation) throw new Error('Storage unavailable');
    remove(key);
  });
  assert.doesNotThrow(discardLegacyBrowserState);
  assert.equal(browser.localStorage.getItem(reservation), '{}');
  assert.equal(browser.localStorage.getItem(pendingKey), null);
  assert.equal(browser.sessionStorage.getItem(pendingKey), null);
});

test('blocked shared storage does not prevent tab storage cleanup', context => {
  const browser = fixture(context);
  browser.sessionStorage.setItem(pendingKey, pending);
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
  assert.doesNotThrow(discardLegacyBrowserState);
  assert.equal(browser.sessionStorage.getItem(pendingKey), null);
});
