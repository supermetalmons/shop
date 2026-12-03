import assert from 'node:assert/strict';
import test from 'node:test';
import {stagedCheckoutAcceptance} from './mainnet-staged-acceptance.mjs';
import {readStagedMainnetState, validateMainnetBrowserConfig} from './mainnet-browser-smoke.mjs';
import {collection} from './mainnet-state.mjs';

const controller = '0x' + '2'.repeat(40);
const operationId = '21de518d-04ea-496c-bc31-ddc5c63c7c1b';
const subject = 'anon:291b7b05-f50f-4e4d-9f49-897756a7467f';
const cookie = '__Host-mons_dmx_v1=private';
const sessionId = 'cs_live_private';
const priceWei = '130000000000000000';
const state = {chainId: 1, collectionAddress: collection, controllerAddress: controller, saleOpen: true, priceWei,
  remaining: 498, maxQuantity: 15, stripeCheckout: {enabled: true, unitAmountCents: 19900}};
const hidden = {chainId: 1, collectionAddress: collection, controllerAddress: null, saleOpen: false, priceWei: '0',
  remaining: 0, maxQuantity: 15, storefrontVisible: false};
const proof = {ok: true, status: 'expired', paymentStatus: 'unpaid', unitAmountCents: 19900,
  automaticTax: true, returnVerified: true, shippingVerified: true};

function fixture(stage = 'open') {
  const f = {saved: null, summary: null, attempts: [], provider: [], recover: null, lostCreation: false, lostExpiration: false,
    now: Date.now(), hidden: structuredClone(hidden), state: structuredClone(state), rejection: null, apiVersionId: 'current',
    readiness: {ready: false, reason: 'funding'},
    chain: {block: 1000, blockHash: '0x' + '1'.repeat(64), redemptionsPaused: false,
      controls: {saleOpen: true, mintingPaused: false, priceWei}}};
  const run = command => stagedCheckoutAcceptance({command, identity: {collection, controller, stage}, now: () => f.now, createId: () => operationId,
    journal: {read: async () => structuredClone(f.saved), save: async value => {f.saved = structuredClone(value);},
      evidence: async value => {f.summary = structuredClone(value);}},
    deployment: async () => ({apiVersionId: f.apiVersionId, apiDeploymentId: 'deploy', apiBindingsSha256: 'hash'}),
    readControls: async () => f.chain, readReadiness: async () => f.readiness,
    request: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/mainnet/state')) return Response.json(f.state);
      if (path.endsWith('/mainnet/config')) return Response.json(f.hidden);
      if (path === '/api/auth/dmx/session') return Response.json({subject}, {headers: {'Set-Cookie': cookie + '; Secure'}});
      assert.equal(path, '/api/checkout/session');
      const body = JSON.parse(init.body);
      assert.equal(body.quantity, 1);
      assert.equal(body.returnUrl, `https://mons.shop/divination_machina_x?dmx_checkout=${operationId}&dmx_smoke=1`);
      assert.equal(init.headers.Cookie, cookie);
      assert.equal(init.headers['X-Mons-DMX-Guest-Subject'], subject);
      assert.equal(init.headers['X-Mons-DMX-Unit-Amount-Cents'], '19900');
      assert.equal(f.saved.subject, subject);
      assert.equal(f.saved.operationId, init.headers['X-Mons-Checkout-Operation-Id']);
      assert.ok(f.saved.attemptedAtMs);
      f.attempts.push(init.headers['X-Mons-Checkout-Operation-Id']);
      if (f.lostCreation) throw new Error('Lost creation');
      if (f.rejection) return Response.json({error: {code: 'unavailable', message: f.rejection}}, {status: 503});
      return Response.json({id: sessionId, livemode: true, url: 'https://checkout.stripe.com/private'});
    },
    checkProvider: async input => {
      assert.equal(f.saved.sessionId, sessionId);
      assert.deepEqual(input, {subject, operationId, sessionId, action: input.action});
      f.provider.push(input.action);
      if (f.lostExpiration && input.action === 'expire') throw new Error('Lost expiry');
      return proof;
    }, recoverSession: async () => f.recover});
  return {f, run};
}

test('one live session is frozen, expired and read back before aggregate evidence is saved', async () => {
  const {f, run} = fixture();
  const completed = await run('run');
  assert.equal(completed.paymentStatus, 'unpaid');
  assert.equal(completed.unitAmountCents, 19900);
  assert.equal(completed.mintPriceWei, priceWei);
  assert.equal(completed.storefrontVisible, false);
  assert.doesNotMatch(JSON.stringify(f.summary), /cs_live_|__Host|https:\/\/checkout\.stripe\.com|anon:/);
  await run('verify');
  await run('run');
  assert.deepEqual(f.attempts, [operationId]);
  assert.deepEqual(f.provider, ['expire', 'inspect', 'inspect', 'inspect']);
});

test('historical checkout journals cannot resume or publish proof under the new prices', async () => {
  for (const stale of [{version: 1}, {mintPriceWei: '120000000000000000'}, {stripeUnitAmountCents: 20000}]) {
    const {f, run} = fixture();
    await run('run');
    Object.assign(f.saved, stale);
    const originalState = structuredClone(f.saved);
    for (const command of ['run', 'verify']) await assert.rejects(run(command), /different price release/);
    assert.deepEqual(f.saved, originalState);
    assert.deepEqual(f.attempts, [operationId]);
    assert.deepEqual(f.provider, ['expire', 'inspect']);
  }
});

test('deferred funding verifies the exact pre-payment rejection and current readiness without a provider session', async () => {
  for (const [message, reason, currentReason] of [
    ['Card checkout is waiting for Ethereum gas funding.', 'insufficient-allocator-balance', 'insufficient-allocator-balance'],
    ['DMX allocation fees are temporarily too high.', 'allocation-fee-ceiling', 'allocation-fee-ceiling'],
  ]) {
    const {f, run} = fixture('unfunded');
    f.rejection = message;
    f.readiness.reason = reason === 'allocation-fee-ceiling' ? 'fees' : 'funding';
    const result = await run('run');
    assert.equal(result.admissionReason, reason);
    assert.equal(result.currentAdmissionReason, currentReason);
    assert.equal(result.liveCheckoutSessions, 0);
    assert.equal(result.redemptionsOpen, true);
    assert.equal(result.finalizedBlockHash, f.chain.blockHash);
    f.readiness.reason = 'fees';
    assert.equal((await run('verify')).currentAdmissionReason, 'allocation-fee-ceiling');
    assert.deepEqual(f.attempts, [operationId]);
    assert.deepEqual(f.provider, []);
    assert.doesNotMatch(JSON.stringify(f.summary), /cs_live_|anon:|__Host/);
    f.recover = sessionId;
    await assert.rejects(run('verify'), /has a Commerce session/);
    f.recover = null;
    f.apiVersionId = 'other';
    await assert.rejects(run('verify'), /different API release/);
  }
});

test('deferred acceptance rejects ordinary outages and prevents opening a session after a top-up', async () => {
  const {f, run} = fixture('unfunded');
  f.rejection = 'Stripe checkout is temporarily unavailable.';
  await assert.rejects(run('run'), /Unexpected checkout admission/);
  assert.equal(f.saved.rejection, undefined);
  f.readiness = {ready: true};
  await assert.rejects(run('run'), /now has gas coverage/);
  assert.deepEqual(f.attempts, [operationId]);
  f.readiness = {ready: false, reason: 'unavailable'};
  await assert.rejects(run('run'), /Could not verify one-card/);
  assert.deepEqual(f.attempts, [operationId]);
  const crossed = fixture('unfunded');
  await assert.rejects(crossed.run('run'), /unexpectedly admitted/);
  assert.deepEqual(crossed.f.provider, ['expire', 'inspect']);
  assert.equal(crossed.f.saved.expired, true);
  assert.equal(crossed.f.summary, null);
});

test('both open modes require finalized redemption and native mint capability before probing checkout', async () => {
  for (const stage of ['open', 'unfunded']) for (const control of ['mintingPaused', 'redemptionsPaused', 'saleOpen']) {
    const {f, run} = fixture(stage);
    if (control === 'redemptionsPaused') f.chain.redemptionsPaused = true;
    else f.chain.controls[control] = control === 'mintingPaused';
    await assert.rejects(run('run'), /finalized and open/);
    assert.deepEqual(f.attempts, []);
  }
});

test('lost creation reuses its idempotency key and guest, or recovers the existing Commerce row', async () => {
  for (const recover of [null, sessionId]) {
    const {f, run} = fixture();
    f.lostCreation = true;
    await assert.rejects(run('run'), /Lost creation/);
    f.lostCreation = false;
    f.recover = recover;
    if (recover) f.now += 48 * 3600000;
    await run('run');
    assert.deepEqual(f.attempts, recover ? [operationId] : [operationId, operationId]);
  }
});

test('a lost expiry resumes the frozen session while a stale unresolved creation cannot spend a new idempotency key', async () => {
  const {f, run} = fixture();
  f.lostExpiration = true;
  await assert.rejects(run('run'), /Lost expiry/);
  f.lostExpiration = false;
  await run('run');
  assert.deepEqual(f.attempts, [operationId]);
  const stale = fixture();
  stale.f.lostCreation = true;
  await assert.rejects(stale.run('run'));
  stale.f.now += 24 * 3600000;
  await assert.rejects(stale.run('run'), /idempotency window elapsed/);
  assert.deepEqual(stale.f.attempts, [operationId]);
});

test('the legacy projection remains hidden while operating state independently reports current public supply', async () => {
  const expected = {collection, controller, stage: 'open'};
  validateMainnetBrowserConfig(hidden, expected);
  for (const patch of [{storefrontVisible: true}, {saleOpen: true}, {controllerAddress: controller}, {hasPurchases: true},
    {stripeCheckout: state.stripeCheckout}]) assert.throws(() => validateMainnetBrowserConfig({...hidden, ...patch}, expected));
  for (const remaining of [499, 487, 0]) {
    assert.equal((await readStagedMainnetState(expected, async () => Response.json({...state, remaining}))).remaining, remaining);
  }
  await readStagedMainnetState({...expected, stage: 'prepared'}, async () => Response.json({...state, saleOpen: false, stripeCheckout: undefined}));
  await readStagedMainnetState({...expected, stage: 'prepared-enabled'}, async () => Response.json({...state, saleOpen: false, stripeCheckout: undefined}));
  await readStagedMainnetState({...expected, stage: 'unfunded'}, async () => Response.json(state));
  await assert.rejects(readStagedMainnetState(expected, async () => Response.json({...state, saleOpen: false})));
  for (const oldPrice of [{priceWei: '120000000000000000'}, {stripeCheckout: {enabled: true, unitAmountCents: 20000}}]) {
    await assert.rejects(readStagedMainnetState(expected, async () => Response.json({...state, ...oldPrice})));
  }
  for (const [field, value] of [['hidden', {...hidden, storefrontVisible: true}], ['state', {...state, stripeCheckout: undefined}]]) {
    const {f, run} = fixture();
    f[field] = value;
    await assert.rejects(run('run'));
    assert.deepEqual(f.attempts, []);
  }
});
