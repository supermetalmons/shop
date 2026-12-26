import assert from 'node:assert/strict';
import test from 'node:test';
import { commerceKeys, D1CommerceRepository } from '../../cloud/workers/api/src/commerceRepository.ts';
import { seedCommerceDocuments } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { ethereumProfileRoutes as routes } from '../../shared/api/ethereumProfile.ts';
import type { EthereumSession } from '../../shared/ethereum/api.ts';
import { ethereumSignerAddress, personalMessageHash, signDigest } from '../../shared/ethereum/crypto.ts';
import { ethereumProfileApi as client } from '../../src/ethereum/profileApi.ts';
import { requestEthereumRoute } from '../../src/ethereum/request.ts';
import { ethereumApiWorker, testCollection } from '../helpers/ethereumApiWorker.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

const scope = { chainId: testCollection.chainId, dropId: '111k_devnet' } as const;
const address = { id: 'A'.repeat(20), encrypted: 'ciphertext', country: 'United States', hint: '', email: 'buyer@example.com' };
const order = { dropId: scope.dropId, deliveryId: 1, status: 'ready_to_ship', items: [{ kind: 'box', refId: 4 }] };

test('Ethereum profile routes round-trip sign-in, saved addresses, shipment pages and logout through the Worker', async t => {
  const { commerce, env } = ethereumApiWorker(t);
  const key = '12'.repeat(32);
  const wallet = ethereumSignerAddress(key);
  const challenge = await client.challenge(wallet, scope);
  const session = await client.verify(challenge.challengeId, signDigest(key, personalMessageHash(challenge.message)));
  assert.equal(session.address, wallet);
  assert.equal(session.dropId, scope.dropId);
  assert.equal(session.chainId, scope.chainId);
  assert.deepEqual(await client.profile(session), { wallet, addresses: [] });
  const saved = await client.saveAddress(address, session);
  assert.deepEqual(saved.address, { ...address, countryCode: 'US' });
  const profile = { wallet, email: address.email, addresses: [saved.address] };
  assert.deepEqual(await client.profile(session), profile);
  assert.deepEqual(await requestEthereumRoute(routes.addresses, { address: wallet }, { session }), profile);
  seedCommerceDocuments(commerce, [1, 2].map(id => ({
    key: commerceKeys.deliveryOrder(scope.dropId, String(id)),
    data: { ...order, deliveryId: id, createdAt: id, owner: wallet, source: 'ethereum',
      chainId: scope.chainId, contractAddress: env.ETHEREUM_111K_CONTRACT_ADDRESS },
  })));
  const first = await client.shipments(session, undefined, { limit: 1 });
  assert.equal(first.orders[0].deliveryId, 2);
  assert.ok(first.nextCursor);
  const last = await client.shipments(session, undefined, { cursor: first.nextCursor });
  assert.deepEqual(last, { orders: [{ ...order, createdAt: 1 }], nextCursor: null });
  mockMethod(t, D1CommerceRepository.prototype, 'queryShipmentHistoryPage', async () => ({
    orders: [{ ...order, dropId: 'other' }], nextCursor: null,
  }));
  t.mock.method(console, 'error', () => undefined);
  await assert.rejects(client.shipments(session), { status: 503, code: 'unavailable' });
  assert.deepEqual(await requestEthereumRoute(routes.authLogout, {}, { session, body: {} }), { ok: true });
  await assert.rejects(client.profile(session), { status: 401 });
});

test('Ethereum clients reject mismatched identity and malformed nested address or shipment results', async t => {
  const session: EthereumSession = { ...scope, address: '0x' + '1'.repeat(40), token: 'opaque', expiresAtMs: 2_000_000_000_000 };
  let payload: unknown;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(payload));
  payload = { challengeId: 'challenge', message: '', expiresAtMs: session.expiresAtMs };
  await assert.rejects(client.challenge(session.address, scope), /invalid response/);
  payload = { ...session, chainId: 1 };
  await assert.rejects(client.verify('challenge', 'signature'), /invalid response/);
  for (const profile of [
    { wallet: '0x' + '2'.repeat(40), addresses: [] },
    { wallet: session.address, addresses: [{ ...address, hint: false }] },
    { wallet: session.address, addresses: [{ ...address, wallet: session.address }] },
  ]) {
    payload = profile;
    await assert.rejects(client.profile(session), /invalid response/);
  }
  for (const patch of [{ id: 'B'.repeat(20) }, { encrypted: 'other' }, { email: false }]) {
    payload = { address: { ...address, ...patch } };
    await assert.rejects(client.saveAddress(address, session), /invalid response/);
  }
  for (const patch of [{ dropId: 'other' }, { items: [...order.items, { kind: 'box', refId: -1 }] }, { createdAt: '1' }]) {
    payload = { orders: [{ ...order, ...patch }] };
    await assert.rejects(client.shipments(session), /invalid response/);
  }
});
