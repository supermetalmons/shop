import assert from 'node:assert/strict';
import test, {after, afterEach, mock} from 'node:test';
import {setupFrontendDom} from '../../helpers/frontendDom.ts';
import {anonymousSessionTestHooks, currentAnonymousSubject, ensureAnonymousSession} from '../../../src/lib/anonymousSession.ts';
import {dmxGuestSessionTestHooks, currentDmxGuestSubject} from '../../../src/lib/dmxGuestSession.ts';
import {logoutSolanaSessions} from '../../../src/lib/logoutSolanaSessions.ts';
import {completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted} from '../../../src/lib/stripeCheckoutMarkers.ts';
import {createDmxMarkerUpdates, dmxStripeMarkerStorage} from '../../../src/lib/dmxStripeCheckoutMarkers.ts';
import {DMX_STRIPE_DROP_ID} from '../../../shared/ethereum/dmxStripe.ts';

const {dom} = setupFrontendDom();
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const replacement = 'anon:123e4567-e89b-42d3-a456-426614174001';
const session = (owner = subject) => ({subject: owner, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});

afterEach(() => {
  mock.restoreAll();
  dom.window.localStorage.clear();
  anonymousSessionTestHooks.resetValidation();
  dmxGuestSessionTestHooks.resetValidation();
});
after(() => dom.window.close());

function seedLegacyOrder() {
  dom.window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify(session()));
  rememberStripeCheckoutStarted({sessionId: 'cs_test_saved_dmx', dropId: DMX_STRIPE_DROP_ID, authSubject: subject}, dmxStripeMarkerStorage);
}

test('DMX retries a failed marker batch without changing another guest’s orders', () => {
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  for (const authSubject of [subject, replacement]) {
    rememberStripeCheckoutStarted({sessionId: 'cs_test_paid', dropId: DMX_STRIPE_DROP_ID, authSubject}, dmxStripeMarkerStorage);
    rememberStripeCheckoutStarted({sessionId: 'cs_test_cancel', dropId: DMX_STRIPE_DROP_ID, authSubject, operationId}, dmxStripeMarkerStorage);
  }
  const read = () => loadStripeCheckoutMarkers(dmxStripeMarkerStorage);
  const before = read();
  const updates = createDmxMarkerUpdates(11155111);
  const receivedAt = Date.now();
  updates.add({status: 'success', sessionId: 'cs_test_paid', receivedAt});
  updates.add({status: 'cancel', operationId, receivedAt});
  const blocked = mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new Error('Storage unavailable'); });
  updates.apply(subject);
  blocked.mock.restore();
  assert.deepEqual(read(), before);
  assert.equal(updates.hasPending(), true);
  updates.apply(replacement);
  assert.deepEqual(read(), before);

  updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  const after = read();
  const mine = after.filter(marker => marker.authSubject === subject);
  assert.equal(mine.find(marker => marker.sessionId === 'cs_test_paid')?.status, 'completed');
  assert.equal(mine.find(marker => marker.operationId === operationId)?.cancelledAt, receivedAt);
  assert.deepEqual(after.filter(marker => marker.authSubject === replacement), before.filter(marker => marker.authSubject === replacement));
});

test('a delayed cancellation cannot overwrite a later payment completion from another tab', () => {
  const checkout = {sessionId: 'cs_test_saved', authSubject: subject, dropId: DMX_STRIPE_DROP_ID, operationId: 'op', createdAt: 100};
  rememberStripeCheckoutStarted(checkout, dmxStripeMarkerStorage);
  const updates = createDmxMarkerUpdates(11155111);
  updates.add({status: 'cancel', operationId: checkout.operationId, receivedAt: 200});
  const {markers} = completeStripeCheckoutMarker({...checkout, completedAt: 300}, dmxStripeMarkerStorage);
  updates.apply(subject);
  assert.equal(updates.hasPending(), false);
  assert.deepEqual(loadStripeCheckoutMarkers(dmxStripeMarkerStorage), markers);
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
