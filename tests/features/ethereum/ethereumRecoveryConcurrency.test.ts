import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JSDOM, type DOMWindow } from 'jsdom';
import {
  ETHEREUM_DROP_OPERATION_TTL, readEthereumDropOperations, subscribeEthereumDropOperations,
  writeEthereumDropOperation, type EthereumDropOperation,
} from '../../../src/ethereum/dropOperations.ts';

const scope = 'test-scope';
const operation: EthereumDropOperation = {
  scope, id: 'mint', action: 'mint', kind: 'crate', quantity: 1, discountedQuantity: 0, sourceTokenIds: [],
  submittedAt: Date.now(), intent: { to: '0x' + '1'.repeat(40), data: '0x', value: '0x0' },
};
const submitted = { ...operation, hash: '0x' + 'a'.repeat(64) };

function inTab<T>(tab: DOMWindow, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: tab });
  try { return run(); }
  finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

function tabs(t: TestContext, storageQuota = 5_000_000, recoverCreation = false) {
  const local = new JSDOM('', { url: 'https://mons.shop/', storageQuota }).window;
  const peer = new JSDOM('', { url: 'https://mons.shop/', storageQuota }).window;
  t.after(() => { local.close(); peer.close(); });
  const storage = peer.localStorage;
  const controls = { blocked: recoverCreation, beforeWrite: undefined as ((key: string) => void) | undefined };
  const localStorage = {
    get length() { return storage.length; },
    key: storage.key.bind(storage), getItem: storage.getItem.bind(storage),
    setItem(key: string, value: string) { controls.beforeWrite?.(key); storage.setItem(key, value); },
    removeItem(key: string) { controls.beforeWrite?.(key); storage.removeItem(key); },
  };
  Object.defineProperty(local, 'localStorage', { configurable: true, get() {
    if (controls.blocked) throw new Error('Storage unavailable');
    return localStorage;
  } });
  const save = (tab: DOMWindow, value: EthereumDropOperation | null) =>
    inTab(tab, () => writeEthereumDropOperation(scope, operation.id, value));
  const read = (tab: DOMWindow) => inTab(tab, () => readEthereumDropOperations(scope));
  save(local, operation);
  if (recoverCreation) {
    controls.blocked = false;
    local.dispatchEvent(new local.Event('focus'));
  }
  return { local, peer, controls, save, read, flush: () => inTab(local, () => local.dispatchEvent(new local.Event('focus'))) };
}

for (const pending of [null, submitted]) for (const winner of [null, { ...operation, hash: '0x' + 'b'.repeat(64) }]) {
  test(`a peer ${winner ? 'update' : 'deletion'} wins over an interleaved ${pending ? 'update' : 'deletion'} retry in both tabs`, t => {
    const { local, peer, controls, save, read, flush } = tabs(t);
    controls.blocked = true;
    save(local, pending);
    controls.blocked = false;
    let interleaved = false;
    controls.beforeWrite = () => {
      controls.beforeWrite = undefined;
      save(peer, winner);
      interleaved = true;
    };
    flush();
    assert.ok(interleaved);
    assert.deepEqual(read(local), winner ? [winner] : []);
    assert.deepEqual(read(peer), winner ? [winner] : []);
  });
}

for (const recovered of [false, true]) test(`${recovered ? 'checkpoint' : 'canonical'} retirement at full quota survives reload and fences a stale peer retry`, t => {
  const quota = 2000;
  const { local, peer, save, read } = tabs(t, quota, recovered);
  const storage = peer.localStorage;
  const used = Object.entries(storage).reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  storage.setItem('filler', 'x'.repeat(quota - used - 'filler'.length));
  const blocked = t.mock.getter(peer, 'localStorage', () => { throw Error('Storage unavailable'); });
  save(peer, submitted);
  blocked.mock.restore();
  save(local, null);
  peer.dispatchEvent(new peer.Event('focus'));
  assert.deepEqual(read(local), []);
  assert.deepEqual(read(peer), []);

  const fresh = new JSDOM('', { url: 'https://mons.shop/', storageQuota: quota }).window;
  t.after(() => fresh.close());
  for (const [key, value] of Object.entries(storage)) fresh.localStorage.setItem(key, value);
  assert.deepEqual(read(fresh), []);
});

test('retiring a full-quota checkpoint preserves an interleaved newer canonical record', t => {
  const quota = 2000;
  const { local, peer, controls, save, read } = tabs(t, quota, true);
  const storage = peer.localStorage;
  const [checkpoint] = Object.keys(storage);
  const used = Object.entries(storage).reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  storage.setItem('filler', 'x'.repeat(quota - used - 'filler'.length));
  const winner = { ...submitted, quantity: 2 };
  let interleaved = false;
  controls.beforeWrite = key => {
    if (key !== checkpoint) return;
    controls.beforeWrite = undefined;
    storage.removeItem('filler');
    save(peer, winner);
    interleaved = true;
  };
  save(local, null);
  assert.ok(interleaved);
  assert.deepEqual(read(local), [winner]);
  assert.deepEqual(read(peer), [winner]);
});

test('a peer update after removal survives a failed retirement verification', t => {
  const { local, peer, save, read } = tabs(t);
  const winner = { ...submitted, quantity: 2 };
  const remove = peer.Storage.prototype.removeItem;
  let interleaved = false;
  t.mock.method(peer.Storage.prototype, 'removeItem', function(this: Storage, key: string) {
    remove.call(this, key);
    if (!interleaved && key === `ethereum111k:drop-operation:v1:${scope}:${operation.id}`) {
      interleaved = true;
      save(peer, winner);
    }
  });
  save(local, null);
  assert.ok(interleaved);
  assert.deepEqual(read(local), [winner]);
  assert.deepEqual(read(peer), [winner]);
});

test('a retried retirement survives expiry and cold-start checkpoint cleanup', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { local, peer, controls, save, read, flush } = tabs(t);
  controls.blocked = true;
  save(local, null);
  controls.blocked = false;
  flush();
  assert.deepEqual(read(local), []);

  now += ETHEREUM_DROP_OPERATION_TTL + 1;
  const fresh = new JSDOM('', { url: 'https://mons.shop/' }).window;
  t.after(() => fresh.close());
  for (const [key, value] of Object.entries(peer.localStorage)) fresh.localStorage.setItem(key, value);
  const includingExpired = () => inTab(fresh, () => readEthereumDropOperations(scope, now, true));
  assert.deepEqual(includingExpired(), []);
  await Promise.resolve();
  assert.deepEqual(includingExpired(), []);
});

test('a peer deletion observed between two outages stays retired and reaches subscribers', t => {
  const { local, peer, controls, save, read, flush } = tabs(t);
  let observed = read(local);
  const unsubscribe = inTab(local, () => subscribeEthereumDropOperations(scope, () => { observed = read(local); }));
  t.after(() => inTab(local, unsubscribe));
  controls.blocked = true;
  save(local, submitted);
  save(peer, null);
  inTab(local, () => local.dispatchEvent(new local.StorageEvent('storage', {
    key: `ethereum111k:drop-operation:v1:${scope}:${operation.id}`,
  })));
  assert.deepEqual(observed, [submitted]);
  controls.blocked = false;
  assert.deepEqual(read(local), []);
  controls.blocked = true;
  assert.deepEqual(read(local), []);
  controls.blocked = false;
  flush();
  assert.deepEqual(observed, []);
});
