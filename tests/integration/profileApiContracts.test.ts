import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { createProfileApiClient } from '../../src/api/profile.ts';
import type { AuthenticatedApiPath } from '../../shared/api/contracts.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';
import { DMX_CHECKOUT_GUEST_HEADER, DMX_MAINNET_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe.ts';
import { stripeCheckoutAnonymousOwnerId } from '../../shared/checkoutIdentity.ts';
import { commerceKeys } from '../../cloud/workers/api/src/commerceRepository.ts';
import { DMX_STRIPE_HISTORY_PATH, handleDmxStripeHistory } from '../../cloud/workers/api/src/dmxStripeHistory.ts';
import { handleProfileLifecycleRequest, PROFILE_RECONCILE_PATH, SOLANA_AUTH_PATH } from '../../cloud/workers/api/src/profileLifecycle.ts';
import {
  ANONYMOUS_STRIPE_DELIVERY_HISTORY_PATH, handleProfileReadRequest, PROFILE_SHIPMENTS_PATH,
  PROFILE_STATE_PATH, SHIPMENT_PRESENCE_PATH,
} from '../../cloud/workers/api/src/profileReads.ts';
import { handleProfileWriteRequest, PROFILE_ADDRESSES_PATH } from '../../cloud/workers/api/src/profileWrites.ts';
import { ADMIN_DELIVERY_ORDER_OWNERS_PATH, ADMIN_PROFILE_PATH, handleStaffReadRequest } from '../../cloud/workers/api/src/staffReads.ts';
import { createCommerceD1Harness, d1Database, seedCommerceDocuments } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/opsTestDatabase.ts';
import { ADDRESS_ID, d1Dependencies, request } from '../../cloud/workers/api/test/profileWriteTestSupport.ts';
import { ADMIN, NOW_MS, UID } from '../../cloud/workers/api/test/readTestFixtures.ts';

test('the Worker rejects mismatched or private saved address data before sending a success response', async t => {
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const address = { id: ADDRESS_ID, encrypted: 'cipher', country: 'US', hint: '10…01' };
  for (const patch of [{ id: 'X'.repeat(20) }, { encrypted: 'another-cipher' }, { wallet: ADMIN }]) {
    const saveProfileAddress = t.mock.fn(async () => ({ ...address, ...patch }));
    const { response } = await handleProfileWriteRequest(
      request(PROFILE_ADDRESSES_PATH, address), { COMMERCE_DB: commerce.db }, PROFILE_ADDRESSES_PATH, {},
      d1Dependencies(async () => assert.fail('Unexpected provider call'), { saveProfileAddress }),
    );
    assert.equal(saveProfileAddress.mock.callCount(), 1);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { ok: false, error: { code: 'internal', message: 'Profile request failed.' } });
  }
});

test('profile clients decode Worker responses across sign-in, saved addresses and shipment lookups', async t => {
  const commerce = createCommerceD1Harness();
  const ops = createOpsTestDatabase();
  t.after(() => { commerce.database.close(); ops.close(); });
  const env = { COMMERCE_DB: commerce.db, OPS_DB: d1Database(ops) };
  const nowMs = () => NOW_MS;
  const guest = { nowMs, verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: UID }) };

  function dispatch(path: AuthenticatedApiPath, request: Request) {
    switch (path) {
      case SOLANA_AUTH_PATH:
      case PROFILE_RECONCILE_PATH:
        return handleProfileLifecycleRequest(request, env, path, {}, guest);
      case PROFILE_ADDRESSES_PATH:
        return handleProfileWriteRequest(request, env, path, {}, guest);
      case PROFILE_STATE_PATH:
      case PROFILE_SHIPMENTS_PATH:
      case SHIPMENT_PRESENCE_PATH:
      case ANONYMOUS_STRIPE_DELIVERY_HISTORY_PATH:
        return handleProfileReadRequest(request, env, path, {}, guest);
      case DMX_STRIPE_HISTORY_PATH:
        assert.equal(request.headers.get(DMX_CHECKOUT_GUEST_HEADER), UID);
        return handleDmxStripeHistory(request, env, {}, guest);
      case ADMIN_PROFILE_PATH:
      case ADMIN_DELIVERY_ORDER_OWNERS_PATH:
        return handleStaffReadRequest(request, env, path, {}, {
          nowMs, verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: ADMIN }),
        });
      default: assert.fail(`Unexpected profile route ${path}`);
    }
  }

  const id = 'AbCdEfGhIjKlMnOpQrSt';
  const client = createProfileApiClient({
    createProfileAddressId: () => id,
    callProfileApi: workerApiCall({ authSubject: UID }, dispatch),
  });

  assert.equal((await client.loadProfileStateFromServer()).sessionWallet, null);
  const keys = nacl.sign.keyPair();
  const wallet = bs58.encode(keys.publicKey);
  const message = `Sign in to mons.shop as ${wallet}\nDomain: mons.shop\nTimestamp: ${new Date(NOW_MS).toISOString()}\nSession: ${UID}`;
  const signature = nacl.sign.detached(new TextEncoder().encode(message), keys.secretKey);
  assert.deepEqual(await client.solanaAuth(wallet, message, signature), { wallet });
  assert.deepEqual(await client.reconcileProfileState(), { mergedStripeDeliveryOrders: 0 });
  const email = 'owner@example.com';
  assert.deepEqual(await client.saveEncryptedAddress('cipher', 'United States', '10…01', email), {
    id, encrypted: 'cipher', country: 'United States', countryCode: 'US', hint: '10…01', email,
  });

  const owner = stripeCheckoutAnonymousOwnerId(UID);
  const selected = { dropId: 'card_nft_2', deliveryId: 1 };
  const data = { status: 'ready_to_ship', items: [{ kind: 'box', refId: 1 }], createdAt: NOW_MS };
  seedCommerceDocuments(commerce, [
    { key: commerceKeys.deliveryOrder(selected.dropId, '1'), data: { ...data, owner: wallet } },
    { key: commerceKeys.deliveryOrder(DMX_MAINNET_STRIPE_DROP_ID, '2'), data: { ...data, owner } },
  ]);
  const page = await client.getProfileShipments(wallet);
  assert.deepEqual(page.orders.map(order => order.deliveryId), [1]);
  const state = await client.loadProfileStateFromServer();
  assert.deepEqual(state.profile, { status: 'ready', value: { wallet, email } });
  assert.deepEqual(state.shipments, { status: 'ready', value: page.orders });
  assert.deepEqual(await client.getShipmentPresence({ scope: 'wallet', expectedWallet: wallet, deliveries: [selected] }),
    { stripeSessionIds: [], deliveries: [selected] });
  const anonymous = await client.getAnonymousStripeDeliveryHistory();
  assert.deepEqual(anonymous.orders.map(order => order.deliveryId), [2]);
  assert.deepEqual(await client.getDmxStripeDeliveryHistory({}, 1, UID), anonymous);
  assert.deepEqual(await client.getDmxStripeDeliveryHistory({}, 11155111, UID), { orders: [], nextCursor: null });
  assert.deepEqual((await client.getAdminProfileView(wallet)).profile, { wallet, email, orders: page.orders });
  assert.deepEqual(await client.listDeliveryOrderOwners(), { owners: [wallet], nextCursor: null, hasMore: false });
});
