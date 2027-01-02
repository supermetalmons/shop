import assert from 'node:assert/strict';
import test, {after, afterEach, mock} from 'node:test';
import {createBrowserLockManager} from '../../helpers/browserLocks.ts';
import {setupFrontendDom} from '../../helpers/frontendDom.ts';
import {anonymousSessionTestHooks, currentAnonymousSubject, ensureAnonymousSession} from '../../../src/lib/anonymousSession.ts';
import {dmxGuestSessionTestHooks, currentDmxGuestSubject} from '../../../src/lib/dmxGuestSession.ts';
import {logoutSolanaSessions} from '../../../src/lib/logoutSolanaSessions.ts';
import {
  completeStripeCheckoutMarker, loadStripeCheckoutMarkers, MAX_STRIPE_CHECKOUT_MARKERS, rememberStripeCheckoutStarted,
  STRIPE_CHECKOUT_MARKERS_STORAGE_KEY,
} from '../../../src/lib/stripeCheckoutMarkers.ts';
import {createDmxMarkerUpdates, dmxStripeMarkerStorage} from '../../../src/lib/dmxStripeCheckoutMarkers.ts';
import {DMX_STRIPE_DROP_ID} from '../../../shared/ethereum/dmxStripe.ts';

const {dom} = setupFrontendDom();
const locks = createBrowserLockManager();
Object.defineProperty(navigator, 'locks', {configurable: true, value: locks});
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const replacement = 'anon:123e4567-e89b-42d3-a456-426614174001';
const session = (owner = subject) => ({subject: owner, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});

afterEach(() => {
  mock.restoreAll();
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  dom.window.history.replaceState(null, '');
  anonymousSessionTestHooks.resetValidation();
  dmxGuestSessionTestHooks.resetValidation();
});
after(() => dom.window.close());

function seedLegacyOrder() {
  dom.window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify(session()));
  rememberStripeCheckoutStarted({sessionId: 'cs_test_saved_dmx', dropId: DMX_STRIPE_DROP_ID, authSubject: subject}, dmxStripeMarkerStorage);
}

for (const method of ['getItem', 'setItem'] as const) test(`DMX retries a failed ${method} without changing another guest’s orders`, async () => {
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  for (const authSubject of [subject, replacement]) {
    rememberStripeCheckoutStarted({sessionId: 'cs_test_paid', dropId: DMX_STRIPE_DROP_ID, authSubject}, dmxStripeMarkerStorage);
    rememberStripeCheckoutStarted({sessionId: 'cs_test_cancel', dropId: DMX_STRIPE_DROP_ID, authSubject, operationId}, dmxStripeMarkerStorage);
  }
  const read = () => loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  const before = read();
  const updates = createDmxMarkerUpdates(11155111);
  const receivedAt = Date.now();
  const blocked = mock.method(dom.window.Storage.prototype, method, () => { throw new Error('Storage unavailable'); });
  updates.add({status: 'success', sessionId: 'cs_test_paid', receivedAt});
  updates.add({status: 'cancel', operationId, receivedAt});
  await updates.apply(subject);
  blocked.mock.restore();
  assert.deepEqual(read(), before);
  assert.equal(updates.hasPending(), true);
  await updates.apply(replacement);
  assert.deepEqual(read(), before);

  if (method === 'getItem') await updates.apply(subject);
  else await updates.remember({sessionId: 'cs_test_next', dropId: DMX_STRIPE_DROP_ID, authSubject: subject});
  assert.equal(updates.hasPending(), false);
  const after = read();
  const mine = after.filter(marker => marker.authSubject === subject);
  if (method === 'setItem') assert.ok(mine.some(marker => marker.sessionId === 'cs_test_next'));
  assert.equal(mine.find(marker => marker.sessionId === 'cs_test_paid')?.status, 'completed');
  assert.equal(mine.find(marker => marker.operationId === operationId)?.cancelledAt, receivedAt);
  assert.deepEqual(after.filter(marker => marker.authSubject === replacement), before.filter(marker => marker.authSubject === replacement));
});

const savedCheckout = {sessionId: 'cs_test_saved', authSubject: subject, dropId: DMX_STRIPE_DROP_ID, operationId: 'op', createdAt: 100};
const cancellation = {status: 'cancel', operationId: savedCheckout.operationId, receivedAt: 200} as const;
const payment = {status: 'success', sessionId: savedCheckout.sessionId, receivedAt: 300} as const;
const otherCheckout = {...savedCheckout, sessionId: 'cs_test_other', operationId: 'other'};

for (const scenario of ['a repeated success', 'a tab read outage']) {
  test(`a queued payment stays cancelled after ${scenario} and reload`, async () => {
    const first = createDmxMarkerUpdates(11155111);
    await first.remember(savedCheckout);
    const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
    first.add(payment);
    await first.apply(subject);
    full.mock.restore();

    const blocked = scenario === 'a tab read outage' ? blockTabReads() : undefined;
    const returned = createDmxMarkerUpdates(11155111);
    if (!blocked) returned.add({...payment, receivedAt: 350});
    returned.add({...cancellation, receivedAt: 400});
    await returned.apply(subject);
    assert.equal(loadStripeCheckoutMarkers(dmxStripeMarkerStorage)[0].cancelledAt, 400);
    blocked?.mock.restore();

    await createDmxMarkerUpdates(11155111).apply(subject);
    const [saved] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
    assert.equal(saved.completedAt, blocked ? 300 : 350);
    assert.equal(saved.cancelledAt, 400);
    assert.equal(dom.window.sessionStorage.length, 0);
    assert.equal(dom.window.history.state, null);
  });
}

test('a repeat return awaiting validation cannot evict a saved checkout at the marker limit', async () => {
  const updates = createDmxMarkerUpdates(11155111);
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  for (let i = 0; i < MAX_STRIPE_CHECKOUT_MARKERS; i++) {
    const sessionId = 'cs_test_series_' + i;
    const operationId = 'op' + i;
    await updates.remember({...savedCheckout, sessionId, operationId});
    updates.add({...cancellation, operationId});
    updates.add({...payment, sessionId});
  }
  await updates.apply(subject);
  updates.add({...payment, sessionId: 'cs_test_series_0', receivedAt: 400});
  full.mock.restore();

  await createDmxMarkerUpdates(11155111).apply(subject);
  const saved = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(saved.length, MAX_STRIPE_CHECKOUT_MARKERS);
  assert.ok(saved.every(m => m.completedAt && !m.cancelledAt));
  assert.equal(saved[0].completedAt, 400);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const same of [false, true]) test(`two returns survive full storage and reload for ${same ? 'the same checkout' : 'different checkouts'}`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  await updates.remember(savedCheckout);
  if (!same) await updates.remember(otherCheckout);
  const full = mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Full'); });
  updates.add(same ? cancellation : payment);
  await updates.apply(subject);
  updates.add(same ? payment : {...cancellation, operationId: otherCheckout.operationId});
  await updates.apply(subject);
  full.mock.restore();

  const reload = createDmxMarkerUpdates(11155111);
  await reload.apply(subject);
  const [paid, cancelled] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(paid.sessionId, savedCheckout.sessionId);
  assert.equal(paid.completedAt, payment.receivedAt);
  assert.equal(paid.cancelledAt, undefined);
  if (!same) assert.equal(cancelled.cancelledAt, cancellation.receivedAt);
  assert.equal(reload.hasPending(), false);
});

for (const same of [false, true]) test(`an older history entry cannot replace a return for ${same ? 'the same' : 'another'} checkout`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  await updates.remember(savedCheckout);
  if (!same) await updates.remember(otherCheckout);
  const full = mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Full'); });
  updates.add(same ? payment : {...cancellation, operationId: otherCheckout.operationId});
  const prior = dom.window.history.state;
  dom.window.history.replaceState(null, '');
  full.mock.restore();
  await updates.apply(subject);
  if (same) {
    updates.add({...cancellation, receivedAt: 400});
    await updates.apply(subject);
  }
  const paidAt = same ? 250 : payment.receivedAt;
  updates.add({...payment, receivedAt: paidAt});
  dom.window.history.replaceState(prior, '');

  const reload = createDmxMarkerUpdates(11155111);
  await reload.apply(subject);
  const [paid, cancelled] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(paid.completedAt, paidAt);
  assert.equal(paid.cancelledAt, undefined);
  if (!same) assert.equal(cancelled.cancelledAt, cancellation.receivedAt);
  assert.equal(dom.window.sessionStorage.length, 0);
  assert.equal(dom.window.history.state, null);
});

for (const phase of ['while waiting', 'across reload', 'when the tab fills during validation']) test(`a queued return stays with the guest who validated it ${phase}`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  await updates.remember(savedCheckout);
  const before = await updates.remember({...savedCheckout, authSubject: replacement});
  updates.add(payment);
  const gate = Promise.withResolvers<void>();
  const held = locks.request(`dmx:${STRIPE_CHECKOUT_MARKERS_STORAGE_KEY}`, () => gate.promise);
  const full = phase === 'when the tab fills during validation'
    ? mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Full'); }) : undefined;
  let guest = subject;
  const queued = updates.apply(subject, () => guest === subject);
  full?.mock.restore();
  guest = replacement;
  gate.resolve();
  await Promise.all([held, queued]);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), before);
  const resumed = phase === 'while waiting' ? updates : createDmxMarkerUpdates(11155111);
  resumed.preview();
  await resumed.apply(replacement);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), before);
  await resumed.apply(subject);
  const paid = loadStripeCheckoutMarkers(dmxStripeMarkerStorage).filter(marker => marker.completedAt);
  assert.deepEqual(paid.map(marker => marker.authSubject), [subject]);
  assert.equal(dom.window.sessionStorage.length, 0);
});

test('a reload before guest validation preserves return order and ignores a stale cancellation', async () => {
  const first = createDmxMarkerUpdates(11155111);
  await first.remember(savedCheckout);
  const other = {...savedCheckout, sessionId: 'cs_test_other', operationId: 'other'};
  await first.remember(other);
  first.add(cancellation);
  first.add(payment);
  first.add({...cancellation, operationId: other.operationId});
  completeStripeCheckoutMarker({...other, completedAt: 400}, dmxStripeMarkerStorage);
  const reload = createDmxMarkerUpdates(11155111);
  assert.equal(reload.preview().find(row => row.sessionId === savedCheckout.sessionId)?.status, 'started');
  await reload.apply(subject);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).map(row => [row.completedAt, row.cancelledAt]),
    [[400, undefined], [300, undefined]]);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const reload of [false, true]) test(`a second return during a tab read outage preserves the first on ${reload ? 'reload' : 'retry'}`, async () => {
  const first = createDmxMarkerUpdates(11155111);
  await first.remember(savedCheckout);
  await first.remember({...savedCheckout, sessionId: 'cs_test_other', operationId: 'other'});
  first.add(payment);
  const blocked = blockTabReads();
  const second = createDmxMarkerUpdates(11155111);
  second.add({...payment, sessionId: 'cs_test_other', receivedAt: 400});
  blocked.mock.restore();
  const controller = reload ? createDmxMarkerUpdates(11155111) : second;
  await controller.apply(subject);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).map(row => row.completedAt), [400, 300]);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const failure of ['missing', 'rejected']) test(`a ${failure} lock keeps checkout updates in this tab until a locked refresh`, async () => {
  const foreign = {...savedCheckout, authSubject: replacement, status: 'started'};
  dmxStripeMarkerStorage.setItem(STRIPE_CHECKOUT_MARKERS_STORAGE_KEY, JSON.stringify([foreign], null, 2));
  const writes = mock.method(dmxStripeMarkerStorage, 'setItem');
  const denied = {request: async () => { throw new DOMException('Denied', 'SecurityError'); }};
  Object.defineProperty(navigator, 'locks', {configurable: true, value: failure === 'missing' ? undefined : denied});
  try {
    const updates = createDmxMarkerUpdates(11155111);
    await updates.remember(savedCheckout);
    updates.add(payment);
    await updates.apply(subject);
    await updates.refresh();
    assert.equal(dom.window.sessionStorage.length, 1);
  } finally {
    Object.defineProperty(navigator, 'locks', {configurable: true, value: locks});
  }
  const reload = createDmxMarkerUpdates(11155111);
  const expected = [{...savedCheckout, status: 'completed', completedAt: payment.receivedAt}, foreign];
  assert.deepEqual(reload.preview().find(marker => marker.authSubject === subject), expected[0]);
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(await reload.refresh(), expected);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), expected);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const [name, prior, update, other] of [
  ['a newer cancellation', null, cancellation, null],
  ['a newer payment', null, payment, null],
  ['a payment after a copied cancellation', cancellation, payment, null],
  ['a later payment when the payment saves first', null, cancellation, payment],
  ['a later payment when the cancellation saves first', null, payment, cancellation],
  ['a payment when the duplicate repeats a cancellation', {...cancellation, receivedAt: 150}, payment, cancellation],
] as const) for (const shared of [false, true]) test(`duplicating a ${shared ? 'shared' : 'tab-only'} checkout preserves ${name}`, async () => {
  const original = createDmxMarkerUpdates(11155111);
  if (shared) await original.remember(savedCheckout);
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  const [start] = shared ? original.preview() : await original.remember(savedCheckout);
  if (prior) { original.add(prior); await original.apply(subject); }
  const tab = dom.window.sessionStorage;
  const copy = {...tab};
  original.add(update);
  await original.apply(subject);
  const updated = {...tab};
  tab.clear();
  Object.assign(tab, copy);
  const duplicate = createDmxMarkerUpdates(11155111);
  if (other) { duplicate.add(other); await duplicate.apply(subject); }
  full.mock.restore();
  await duplicate.refresh();
  assert.equal(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).length, 1);
  assert.equal(tab.length, 0);
  Object.assign(tab, updated);
  const expected = update.status === 'success' || other?.status === 'success'
    ? {...start, status: 'completed', completedAt: payment.receivedAt} : {...start, cancelledAt: cancellation.receivedAt};
  assert.deepEqual(await original.refresh(), [expected]);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), [expected]);
  assert.equal(tab.length, 0);
});

test('reloading before guest validation preserves same-tab return order after a clock correction', async () => {
  const updates = createDmxMarkerUpdates(11155111);
  await updates.remember(savedCheckout);
  updates.add(payment);
  updates.add(cancellation);
  await createDmxMarkerUpdates(11155111).apply(subject);
  const [saved] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(saved.completedAt, payment.receivedAt);
  assert.equal(saved.cancelledAt, cancellation.receivedAt);
});

for (const previous of ['started', 'cancelled', 'paid', 'replaced']) test(`delayed payment after a ${previous} checkout is cancelled in another tab`, async () => {
  const current = createDmxMarkerUpdates(11155111);
  await current.remember(savedCheckout);
  if (previous === 'cancelled') {
    current.add({...cancellation, receivedAt: 150});
    await current.apply(subject);
  }
  const delayed = createDmxMarkerUpdates(11155111);
  delayed.add(payment);
  const tab = dom.window.sessionStorage;
  const delayedTab = {...tab};
  tab.clear();
  if (previous === 'paid') { current.add(payment); await current.apply(subject); }
  if (previous === 'replaced') await current.remember({...savedCheckout, createdAt: 350});
  current.add({...cancellation, receivedAt: previous === 'paid' || previous === 'replaced' ? 400 : 200});
  await current.apply(subject);
  const [cancelled] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.ok(cancelled.cancelledAt);
  assert.equal(cancelled.completedAt, previous === 'paid' ? payment.receivedAt : undefined);
  Object.assign(tab, delayedTab);
  await delayed.apply(subject);
  const [saved] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(saved.completedAt, previous === 'replaced' ? undefined : payment.receivedAt);
  assert.equal(saved.cancelledAt, previous === 'paid' || previous === 'replaced' ? 400 : undefined);
});

for (const timing of ['before validation', 'before tab recovery', 'after a failed payment write']) {
  test(`a copied cancellation promoted ${timing} cannot hide the payment in the original tab`, async () => {
    const first = createDmxMarkerUpdates(11155111);
    await first.remember(savedCheckout);
    const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
    first.add(cancellation);
    await first.apply(subject);
    full.mock.restore();
    const copy = {...dom.window.sessionStorage};
    const copyHistory = dom.window.history.state;
    const read = blockTabReads();
    const returned = createDmxMarkerUpdates(11155111);
    returned.add(payment);
    if (timing === 'after a failed payment write') {
      const blocked = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
      await returned.apply(subject);
      blocked.mock.restore();
    }
    read.mock.restore();
    const returnedHistory = dom.window.history.state;
    dom.window.history.replaceState(copyHistory, '');
    assert.equal((await createDmxMarkerUpdates(11155111).refresh())[0].cancelledAt, cancellation.receivedAt);
    dom.window.history.replaceState(returnedHistory, '');
    Object.assign(dom.window.sessionStorage, copy);
    if (timing !== 'before validation') {
      const unreadable = blockTabReads();
      await returned.apply(subject);
      unreadable.mock.restore();
    }
    await returned.refresh();
    await returned.apply(subject);
    const [marker] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
    assert.equal(marker.completedAt, payment.receivedAt);
    assert.equal(marker.cancelledAt, undefined);
  });
}

for (const reload of [false, true]) test(`a delayed cancellation cannot overwrite another tab’s payment on ${reload ? 'reload' : 'retry'}`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  await updates.remember(savedCheckout);
  updates.add(cancellation);
  if (reload) {
    const blocked = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
    await updates.apply(subject);
    blocked.mock.restore();
  }
  const {markers} = completeStripeCheckoutMarker({...savedCheckout, completedAt: 300}, dmxStripeMarkerStorage);
  const retry = reload ? createDmxMarkerUpdates(11155111) : updates;
  if (reload) assert.deepEqual(await retry.refresh(), markers);
  await retry.apply(subject);
  assert.equal(retry.hasPending(), false);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), markers);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const status of ['cancel', 'success'] as const) test(`a failed shared ${status} write survives reload until storage recovers`, async () => {
  const first = createDmxMarkerUpdates(11155111);
  const [start] = await first.remember(savedCheckout);
  const blocked = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new DOMException('Full', 'QuotaExceededError'); });
  first.add(status === 'cancel' ? cancellation : {status, sessionId: start.sessionId, receivedAt: 200});
  const expected = status === 'cancel' ? {...start, cancelledAt: 200} : {...start, status: 'completed', completedAt: 200};
  assert.deepEqual(await first.apply(subject), [expected]);
  const reload = createDmxMarkerUpdates(11155111);
  const initial = reload.preview();
  assert.deepEqual(await reload.apply(subject) ?? initial, [expected]);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), [start]);
  blocked.mock.restore();
  await reload.refresh();
  await reload.apply(subject);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), [expected]);
  assert.equal(dom.window.sessionStorage.length, 0);
});

test('a payment supersedes a shared cancellation recovered after a read outage', async () => {
  const first = createDmxMarkerUpdates(11155111);
  await first.remember(savedCheckout);
  first.add(cancellation);
  await first.apply(subject);
  const blocked = mock.method(dmxStripeMarkerStorage, 'getItem', () => { throw new Error('Unreadable'); });
  const returned = createDmxMarkerUpdates(11155111);
  returned.preview();
  returned.add({status: 'success', sessionId: savedCheckout.sessionId, receivedAt: 300});
  await returned.apply(subject);
  blocked.mock.restore();
  await returned.refresh();
  await returned.apply(subject);
  const [marker] = loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  assert.equal(marker.completedAt, 300);
  assert.equal(marker.cancelledAt, undefined);
});

for (const promoted of [false, true]) test(`a payment supersedes a recovered cancellation ${promoted ? 'after' : 'before'} shared storage recovers`, async () => {
  const checkout = { sessionId: 'cs_test_paid', authSubject: subject, dropId: DMX_STRIPE_DROP_ID, operationId: 'op' };
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  const first = createDmxMarkerUpdates(11155111);
  await first.remember(checkout);
  first.add({status: 'cancel', operationId: checkout.operationId, receivedAt: 100});
  await first.apply(subject);
  const read = blockTabReads();
  const returned = createDmxMarkerUpdates(11155111);
  returned.add({status: 'success', sessionId: checkout.sessionId, receivedAt: 200});
  await returned.apply(subject);
  read.mock.restore();
  if (promoted) full.mock.restore();
  await returned.refresh();
  await returned.apply(subject);
  if (!promoted) full.mock.restore();
  const [marker] = await createDmxMarkerUpdates(11155111).refresh();
  assert.equal(marker.completedAt, 200);
  assert.equal(marker.cancelledAt, undefined);
});

function blockTabReads() {
  const get = dom.window.Storage.prototype.getItem;
  return mock.method(dom.window.Storage.prototype, 'getItem', function(this: Storage, key: string) {
    if (this === dom.window.sessionStorage) throw new Error('Unreadable');
    return get.call(this, key);
  });
}

test('a tab read outage cannot attach a markerless cancellation to a later shared checkout', async () => {
  const blocked = blockTabReads();
  const updates = createDmxMarkerUpdates(11155111);
  updates.add(cancellation);
  await updates.apply(subject);
  const started = rememberStripeCheckoutStarted({...savedCheckout, createdAt: 300}, dmxStripeMarkerStorage);
  blocked.mock.restore();
  await updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), started);
});

test('an unreadable tab journal holds only unmatched returns until it can be read', async () => {
  const checkout = { sessionId: 'cs_test_tab', authSubject: subject, dropId: DMX_STRIPE_DROP_ID };
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  await createDmxMarkerUpdates(11155111).remember(checkout);
  full.mock.restore();
  const shared = { ...checkout, sessionId: 'cs_test_shared' };
  rememberStripeCheckoutStarted(shared, dmxStripeMarkerStorage);
  const read = blockTabReads();
  const updates = createDmxMarkerUpdates(11155111);
  updates.add({status: 'success', sessionId: shared.sessionId, receivedAt: 100});
  await updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  updates.add({status: 'success', sessionId: checkout.sessionId, receivedAt: 200});
  await updates.apply(subject);
  assert.equal(updates.hasPending(), true);
  read.mock.restore();
  await updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).map(m => m.completedAt), [200, 100]);
});

test('a return for an absent or different guest marker is not replayed after another login', async () => {
  const updates = createDmxMarkerUpdates(11155111);
  const checkout = {sessionId: 'cs_test_saved', authSubject: subject, dropId: DMX_STRIPE_DROP_ID, operationId: 'op'};
  updates.add({status: 'cancel', operationId: checkout.operationId, receivedAt: 100});
  await updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  const original = rememberStripeCheckoutStarted(checkout, dmxStripeMarkerStorage);
  updates.add({status: 'success', sessionId: checkout.sessionId, receivedAt: 200});
  await updates.apply(replacement);
  assert.equal(updates.hasPending(), false);
  await updates.apply(subject);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), original);
});

test('unsaved DMX checkouts merge with a newer completion and unrelated starts from another tab', async () => {
  const updates = createDmxMarkerUpdates(11155111);
  const checkout = { sessionId: 'cs_test_paid', dropId: DMX_STRIPE_DROP_ID, authSubject: subject, createdAt: 100 };
  const other = { ...checkout, sessionId: 'cs_test_other' };
  const blocked = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Storage full'); });
  await updates.remember(checkout);
  await updates.remember(other);
  blocked.mock.restore();
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), []);
  rememberStripeCheckoutStarted(checkout, dmxStripeMarkerStorage);
  completeStripeCheckoutMarker({ ...checkout, completedAt: 200 }, dmxStripeMarkerStorage);
  const saved = rememberStripeCheckoutStarted({ ...other, authSubject: replacement, createdAt: 300 }, dmxStripeMarkerStorage);
  const merged = [...saved, { ...other, status: 'started' }];
  assert.deepEqual(await updates.refresh(), merged);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), merged);
});

for (const reload of [false, true]) test(`failed tab cleanup cannot restore a removed order on ${reload ? 'reload' : 'refresh'}`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  await updates.remember({sessionId: 'cs_test_saved', authSubject: subject, dropId: DMX_STRIPE_DROP_ID});
  full.mock.restore();
  const blocked = mock.method(dom.window.Storage.prototype, 'removeItem', () => { throw new Error('Unavailable'); });
  await updates.refresh();
  blocked.mock.restore();
  assert.equal(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).length, 1);
  dom.window.localStorage.clear();
  assert.deepEqual(reload ? await createDmxMarkerUpdates(11155111).refresh() : await updates.refresh(), []);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), []);
  assert.equal(dom.window.sessionStorage.length, 0);
});

for (const failure of ['unreadable', 'read-only']) test(`${failure} tab storage delays promotion without blocking another checkout`, async () => {
  const updates = createDmxMarkerUpdates(11155111);
  const full = mock.method(dmxStripeMarkerStorage, 'setItem', () => { throw new Error('Full'); });
  await updates.remember(savedCheckout);
  full.mock.restore();
  const storage = dom.window.Storage.prototype;
  const set = storage.setItem;
  const blocked = failure === 'unreadable' ? blockTabReads() : mock.method(storage, 'setItem', function(this: Storage, key: string, value: string) {
    if (this === dom.window.sessionStorage) throw new Error('Read-only');
    set.call(this, key, value);
  });
  const removal = failure === 'read-only' ? mock.method(storage, 'removeItem', () => { throw new Error('Read-only'); }) : undefined;
  updates.add(payment);
  await updates.apply(subject);
  const later = {...savedCheckout, sessionId: 'cs_test_later', operationId: 'later', createdAt: 300};
  await updates.remember(later);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage).map(row => row.sessionId), [later.sessionId]);
  blocked.mock.restore();
  removal?.mock.restore();
  const reloaded = createDmxMarkerUpdates(11155111);
  const markers = await reloaded.refresh();
  assert.deepEqual(markers.map(row => row.sessionId), [later.sessionId, savedCheckout.sessionId]);
  assert.equal(markers[1].completedAt, payment.receivedAt);
  assert.equal(dom.window.sessionStorage.length, 0);
});

test('failed guest preservation leaves the original anonymous session available for retry', async () => {
  seedLegacyOrder();
  const calls: string[] = [];
  let unavailable = true;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input), window.location.origin).pathname;
    calls.push(path);
    if (path === '/api/auth/dmx/session') return unavailable ? Response.json({}, {status: 503}) : Response.json(session());
    assert.equal(path, '/api/auth/anonymous/logout');
    return Response.json({ok: true});
  });
  await assert.rejects(logoutSolanaSessions(), /Authentication failed/);
  assert.deepEqual(calls, ['/api/auth/dmx/session']);
  assert.equal(currentAnonymousSubject(), subject);
  unavailable = false;
  await logoutSolanaSessions();
  assert.equal(currentAnonymousSubject(), null);
  assert.equal(currentDmxGuestSubject(), subject);
  assert.deepEqual(calls, ['/api/auth/dmx/session', '/api/auth/dmx/session', '/api/auth/anonymous/logout']);
});

test('a different existing guest cannot silently strand orders owned by the ordinary session', async () => {
  seedLegacyOrder();
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(new URL(String(input), window.location.origin).pathname, '/api/auth/dmx/session');
    return Response.json(session(replacement));
  });
  await assert.rejects(logoutSolanaSessions(), /card order session changed/);
  assert.equal(currentAnonymousSubject(), subject);
});

test('ordinary session refresh waits until guest preservation and logout finish', async () => {
  seedLegacyOrder();
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input), window.location.origin).pathname;
    calls.push(path);
    if (path === '/api/auth/dmx/session') { started.resolve(); return pending.promise; }
    if (path === '/api/auth/anonymous/logout') return Response.json({ok: true});
    assert.equal(path, '/api/auth/anonymous/session');
    return Response.json(session(replacement));
  });
  const logout = logoutSolanaSessions();
  await started.promise;
  const refresh = ensureAnonymousSession(true);
  pending.resolve(Response.json(session()));
  await Promise.all([logout, refresh]);
  assert.deepEqual(calls, ['/api/auth/dmx/session', '/api/auth/anonymous/logout', '/api/auth/anonymous/session']);
  assert.equal(currentDmxGuestSubject(), subject);
  assert.equal(currentAnonymousSubject(), replacement);
});
