import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {STRIPE_CHECKOUT_OPERATION_HEADER} from '../../shared/contracts.ts';
import {DMX_MAINNET_MINT_PRICE_WEI} from '../../shared/ethereum/dmxSale.ts';
import {DMX_CHECKOUT_GUEST_HEADER, DMX_MAINNET_STRIPE_DROP_ID, DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS, DMX_STRIPE_QUOTE_HEADER,
  isDmxStripeSessionId} from '../../shared/ethereum/dmxStripe.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {activationPin, readActivationState} from '../dmx-redemption/activation.mjs';
import {withDmxMainnetMaintenance} from '../shared/dmxMainnetFeeCommitments.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {closedAcceptanceJournal, cookiesAfter} from './mainnet-acceptance.mjs';
import {mainnetApiDeploymentReader, sameMainnetApiDeployment} from './mainnet-api-deployment.mjs';
import {frozenIdentity, readStagedMainnetState, validateMainnetBrowserConfig} from './mainnet-browser-smoke.mjs';
import {mainnetDirectory, mainnetProvider, root} from './mainnet-state.mjs';

const origin = 'https://mons.shop';
const dropId = DMX_MAINNET_STRIPE_DROP_ID;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const guest = value => typeof value === 'string' && value.startsWith('anon:') && uuid.test(value.slice(5));
const admissionReasons = new Map([
  ['Card checkout is waiting for Ethereum gas funding.', 'insufficient-allocator-balance'],
  ['DMX allocation fees are temporarily too high.', 'allocation-fee-ceiling'],
]);

async function readFinalizedControls(identity) {
  const pin = activationPin('mainnet');
  assert.equal(pin.controller, identity.controller);
  assert.equal(pin.collection, identity.collection);
  return readActivationState(mainnetProvider(), pin, 'finalized');
}

export async function stagedCheckoutAcceptance({command, journal, identity, deployment, checkProvider, request = fetch,
  now = Date.now, createId = randomUUID, recoverSession, readReadiness, readControls = readFinalizedControls}) {
  assert.ok(command === 'run' || command === 'verify', 'Use run or verify');
  const deferredFunding = identity.stage === 'unfunded';
  const stage = deferredFunding ? 'unfunded' : 'open';
  let state = await journal.read();
  if (!state) {
    assert.equal(command, 'run', 'Run the staged checkout before verification');
    state = {version: 2, controller: identity.controller, operationId: createId(), createdAtMs: now(), deferredFunding,
      mintPriceWei: DMX_MAINNET_MINT_PRICE_WEI, stripeUnitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS};
    await journal.save(state);
  }
  assert.ok(state.version === 2 && state.mintPriceWei === DMX_MAINNET_MINT_PRICE_WEI &&
    state.stripeUnitAmountCents === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS, 'The staged acceptance journal belongs to a different price release');
  assert.ok(state.deferredFunding === deferredFunding &&
    state.controller === identity.controller && uuid.test(state.operationId) &&
    Number.isSafeInteger(state.createdAtMs) && state.createdAtMs > 0, 'Invalid staged acceptance journal');
  const call = async (path, body, headers) => {
    const result = await request(origin + '/api' + path, {method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
      headers: {Accept: 'application/json', Origin: origin, ...(body && {'Content-Type': 'application/json', 'X-Mons-CSRF': '1'}),
        ...(state.cookie && {Cookie: state.cookie}), ...headers}, ...(body && {body: JSON.stringify(body)}), signal: AbortSignal.timeout(30_000)});
    assert.ok(result.ok || deferredFunding && path === '/checkout/session' && result.status === 503,
      `Staged shop verification returned HTTP ${result.status}`);
    return {status: result.status, value: await result.json(), cookie: cookiesAfter(state.cookie, result)};
  };
  const checks = async () => {
    const before = await deployment();
    const config = await readStagedMainnetState({...identity, stage}, request);
    validateMainnetBrowserConfig((await call('/ethereum/dmx-sale/mainnet/config')).value, {...identity, ...before, stage});
    const chain = await readControls(identity);
    assert.ok(chain?.redemptionsPaused === false && chain.controls?.mintingPaused === false &&
      chain.controls.saleOpen === true && chain.controls.priceWei === DMX_MAINNET_MINT_PRICE_WEI && Number.isSafeInteger(chain.block) &&
      chain.block > 0 && /^0x[0-9a-f]{64}$/i.test(chain.blockHash), 'Mainnet mint and inventory redemption must both be finalized and open');
    return {before, remaining: config.remaining, finalizedBlock: chain.block, finalizedBlockHash: chain.blockHash};
  };
  const currentAdmissionReason = async () => {
    const readiness = await readReadiness();
    assert.ok(readiness?.ready === false, 'The one-card checkout now has gas coverage. Use funded acceptance to verify the live session.');
    assert.ok(['fees', 'funding'].includes(readiness.reason), 'Could not verify one-card Ethereum gas readiness');
    return readiness.reason === 'funding' ? 'insufficient-allocator-balance' : 'allocation-fee-ceiling';
  };
  let release;
  if (!state.sessionId && !state.rejection) {
    assert.equal(command, 'run', 'The original session must be recovered before verification');
    if (state.attemptedAtMs !== undefined) {
      assert.ok(Number.isSafeInteger(state.attemptedAtMs) && state.attemptedAtMs > 0 && guest(state.subject), 'Invalid pending checkout attempt');
      const recovered = await recoverSession?.(state);
      if (recovered) {
        assert.ok(isDmxStripeSessionId(recovered, 1), 'Invalid recovered mainnet checkout');
        state.sessionId = recovered;
        await journal.save(state);
      } else assert.ok(now() - state.attemptedAtMs < 23 * 3600000,
        'The original Stripe idempotency window elapsed. Reconcile this private journal without creating a replacement.');
    }
    if (!state.sessionId) {
      release = await checks();
      assert.ok(release.remaining > 0, 'Mainnet sale inventory is exhausted');
      if (deferredFunding) await currentAdmissionReason();
      const session = await call('/auth/dmx/session', {});
      assert.ok(guest(session.value?.subject) && (!state.subject || state.subject === session.value.subject) &&
        /(?:^|; )__Host-mons_dmx_v1=[^;\s]+/.test(session.cookie), 'The original smoke guest session is unavailable');
      state.subject = session.value.subject;
      state.cookie = session.cookie;
      state.attemptedAtMs ??= now();
      await journal.save(state);
      const response = await call('/checkout/session', {dropId, quantity: 1,
        returnUrl: `${origin}/${dropId}?dmx_checkout=${state.operationId}&dmx_smoke=1`},
      {[STRIPE_CHECKOUT_OPERATION_HEADER]: state.operationId, [DMX_CHECKOUT_GUEST_HEADER]: state.subject,
        [DMX_STRIPE_QUOTE_HEADER]: String(DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS)});
      if (response.status === 503) {
        const reason = admissionReasons.get(response.value?.error?.message);
        assert.ok(deferredFunding && response.value?.error?.code === 'unavailable' && reason &&
          !/cs_(?:live|test)_|checkout\.stripe\.com/.test(JSON.stringify(response.value)), 'Unexpected checkout admission response');
        state.rejection = {reason, apiVersionId: release.before.apiVersionId};
      } else {
        assert.ok(response.value?.livemode === true && isDmxStripeSessionId(response.value.id, 1), 'The shop did not return the expected live session');
        state.sessionId = response.value.id;
        let url;
        try { url = new URL(response.value.url); } catch {}
        if (url?.origin !== 'https://checkout.stripe.com' || url.username || url.password) state.invalidHostedUrl = true;
      }
      await journal.save(state);
    }
  }
  let payment;
  if (state.rejection) {
    assert.ok(deferredFunding && !state.sessionId && guest(state.subject) &&
      [...admissionReasons.values()].includes(state.rejection.reason), 'Invalid deferred-funding rejection evidence');
    assert.ok(typeof recoverSession === 'function' && !await recoverSession(state), 'The rejected checkout has a Commerce session');
    release ??= await checks();
    assert.equal(state.rejection.apiVersionId, release.before.apiVersionId, 'The admission rejection came from a different API release');
    payment = {allocatorFundingDeferred: true, stripeConfigured: true, stripeAdmission: 'rejected',
      admissionReason: state.rejection.reason, currentAdmissionReason: await currentAdmissionReason(),
      liveCheckoutSessions: 0, unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS};
  } else {
    assert.ok(isDmxStripeSessionId(state.sessionId, 1) && guest(state.subject), 'Invalid frozen acceptance session');
    const inspect = action => checkProvider({action, sessionId: state.sessionId, subject: state.subject, operationId: state.operationId});
    if (command === 'run' && !state.expired) {
      const closed = await inspect('expire');
      assert.ok(closed?.ok && closed.status === 'expired', `Could not expire the original unpaid smoke session (${closed?.reason ?? 'unconfirmed'})`);
      state.expired = true;
      await journal.save(state);
    }
    const proof = await inspect('inspect');
    assert.ok(proof?.ok && proof.status === 'expired' && proof.paymentStatus === 'unpaid' &&
      proof.unitAmountCents === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS &&
      proof.automaticTax === true && proof.returnVerified === true && proof.shippingVerified === true, 'The expired live checkout evidence is incomplete');
    assert.ok(!deferredFunding, 'Checkout unexpectedly admitted the deferred-funding probe. Its unpaid session is expired.');
    assert.ok(!state.invalidHostedUrl, 'The original shop response contained an invalid hosted checkout URL');
    payment = {liveCheckoutSessions: 1, sessionStatus: proof.status, paymentStatus: proof.paymentStatus,
      unitAmountCents: proof.unitAmountCents, automaticTax: true, shippingVerified: true, returnVerified: true};
  }
  release ??= await checks();
  const after = await deployment();
  sameMainnetApiDeployment(release.before, after);
  const summary = {complete: true, chainId: 1, checkedAt: new Date(now()).toISOString(), apiVersionId: after.apiVersionId,
    saleOpen: true, mintPriceWei: DMX_MAINNET_MINT_PRICE_WEI, redemptionsOpen: true, storefrontVisible: false, finalizedBlock: release.finalizedBlock,
    finalizedBlockHash: release.finalizedBlockHash, ...payment};
  await journal.evidence(summary);
  return summary;
}

if (import.meta.main) {
  try {
    const {positionals, values} = parseArgs({allowPositionals: true, options: {directory: {type: 'string'},
      'defer-allocator-funding': {type: 'boolean', default: false}}});
    assert.equal(positionals.length, 1, 'Use run or verify');
    const deferred = values['defer-allocator-funding'];
    const directory = resolve(values.directory ?? resolve(root, '.operations/dmx-sale-mainnet-opening-v1',
      `prices-${DMX_MAINNET_MINT_PRICE_WEI}-${DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS}`,
      deferred ? 'acceptance-unfunded' : 'acceptance'));
    privateDirectory(directory, root);
    const identity = {...frozenIdentity(mainnetDirectory), stage: deferred ? 'unfunded' : 'open'};
    const result = await withMetadataLock(resolve(directory, 'command.lock'), () =>
      stagedCheckoutAcceptance({command: positionals[0], journal: closedAcceptanceJournal(directory), identity,
        deployment: mainnetApiDeploymentReader(identity, directory), readReadiness: () =>
          withDmxMainnetMaintenance(binding => binding.stagedCheckoutReadiness()), checkProvider: input =>
          withDmxMainnetMaintenance(binding => binding.checkStagedCheckout(input)),
        recoverSession: async state => {
          const {createD1MaintenanceRunner, loadD1Credentials} = await import('../shared/d1MaintenanceRunner.ts');
          loadD1Credentials();
          const rows = createD1MaintenanceRunner('commerce').query(`SELECT document_id FROM commerce_documents
            WHERE document_kind='stripe_checkout' AND owner='anonymous:${state.subject}' AND drop_id='divination_machina_x'
            AND json_extract(document_json,'$.authSubject')='${state.subject}'
            AND json_extract(document_json,'$.operationId')='${state.operationId}' LIMIT 2`);
          assert.ok(rows.length <= 1, 'Ambiguous live checkout recovery');
          return rows[0]?.document_id;
        }}));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : 'Staged mainnet acceptance failed. Resume the existing private journal.');
    process.exitCode = 1;
  }
}
