import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { fulfillmentRoutes } from '../../../../shared/api/fulfillment.ts';
import { STRIPE_API_VERSION } from '../src/stripeProviderConfig.ts';
import { createCommerceD1, createCommerceD1Harness, seedCommerceDocument, seedCommerceDocuments } from './commerceD1Harness.ts';
import {
  ADMIN_PROFILE_PATH,
  ADMIN_DELIVERY_ORDER_OWNERS_PATH,
  FULFILLMENT_ORDERS_PATH,
  FULFILLMENT_MANUAL_REVIEW_PATH,
  handleStaffReadRequest,
  staffReadTestHooks,
  type StaffReadPath,
} from '../src/staffReads.ts';
import { ProfileReadError } from '../src/dataAccess.ts';
import { loadStripeChargebackSessionIds, recordStripeChargeback } from '../src/stripeChargebackStore.ts';
import { D1CommerceRepository, commerceKeys, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES } from '../../../../shared/fulfillmentAccess.ts';
import { encryptAddressCipherText, serializeAddressCipherPayload } from '../../../../shared/addressCipher.ts';
import {
  OWNER, ADMIN, OTHER, SYSTEM_OWNER, UID, NOW_MS, tokenRequest, stringValue, integerValue,
  base64UrlJson, shipmentPage, manualReviewDocument, staffDependencies,
  fixtureStaffDependencies, d1StaffDependencies,
} from './readTestFixtures.ts';

test('all staff reads reject anonymous identities before accessing data', async () => {
  const cases: Array<[StaffReadPath, unknown]> = [
    [ADMIN_PROFILE_PATH, { ownerWallet: OWNER }],
    [ADMIN_DELIVERY_ORDER_OWNERS_PATH, {}],
    [FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2' }],
    [fulfillmentRoutes.duplicateFigures.path, { dropId: 'little_swag_boxes' }],
    [fulfillmentRoutes.manualReviewCount.path, { dropIds: ['card_nft_2'] }],
    [FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: 'card_nft_2' }],
  ];
  for (const [path, body] of cases) {
    const result = await handleStaffReadRequest(
      tokenRequest(path, body),
      { COMMERCE_DB: {} as D1Database },
      path,
      {},
      {
        verifyIdentity: async () => ({ kind: 'anonymous', authSubject: ADMIN }),
        createCommerceRepository: () => assert.fail('Anonymous identity must not access Commerce'),
        loadProfileEmail: async () => assert.fail('Anonymous identity must not read profile email'),
        loadStripeChargebackSessionIds: async () => assert.fail('Anonymous identity must not read disputes'),
        providerFetch: async () => assert.fail('Anonymous identity must not contact a provider'),
      },
    );
    assert.equal(result.response.status, 401, path);
    assert.deepEqual(await result.response.json(), {
      ok: false,
      error: { code: 'unauthenticated', message: 'Staff wallet authentication is required.' },
    }, path);
    assert.equal(result.authOutcome, 'rejected', path);
    assert.deepEqual(result.metrics, { upstreamCalls: 0, providerDurationMs: 0 }, path);
  }
});

test('staff wallet resolution preserves cancellation before reading delivery-order owners', async () => {
  const controller = new AbortController();
  const reason = new Error('Cancelled after staff authentication');
  const db = {} as D1Database;
  const repository = new D1CommerceRepository(db);
  let reads = 0;
  repository.queryDeliveryOrderOwners = async () => {
    reads += 1;
    return [];
  };
  const request = new Request(tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, {}), {
    signal: controller.signal,
  });
  await assert.rejects(handleStaffReadRequest(
    request,
    { COMMERCE_DB: db },
    ADMIN_DELIVERY_ORDER_OWNERS_PATH,
    {},
    staffDependencies(async () => assert.fail('Unexpected provider request'), () => {
      queueMicrotask(() => controller.abort(reason));
      return repository;
    }),
  ), (error) => error === reason);
  assert.equal(reads, 0);
});

test('Mi Note fulfillment is visible to the designated mainnet operators without granting other wallets access', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('mi_note_cards', '7'),
    data: { dropId: 'mi_note_cards', deliveryId: 7, owner: OWNER, status: 'ready_to_ship', items: [] },
  });
  const cases = [
    ...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES.map((wallet) => ({ wallet, dropId: 'mi_note_cards', status: 200 })),
    { wallet: OWNER, dropId: 'mi_note_cards', status: 200 },
    { wallet: ADMIN, dropId: 'mi_note_cards', status: 200 },
    { wallet: OTHER, dropId: 'mi_note_cards', status: 403 },
  ];
  for (const { wallet, dropId, status } of cases) {
    const result = await handleStaffReadRequest(
      tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId }),
      { COMMERCE_DB: harness.db, ADDRESS_DECRYPTION_SECRET: '' },
      FULFILLMENT_ORDERS_PATH,
      {},
      d1StaffDependencies(async () => assert.fail('Unexpected provider request'), {
        verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet }),
      }),
    );
    assert.equal(result.response.status, status, `${wallet}: ${dropId}`);
    if (status === 200) {
      const payload = await result.response.json() as { orders: Array<{ dropId: string; deliveryId: number }> };
      assert.deepEqual(payload.orders.map((order) => [order.dropId, order.deliveryId]), [['mi_note_cards', 7]]);
    }
  }
});

test('mainnet admin shippers and the address operator can read encrypted addresses while existing admin masking is preserved', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const addressKeyPair = nacl.box.keyPair();
  const full = 'Recipient\n100 Main St\nIstanbul, 34000\nTurkey';
  const encrypted = serializeAddressCipherPayload(
    encryptAddressCipherText(full, addressKeyPair.publicKey),
    (value) => Buffer.from(value).toString('base64'),
  );
  for (const dropId of ['card_nft_2', 'mi_note_cards']) {
    seedCommerceDocument(harness, {
      key: commerceKeys.deliveryOrder(dropId, '7'),
      data: {
        dropId, deliveryId: 7, owner: OWNER, status: 'ready_to_ship', items: [],
        addressSnapshot: { encrypted, email: 'buyer@example.com' },
      },
    });
    for (const wallet of [...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES, OWNER, ADMIN]) {
      const result = await handleStaffReadRequest(
        tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId }),
        {
          COMMERCE_DB: harness.db,
          ADDRESS_DECRYPTION_SECRET: Buffer.from(addressKeyPair.secretKey).toString('base64'),
        },
        FULFILLMENT_ORDERS_PATH,
        {},
        d1StaffDependencies(async () => assert.fail('Unexpected provider request'), {
          verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet }),
        }),
      );
      assert.equal(result.response.status, 200, `${wallet}: ${dropId}`);
      const payload = await result.response.json() as { orders: Array<{ address: { full: string; email?: string } }> };
      assert.equal(payload.orders.length, 1);
      assert.equal(payload.orders[0].address.full, wallet === ADMIN ? '***' : full);
      assert.equal(payload.orders[0].address.email, wallet === ADMIN ? undefined : 'buyer@example.com');
    }
  }
});

for (const dropId of ['111k_devnet', 'divination_machina_x_testnet', 'mi_note_cards_devnet', 'card_nft_binder_devnet']) {
  test(`${dropId} fulfillment reads reject mainnet admin shippers and the address operator before accessing data or providers`, async () => {
    for (const wallet of [OWNER, ...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES, OTHER]) {
      for (const path of [FULFILLMENT_ORDERS_PATH, FULFILLMENT_MANUAL_REVIEW_PATH] as const) {
        const label = `${wallet}: ${path}`;
        let dataAccesses = 0;
        let providerCalls = 0;
        const db = new Proxy({} as D1Database, {
          get: () => {
            dataAccesses += 1;
            assert.fail('Denied fulfillment must not access data');
          },
        });
        const result = await handleStaffReadRequest(
          tokenRequest(path, { dropId }),
          { COMMERCE_DB: db },
          path,
          {},
          d1StaffDependencies(async () => {
            providerCalls += 1;
            assert.fail('Denied fulfillment must not contact a provider');
          }, {
            verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet }),
          }),
        );
        assert.equal(result.response.status, 403, label);
        assert.deepEqual(await result.response.json(), {
          ok: false,
          error: { code: 'permission-denied', message: 'Fulfillment access denied.' },
        }, label);
        assert.equal(result.authOutcome, 'rejected', label);
        assert.equal(dataAccesses, 0, label);
        assert.equal(providerCalls, 0, label);
        assert.deepEqual(result.metrics, { upstreamCalls: 0, providerDurationMs: 0 }, label);
      }
    }
  });
}

test('mainnet admin shippers and the address operator cannot read global customer profiles or owner lists', async () => {
  const requests: Array<[StaffReadPath, object]> = [
    [ADMIN_PROFILE_PATH, { ownerWallet: OWNER }],
    [ADMIN_DELIVERY_ORDER_OWNERS_PATH, {}],
  ];
  for (const wallet of [...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES, OWNER]) {
    for (const [path, body] of requests) {
      const label = `${wallet}: ${path}`;
      let dataAccesses = 0;
      const db = new Proxy({} as D1Database, {
        get: () => {
          dataAccesses += 1;
          assert.fail('Denied customer reads must not access data');
        },
      });
      const result = await handleStaffReadRequest(
        tokenRequest(path, body),
        { COMMERCE_DB: db },
        path,
        {},
        d1StaffDependencies(async () => assert.fail('Denied customer reads must not contact a provider'), {
          verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet }),
          loadProfileEmail: async () => assert.fail('Denied customer reads must not load profile email'),
        }),
      );
      assert.equal(result.response.status, 403, label);
      assert.deepEqual(await result.response.json(), {
        ok: false,
        error: { code: 'permission-denied', message: 'Admin access denied.' },
      }, label);
      assert.equal(result.authOutcome, 'rejected', label);
      assert.equal(dataAccesses, 0, label);
      assert.deepEqual(result.metrics, { upstreamCalls: 0, providerDurationMs: 0 }, label);
    }
  }
});

test('the existing admin can view customer profiles and delivery-order owners', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('card_nft_2', '7'),
    data: {
      dropId: 'card_nft_2', deliveryId: 7, owner: OWNER, status: 'ready_to_ship', items: [],
      processedAt: NOW_MS,
    },
    processedAt: { seconds: NOW_MS / 1000, nanos: 0 },
  });
  const dependencies = d1StaffDependencies(async () => assert.fail('Unexpected provider request'), {
    loadProfileEmail: async () => 'buyer@example.com',
    verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
  });
  const env = { COMMERCE_DB: harness.db };
  const profile = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    env, ADMIN_PROFILE_PATH, {}, dependencies,
  );
  assert.equal(profile.response.status, 200);
  assert.deepEqual(await profile.response.json(), {
    nextCursor: null,
    profile: {
      wallet: OWNER,
      email: 'buyer@example.com',
      orders: [{ dropId: 'card_nft_2', deliveryId: 7, status: 'ready_to_ship', processedAt: NOW_MS, items: [] }],
    },
  });
  const owners = await handleStaffReadRequest(
    tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, {}),
    env, ADMIN_DELIVERY_ORDER_OWNERS_PATH, {}, dependencies,
  );
  assert.equal(owners.response.status, 200);
  assert.deepEqual(await owners.response.json(), { owners: [OWNER], nextCursor: null, hasMore: false });
});

test('the designated admin retains Ethereum manual-review access', async context => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const result = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: '111k_devnet' }),
    { COMMERCE_DB: harness.db },
    FULFILLMENT_MANUAL_REVIEW_PATH,
    {},
    d1StaffDependencies(async () => assert.fail('Empty manual review must not contact a provider'), {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.equal(result.response.status, 200);
  assert.deepEqual(await result.response.json(), { checkouts: [], nextCursor: null });
});

test('fulfillment exposes only validated Ethereum transaction references for legacy orders migrated through 0041', async context => {
  const harness = createCommerceD1Harness({ ethereumControlMigration: false });
  context.after(() => harness.database.close());
  const hash = `0x${'ab'.repeat(32)}`;
  const variations = [
    { source: 'ethereum', chainId: 11155111, deliverySignature: `0x${'AB'.repeat(32)}` },
    { source: 'ethereum', chainId: 31337, deliverySignature: hash },
    { source: 'ethereum', chainId: 1, deliverySignature: hash },
    { source: 'ethereum', chainId: 11155111, deliverySignature: 'invalid-transaction-hash' },
    { source: 'onchain', chainId: 11155111, deliverySignature: hash },
  ];
  variations.forEach((variation, index) => seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('111k_devnet', String(index + 1)),
    data: {
      dropId: '111k_devnet', deliveryId: index + 1, owner: OWNER, status: 'ready_to_ship', items: [],
      internalDeliveryAuthorization: 'private-authorization-must-not-leak',
      ...variation,
    },
    processedAt: { seconds: Math.floor(NOW_MS / 1000), nanos: index },
  }));
  harness.database.exec(readFileSync('cloud/workers/api/commerce-migrations/0041_ethereum_111k_control.sql', 'utf8'));
  const result = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId: '111k_devnet' }),
    { COMMERCE_DB: harness.db, ADDRESS_DECRYPTION_SECRET: '' },
    FULFILLMENT_ORDERS_PATH,
    {},
    d1StaffDependencies(async () => assert.fail('Unexpected provider request'), {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.equal(result.response.status, 200);
  const text = await result.response.text();
  const payload = JSON.parse(text) as { orders: Array<{ deliveryId: number; ethereumTransaction?: { chainId: number; hash: string } }> };
  const orders = [...payload.orders].sort((left, right) => left.deliveryId - right.deliveryId);
  assert.equal(orders.length, variations.length);
  assert.deepEqual(orders.map(order => order.ethereumTransaction), [
    { chainId: 11155111, hash }, { chainId: 31337, hash }, undefined, undefined, undefined,
  ]);
  assert.doesNotMatch(text, /deliverySignature|internalDeliveryAuthorization|private-authorization-must-not-leak/);
});

test('fulfillment adds only matching dispute history without exposing Stripe IDs or changing orders', async () => {
  const harness = createCommerceD1Harness();
  await recordStripeChargeback(harness.db, {
    livemode: true,
    sessionId: 'cs_live_history',
    disputeId: 'dp_history',
    dropId: 'card_nft_2',
    chargeId: 'ch_history',
    paymentIntentId: 'pi_history',
    disputeCreatedAt: Math.floor(NOW_MS / 1000) - 60,
    recordedAtMs: NOW_MS,
  });
  await recordStripeChargeback(harness.db, {
    livemode: false,
    sessionId: 'cs_test_otherdrop',
    disputeId: 'dp_otherdrop',
    dropId: 'little_swag_boxes',
    chargeId: 'ch_otherdrop',
    paymentIntentId: 'pi_otherdrop',
    disputeCreatedAt: Math.floor(NOW_MS / 1000) - 60,
    recordedAtMs: NOW_MS,
  });
  const variations: CommerceDocumentData[] = [
    { stripeCheckoutSessionId: 'cs_live_history' },
    { stripeCheckoutSessionId: 'cs_live_clean' },
    { stripeCheckoutSessionId: 'cs_live_history', source: 'onchain' },
    { stripeCheckoutSessionId: 'cs_live_history', source: 'admin_irl_redeem' },
    { stripeCheckoutSessionId: 'cs_live_history ' },
    { stripeCheckoutSessionId: 'https://stripe.example/cs_live_history' },
    {},
    { stripeCheckoutSessionId: 'cs_test_otherdrop' },
    { stripeCheckoutSessionId: 'cs_live_history', dropId: 'little_swag_boxes' },
    { stripeChargeback: true },
    { stripeCheckoutSessionId: 'cs_live_history' },
  ];
  variations.forEach((variation, index) => seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('card_nft_2', String(index + 1)),
    data: {
      deliveryId: index + 1,
      owner: OWNER,
      source: 'stripe_offchain',
      status: 'ready_to_ship',
      fulfillmentStatus: 'Preparing',
      createdAt: NOW_MS + 1000,
      processedAt: NOW_MS + 1000,
      stripePaymentIntentId: 'pi_should_not_leak',
      items: [],
      ...variation,
    },
    processedAt: { seconds: Math.floor(NOW_MS / 1000) + 1, nanos: 0 },
  }));
  const before = harness.database.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all();
  const lookups: { dropId: string; sessionIds: readonly string[] }[] = [];
  const result = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2', limit: 20 }),
    { COMMERCE_DB: harness.db, ADDRESS_DECRYPTION_SECRET: '' },
    FULFILLMENT_ORDERS_PATH,
    {},
    d1StaffDependencies(async () => { throw new Error('Unexpected provider request'); }, {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
      loadStripeChargebackSessionIds: async (db, dropId, sessionIds) => {
        lookups.push({ dropId, sessionIds });
        return loadStripeChargebackSessionIds(db, dropId, sessionIds);
      },
    }),
  );
  assert.equal(result.response.status, 200);
  const text = await result.response.text();
  const payload = JSON.parse(text) as { orders: { deliveryId: number; stripeChargeback?: boolean; fulfillmentStatus: string }[] };
  assert.equal(payload.orders.length, variations.length);
  assert.deepEqual(
    payload.orders.filter((order) => order.stripeChargeback).map((order) => order.deliveryId).sort((a, b) => a - b),
    [1, 11],
  );
  assert.equal(payload.orders.every((order) => order.fulfillmentStatus === 'Preparing'), true);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].dropId, 'card_nft_2');
  assert.deepEqual([...lookups[0].sessionIds].sort(), ['cs_live_clean', 'cs_live_history', 'cs_test_otherdrop']);
  assert.doesNotMatch(text, /stripeCheckoutSessionId|stripePaymentIntentId|cs_live_|cs_test_|pi_should_not_leak/);
  assert.deepEqual(harness.database.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all(), before);
});

test('admin profile route enforces the existing wallet allowlist and returns canonical delivery summaries', async () => {
  const anonymousOnly = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    { COMMERCE_DB: createCommerceD1() },
    ADMIN_PROFILE_PATH,
    {},
    fixtureStaffDependencies(async () => Response.json(shipmentPage()), {
      verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: UID }),
    }),
  );
  assert.equal(anonymousOnly.response.status, 401);

  const denied = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    { COMMERCE_DB: createCommerceD1() },
    ADMIN_PROFILE_PATH,
    {},
    fixtureStaffDependencies(async () => {
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }, {
      loadProfileEmail: async () => 'owner@example.com',
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: OWNER }),
    }),
  );
  assert.equal(denied.response.status, 403);
  assert.equal((await denied.response.json() as { error: { code: string } }).error.code, 'permission-denied');

  const accepted = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    { COMMERCE_DB: createCommerceD1() },
    ADMIN_PROFILE_PATH,
    {},
    fixtureStaffDependencies(async (input) => {
      const url = String(input);
      if (url.includes(`/profiles/${OWNER}?`)) return Response.json({ fields: { email: stringValue('owner@example.com') } });
      if (url.endsWith('/shipment-history')) return Response.json(shipmentPage(7));
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }, {
      loadProfileEmail: async () => 'owner@example.com',
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.equal(accepted.response.status, 200);
  assert.deepEqual(await accepted.response.json(), {
    nextCursor: null,
    profile: {
      wallet: OWNER,
      email: 'owner@example.com',
      orders: [{
        dropId: 'card_nft_2',
        deliveryId: 7,
        status: 'ready_to_ship',
        createdAt: Date.parse('2026-08-18T10:00:00.000Z'),
        processedAt: Date.parse('2026-08-18T11:00:00.000Z'),
        items: [{ kind: 'box', refId: 3 }],
      }],
    },
  });

  const missingProfile = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    { COMMERCE_DB: createCommerceD1() },
    ADMIN_PROFILE_PATH,
    {},
    fixtureStaffDependencies(async (input) => {
      const url = String(input);
      if (url.includes(`/profiles/${OWNER}?`)) return Response.json({ error: 'missing' }, { status: 404 });
      if (url.endsWith('/shipment-history')) return Response.json(shipmentPage());
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }, {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.equal(missingProfile.response.status, 200);
  assert.deepEqual(await missingProfile.response.json(), { profile: { wallet: OWNER, orders: [] }, nextCursor: null });

  const unavailableProfile = await handleStaffReadRequest(
    tokenRequest(ADMIN_PROFILE_PATH, { ownerWallet: OWNER }),
    { COMMERCE_DB: createCommerceD1() },
    ADMIN_PROFILE_PATH,
    {},
    fixtureStaffDependencies(async (input) => {
      const url = String(input);
      if (url.endsWith('/shipment-history')) return Response.json(shipmentPage());
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }, {
      loadProfileEmail: async () => {
        throw new ProfileReadError('unavailable', 502, 'Profile data is temporarily unavailable.');
      },
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.equal(unavailableProfile.response.status, 502);
});

test('admin and fulfillment read routes preserve access, pagination, masking, and Stripe fallback', async () => {
  const env = {
    COMMERCE_DB: createCommerceD1(),
    ADDRESS_DECRYPTION_SECRET: '',
    STRIPE_SECRET_KEY: 'sk_test_primary',
    STRIPE_RESTRICTED_KEY: 'rk_test_fallback',
    STRIPE_SECRET_KEY_LIVE: 'sk_live_primary',
    STRIPE_RESTRICTED_KEY_LIVE: 'rk_live_fallback',
  };
  const owners = await handleStaffReadRequest(
    tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, { pageSize: 2 }),
    env,
    ADMIN_DELIVERY_ORDER_OWNERS_PATH,
    {},
    fixtureStaffDependencies(async (_input, init) => {
      const query = JSON.parse(String(init?.body)) as { operation: string };
      assert.equal(query.operation, 'queryDeliveryOrderOwners');
      return Response.json([
        { document: { name: 'projects/mons-shop/databases/(default)/documents/drops/a/deliveryOrders/1', fields: { owner: stringValue(OWNER) } } },
        { document: { name: 'projects/mons-shop/databases/(default)/documents/drops/a/deliveryOrders/2', fields: { owner: stringValue(OTHER) } } },
      ]);
    }, {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.deepEqual(await owners.response.json(), { owners: [OTHER, OWNER], nextCursor: null, hasMore: false });

  const fulfillment = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2', limit: 2, cursor: null }),
    env,
    FULFILLMENT_ORDERS_PATH,
    {},
    fixtureStaffDependencies(async (_input, init) => {
      const query = JSON.parse(String(init?.body)) as { operation: string; limit: number };
      assert.equal(query.operation, 'queryFulfillmentOrders');
      assert.equal(query.limit, 3);
      return Response.json([{ document: {
        name: 'projects/mons-shop/databases/(default)/documents/drops/card_nft_2/deliveryOrders/7',
        fields: {
          deliveryId: integerValue(7),
          owner: stringValue(OWNER),
          status: stringValue('ready_to_ship'),
          buyerOrderShippedEmailState: stringValue('pending'),
          processedAt: { timestampValue: '2026-08-18T11:00:00.123456789Z' },
          addressSnapshot: { mapValue: { fields: { encrypted: stringValue('private.payload.value'), email: stringValue('owner@example.com') } } },
          items: { arrayValue: {} },
        },
      } }]);
    }, {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.deepEqual(await fulfillment.response.json(), {
    orders: [{
      dropId: 'card_nft_2',
      deliveryId: 7,
      owner: OWNER,
      status: 'ready_to_ship',
      processedAt: Date.parse('2026-08-18T11:00:00.123Z'),
      address: { full: '***' },
      boxes: [],
      looseDudes: [],
      relics: [],
      cardClaims: [],
    }],
    nextCursor: null,
  });

  const manual = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: 'card_nft_2' }),
    env,
    FULFILLMENT_MANUAL_REVIEW_PATH,
    {},
    fixtureStaffDependencies(async (input, init) => {
      const url = String(input);
      if (url.includes('api.stripe.com')) {
        assert.equal(new Headers(init?.headers).get('stripe-version'), STRIPE_API_VERSION);
        return Response.json({ error: 'temporary' }, { status: 503 });
      }
      return Response.json([{ document: {
        name: 'projects/mons-shop/databases/(default)/documents/drops/card_nft_2/stripeCheckouts/cs_test_review',
        fields: {
          manualRefundReviewRequired: { booleanValue: true },
          status: stringValue('fulfillment_failed'),
          sessionId: stringValue('cs_test_review'),
          owner: stringValue(OWNER),
          ownerKind: stringValue('wallet'),
          quantity: integerValue(2),
          stripeSessionSummary: { mapValue: { fields: { amount_total: integerValue(4200), currency: stringValue('usd') } } },
        },
      } }]);
    }, {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    }),
  );
  assert.deepEqual(await manual.response.json(), {
    nextCursor: null,
    checkouts: [{
      dropId: 'card_nft_2',
      sessionId: 'cs_test_review',
      owner: OWNER,
      quantity: 2,
      amountTotal: 4200,
      currency: 'usd',
      address: { full: null },
    }],
  });
});

test('delivery-order owner pages are unique, ordered, valid, and cursor-stable', async () => {
  const harness = createCommerceD1Harness();
  seedCommerceDocuments(harness, [
    { key: commerceKeys.deliveryOrder('drop', '1'), data: { owner: OWNER } },
    { key: commerceKeys.deliveryOrder('drop', '2'), data: { owner: OTHER } },
    { key: commerceKeys.deliveryOrder('drop', '3'), data: { owner: ADMIN } },
    { key: commerceKeys.deliveryOrder('drop', '4'), data: { owner: SYSTEM_OWNER } },
    { key: commerceKeys.deliveryOrder('other', '5'), data: { owner: OWNER } },
    { key: commerceKeys.deliveryOrder('drop', '6'), data: { owner: 'anonymous:subject' } },
    { key: commerceKeys.deliveryOrder('drop', '7'), data: { owner: '2'.repeat(32) } },
    { key: commerceKeys.deliveryOrder('drop', '8'), data: { owner: `${OTHER} ` } },
    { key: commerceKeys.deliveryOrder('drop', '9'), data: {} },
  ]);
  const dependencies = d1StaffDependencies(async () => Response.json({}), {
    verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
  });
  const env = { COMMERCE_DB: harness.db, OPS_DB: {} as D1Database };

  const first = await handleStaffReadRequest(
    tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, { pageSize: 2 }),
    env,
    ADMIN_DELIVERY_ORDER_OWNERS_PATH,
    {},
    dependencies,
  );
  assert.equal(first.response.status, 200);
  const firstPage = await first.response.json() as {
    owners: string[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  assert.deepEqual(firstPage.owners, [SYSTEM_OWNER, ADMIN]);
  assert.equal(firstPage.hasMore, true);
  assert.ok(firstPage.nextCursor);
  assert.deepEqual(
    JSON.parse(Buffer.from(firstPage.nextCursor, 'base64url').toString('utf8')),
    { v: 1, afterOwner: ADMIN },
  );

  const second = await handleStaffReadRequest(
    tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, { pageSize: 2, cursor: firstPage.nextCursor }),
    env,
    ADMIN_DELIVERY_ORDER_OWNERS_PATH,
    {},
    dependencies,
  );
  assert.equal(second.response.status, 200);
  const secondPage = await second.response.json() as {
    owners: string[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  assert.deepEqual(secondPage, { owners: [OTHER, OWNER], nextCursor: null, hasMore: false });
  assert.deepEqual([...firstPage.owners, ...secondPage.owners], [SYSTEM_OWNER, ADMIN, OTHER, OWNER]);
});

test('delivery-order owner pagination enforces v1 cursors and page-size bounds', async () => {
  const queryLimits: number[] = [];
  const dependencies = staffDependencies(
    async () => Response.json({}),
    () => ({
      notificationOutbox: new D1CommerceRepository(createCommerceD1()).notificationOutbox,
      queryShipmentHistoryPage: async () => assert.fail('Unexpected paged shipment query'),
      queryFulfillmentDuplicateFigures: async () => assert.fail('Unexpected duplicate figures query'),
      queryFulfillmentOrders: async () => [],
      countManualReviewCheckouts: async () => 0,
      queryManualReviewCheckouts: async () => [],
      queryDeliveryOrderOwners: async ({ limit }) => {
        queryLimits.push(limit);
        return [];
      },
    }),
    {
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    },
  );
  const env = { COMMERCE_DB: createCommerceD1(), OPS_DB: {} as D1Database };

  for (const body of [{}, { pageSize: 1 }, { pageSize: 500 }]) {
    const result = await handleStaffReadRequest(
      tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, body),
      env,
      ADMIN_DELIVERY_ORDER_OWNERS_PATH,
      {},
      dependencies,
    );
    assert.equal(result.response.status, 200);
    assert.deepEqual(await result.response.json(), { owners: [], nextCursor: null, hasMore: false });
  }
  assert.deepEqual(queryLimits, [201, 2, 501]);

  for (const pageSize of [0, 501]) {
    const result = await handleStaffReadRequest(
      tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, { pageSize }),
      env,
      ADMIN_DELIVERY_ORDER_OWNERS_PATH,
      {},
      dependencies,
    );
    assert.equal(result.response.status, 400);
  }
  assert.deepEqual(queryLimits, [201, 2, 501]);

  const cursors = [
    base64UrlJson({ path: 'drops/drop/deliveryOrders/1' }),
    base64UrlJson({ v: 2, afterOwner: OWNER }),
    base64UrlJson({ v: 1, afterOwner: OWNER, extra: true }),
    base64UrlJson({ v: 1, afterOwner: 'invalid' }),
    'not+base64url',
  ];
  for (const cursor of cursors) {
    const result = await handleStaffReadRequest(
      tokenRequest(ADMIN_DELIVERY_ORDER_OWNERS_PATH, { cursor }),
      env,
      ADMIN_DELIVERY_ORDER_OWNERS_PATH,
      {},
      dependencies,
    );
    assert.equal(result.response.status, 400, cursor);
    assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'invalid-argument');
  }
  assert.deepEqual(queryLimits, [201, 2, 501]);
});

test('delivery-order owner pagination bounds malformed candidates and stops after cancellation', async () => {
  const malformedOwner = (index: number) => {
    const suffix = (index + 1).toString(9).replace(/[0-8]/g, (digit) => String(Number(digit) + 1));
    return `${'2'.repeat(28)}${suffix.padStart(4, 'A')}`;
  };
  const invalidOwners = Array.from({ length: 8 }, (_, index) => malformedOwner(index)).sort();
  const candidates = [...invalidOwners, OWNER].sort();
  const queryLimits: number[] = [];
  const page = await staffReadTestHooks.loadDeliveryOrderOwners({
    pageSize: 1,
    repository: {
      queryDeliveryOrderOwners: async ({ limit, startAfterOwner }) => {
        queryLimits.push(limit);
        return candidates
          .filter((owner) => startAfterOwner === undefined || owner > startAfterOwner)
          .slice(0, limit);
      },
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(page, { owners: [OWNER], nextCursor: null, hasMore: false });
  assert.deepEqual(queryLimits, [2, 682]);

  const malformedCandidates = Array.from({ length: 2048 }, (_, index) => malformedOwner(index)).sort();
  const malformedQueryLimits: number[] = [];
  let fetchedCandidateCount = 0;
  await assert.rejects(
    staffReadTestHooks.loadDeliveryOrderOwners({
      pageSize: 1,
      repository: {
        queryDeliveryOrderOwners: async ({ limit, startAfterOwner }) => {
          malformedQueryLimits.push(limit);
          const result = malformedCandidates
            .filter((owner) => startAfterOwner === undefined || owner > startAfterOwner)
            .slice(0, limit);
          fetchedCandidateCount += result.length;
          return result;
        },
      },
      signal: new AbortController().signal,
    }),
    (error: unknown) => error instanceof ProfileReadError && error.code === 'unavailable',
  );
  assert.deepEqual(malformedQueryLimits, [2, 682, 682, 682]);
  assert.equal(fetchedCandidateCount, 2048);

  const controller = new AbortController();
  const reason = new Error('owner scan cancelled');
  let cancelledQueryCount = 0;
  await assert.rejects(
    staffReadTestHooks.loadDeliveryOrderOwners({
      pageSize: 1,
      repository: {
        queryDeliveryOrderOwners: async () => {
          cancelledQueryCount += 1;
          controller.abort(reason);
          return invalidOwners;
        },
      },
      signal: controller.signal,
    }),
    (error: unknown) => error === reason,
  );
  assert.equal(cancelledQueryCount, 1);
});

test('manual review rethrows client cancellation and retains server-timeout Stripe fallback', async () => {
  const env = {
    COMMERCE_DB: createCommerceD1(),
    STRIPE_SECRET_KEY: 'sk_test_primary',
    STRIPE_SECRET_KEY_LIVE: 'sk_live_primary',
  };
  const dependencies = (
    stripeStarted: () => void,
    timeoutMs: number,
  ): Parameters<typeof handleStaffReadRequest>[4] => fixtureStaffDependencies(
    async (input) => {
      if (String(input).includes('api.stripe.com')) {
        stripeStarted();
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json([{ document: manualReviewDocument() }]);
    },
    {
      timeoutMs,
      verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
    },
  );

  const controller = new AbortController();
  const reason = new Error('client disconnected');
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const request = new Request(
    tokenRequest(FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: 'card_nft_2' }),
    { signal: controller.signal },
  );
  const cancelled = handleStaffReadRequest(
    request,
    env,
    FULFILLMENT_MANUAL_REVIEW_PATH,
    {},
    dependencies(markStarted, 500),
  );
  await started;
  controller.abort(reason);
  await assert.rejects(cancelled, (error: unknown) => error === reason);

  const timedOut = await handleStaffReadRequest(
    tokenRequest(FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: 'card_nft_2' }),
    env,
    FULFILLMENT_MANUAL_REVIEW_PATH,
    {},
    dependencies(() => undefined, 5),
  );
  assert.equal(timedOut.response.status, 200);
  const payload = await timedOut.response.json() as { checkouts: Array<{ sessionId: string }> };
  assert.deepEqual(payload.checkouts.map((checkout) => checkout.sessionId), ['cs_test_review']);
});

test('staff commerce read routes use D1 without Commerce in d1 mode', async () => {
  const harness = createCommerceD1Harness();
  seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('card_nft_2', '7'),
    data: {
      buyerOrderShippedEmailState: 'pending',
      createdAt: Date.parse('2026-08-18T10:00:00.000Z'),
      deliveryId: 7,
      dropId: 'card_nft_2',
      items: [{ kind: 'box', refId: 3 }],
      owner: OWNER,
      processedAt: Date.parse('2026-08-18T11:00:00.000Z'),
      status: 'ready_to_ship',
    },
    processedAt: { seconds: Date.parse('2026-08-18T11:00:00.000Z') / 1000, nanos: 0 },
  });
  seedCommerceDocument(harness, {
    key: commerceKeys.stripeCheckout('card_nft_2', 'cs_test_review'),
    data: {
      manualRefundReviewRequired: true,
      owner: OWNER,
      quantity: 2,
      sessionId: 'cs_test_review',
      status: 'fulfillment_failed',
    },
  });
  const env = {
    COMMERCE_DB: harness.db,
    ADDRESS_DECRYPTION_SECRET: '',
    OPS_DB: {} as D1Database,
    STRIPE_SECRET_KEY: 'sk_test_primary',
  };
  let commerceCalls = 0;
  const providerFetch: typeof fetch = async (input) => {
    if (String(input).includes('commerce.googleapis.com')) {
      commerceCalls += 1;
      throw new Error('D1 route reached Commerce');
    }
    return Response.json({});
  };
  const staffDependencies = d1StaffDependencies(providerFetch, {
    loadProfileEmail: async () => 'owner@example.com',
    verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
  });
  const calls: Array<[StaffReadPath, unknown, Parameters<typeof handleStaffReadRequest>[4]]> = [
    [ADMIN_PROFILE_PATH, { ownerWallet: OWNER }, staffDependencies],
    [ADMIN_DELIVERY_ORDER_OWNERS_PATH, { pageSize: 2 }, staffDependencies],
    [FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2', limit: 2, cursor: null }, staffDependencies],
    [FULFILLMENT_MANUAL_REVIEW_PATH, { dropId: 'card_nft_2' }, staffDependencies],
  ];
  for (const [path, body, dependencies] of calls) {
    const result = await handleStaffReadRequest(tokenRequest(path, body), env, path, {}, dependencies);
    assert.equal(result.response.status, 200, path);
    const payload = await result.response.json();
    if (path === FULFILLMENT_ORDERS_PATH) {
      assert.doesNotMatch(JSON.stringify(payload), /buyerOrderShippedEmailState/);
    }
  }
  const repository = new D1CommerceRepository(harness.db);
  for (const state of ['queued', 'failed'] as const) {
    await repository.run(NOW_MS, (unit) => unit.replaceNotificationOutbox({
      parentPath: commerceKeys.deliveryOrder('card_nft_2', '7').path,
      family: 'shipped', dropId: 'card_nft_2', generation: crypto.randomUUID(), retryUntilMs: NOW_MS,
      entries: [{ kind: 'buyer_order_shipped', jobId: crypto.randomUUID(),
        idempotencyKey: 'card_nft_2:7:order_shipped', state }],
    }));
    const result = await handleStaffReadRequest(tokenRequest(FULFILLMENT_ORDERS_PATH, {
      dropId: 'card_nft_2', limit: 2, cursor: null,
    }), env, FULFILLMENT_ORDERS_PATH, {}, staffDependencies);
    const payload = await result.response.json() as { orders: Array<{ buyerOrderShippedEmailState?: string }> };
    assert.equal(payload.orders[0].buyerOrderShippedEmailState, state === 'failed' ? 'pending' : 'queued');
  }
  assert.equal(commerceCalls, 0);
});

test('D1 staff reads keep legacy pagination and opt into continuation through undated orders', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const seedOrder = (args: {
    deliveryId: number;
    dropId: string;
    nanos: number;
    owner: string;
    seconds: number;
    status: string;
  }) => seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder(args.dropId, String(args.deliveryId)),
    data: {
      createdAt: args.seconds * 1_000 - 500,
      deliveryId: args.deliveryId,
      dropId: args.dropId,
      items: [{ kind: 'box', refId: args.deliveryId }],
      owner: args.owner,
      processedAt: args.seconds * 1_000,
      status: args.status,
    },
    processedAt: { seconds: args.seconds, nanos: args.nanos },
  });
  seedOrder({ deliveryId: 1, dropId: 'card_nft_2', nanos: 1, owner: OWNER, seconds: 100, status: 'ready_to_ship' });
  seedOrder({ deliveryId: 2, dropId: 'card_nft_2', nanos: 2, owner: OTHER, seconds: 100, status: 'ready_to_ship' });
  seedOrder({ deliveryId: 3, dropId: 'card_nft_2', nanos: 0, owner: OWNER, seconds: 101, status: 'processing' });
  seedOrder({ deliveryId: 4, dropId: 'little_swag_boxes', nanos: 0, owner: OWNER, seconds: 102, status: 'ready_to_ship' });
  seedOrder({ deliveryId: 5, dropId: 'card_nft_2', nanos: 0, owner: OWNER, seconds: 103, status: 'failed' });
  seedOrder({ deliveryId: 6, dropId: 'card_nft_2', nanos: 2, owner: OWNER, seconds: 100, status: 'ready_to_ship' });

  const staffDependencies = d1StaffDependencies(async () => Response.json({}), {
    verifyIdentity: async () => ({ kind: 'staff-wallet' as const, wallet: ADMIN }),
  });
  const fulfillmentEnv = {
    COMMERCE_DB: harness.db,
    ADDRESS_DECRYPTION_SECRET: '',
    OPS_DB: {} as D1Database,
  };
  type Page = {
    orders: Array<{ deliveryId: number }>;
    nextCursor: { processedAt: { seconds: number; nanos: number } | null; id: string } | null;
  };
  const page = async (limit: number, cursor: Page['nextCursor'], includeUndated?: boolean): Promise<Page> => {
    const result = await handleStaffReadRequest(
      tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2', limit, cursor, includeUndated }),
      fulfillmentEnv,
      FULFILLMENT_ORDERS_PATH,
      {},
      staffDependencies,
    );
    assert.equal(result.response.status, 200);
    return await result.response.json() as Page;
  };
  let cursor: Page['nextCursor'] = null;
  for (const id of ['6', '2', '1']) {
    const result = await page(1, cursor);
    assert.deepEqual(result.orders.map((order) => order.deliveryId), [Number(id)]);
    assert.deepEqual(result.nextCursor, id === '1' ? null : { processedAt: { seconds: 100, nanos: 2 }, id });
    cursor = result.nextCursor;
  }
  const oldestCursor = { processedAt: { seconds: 100, nanos: 1 }, id: '1' };
  assert.deepEqual(await page(1, oldestCursor), { orders: [], nextCursor: null });

  for (const deliveryId of [7, 8, 9]) {
    seedCommerceDocument(harness, {
      key: commerceKeys.deliveryOrder('card_nft_2', String(deliveryId)),
      data: { deliveryId, owner: OWNER, status: 'ready_to_ship', items: [{ kind: 'box', refId: deliveryId }] },
    });
  }
  const mixedPage = await page(2, { processedAt: { seconds: 100, nanos: 2 }, id: '2' });
  assert.deepEqual(mixedPage.orders.map((order) => order.deliveryId), [1, 9]);
  assert.equal(mixedPage.nextCursor, null);
  const nullPage = await page(1, oldestCursor);
  assert.deepEqual(nullPage.orders.map((order) => order.deliveryId), [9]);
  assert.equal(nullPage.nextCursor, null);
  const nullTail = await page(5, oldestCursor);
  assert.deepEqual(nullTail.orders.map((order) => order.deliveryId), [9, 8, 7]);
  assert.equal(nullTail.nextCursor, null);

  const mixed = await page(2, { processedAt: { seconds: 100, nanos: 2 }, id: '2' }, true);
  assert.deepEqual(mixed.orders.map(order => order.deliveryId), [1, 9]);
  assert.deepEqual(mixed.nextCursor, { processedAt: null, id: '9' });
  const undated = await page(1, mixed.nextCursor, true);
  assert.deepEqual(undated.orders.map(order => order.deliveryId), [8]);
  assert.deepEqual(undated.nextCursor, { processedAt: null, id: '8' });
  const last = await page(1, undated.nextCursor, true);
  assert.deepEqual(last.orders.map(order => order.deliveryId), [7]);
  assert.equal(last.nextCursor, null);
});

test('staff reads withhold the entire page if the repository repeats the requested cursor', async () => {
  const dropId = 'card_nft_2';
  const order = {
    name: 'projects/mons-shop/databases/(default)/documents/drops/card_nft_2/deliveryOrders/7',
    fields: {
      processedAt: { timestampValue: '1970-01-01T00:01:40Z' }, deliveryId: integerValue(7),
      owner: stringValue(OWNER), status: stringValue('ready_to_ship'),
    },
  };
  const sessionId = 'cs_test_review';
  const cases = [
    { path: FULFILLMENT_ORDERS_PATH, document: order, cursor: { processedAt: { seconds: 100, nanos: 0 }, id: '7' } },
    { path: FULFILLMENT_MANUAL_REVIEW_PATH, document: manualReviewDocument(), cursor: {
      version: 1, dropId, sortAtMs: 0, sessionId, documentPath: commerceKeys.stripeCheckout(dropId, sessionId).path,
    } },
  ] as const;
  for (const { path, document, cursor } of cases) {
    const result = await handleStaffReadRequest(
      tokenRequest(path, { dropId, cursor, limit: 1 }), { COMMERCE_DB: {} as D1Database }, path, {},
      fixtureStaffDependencies(async () => Response.json([{ document }, { document }])),
    );
    assert.equal(result.response.status, 500, path);
    const response = await result.response.text();
    assert.equal(JSON.parse(response).error.code, 'internal');
    assert.ok(!response.includes(OWNER) && !response.includes(sessionId));
  }
});

test('fulfillment routes reject invalid pagination before accessing data', async () => {
  const cursor = { processedAt: { seconds: 100, nanos: 1 }, id: '1' };
  const invalidCursors = [
    {},
    { ...cursor, id: '' },
    { ...cursor, id: '1'.repeat(129) },
    { ...cursor, processedAt: null },
    { ...cursor, processedAt: { seconds: -1, nanos: 1 } },
    { ...cursor, processedAt: { seconds: 1.5, nanos: 1 } },
    { ...cursor, processedAt: { seconds: 100, nanos: -1 } },
    { ...cursor, processedAt: { seconds: 100, nanos: 1_000_000_000 } },
    { ...cursor, extra: true },
    { ...cursor, processedAt: { ...cursor.processedAt, extra: true } },
  ];
  for (const pagination of [
    ...invalidCursors.map((value) => ({ cursor: value })),
    ...[0, -1, 1.5, 1001].map((limit) => ({ limit })),
    { includeUndated: 'true' },
    { includeUndated: false, cursor: { id: '1', processedAt: null } },
    { includeUndated: true, cursor: { id: '', processedAt: null } },
  ]) {
    const result = await handleStaffReadRequest(
      tokenRequest(FULFILLMENT_ORDERS_PATH, { dropId: 'card_nft_2', ...pagination }),
      { COMMERCE_DB: {} as D1Database },
      FULFILLMENT_ORDERS_PATH,
      {},
      staffDependencies(async () => assert.fail('Invalid pagination must not contact a provider'),
        () => assert.fail('Invalid pagination must not access Commerce')),
    );
    assert.equal(result.response.status, 400);
    assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'invalid-argument');
  }
});
