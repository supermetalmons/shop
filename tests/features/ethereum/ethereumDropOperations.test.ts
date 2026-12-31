import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, type TestContext } from 'node:test';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { readEthereumConfirmedInventory, rememberEthereumConfirmedInventory } from '../../../src/ethereum/confirmedInventory.ts';
import { encodeCall } from '../../../shared/ethereum/abi.ts';
import { ETHEREUM_FUNCTIONS } from '../../../shared/ethereum/protocol.ts';
import { ETHEREUM_DROP_OPERATION_TTL, readEthereumDropBusy, readEthereumDropOperations, runEthereumDropRequest, subscribeEthereumDropOperations, writeEthereumDropOperation, type EthereumDropOperation } from '../../../src/ethereum/dropOperations.ts';
import { ethereumSubmittedNonceConsumed } from '../../../src/ethereum/recovery.ts';
import { runEthereumOperation } from '../../../src/ethereum/state.ts';

let dom: ReturnType<typeof setupFrontendDom>['dom'];
beforeEach(() => { ({ dom } = setupFrontendDom()); });
afterEach(() => { dom.window.close(); });
const owner = '0x1111111111111111111111111111111111111111';
const contract = '0x3333333333333333333333333333333333333333';
const scope = `11155111:${contract}:${owner}`;
const hash = `0x${'a'.repeat(64)}`;
const operation = (id = 'first', submittedAt = Date.now()): EthereumDropOperation => ({ id, scope, submittedAt, action: 'mint', kind: 'crate', quantity: 2,
  discountedQuantity: 0, sourceTokenIds: [], hash, intent: { to: contract, data: encodeCall(ETHEREUM_FUNCTIONS.mintCrates, ['uint256'], [2]), value: '0x0' } });

function installSubmissionLocks() {
  const held = new Set<string>();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, _options: unknown, run: (lock: object | null) => unknown) => {
      if (held.has(name)) return run(null);
      held.add(name);
      try { return await run({ name }); } finally { held.delete(name); }
    },
  } });
}

test('separate operation keys reconcile independently and scope records to the exact collection and account', () => {
  writeEthereumDropOperation(scope, 'first', operation());
  writeEthereumDropOperation(scope, 'second', operation('second'));
  const otherScope = `1:${contract}:${owner}`;
  writeEthereumDropOperation(otherScope, 'first', { ...operation(), scope: otherScope });
  assert.equal(readEthereumDropOperations(scope).length, 2);
  writeEthereumDropOperation(scope, 'first', null);
  assert.deepEqual(readEthereumDropOperations(scope).map(item => item.id), ['second']);
  assert.equal(readEthereumDropOperations(otherScope).length, 1);
});

test('lease is tied to original submission and has no side effects when records are read', () => {
  const now = Date.now();
  writeEthereumDropOperation(scope, 'first', operation('first', now));
  assert.equal(readEthereumDropOperations(scope, now + ETHEREUM_DROP_OPERATION_TTL - 1).length, 1);
  assert.equal(readEthereumDropOperations(scope, now + ETHEREUM_DROP_OPERATION_TTL).length, 0);
  assert.equal(readEthereumDropOperations(scope, now + ETHEREUM_DROP_OPERATION_TTL, true)[0].submittedAt, now);
});

test('unavailable browser storage supports creation, update, and deletion in memory', t => {
  t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('Full'); });
  t.mock.method(window.Storage.prototype, 'removeItem', () => { throw new Error('Full'); });
  writeEthereumDropOperation(scope, 'first', operation());
  assert.equal(readEthereumDropOperations(scope).length, 1);
  writeEthereumDropOperation(scope, 'first', { ...operation(), quantity: 3 });
  assert.equal(readEthereumDropOperations(scope)[0].quantity, 3);
  writeEthereumDropOperation(scope, 'first', null);
  assert.equal(readEthereumDropOperations(scope).length, 0);
});

test('an operation updated during a storage outage retains its hash until a peer changes the persisted record', t => {
  const key = `ethereum111k:drop-operation:v1:${scope}:first`;
  const initial = { ...operation(), hash: undefined };
  window.localStorage.setItem(key, JSON.stringify(initial));
  assert.equal(readEthereumDropOperations(scope)[0].hash, undefined);
  const blocked = t.mock.getter(window, 'localStorage', () => { throw new Error('Blocked'); });
  const submitted = { ...initial, hash };
  writeEthereumDropOperation(scope, 'first', submitted);
  assert.deepEqual(readEthereumDropOperations(scope), [submitted]);
  blocked.mock.restore();
  assert.deepEqual(readEthereumDropOperations(scope), [submitted]);
  window.localStorage.removeItem(key);
  window.dispatchEvent(new window.Event('pagehide'));
  assert.deepEqual(readEthereumDropOperations(scope), []);
});

test('pagehide retries the latest recovery records and removals before a fresh window opens', t => {
  const timer = t.mock.method(window, 'setInterval');
  const storage = window.localStorage;
  const first = { ...operation(), hash: undefined };
  writeEthereumDropOperation(scope, first.id, first);
  const second = operation('second');
  writeEthereumDropOperation(scope, second.id, second);
  rememberEthereumConfirmedInventory(scope, first.id, ['1'], [], first.submittedAt);
  const blocked = t.mock.getter(window, 'localStorage', () => { throw new Error('Blocked'); });
  const submitted = { ...first, hash };
  writeEthereumDropOperation(scope, first.id, submitted);
  writeEthereumDropOperation(scope, second.id, null);
  rememberEthereumConfirmedInventory(scope, first.id, ['2'], ['3'], first.submittedAt);
  window.dispatchEvent(new window.Event('focus'));
  blocked.mock.restore();

  const silent = t.mock.method(window.Storage.prototype, 'setItem', () => {});
  assert.equal(timer.mock.callCount(), 1);
  const retry = timer.mock.calls[0].arguments[0];
  assert.ok(typeof retry === 'function');
  retry();
  assert.ok(silent.mock.callCount() > 0);
  assert.equal(readEthereumDropOperations(scope)[0].hash, hash);
  silent.mock.restore();
  window.dispatchEvent(new window.Event('pagehide'));
  const persisted = Object.entries(storage);
  dom.window.close();
  ({ dom } = setupFrontendDom());
  for (const [key, value] of persisted) window.localStorage.setItem(key, value);
  assert.deepEqual(readEthereumDropOperations(scope), [submitted]);
  assert.deepEqual(readEthereumConfirmedInventory(scope), { tokenIds: ['1', '2'], burnedTokenIds: ['3'] });
});

function secondStorageTab(t: TestContext) {
  const first = window;
  const storage = first.localStorage;
  const other = setupFrontendDom().dom;
  const second = window;
  Object.defineProperty(second, 'localStorage', { configurable: true, value: storage });
  const activate = (tab: Window) => Object.defineProperty(globalThis, 'window', { configurable: true, value: tab });
  activate(first);
  t.after(() => { activate(first); other.window.close(); });
  return { first, second, storage, activate };
}

test('a null-baseline repair cannot revive a record created and retired in a peer tab during the outage', t => {
  const { first, second, activate } = secondStorageTab(t);
  const pending = operation();
  const blocked = t.mock.getter(first, 'localStorage', () => { throw Error('blocked'); });
  writeEthereumDropOperation(scope, pending.id, pending);
  activate(second);
  writeEthereumDropOperation(scope, pending.id, { ...pending, quantity: 3 });
  writeEthereumDropOperation(scope, pending.id, null);
  activate(first);
  blocked.mock.restore();
  first.dispatchEvent(new first.Event('focus'));
  assert.deepEqual(readEthereumDropOperations(scope), []);
});

test('overlapping repairs converge and later repairs can build on their persisted result', t => {
  const { first, second, activate, storage } = secondStorageTab(t);
  const row = operation();
  const prototype = Object.getPrototypeOf(storage) as Storage;
  const blocked = t.mock.method(prototype, 'setItem', () => { throw Error('quota'); });
  writeEthereumDropOperation(scope, row.id, row);
  activate(second);
  writeEthereumDropOperation(scope, row.id, { ...row, quantity: 3 });
  activate(first);
  blocked.mock.restore();
  const write = prototype.setItem;
  let interleaved = false;
  const intercept = t.mock.method(prototype, 'setItem', function(this: Storage, key: string, value: string) {
    if (!interleaved) { interleaved = true; second.dispatchEvent(new second.Event('focus')); }
    write.call(this, key, value);
  });
  first.dispatchEvent(new first.Event('focus'));
  intercept.mock.restore();
  assert.ok(interleaved);
  const winner = readEthereumDropOperations(scope);
  assert.ok(winner.length === 1 && [2, 3].includes(winner[0].quantity));
  activate(second);
  assert.deepEqual(readEthereumDropOperations(scope), winner);
  const full = t.mock.method(prototype, 'setItem', () => { throw Error('quota'); });
  writeEthereumDropOperation(scope, row.id, { ...row, quantity: 4 });
  full.mock.restore();
  second.dispatchEvent(new second.Event('focus'));
  activate(first);
  assert.equal(readEthereumDropOperations(scope)[0].quantity, 4);
});

test('a permanently blocked storage area stops retrying expired recovery records', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const timer = t.mock.method(window, 'setInterval');
  const cleared = t.mock.method(window, 'clearInterval');
  t.mock.getter(window, 'localStorage', () => { throw Error('blocked'); });
  const row = operation();
  writeEthereumDropOperation(scope, row.id, row);
  now += ETHEREUM_DROP_OPERATION_TTL;
  const retry = timer.mock.calls[0].arguments[0];
  assert.ok(typeof retry === 'function');
  retry();
  assert.equal(cleared.mock.callCount(), 1);
  assert.deepEqual(readEthereumDropOperations(scope, now, true), []);
});

test('a cold start reclaims expired repairs and deletion fences while preserving a later live record and unrelated keys', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const row = operation();
  const full = t.mock.method(window.Storage.prototype, 'setItem', () => { throw Error('quota'); });
  writeEthereumDropOperation(scope, row.id, row);
  full.mock.restore();
  window.dispatchEvent(new window.Event('focus'));
  writeEthereumDropOperation(scope, 'retired', null);
  const expired = Object.keys(window.localStorage);
  assert.equal(expired.length, 2);
  now += ETHEREUM_DROP_OPERATION_TTL + 1;
  const live = { ...row, submittedAt: now, quantity: 4 };
  writeEthereumDropOperation(scope, row.id, live);
  const unrelated = 'ethereum111k:some-feature:recovery:100:' + crypto.randomUUID();
  const malformed = 'ethereum111k:drop-operation:v1:example:entry:recovery:100:unrelated';
  for (const key of [unrelated, malformed]) window.localStorage.setItem(key, 'keep');
  const persisted = Object.entries(window.localStorage);
  dom.window.close();
  ({ dom } = setupFrontendDom());
  for (const [key, raw] of persisted) window.localStorage.setItem(key, raw);
  assert.deepEqual(readEthereumDropOperations(scope), [live]);
  await Promise.resolve();
  for (const key of expired) assert.equal(window.localStorage.getItem(key), null);
  for (const key of [unrelated, malformed]) assert.equal(window.localStorage.getItem(key), 'keep');
  assert.deepEqual(readEthereumDropOperations(scope), [live]);
});

test('a newer cross-tab value supersedes a failed local write and notifies subscribers', t => {
  const key = `ethereum111k:drop-operation:v1:${scope}:first`;
  writeEthereumDropOperation(scope, 'first', operation());
  const mock = t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('Full'); });
  writeEthereumDropOperation(scope, 'first', { ...operation(), quantity: 3 });
  assert.equal(readEthereumDropOperations(scope)[0].quantity, 3);
  mock.mock.restore();
  let updates = 0;
  const unsubscribe = subscribeEthereumDropOperations(scope, () => { updates++; });
  window.localStorage.setItem(key, JSON.stringify({ ...operation(), quantity: 4 }));
  window.dispatchEvent(new window.StorageEvent('storage', { key }));
  assert.equal(updates, 1);
  assert.equal(readEthereumDropOperations(scope)[0].quantity, 4);
  unsubscribe();
});

test('wallet submission mutex rejects overlap and releases independently of tracked receipts', async () => {
  let release!: () => void;
  const first = runEthereumDropRequest(scope, 'Minting', async () => { await new Promise<void>(resolve => { release = resolve; }); return hash; });
  assert.equal(readEthereumDropBusy(scope), 'Minting');
  await assert.rejects(runEthereumDropRequest(scope, 'Opening', async () => true), /request is already open/);
  writeEthereumDropOperation(scope, 'first', operation());
  release();
  assert.equal(await first, hash);
  assert.equal(readEthereumDropBusy(scope), null);
  assert.equal(await runEthereumDropRequest(scope, 'Opening', async () => true), true);
  assert.equal(readEthereumDropOperations(scope).length, 1);
});

test('a held legacy checkout request does not mark the drop busy or block mint and unpack requests', async () => {
  installSubmissionLocks();
  let busyUpdates = 0;
  const unsubscribe = subscribeEthereumDropOperations(scope, () => { busyUpdates++; });
  const release = Promise.withResolvers<void>();
  const checkout = runEthereumOperation(scope, 'Complete shipping checkout…', () => release.promise);
  try {
    assert.equal(readEthereumDropBusy(scope), null);
    assert.equal(busyUpdates, 0);
    assert.equal(await runEthereumDropRequest(scope, 'Minting', async () => 'minted'), 'minted');
    assert.equal(await runEthereumDropRequest(scope, 'Opening', async () => 'unpacked'), 'unpacked');
    assert.equal(readEthereumDropBusy(scope), null);
    assert.equal(busyUpdates, 4);
    release.resolve();
    await checkout;
    assert.equal(busyUpdates, 4);
  } finally {
    release.resolve();
    await checkout;
    unsubscribe();
  }
});

test('a held drop submission lock still excludes another drop request without a local busy entry', async () => {
  installSubmissionLocks();
  const release = Promise.withResolvers<void>();
  const competing = navigator.locks.request(`ethereum111k-drop-submission:${scope}`, {}, () => release.promise);
  try {
    assert.equal(readEthereumDropBusy(scope), null);
    let submitted = false;
    await assert.rejects(runEthereumDropRequest(scope, 'Minting', async () => { submitted = true; }), /request is already open/);
    assert.equal(submitted, false);
    assert.equal(readEthereumDropBusy(scope), null);
  } finally {
    release.resolve();
    await competing;
  }
  assert.equal(await runEthereumDropRequest(scope, 'Opening', async () => 'unpacked'), 'unpacked');
});

test('nonce retirement requires an observed sender, correct network, consumed nonce, and an actually absent receipt', async () => {
  const calls: string[] = [];
  let count = '0x2';
  let receipt: unknown = null;
  let chain = '0xaa36a7';
  const provider = { request: async ({ method }: { method: string }) => {
    calls.push(method);
    if (method === 'eth_chainId') return chain;
    if (method === 'eth_getTransactionCount') return count;
    if (method === 'eth_getTransactionReceipt') return receipt;
    throw new Error(method);
  } };
  assert.equal(await ethereumSubmittedNonceConsumed(provider, { hash, nonce: '0x1' }, 11155111), false);
  assert.equal(calls.length, 0);
  const observed = { hash, nonce: '0x1', transactionSender: owner };
  assert.equal(await ethereumSubmittedNonceConsumed(provider, observed, 11155111), true);
  receipt = { transactionHash: hash, status: '0x1' };
  assert.equal(await ethereumSubmittedNonceConsumed(provider, observed, 11155111), false);
  receipt = undefined;
  assert.equal(await ethereumSubmittedNonceConsumed(provider, observed, 11155111), false);
  receipt = null;
  count = '0x1';
  assert.equal(await ethereumSubmittedNonceConsumed(provider, observed, 11155111), false);
  count = '0x2';
  chain = '0x1';
  assert.equal(await ethereumSubmittedNonceConsumed(provider, observed, 11155111), false);
  await assert.rejects(ethereumSubmittedNonceConsumed({ request: async () => { throw new Error('RPC failed'); } }, observed, 11155111));
});
