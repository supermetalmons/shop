import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { FulfillmentManualReviewPage } from '../../../../shared/contracts.ts';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { commerceKeys } from '../src/commerceRepository.ts';
import { FULFILLMENT_MANUAL_REVIEW_PATH, handleStaffReadRequest } from '../src/staffReads.ts';
import type { ProfileProviderFetch } from '../src/boundedResponse.ts';
import type { StripeProviderEnv } from '../src/stripeProviderConfig.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import { ADMIN, OTHER, NOW_MS, d1StaffDependencies, tokenRequest } from './readTestFixtures.ts';

const keys = {
  STRIPE_SECRET_KEY: 'sk_test_primary', STRIPE_RESTRICTED_KEY: 'rk_test_fallback',
  STRIPE_SECRET_KEY_LIVE: 'sk_live_primary', STRIPE_RESTRICTED_KEY_LIVE: 'rk_live_fallback',
};
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const dmxCases = [
  {dropId: 'divination_machina_x', mode: 'live', chainId: 1},
  {dropId: 'divination_machina_x_testnet', mode: 'test', chainId: 11155111},
] as const;

function fixture(t: TestContext, scope: {dropId: string; mode: 'test' | 'live'; chainId?: 1 | 11155111}) {
  const harness = createCommerceD1Harness();
  t.after(() => harness.database.close());
  const sessionId = `cs_${scope.mode}_manual_review`;
  seedCommerceDocument(harness, {key: commerceKeys.stripeCheckout(scope.dropId, sessionId), data: {
    sessionId, status: 'fulfillment_failed', manualRefundReviewRequired: true, quantity: 1,
    owner: subject, ownerKind: 'anonymous', authSubject: subject, createdAt: NOW_MS, failedAt: NOW_MS,
    livemode: scope.mode === 'live', stripeSessionSummary: {amount_total: 20000, currency: 'usd'},
    ...(scope.chainId === undefined ? {} : {fulfillmentMode: 'dmx_physical', dmx: {
      chainId: scope.chainId, collectionAddress: dmxStripeNetwork(scope.chainId).collectionAddress,
      controllerAddress: `0x${'22'.repeat(20)}`,
    }}),
  }});
  const session = {id: sessionId, livemode: scope.mode === 'live', amount_total: 22600, currency: 'usd',
    customer_details: {email: 'private-customer@example.com'},
    collected_information: {shipping_details: {name: 'Private Customer',
      address: {line1: '100 Private Street', city: 'Toronto', postal_code: 'M5V1A1', country: 'CA'}}}};
  return {
    session,
    async read(providerFetch: ProfileProviderFetch, credentials: StripeProviderEnv = keys, wallet = ADMIN) {
      return handleStaffReadRequest(tokenRequest(FULFILLMENT_MANUAL_REVIEW_PATH, {dropId: scope.dropId}),
        {COMMERCE_DB: harness.db, ...credentials}, FULFILLMENT_MANUAL_REVIEW_PATH, {},
        d1StaffDependencies(providerFetch, {verifyIdentity: async () => ({kind: 'staff-wallet', wallet})}));
    },
    checkRequest(input: RequestInfo | URL, init?: RequestInit) {
      assert.equal(String(input), `https://api.stripe.com/v1/checkout/sessions/${sessionId}`);
      return new Headers(init?.headers).get('authorization');
    },
    async hydrated(response: Response) {
      assert.equal(response.status, 200);
      const page = await response.json() as FulfillmentManualReviewPage;
      assert.equal(page.checkouts.length, 1);
      assert.equal(page.checkouts[0].sessionId, sessionId);
      assert.equal(page.checkouts[0].dropId, scope.dropId);
      assert.equal(page.checkouts[0].amountTotal, 22600);
      assert.equal(page.checkouts[0].currency, 'usd');
      assert.deepEqual(page.checkouts[0].address, {full: '***', country: 'CA', countryCode: 'CA'});
      assert.doesNotMatch(JSON.stringify(page), /private-customer|Private Customer|100 Private Street|M5V1A1/);
    },
  };
}

for (const scope of [...dmxCases,
  {dropId: 'mi_note_cards', mode: 'live'}, {dropId: 'mi_note_cards_devnet', mode: 'test'},
] as const) {
  test(`${scope.dropId} manual review hydrates with its own Stripe mode while preserving admin masking`, async t => {
    const f = fixture(t, scope);
    const attempted: Array<string | null> = [];
    const result = await f.read(async (input, init) => {
      attempted.push(f.checkRequest(input, init));
      return Response.json(f.session);
    });
    assert.deepEqual(attempted, [`Bearer sk_${scope.mode}_primary`]);
    await f.hydrated(result.response);
  });
}

for (const scope of dmxCases) {
  for (const status of [401, 403]) {
    test(`${scope.dropId} manual review retries a ${status} only with its matching restricted key`, async t => {
      const f = fixture(t, scope);
      const attempted: Array<string | null> = [];
      const result = await f.read(async (input, init) => {
        const authorization = f.checkRequest(input, init);
        attempted.push(authorization);
        return authorization === `Bearer sk_${scope.mode}_primary`
          ? Response.json({error: 'credential denied'}, {status}) : Response.json(f.session);
      });
      assert.deepEqual(attempted, [`Bearer sk_${scope.mode}_primary`, `Bearer rk_${scope.mode}_fallback`]);
      await f.hydrated(result.response);
    });
  }

  test(`${scope.dropId} manual review never substitutes opposite-mode credentials when its keys are missing or misconfigured`, async t => {
    const f = fixture(t, scope);
    const opposite = scope.mode === 'live' ? 'test' : 'live';
    const fields = scope.mode === 'live'
      ? ['STRIPE_SECRET_KEY_LIVE', 'STRIPE_RESTRICTED_KEY_LIVE'] as const
      : ['STRIPE_SECRET_KEY', 'STRIPE_RESTRICTED_KEY'] as const;
    for (const replacements of [[undefined, undefined], [`sk_${opposite}_misconfigured`, `rk_${opposite}_misconfigured`]]) {
      let providerCalls = 0;
      const credentials = {...keys, [fields[0]]: replacements[0], [fields[1]]: replacements[1]};
      const result = await f.read(async () => {
        ++providerCalls;
        return Response.json(f.session);
      }, credentials);
      assert.equal(providerCalls, 0);
      assert.equal(result.response.status, 200);
      const page = await result.response.json() as FulfillmentManualReviewPage;
      assert.equal(page.checkouts.length, 1);
      assert.equal(page.checkouts[0].amountTotal, 20000);
      assert.deepEqual(page.checkouts[0].address, {full: null});
    }
  });

  test(`${scope.dropId} manual review rejects an unauthorized staff wallet before contacting Stripe`, async t => {
    const f = fixture(t, scope);
    let providerCalls = 0;
    const result = await f.read(async () => {++providerCalls; return Response.json(f.session);}, keys, OTHER);
    assert.equal(result.response.status, 403);
    assert.equal(providerCalls, 0);
  });
}
