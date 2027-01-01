import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { commerceKeys, D1CommerceRepository, type CommerceDocumentData } from '../../cloud/workers/api/src/commerceRepository.ts';
import { handleStaffReadRequest } from '../../cloud/workers/api/src/staffReads.ts';
import {
  createCommerceD1Harness, seedCommerceDocuments, type CommerceDocumentSeed,
} from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { ADMIN, OWNER, OTHER, NOW_MS, d1StaffDependencies, tokenRequest } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { fulfillmentRoutes } from '../../shared/api/fulfillment.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe.ts';
import { LITTLE_SWAG_BOXES_DROP_ID as dropId } from '../../shared/fulfillmentDuplicates.ts';
import type { FulfillmentOrderVisibilityFilter } from '../../shared/fulfillmentOrderVisibility.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { listFrontendDrops } from '../../src/config/deployment.ts';
import { fetchFulfillmentOrderPage, loadAllFulfillmentOrders } from '../../src/fulfillment/orderPages.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

function order(deliveryId: number, seconds: number | null, fields: CommerceDocumentData = {}, drop = dropId): CommerceDocumentSeed {
  return {
    key: commerceKeys.deliveryOrder(drop, String(deliveryId)),
    processedAt: seconds === null ? null : { seconds, nanos: 0 },
    data: {
      deliveryId, dropId: drop, owner: OWNER, status: 'ready_to_ship',
      ...(seconds === null ? {} : { processedAt: seconds * 1000 }),
      items: [{ kind: 'dude', refId: deliveryId }],
      ...fields,
    },
  };
}

function fixture(t: TestContext, seeds: CommerceDocumentSeed[], chargebackDrop?: string) {
  const queries: string[] = [];
  const harness = createCommerceD1Harness({
    observeCall(call) {
      if (call.method === 'batch') queries.push(...call.statements.map(stmt => stmt.sql));
      else queries.push(call.sql);
    },
  });
  t.after(() => harness.database.close());
  seedCommerceDocuments(harness, seeds);
  const env = { COMMERCE_DB: harness.db };
  const lookups: string[][] = [];
  const deps = d1StaffDependencies(async () => assert.fail('Unexpected provider call'), {
    loadStripeChargebackSessionIds: async (_db, id, ids) => {
      lookups.push([...ids]);
      return new Set(id === chargebackDrop ? ids : []);
    },
  });
  const client = createFulfillmentApiClient(workerApiCall({ authSubject: ADMIN, token: 'test' }, (path, request) => {
    assert.ok(path === fulfillmentRoutes.orders.path || path === fulfillmentRoutes.duplicateFigures.path);
    return handleStaffReadRequest(request, env, path, {}, deps);
  }));
  return { client, env, deps, queries, lookups, repository: new D1CommerceRepository(harness.db) };
}

test('staff filters are applied before pagination and enrichment, including null timestamps and packing replacements', async t => {
  const stripe = (id: number) => ({ source: 'stripe_offchain', stripeCheckoutSessionId: `cs_live_order_${id}` });
  const { client, lookups } = fixture(t, [
    order(1, 102, { ...stripe(1), fulfillmentStatus: 'Shipped' }),
    order(2, 103, { ...stripe(2), fulfillmentStatus: 'Shipped' }),
    order(3, 101, { ...stripe(3), fulfillmentStatus: 'Preparing' }),
    order(4, 101, { source: '\u2003admin_irl_redeem\n', fulfillmentStatus: 'Shipped' }),
    order(5, 101, { source: 'admin_receipt_issuance' }),
    order(6, null, { fulfillmentStatus: 'Shipped' }),
    order(7, null, { fulfillmentStatus: 'in transit' }),
    order(8, null, { source: 'admin_irl_redeem' }),
    order(9, 104, { status: 'processing' }),
  ]);
  const page = await client.listFulfillmentOrders({ dropId, visibility: 'not_shipped', limit: 2, includeUndated: true });
  assert.deepEqual(page.orders.map(o => o.deliveryId), [5, 3]);
  assert.deepEqual(page.nextCursor, { processedAt: { seconds: 101, nanos: 0 }, id: '3' });
  assert.deepEqual(lookups, [['cs_live_order_3']]);
  const expected: Record<FulfillmentOrderVisibilityFilter, number[]> = {
    all: [2, 1, 5, 3, 7, 6], shipped: [2, 1, 6], not_shipped: [5, 3, 7], redeemed_for_irl: [4, 8],
  };
  for (const filter of Object.keys(expected) as FulfillmentOrderVisibilityFilter[]) {
    const pages: number[][] = [];
    const all = await loadAllFulfillmentOrders({
      dropIds: [dropId], orderVisibilityFilter: filter, isCurrentScope: () => true,
    }, async request => {
      assert.equal(request.visibility, filter);
      const result = await client.listFulfillmentOrders({ ...request, limit: 1 });
      pages.push(result.orders.map(o => o.deliveryId));
      return result;
    });
    assert.deepEqual(pages, expected[filter].map(id => [id]));
    assert.deepEqual(all.map(o => o.deliveryId), expected[filter]);
  }
  const legacy = await client.listFulfillmentOrders({ dropId });
  assert.deepEqual(legacy.orders.map(o => o.deliveryId), [2, 1, 5, 4, 3, 8, 7, 6]);
});

test('All drops scrolls and exports one ordered stream even when a single drop fills the first page', async t => {
  const dropIds = [...listFrontendDrops().map(drop => drop.dropId), DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID];
  const busy = Array.from({ length: 106 }, (_, i) => 106 - i);
  const { client } = fixture(t, [
    ...busy.map(id => order(id, 100 + id)),
    order(1, 99, {}, 'card_nft_2'),
    order(2, 300, { fulfillmentStatus: 'Shipped' }, 'card_nft_2'),
  ]);
  const options = { mode: 'scroll', visibility: 'not_shipped' } as const;
  const first = await fetchFulfillmentOrderPage(dropIds, null, client.listFulfillmentOrders, options);
  assert.deepEqual(first.orders.map(o => o.deliveryId), busy.slice(0, 100));
  assert.deepEqual(first.nextCursor, { dropId, id: '7', processedAt: { seconds: 107, nanos: 0 } });
  const second = await fetchFulfillmentOrderPage(dropIds, first.nextCursor, client.listFulfillmentOrders, options);
  assert.deepEqual(second.orders.map(o => [o.dropId, o.deliveryId]), [
    ...busy.slice(100).map(id => [dropId, id]), ['card_nft_2', 1],
  ]);
  assert.equal(second.nextCursor, null);
  const exported = await loadAllFulfillmentOrders({
    dropIds, orderVisibilityFilter: 'not_shipped', isCurrentScope: () => true,
  }, client.listFulfillmentOrders);
  assert.deepEqual(exported, [...first.orders, ...second.orders]);
});

test('All drops breaks ties by nanoseconds and document path and resumes through the undated tail', async t => {
  const other = 'card_nft_2';
  const { client } = fixture(t, [
    order(9, 101), order(10, 101, { fulfillmentStatus: 'Shipped' }), order(9, 101, {}, other),
    { ...order(1, 101, {}, other), processedAt: { seconds: 101, nanos: 1 } },
    order(7, null), order(7, null, { createdAt: 555_000 }, other),
    order(8, 102, { source: 'admin_irl_redeem' }),
  ]);
  const all = await loadAllFulfillmentOrders({
    dropIds: [other, dropId], orderVisibilityFilter: 'all', isCurrentScope: () => true,
  }, request => client.listFulfillmentOrders({ ...request, limit: 1 }));
  assert.deepEqual(all.map(o => [o.dropId, o.deliveryId]), [
    [other, 1], [dropId, 9], [dropId, 10], [other, 9], [dropId, 7], [other, 7],
  ]);
});

test('chargebacks stay scoped to the order drop on a merged page', async t => {
  const other = 'card_nft_2';
  const stripe = { source: 'stripe_offchain', stripeCheckoutSessionId: 'cs_live_shared' };
  const { client } = fixture(t, [order(1, 100, stripe), order(1, 99, stripe, other)], other);
  const { orders } = await client.listFulfillmentOrders({ dropIds: [dropId, other], visibility: 'all', includeUndated: true });
  assert.deepEqual(orders.map(o => [o.dropId, o.stripeChargeback]), [[dropId, undefined], [other, true]]);
});

test('duplicate counts use the whole authorized drop and follow status changes without fetching more order pages', async t => {
  const { client, queries, repository, lookups } = fixture(t, [
    order(1, 2, { source: 'stripe_offchain', stripeCheckoutSessionId: 'cs_live_example',
      items: [{ kind: 'dude', refId: 344 }], addressSnapshot: { encrypted: 'private', email: 'private@example.org' } }),
    order(2, 1, { items: [{ kind: 'box', refId: 7 }], irlClaims: [
      { boxId: 7, dudeIds: [677], code: 'private' }, { boxId: 8, dudeIds: [1, 1] },
    ] }),
    order(3, null, { items: [{ kind: 'dude', refId: 1 }], fulfillmentStatus: 'Shipped' }),
    order(4, 4, { items: [{ kind: 'dude', refId: 1 }], source: 'admin_irl_redeem' }),
    order(5, 5, { items: [{ kind: 'dude', refId: 1 }], status: 'processing' }),
    order(6, 6, { items: [{ kind: 'dude', refId: 1 }] }, 'card_nft_2'),
  ]);
  const first = await client.listFulfillmentOrders({ dropId, limit: 1, visibility: 'not_shipped', includeUndated: true });
  assert.deepEqual(first.orders.map(o => o.deliveryId), [1]);
  assert.ok(first.nextCursor);
  queries.length = 0;
  lookups.length = 0;
  const counts = () => client.listFulfillmentDuplicateFigures({ dropId });
  const group = { figureId: 1, mediaId: 1 };
  assert.deepEqual(await counts(), { dropId, figures: [{ ...group, count: 2 }] });
  assert.deepEqual(lookups, []);
  assert.equal(queries.length, 2);
  assert.match(queries[0], /commerce_runtime_authority/);
  assert.match(queries[1], /commerce_delivery_orders_visibility_cursor/);
  const ship = (id: string) => repository.run(NOW_MS, unit =>
    unit.update(commerceKeys.deliveryOrder(dropId, id), { fulfillmentStatus: 'Shipped' }));
  await ship('1');
  assert.deepEqual(await counts(), { dropId, figures: [{ ...group, count: 1 }] });
  await ship('2');
  assert.deepEqual(await counts(), { dropId, figures: [] });
});

test('unknown filters, extra parameters, wrong drops and missing grants fail before reading order data', async t => {
  const { env, deps, queries } = fixture(t, [order(1, 100)]);
  const figures = fulfillmentRoutes.duplicateFigures.path;
  const orders = fulfillmentRoutes.orders.path;
  const merged = { dropIds: [dropId, 'card_nft_2'], visibility: 'all', includeUndated: true };
  const cursor = { id: '1', processedAt: null };
  for (const [path, input, wallet, expected] of [
    [figures, { dropId: 'card_nft_2' }, ADMIN, 400],
    [figures, { dropId, visibility: 'all' }, OWNER, 400],
    [figures, { dropId }, OTHER, 403],
    [orders, { dropId, visibility: 'not_shipped' }, OTHER, 403],
    [orders, { dropId, visibility: 'ALL' }, OWNER, 400],
    [orders, { dropId, visibility: null }, OWNER, 400],
    [orders, { dropId, visibility: false }, ADMIN, 400],
    [orders, { ...merged, dropIds: [dropId, DMX_STRIPE_DROP_ID] }, OWNER, 403],
    [orders, { ...merged, dropId }, ADMIN, 400],
    [orders, { ...merged, dropIds: [] }, ADMIN, 400],
    [orders, { ...merged, dropIds: [dropId] }, ADMIN, 400],
    [orders, { ...merged, dropIds: [dropId, dropId.toUpperCase()] }, ADMIN, 400],
    [orders, { ...merged, dropIds: [dropId, 'unsupported'] }, ADMIN, 400],
    [orders, { ...merged, visibility: undefined }, ADMIN, 400],
    [orders, { ...merged, includeUndated: false }, ADMIN, 400],
    [orders, { ...merged, cursor }, ADMIN, 400],
    [orders, { ...merged, cursor: { ...cursor, dropId: DMX_STRIPE_DROP_ID } }, ADMIN, 400],
    [orders, { ...merged, cursor: { ...cursor, dropId, id: 'a/b' } }, ADMIN, 400],
  ] as const) {
    const { response } = await handleStaffReadRequest(tokenRequest(path, input), env, path, {}, {
      ...deps, verifyIdentity: async () => ({ kind: 'staff-wallet', wallet }),
    });
    assert.equal(response.status, expected);
  }
  assert.deepEqual(queries, []);
});

test('the client rejects out-of-scope orders, duplicate groups, wrong media IDs and unexpected summary fields', async () => {
  const summary = { figureId: 344, mediaId: 1, count: 1 };
  const duplicates = (payload: unknown) => createFulfillmentApiClient(async () => payload)
    .listFulfillmentDuplicateFigures({ dropId });
  for (const payload of [
    { dropId: 'card_nft_2', figures: [summary] },
    { dropId, figures: [summary, { ...summary, figureId: 677 }] },
    { dropId, figures: [{ ...summary, count: 0 }] },
    { dropId, figures: [{ ...summary, count: 1.5 }] },
    { dropId, figures: [{ ...summary, mediaId: 11 }] },
    { dropId, figures: [{ ...summary, owner: 'private' }] },
    { dropId, figures: [summary], orders: [] },
  ]) await assert.rejects(duplicates(payload), /Invalid fulfillment duplicate figures/);
  const row = { dropId, deliveryId: 7, owner: 'buyer', status: 'ready_to_ship', items: [], address: {},
    boxes: [], looseDudes: [], cardClaims: [], relics: [], fulfillmentStatus: 'Shipped' };
  const client = createFulfillmentApiClient(async () => ({ orders: [row], nextCursor: null }));
  assert.equal((await client.listFulfillmentOrders({ dropId, visibility: 'shipped' })).orders.length, 1);
  await assert.rejects(client.listFulfillmentOrders({ dropId, visibility: 'not_shipped' }), /Invalid fulfillment orders response/);
  await assert.rejects(client.listFulfillmentOrders({
    dropIds: ['card_nft_2', DMX_STRIPE_DROP_ID], visibility: 'all', includeUndated: true,
  }), /Invalid fulfillment orders response/);
});
