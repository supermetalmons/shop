import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptanceJournal, DmxStripeLiveAcceptance } from './stripe-live-acceptance.mjs';
import { STRIPE_CHECKOUT_OPERATION_HEADER } from '../../shared/contracts.ts';

const identity = {collection: `0x${'11'.repeat(20)}`, controller: `0x${'22'.repeat(20)}`, admin: `0x${'33'.repeat(20)}`};
const transactionHash = `0x${'44'.repeat(32)}`;
const blockHash = `0x${'55'.repeat(32)}`;
const sessionId = 'cs_test_acceptance';
const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
const code = id => `ORIGINAL-CARD-SECRET-${id}`;

function fixture() {
  let stored = null;
  let nextId = 1;
  const state = {ready: false, claimed: false, finalized: false, checkoutFailure: false, wrongController: false,
    claimRequestId: null, remaining: 100, guestSubject: 'anon:11111111-1111-4111-8111-111111111111',
    guestCookie: 'PRIVATE-COOKIE'};
  const calls = [];
  const runner = new DmxStripeLiveAcceptance({identity, now: () => 1000,
    createId: () => `11111111-1111-4111-8111-${String(nextId++).padStart(12, '0')}`,
    journal: {read: async () => structuredClone(stored), save: async value => { stored = structuredClone(value); }},
    loadLinks: async () => ({links: [1, 2, 777].map(tokenId => ({tokenId, code: code(tokenId)}))}),
    unallocatedCard: async () => 2,
    fetch: async (url, options) => {
      const path = new URL(url).pathname;
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({path, body, headers: new Headers(options.headers)});
      const response = value => Response.json(value);
      if (path === '/api/ethereum/dmx-sale/config') return response({chainId: 11155111,
        collectionAddress: identity.collection, controllerAddress: state.wrongController ? identity.admin : identity.controller,
        remaining: state.remaining, saleOpen: true, stripeCheckout: {enabled: true, unitAmountCents: 100}});
      if (path === '/api/auth/dmx/session') return Response.json({subject: state.guestSubject},
        {status: 201, headers: {'Set-Cookie': `mons_dmx=${state.guestCookie}; Secure; HttpOnly; Path=/`}});
      if (path === '/api/checkout/session') {
        if (state.checkoutFailure) { state.checkoutFailure = false; throw new Error('Lost checkout reply'); }
        return response({id: sessionId, url: checkoutUrl, livemode: false});
      }
      if (path === '/api/checkout/dmx/orders') return response({orders: [{sessionId, quantity: 1,
        state: state.ready ? 'ready_to_ship' : 'awaiting_payment', ...(state.ready ? {delivery: {dropId: 'divination_machina_x_testnet',
          deliveryId: 9, stripeCheckoutSessionId: sessionId, status: 'ready_to_ship', items: [{kind: 'dude', refId: 777}]}} : {})}]});
      if (path === '/api/ethereum/tarot/status') {
        assert.equal(body.code, code(body.tokenId));
        if (body.tokenId === 2) return Response.json({error: {code: 'unauthenticated'}}, {status: 401});
        return response({config: {chainId: 11155111, contractAddress: identity.collection, testnet: true, enabled: true},
          tokenId: body.tokenId, receiptTokenId: 999_999 + body.tokenId, claimed: body.tokenId === 777 && state.claimed,
          finalizedState: {blockNumber: 100, blockHash, timestamp: 1000, claimed: body.tokenId === 777 && state.finalized},
          ...(body.tokenId === 777 && state.claimRequestId ? {backendClaim: {requestId: state.claimRequestId,
            recipient: identity.admin, transactionHash, state: state.finalized ? 'confirmed' : 'pending', finalized: state.finalized}} : {})});
      }
      if (path === '/api/ethereum/tarot/claim') {
        assert.equal(body.code, code(777));
        assert.equal(body.recipient, identity.admin);
        state.claimRequestId = body.requestId;
        return response({tokenId: 777, receiptTokenId: 1_000_776,
          backendClaim: {requestId: body.requestId, recipient: identity.admin, transactionHash, state: 'pending', finalized: false}});
      }
      if (path === '/api/ethereum/tarot/confirm') return response({tokenId: 777, receiptTokenId: 1_000_776,
        transactionHash, status: state.finalized ? 'confirmed' : 'pending', finalized: state.finalized,
        blockNumber: state.finalized ? 99 : null, blockHash: state.finalized ? blockHash : null});
      assert.fail(`Unexpected acceptance request: ${path}`);
    },
  });
  return {runner, state, calls, stored: () => stored};
}

test('acceptance creates one resumable DMX guest checkout and never prints its cookie', async () => {
  const f = fixture();
  assert.deepEqual(await f.runner.create(), {state: 'checkout_created', checkoutUrl, quantity: 1, resumed: false});
  assert.deepEqual(await f.runner.create(), {state: 'checkout_created', checkoutUrl, quantity: 1, resumed: true});
  const creates = f.calls.filter(call => call.path === '/api/checkout/session');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].headers.get('cookie'), 'mons_dmx=PRIVATE-COOKIE');
  assert.equal(creates[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), f.stored().operationId);
  assert.doesNotMatch(JSON.stringify(await f.runner.status()), /PRIVATE-COOKIE|ORIGINAL-CARD-SECRET|0x[0-9a-f]{40}/);
});

test('a lost create reply retries the same operation and DMX guest session', async () => {
  const f = fixture();
  f.state.checkoutFailure = true;
  await assert.rejects(f.runner.create(), /Lost checkout reply/);
  const prior = structuredClone(f.stored());
  await f.runner.create();
  assert.equal(f.stored().operationId, prior.operationId);
  assert.equal(f.stored().subject, prior.subject);
  assert.equal(f.stored().cookie, prior.cookie);
  const creates = f.calls.filter(call => call.path === '/api/checkout/session');
  assert.equal(creates[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), creates[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
});

test('an existing checkout upgrades its original ordinary cookie before reading its order', async () => {
  const f = fixture();
  await f.runner.create();
  f.stored().cookie = 'mons_anon=ORIGINAL-ORDINARY-COOKIE';
  const subject = f.stored().subject;
  f.calls.length = 0;
  await f.runner.status();
  const authentication = f.calls.find(call => call.path === '/api/auth/dmx/session');
  const order = f.calls.find(call => call.path === '/api/checkout/dmx/orders');
  assert.equal(authentication.headers.get('cookie'), 'mons_anon=ORIGINAL-ORDINARY-COOKIE');
  assert.equal(order.headers.get('cookie'), 'mons_anon=ORIGINAL-ORDINARY-COOKIE; mons_dmx=PRIVATE-COOKIE');
  assert.ok(f.calls.indexOf(authentication) < f.calls.indexOf(order));
  assert.equal(f.stored().subject, subject);
  assert.equal(f.stored().cookie, order.headers.get('cookie'));
  assert.equal(f.calls.some(call => call.path === '/api/checkout/session'), false);
});

test('guest refresh cannot replace the journal owner or persist another owner cookie', async () => {
  const f = fixture();
  await f.runner.create();
  const before = structuredClone(f.stored());
  f.state.guestSubject = 'anon:22222222-2222-4222-8222-222222222222';
  f.state.guestCookie = 'ANOTHER-OWNER-COOKIE';
  f.calls.length = 0;
  await assert.rejects(f.runner.status(), /original DMX guest checkout session is unavailable/);
  await assert.rejects(f.runner.create(), /original DMX guest checkout session is unavailable/);
  assert.deepEqual(f.stored(), before);
  assert.equal(f.calls.some(call => call.path === '/api/checkout/dmx/orders' || call.path === '/api/checkout/session'), false);
});

test('acceptance claims only the allocated original link, resumes one request, and waits for finality', async () => {
  const f = fixture();
  await f.runner.create();
  await assert.rejects(f.runner.claim(), /not ready/);
  f.state.ready = true;
  f.state.remaining = 99;
  const ready = await f.runner.status();
  assert.equal(ready.assignedCount, 1);
  assert.equal(ready.originalLinkEnabled, true);
  await f.runner.claim();
  const requestId = f.stored().claim.requestId;
  await f.runner.claim();
  assert.equal(f.stored().claim.requestId, requestId);
  await assert.rejects(f.runner.verify(), /not finalized/);
  f.state.claimed = true;
  f.state.finalized = true;
  const verified = await f.runner.verify();
  assert.equal(verified.complete, true);
  assert.equal(verified.finalizedClaim, true);
  assert.equal(verified.unaffectedLinkUsable, true);
  assert.equal(verified.unallocatedSaleLinkDenied, true);
  assert.doesNotMatch(JSON.stringify(f.stored()), /ORIGINAL-CARD-SECRET/);
  assert.doesNotMatch(JSON.stringify(verified), /PRIVATE-COOKIE|ORIGINAL-CARD-SECRET|0x[0-9a-f]{40}/);
  assert.ok(f.calls.filter(call => call.path === '/api/ethereum/tarot/claim').every(call => call.body.requestId === requestId));
});

test('acceptance refuses another active controller before starting checkout', async () => {
  const f = fixture();
  f.state.wrongController = true;
  await assert.rejects(f.runner.create(), /does not match/);
  assert.equal(f.calls.some(call => call.path === '/api/checkout/session' || call.path === '/api/auth/dmx/session'), false);
});

test('acceptance journal uses private directories and atomic mode-0600 records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dmx-acceptance-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, '.operations', 'acceptance');
  const journal = acceptanceJournal(directory, root);
  assert.equal(await journal.read(), null);
  await journal.save({version: 1, cookie: 'PRIVATE-COOKIE'});
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, 'state.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await journal.read(), {version: 1, cookie: 'PRIVATE-COOKIE'});
  await journal.save({version: 1, cookie: 'REPLACED-COOKIE'});
  assert.doesNotMatch(await readFile(join(directory, 'state.json'), 'utf8'), /PRIVATE-COOKIE/);
});
