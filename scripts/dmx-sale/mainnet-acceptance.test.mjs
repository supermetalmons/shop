import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {getContractAddress} from 'viem';
import {STRIPE_CHECKOUT_OPERATION_HEADER} from '../../shared/contracts.ts';
import {mainnetSaleRevokedAtMs} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import binding from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type: 'json'};
import {closedAcceptanceJournal, closedMainnetIdentity, closedMainnetSamples, MainnetClosedAcceptance, validateMainnetApiDeployment} from './mainnet-acceptance.mjs';
import {acceptedV2SourceSha256, mainnetReleaseSteps} from './mainnet-release.mjs';
import {admin, collection, digest, reservedIds, unitPriceWei} from './mainnet-state.mjs';

const code = id => `ORIGINAL-PRIVATE-NFC-CODE-${id}`;
const manifest = {links: Array.from({length: 777}, (_, index) => ({tokenId: index + 1, code: code(index + 1),
  url: `https://mons.shop/nfc?tokenId=${index + 1}&code=${code(index + 1)}`}))};
const samples = closedMainnetSamples(manifest);
const identity = {chainId: 1, collection, controller: `0x${'22'.repeat(20)}`, sourceSha256: '3'.repeat(64),
  closedProofSha256: '4'.repeat(64), originalCredentialSetSha256: binding.credentialSetSha256};
const apiDeployment = {apiVersionId: 'api-version-fixture', stripePriceVerifiedFrom: 'deployed-api-binding', stripeUnitAmountCents: 20000};
const subject = 'anon:11111111-1111-4111-8111-111111111111';
const operationId = '22222222-2222-4222-8222-222222222222';

function fixture() {
  let saved = null;
  let evidence = null;
  const calls = [];
  const state = {config: {chainId: 1, collectionAddress: collection, controllerAddress: identity.controller,
    priceWei: unitPriceWei, maxQuantity: 15, remaining: 499, saleOpen: false},
  subject, cookie: 'PRIVATE-GUEST-COOKIE', afterGuest: null, lostProbe: false, checkoutResponse: null, nfcOverride: null};
  const runner = new MainnetClosedAcceptance({identity, apiDeployment, samples, loadLinks: async () => manifest,
    now: () => 1000, createId: () => operationId,
    journal: {read: async () => structuredClone(saved), save: async value => {saved = structuredClone(value);},
      evidence: async value => {evidence = structuredClone(value);}},
    fetch: async (url, options) => {
      assert.equal(new URL(url).origin, 'https://mons.shop');
      assert.equal(options.redirect, 'error');
      const path = new URL(url).pathname;
      const body = options.body ? JSON.parse(options.body) : undefined;
      const headers = new Headers(options.headers);
      calls.push({path, body, headers});
      if (path === '/api/ethereum/dmx-sale/mainnet/config') return Response.json(state.config);
      if (path === '/api/auth/dmx/session') {
        state.afterGuest?.();
        return Response.json({subject: state.subject}, {status: 201,
          headers: {'Set-Cookie': `__Host-mons_dmx_v1=${state.cookie}; Secure; HttpOnly; Path=/`}});
      }
      if (path === '/api/checkout/session') {
        if (state.lostProbe) {state.lostProbe = false; throw new Error('PRIVATE-GUEST-COOKIE provider detail');}
        if (state.checkoutResponse) return state.checkoutResponse();
        return Response.json({error: {code: 'failed-precondition', message: 'DMX Stripe checkout is unavailable.'}}, {status: 409});
      }
      if (path === '/api/ethereum/tarot/status') {
        assert.equal(body.testnet, false);
        assert.equal(body.code, code(body.tokenId));
        assert.equal(body.includeFinalized, true);
        if (state.nfcOverride) return state.nfcOverride(body);
        if (samples.reserved.includes(body.tokenId)) return Response.json({error: {code: 'unauthenticated'}}, {status: 401});
        return Response.json({config: {chainId: 1, contractAddress: collection, enabled: true, testnet: false},
          tokenId: body.tokenId, receiptTokenId: body.tokenId + 999_999, claimed: false});
      }
      assert.fail(`Unexpected acceptance request: ${path}`);
    }});
  return {runner, state, calls, saved: () => saved, evidence: () => evidence};
}

test('closed acceptance probes once and verifies current state without another checkout request', async () => {
  const f = fixture();
  const first = await f.runner.run();
  assert.equal(first.complete, true);
  assert.equal(first.saleOpen, false);
  assert.equal(first.remaining, 499);
  assert.equal(first.unitPriceWei, '120000000000000000');
  assert.equal(first.stripeUnitAmountCents, 20000);
  assert.equal(first.apiVersionId, apiDeployment.apiVersionId);
  assert.equal(first.stripePriceVerifiedFrom, 'deployed-api-binding');
  assert.equal(first.checkoutRejected, true);
  assert.equal(first.checkoutCreated, false);
  assert.equal(first.reservedSamplesDenied, samples.reserved.length);
  assert.equal(first.existingSamplesAvailable, samples.eligible.length);
  const checkout = f.calls.find(call => call.path === '/api/checkout/session');
  assert.deepEqual(checkout.body, {dropId: 'divination_machina_x', quantity: 1, returnUrl: 'https://mons.shop/divination_machina_x'});
  assert.equal(checkout.headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), operationId);
  assert.equal(checkout.headers.get('cookie'), '__Host-mons_dmx_v1=PRIVATE-GUEST-COOKIE');
  assert.equal(f.calls[f.calls.indexOf(checkout) - 1].path, '/api/ethereum/dmx-sale/mainnet/config');
  await f.runner.run();
  const verified = await f.runner.verify();
  assert.equal(verified.mode, 'verify');
  assert.equal(f.calls.filter(call => call.path === '/api/checkout/session').length, 1);
  assert.equal(f.saved().operationId, operationId);
  assert.equal(f.saved().subject, subject);
  assert.doesNotMatch(JSON.stringify(verified), /PRIVATE-GUEST|ORIGINAL-PRIVATE|nfc\?|session_id|tokenId/);
  assert.doesNotMatch(JSON.stringify(f.saved()), /ORIGINAL-PRIVATE|nfc\?/);
  assert.deepEqual(f.evidence(), verified);
  assert.equal(f.calls.some(call => /prepare|claim$|confirm|sign|broadcast/.test(call.path)), false);
});

test('a lost rejection reply retries the same private guest and operation without exposing provider details', async () => {
  const f = fixture();
  f.state.lostProbe = true;
  await assert.rejects(f.runner.run(), error => !error.message.includes('PRIVATE') && /retry the same journal/.test(error.message));
  const prior = structuredClone(f.saved());
  await f.runner.run();
  assert.equal(f.saved().operationId, prior.operationId);
  assert.equal(f.saved().subject, prior.subject);
  assert.equal(f.saved().cookie, prior.cookie);
  const probes = f.calls.filter(call => call.path === '/api/checkout/session');
  assert.equal(probes.length, 2);
  assert.equal(probes[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), probes[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
});

for (const patch of [{saleOpen: true}, {remaining: 498}, {hasPurchases: true}, {chainId: 11155111},
  {controllerAddress: admin}, {priceWei: '1000000000000000'}, {stripeCheckout: {enabled: true, unitAmountCents: 20000}},
  {stripeCheckout: {enabled: false, unitAmountCents: 100}}]) {
  test(`closed acceptance refuses an unsafe configuration before any admission request: ${Object.keys(patch)[0]} ${JSON.stringify(patch)}`, async () => {
    const f = fixture();
    Object.assign(f.state.config, patch);
    await assert.rejects(f.runner.run(), /expected closed, untouched V2 sale/);
    assert.deepEqual(f.calls.map(call => call.path), ['/api/ethereum/dmx-sale/mainnet/config']);
    assert.equal(f.saved(), null);
  });
}

test('closed acceptance rechecks the gate after guest bootstrap before probing admission', async () => {
  const f = fixture();
  f.state.afterGuest = () => {f.state.config.saleOpen = true;};
  await assert.rejects(f.runner.run(), /expected closed, untouched V2 sale/);
  assert.equal(f.calls.some(call => call.path === '/api/checkout/session'), false);
});

test('guest refresh cannot replace the frozen identity or save another guest cookie', async () => {
  const f = fixture();
  await f.runner.run();
  const before = structuredClone(f.saved());
  f.calls.length = 0;
  f.state.subject = 'anon:33333333-3333-4333-8333-333333333333';
  f.state.cookie = 'DIFFERENT-PRIVATE-COOKIE';
  await assert.rejects(f.runner.verify(), /original DMX guest acceptance session/);
  assert.deepEqual(f.saved(), before);
  assert.equal(f.calls.some(call => call.path === '/api/checkout/session' || call.path === '/api/ethereum/tarot/status'), false);
});

test('unexpected provider sessions are retained privately and stop automatic retries', async () => {
  const f = fixture();
  f.state.checkoutResponse = () => Response.json({id: 'cs_live_UNEXPECTED', url: 'https://checkout.stripe.com/PRIVATE-PROVIDER-URL', livemode: true});
  await assert.rejects(f.runner.run(), error => /retained privately/.test(error.message) && !/cs_live|PRIVATE-PROVIDER/.test(error.message));
  assert.equal(f.saved().unexpectedCheckout.value.id, 'cs_live_UNEXPECTED');
  const calls = f.calls.length;
  await assert.rejects(f.runner.run(), /private-journal reconciliation/);
  assert.equal(f.calls.length, calls);
  assert.equal(f.evidence(), null);
});

test('an unavailable provider response is not accepted as proof of closed admission', async () => {
  const f = fixture();
  f.state.checkoutResponse = () => Response.json({error: {code: 'unavailable', message: 'Provider unavailable'}}, {status: 503});
  await assert.rejects(f.runner.run(), /expected rejection/);
  assert.equal(f.saved().checkoutRejection, undefined);
  assert.equal(f.evidence(), null);
});

test('reserved and existing NFC controls fail closed without issuing claims', async () => {
  const f = fixture();
  f.state.nfcOverride = body => Response.json({config: {chainId: 1, contractAddress: collection, enabled: true, testnet: false},
    tokenId: body.tokenId, receiptTokenId: body.tokenId + 999_999, claimed: false});
  await assert.rejects(f.runner.run(), /reserved original mainnet NFC/);
  assert.equal(f.calls.some(call => /claim$|prepare|sign|confirm/.test(call.path)), false);
  const g = fixture();
  g.state.nfcOverride = () => Response.json({error: {code: 'unauthenticated'}}, {status: 401});
  await assert.rejects(g.runner.run(), /existing non-sale mainnet NFC status/);
  assert.equal(g.evidence(), null);
});

test('verify requires an existing successful probe and only permitted endpoints are callable', async () => {
  const f = fixture();
  await assert.rejects(f.runner.verify(), /Run closed acceptance/);
  await assert.rejects(f.runner.check('open'), /Use run or verify/);
  for (const path of ['/api/ethereum/tarot/claim', '/api/ethereum/tarot/prepare', '/api/ethereum/tarot/confirm', '/api/ethereum/send']) {
    await assert.rejects(f.runner.call({}, path, {}), /only permits/);
  }
  assert.equal(f.calls.length, 0);
});

test('NFC sampling covers both original revocation batches and only non-sale existing controls', () => {
  assert.equal(new Set(samples.reserved.map(mainnetSaleRevokedAtMs)).size, 2);
  assert.ok(samples.reserved.every(id => reservedIds.includes(id)));
  assert.ok(samples.eligible.every(id => !reservedIds.includes(id)));
});

test('acceptance binds the frozen mainnet source to every finalized closed release proof', () => {
  const startNonce = 100;
  const source = {version: 1, chainId: 1, admin, collection, unitPriceWei, reserveHash: digest(reservedIds),
    acceptedSourceSha256: acceptedV2SourceSha256, startNonce, address: getContractAddress({from: admin, nonce: BigInt(startNonce)}).toLowerCase(),
    allocator: `0x${'66'.repeat(20)}`, baseline: {credentials: {originalCredentialSetSha256: binding.credentialSetSha256}},
    steps: Object.fromEntries(mainnetReleaseSteps.map((name, index) => [name, {nonce: startNonce + index}]))};
  const proof = {complete: true, allFinalized: true, chainId: 1, collection, admin, controller: source.address,
    allocator: source.allocator, unitPriceWei, remaining: 499, saleOpen: false, allocatedCount: 0, startNonce,
    runtimeHash: `0x${'77'.repeat(32)}`, block: 500,
    transactions: Object.fromEntries(mainnetReleaseSteps.map((name, index) => [name, {finalized: true,
      hash: `0x${String(index + 1).repeat(64)}`, blockHash: `0x${'88'.repeat(32)}`, nonce: startNonce + index, block: 400 + index}]))};
  assert.equal(closedMainnetIdentity(source, proof).sourceSha256, digest(source));
  for (const patch of [{complete: false}, {allFinalized: false}, {saleOpen: true}, {allocatedCount: 1},
    {remaining: 498}, {controller: admin}, {transactions: {...proof.transactions, accept: {...proof.transactions.accept, finalized: false}}}]) {
    assert.throws(() => closedMainnetIdentity(source, {...proof, ...patch}));
  }
  assert.throws(() => closedMainnetIdentity({...source, unitPriceWei: '0'}, proof));
});

test('closed acceptance journals and aggregate evidence are private atomic files', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'dmx-mainnet-acceptance-'));
  t.after(() => rm(projectRoot, {recursive: true, force: true}));
  const directory = join(projectRoot, '.operations', 'closed-acceptance');
  const journal = closedAcceptanceJournal(directory, projectRoot);
  assert.equal(await journal.read(), null);
  await journal.save({cookie: 'PRIVATE-COOKIE'});
  await journal.evidence({complete: true, checkoutCreated: false});
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const filename of ['state.json', 'verification.json']) assert.equal((await stat(join(directory, filename))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(directory, 'verification.json'), 'utf8'), /PRIVATE/);
});


test('deployed API binding proof verifies the disabled flag and USD 200 against the sole active version', () => {
  const f = fixture();
  const proof = {checkedAt: '2026-12-02T20:00:00Z', unrelatedBindingsUnchanged: true, config: f.state.config,
    current: {versions: [{version_id: 'version-current', percentage: 100}]},
    version: {id: 'version-current', resources: {bindings: [
      {name: 'ETHEREUM_DMX_MAINNET_STRIPE_ENABLED', type: 'plain_text', text: 'false'},
      {name: 'ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS', type: 'plain_text', text: '20000'},
      {name: 'ETHEREUM_DMX_MAINNET_SALE_ADDRESS', type: 'plain_text', text: identity.controller},
    ]}}};
  assert.deepEqual(validateMainnetApiDeployment(proof, identity), {apiVersionId: 'version-current',
    stripePriceVerifiedFrom: 'deployed-api-binding', stripeUnitAmountCents: 20000});
  for (const patch of [{current: {versions: [{version_id: 'another-version', percentage: 100}]}},
    {current: {versions: [{version_id: 'version-current', percentage: 50}]}},
    {current: {versions: [{version_id: 'version-current', percentage: 100}, {version_id: 'other', percentage: 0}]}},
    {unrelatedBindingsUnchanged: false}]) assert.throws(() => validateMainnetApiDeployment({...proof, ...patch}, identity));
  for (const [index, text] of [[0, 'true'], [1, '100'], [2, admin]]) {
    const modified = structuredClone(proof);
    modified.version.resources.bindings[index].text = text;
    assert.throws(() => validateMainnetApiDeployment(modified, identity), /binding proof/);
  }
  const missing = structuredClone(proof);
  missing.version.resources.bindings.pop();
  assert.throws(() => validateMainnetApiDeployment(missing, identity), /binding proof/);
});

test('an explicit disabled Stripe public field remains compatible with deployed binding verification', async () => {
  const f = fixture();
  f.state.config.stripeCheckout = {enabled: false, unitAmountCents: 20000};
  assert.equal((await f.runner.run()).complete, true);
});
