import assert from 'node:assert/strict';
import test from 'node:test';
import { apiResponse, ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { browserSessionRoutes } from '../../shared/api/browserSession.ts';
import { dmxSaleRoutes as routes, DmxInvalidConfig } from '../../shared/api/dmxSale.ts';
import { DMX_MAINNET_COLLECTION, type DmxSaleConfig } from '../../shared/ethereum/dmxSale.ts';
import { fetchDmxInventory, fetchDmxSaleConfig } from '../../src/ethereum/dmxSale.ts';
import { requestEthereumRoute } from '../../src/ethereum/request.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

const wallet = '0x' + 'ab'.repeat(20);
const controllerAddress = '0x' + 'cd'.repeat(20);
const blockHash = '0x' + 'ef'.repeat(32);
const sale: DmxSaleConfig = {
  chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress,
  priceWei: '100', remaining: 499, saleOpen: true, maxQuantity: 15, v3: true, storefrontVisible: true,
};

test('DMX sale config validates the network, collection and Stripe amount on both sides', async t => {
  const route = routes[1].config;
  const read = () => fetchDmxSaleConfig(new AbortController().signal, 1);
  let result = apiResponse(route, undefined, sale);
  mockMethod(t, globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(String(input)).pathname, route.path);
    assert.equal(options?.method, 'GET');
    return result;
  });
  assert.deepEqual(await read(), sale);
  for (const invalid of [
    { ...sale, chainId: 11155111 as const }, { ...sale, controllerAddress: null }, { ...sale, collectionAddress: wallet },
    { ...sale, stripeCheckout: { enabled: true, unitAmountCents: 49 } },
  ]) {
    assert.throws(() => validatedResult(route, undefined, invalid), ApiResponseError);
    result = Response.json(invalid);
    await assert.rejects(read(), DmxInvalidConfig);
  }
});

test('DMX inventory validates the requested subset and keeps legacy hashless pages browser-only', async t => {
  const page = { items: [{ tokenId: 7 }], observedBlock: 5, nextCursor: null, observedBlockHash: blockHash };
  const input = { cursor: null, expectedOnly: true, expectedIds: [7] };
  const route = routes[1].inventory;
  const signal = new AbortController().signal;
  let result = apiResponse(route, input, page);
  mockMethod(t, globalThis, 'fetch', async () => result);
  const read = () => fetchDmxInventory(wallet, [7], signal, 1);
  assert.deepEqual(await read(), { ids: [7], observedBlock: 5 });
  const legacy = { ...page, observedBlockHash: undefined };
  assert.throws(() => validatedResult(route, input, legacy), ApiResponseError);
  result = Response.json(legacy);
  assert.deepEqual(await read(), { ids: [7], observedBlock: 5 });
  for (const invalid of [{ ...page, nextCursor: 'extra' }, { ...page, items: [{ tokenId: 8 }] }]) {
    assert.throws(() => validatedResult(route, input, invalid), ApiResponseError);
    assert.equal(route.decode(invalid, { ...input, allowLegacyPage: true }), null);
  }
});

test('a hidden DMX storefront stays unavailable to callers requesting a discount quote', async t => {
  const route = routes[1].discounts;
  const hidden = { ...sale, v3: undefined, controllerAddress: null, saleOpen: false, storefrontVisible: false };
  const scope = { wallet, config: sale };
  const quote = { controllerAddress, wallet, chainId: 1, blockHash, blockNumber: 5,
    priceWei: sale.priceWei, remaining: 499, revision: '1', allowance: 0, used: 0, offers: [] };
  let response = apiResponse(route, { hidden: true }, hidden);
  mockMethod(t, globalThis, 'fetch', async () => response);
  const read = () => requestEthereumRoute(route, scope, { query: new URLSearchParams({ wallet }) });
  await assert.rejects(read(), /invalid response/);
  response = apiResponse(route, scope, quote);
  assert.deepEqual(await read(), quote);
  assert.equal(route.decode({ ...quote, globalRemaining: null }, scope), null);
  assert.equal(route.decode({ ...quote, offers: [null] }, scope), null);
  for (const invalid of [{ ...quote, wallet: controllerAddress }, { ...quote, priceWei: '90' }]) {
    assert.throws(() => validatedResult(route, scope, invalid), ApiResponseError);
    response = Response.json(invalid);
    await assert.rejects(read(), /invalid response/);
  }
});

test('DMX guest and anonymous session responses agree on subject format and expiration', () => {
  const now = 1000;
  const session = { subject: 'anon:' + crypto.randomUUID(), refreshedAt: now, expiresAt: now + 100 };
  for (const route of Object.values(browserSessionRoutes)) {
    assert.deepEqual(validatedResult(route, now, session), session);
    assert.equal(route.decode(session, session.expiresAt), null);
    assert.throws(() => validatedResult(route, now, { ...session, subject: wallet }), ApiResponseError);
    assert.equal(route.decode({ ...session, refreshedAt: '1000' }, now), null);
  }
});
