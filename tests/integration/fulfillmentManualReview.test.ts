import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { commerceKeys, type CommerceDocumentData } from '../../cloud/workers/api/src/commerceRepository.ts';
import { handleStaffReadRequest } from '../../cloud/workers/api/src/staffReads.ts';
import {
  createCommerceD1Harness, seedCommerceDocuments, type CommerceDocumentSeed,
} from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { ADMIN, OWNER, d1StaffDependencies, tokenRequest } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { fulfillmentRoutes } from '../../shared/api/fulfillment.ts';
import { DMX_MAINNET_STRIPE_DROP_ID as live, DMX_STRIPE_DROP_ID as testnet } from '../../shared/ethereum/dmxStripe.ts';
import { listFulfillmentProducts } from '../../shared/fulfillmentProducts.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { commerceTestLease, commerceTestNow } from '../helpers/commerceDatabase.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

const card = 'card_nft_2';
const countPath = fulfillmentRoutes.manualReviewCount.path;
const detailsPath = fulfillmentRoutes.manualReview.path;

function checkout(dropId: string, id: string, failedAt: number, extra: CommerceDocumentData = {}): CommerceDocumentSeed {
  return {
    key: commerceKeys.stripeCheckout(dropId, id),
    data: {
      ownerKind: 'wallet', owner: OWNER, sessionId: id, failedAt, status: 'fulfillment_failed',
      manualRefundReviewRequired: true, quantity: 1, ...extra,
    },
  };
}

function fixture(t: TestContext, seeds: CommerceDocumentSeed[], wallet = ADMIN) {
  const reads: string[][] = [];
  const harness = createCommerceD1Harness({
    observeCall(call) {
      reads.push(call.method === 'batch' ? call.statements.map(stmt => stmt.sql) : [call.sql]);
    },
  });
  t.after(() => harness.database.close());
  if (seeds.length) seedCommerceDocuments(harness, seeds);
  const env = { COMMERCE_DB: harness.db, STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_SECRET_KEY_LIVE: 'sk_live_fixture' };
  const stripe: [string, string | null][] = [];
  const deps = d1StaffDependencies(async (input, init) => {
    stripe.push([String(input).split('/').at(-1)!, new Headers(init?.headers).get('Authorization')]);
    return Response.json({
      customer_details: { email: 'example@example.com' },
      shipping_details: { name: 'Recipient', address: { line1: '1 Main St', country: 'US' } },
    });
  }, { verifyIdentity: async () => ({ kind: 'staff-wallet', wallet }) });
  const client = createFulfillmentApiClient(workerApiCall({ authSubject: wallet, token: 'test' }, (path, request) => {
    assert.ok(path === countPath || path === detailsPath);
    return handleStaffReadRequest(request, env, path, {}, deps);
  }));
  return { client, reads, stripe, env, deps, database: harness.database };
}

test('a paused Commerce read reports maintenance instead of an empty review count', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { client, reads, stripe, database } = fixture(t, []);
  commerceTestLease(database, () => database.exec(`UPDATE commerce_authority_control
    SET authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
      updated_at_ms = ${commerceTestNow} WHERE singleton = 1`));
  const dropIds = [card, live, testnet];
  await assert.rejects(client.getFulfillmentManualReviewCount(dropIds), {
    status: 503, code: 'unavailable', message: 'Commerce is temporarily unavailable for maintenance.',
  });
  assert.equal(reads.length, 1);
  assert.deepEqual(stripe, []);
});

test('the badge counts distinct reviewable sessions by drop in one guarded D1 read without Stripe', async t => {
  const dropIds = [live, testnet, card];
  const attention = { fulfillmentMode: 'dmx_physical', dmxAllocationAttention: true };
  const { client, reads, stripe } = fixture(t, [
    checkout(card, 'cs_both', 10), checkout(testnet, 'cs_both', 9),
    checkout(card, 'alias', 8, { sessionId: '  cs_both\n' }),
    checkout(card, 'cs_fallback', 4, { sessionId: ' ' }),
    checkout(testnet, 'cs_pending', 6, { ...attention, status: 'fulfillment_pending' }),
    checkout(live, 'cs_processing', 6, { ...attention, status: 'processing' }),
    checkout(testnet, 'cs_unflagged', 11, { manualRefundReviewRequired: false }),
    checkout(testnet, 'cs_unrelated', 10, { status: 'processing' }),
    checkout(testnet, 'cs_fulfilled', 9, { ...attention, status: 'fulfilled' }),
    checkout('other', 'cs_other', 8),
    ...['bad', 'bad session', 'cs_broken\0id', 'cs_é', 'x'.repeat(257)].map((sessionId, i) =>
      checkout(card, 'invalid_' + i, 7, { sessionId })),
  ]);
  assert.deepEqual(await client.getFulfillmentManualReviewCount(dropIds), { dropIds, count: 5 });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].length, 2);
  assert.match(reads[0][0], /commerce_runtime_authority/);
  assert.doesNotMatch(reads[0].join('\n'), /commerce_stripe_checkout_state_control|storage_mode/);
  assert.match(reads[0][1], /COUNT\(\*\).*AS total/);
  assert.match(reads[0][1], /commerce_stripe_checkouts_manual_review_cursor/);
  assert.deepEqual(await client.getFulfillmentManualReviewCount([card]), { dropIds: [card], count: 2 });
  assert.equal(stripe.length, 0);
  const { checkouts } = await client.listFulfillmentManualReviewCheckouts({ dropIds });
  assert.equal(new Set(checkouts.map(row => row.dropId + ':' + row.sessionId)).size, 5);
  assert.deepEqual(checkouts.filter(row => row.sessionId === 'cs_both').map(row => [row.dropId, row.failedAt]),
    [[card, 10], [testnet, 9], [card, 8]]);
  assert.deepEqual(stripe.filter(([id]) => id === 'cs_both'),
    [['cs_both', 'Bearer sk_live_fixture'], ['cs_both', 'Bearer sk_test_fixture']]);
  assert.equal(stripe.length, 5);
});

test('one cursor merges drops across time and session ties, uses the correct Stripe mode and preserves masking', async t => {
  const dropIds = [testnet, live, card];
  const rows = [
    checkout(testnet, 'cs_new', 4), checkout(card, 'cs_z', 3), checkout(card, 'cs_a', 3),
    checkout(live, 'cs_a', 3), checkout(testnet, 'cs_z', 3), checkout(testnet, 'cs_a', 3),
    checkout(card, 'cs_old', 2),
  ];
  const { client, stripe, reads } = fixture(t, rows);
  let cursor = null;
  const visited: string[] = [];
  do {
    const page = await client.listFulfillmentManualReviewCheckouts({ dropIds, limit: 2, cursor });
    assert.ok(page.checkouts.length <= 2);
    for (const row of page.checkouts) {
      visited.push(row.dropId + ':' + row.sessionId);
      assert.equal(row.address.full, '***');
      assert.equal(row.address.email, undefined);
    }
    assert.equal(stripe.length, visited.length);
    cursor = page.nextCursor;
  } while (cursor && visited.length < 10);
  assert.equal(cursor, null);
  assert.equal(reads.length, 4);
  assert.deepEqual(visited, rows.map(row => row.key.dropId + ':' + row.key.documentId));
  assert.deepEqual(stripe, rows.map(row => [row.key.documentId,
    row.key.dropId === testnet ? 'Bearer sk_test_fixture' : 'Bearer sk_live_fixture']));
  const operator = fixture(t, rows, OWNER);
  const page = await operator.client.listFulfillmentManualReviewCheckouts({ dropIds: [live, card] });
  assert.equal(page.checkouts.length, 4);
  assert.ok(page.checkouts.every(row => row.address.email === 'example@example.com'));
});

test('All drops shares one 25-session limit and visits every checkout once across tied pages', async t => {
  const dropIds = listFulfillmentProducts().filter(product => product.includeInAllDrops).map(product => product.dropId);
  const rows = dropIds.flatMap(id => Array.from({ length: 25 }, (_, index) => checkout(id, 'cs_' + index, index)));
  const { client, stripe, reads } = fixture(t, rows);
  assert.equal((await client.getFulfillmentManualReviewCount(dropIds)).count, rows.length);
  assert.equal(stripe.length, 0);
  const visited: string[] = [];
  let cursor = null;
  for (let index = 0; index < dropIds.length; index++) {
    const page = await client.listFulfillmentManualReviewCheckouts({ dropIds, cursor });
    assert.equal(page.checkouts.length, 25);
    visited.push(...page.checkouts.map(row => row.dropId + ':' + row.sessionId));
    assert.equal(stripe.length, visited.length);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.equal(reads.length, dropIds.length + 1);
  assert.deepEqual(visited, Array.from({ length: 25 }, (_, index) =>
    dropIds.toSorted().map(id => id + ':cs_' + (24 - index))).flat());
});

test('invalid or unauthorized review selections fail before D1 or Stripe', async t => {
  const { reads, stripe, env, deps } = fixture(t, [], OWNER);
  for (const path of [countPath, detailsPath]) {
    for (const dropIds of [null, [], [card, card.toUpperCase()], [card, 'unsupported'], Array(21).fill(card)]) {
      const { response } = await handleStaffReadRequest(tokenRequest(path, { dropIds }), env, path, {}, deps);
      assert.equal(response.status, 400);
    }
    for (const body of [{ dropId: card, dropIds: [live] }, { dropIds: [card], extra: true }]) {
      assert.equal((await handleStaffReadRequest(tokenRequest(path, body), env, path, {}, deps)).response.status, 400);
    }
    const { response } = await handleStaffReadRequest(tokenRequest(path, { dropIds: [live, testnet] }), env, path, {}, deps);
    assert.equal(response.status, 403);
  }
  assert.equal((await handleStaffReadRequest(tokenRequest(countPath, { dropIds: [live], limit: 1 }), env, countPath, {}, deps)).response.status, 400);
  const cursor = { version: 1, dropId: card, sortAtMs: 1, sessionId: 'cs_tie', documentPath: 'drops/card_nft_2/stripeCheckouts/cs_tie' };
  assert.equal((await handleStaffReadRequest(tokenRequest(detailsPath, { dropIds: [live], cursor }), env, detailsPath, {}, deps)).response.status, 400);
  assert.deepEqual(reads, []);
  assert.deepEqual(stripe, []);
});
