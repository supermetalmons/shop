import assert from 'node:assert/strict';
import test from 'node:test';
import { ethereumRouteDefinitions } from '../../cloud/workers/api/src/ethereumRouteDefinitions.ts';
import { ApiResponseError, validatedResult } from '../../cloud/workers/api/src/httpResponse.ts';
import { ethereumPublicRoutes as routes } from '../../shared/api/ethereumPublic.ts';
import { ETHEREUM_API_PATHS, type EthereumStats } from '../../shared/ethereum/api.ts';
import { ETHEREUM_CHECKOUT_PATHS } from '../../shared/ethereum/checkout.ts';
import { resolveEthereum111kConfig } from '../../shared/ethereum/config.ts';
import { ETHEREUM_OWNER_HATCHING_PATHS } from '../../shared/ethereum/ownerHatching.ts';
import { ethereumAssetId } from '../../shared/ethereum/protocol.ts';
import { ETHEREUM_REVEAL_PATHS } from '../../shared/ethereum/reveal.ts';
import { ethereumApi } from '../../src/ethereum/api.ts';
import { requestEthereumRoute } from '../../src/ethereum/request.ts';
import { ethereumApiWorker, testCollection } from '../helpers/ethereumApiWorker.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

const config = resolveEthereum111kConfig(testCollection);
const owner = '0x' + '2'.repeat(40);
const transactionHash = '0x' + 'ab'.repeat(32);

test('every Ethereum path has the expected HTTP methods, including both address contracts', () => {
  const { config, stats, relics, inventory, metadata, profile, addresses, shipments } = ETHEREUM_API_PATHS;
  const reads = new Set<string>([config, stats, relics, inventory, metadata, profile, addresses, shipments,
    ETHEREUM_CHECKOUT_PATHS.status, ETHEREUM_OWNER_HATCHING_PATHS.ready]);
  const paths = [ETHEREUM_API_PATHS, ETHEREUM_CHECKOUT_PATHS, ETHEREUM_REVEAL_PATHS, ETHEREUM_OWNER_HATCHING_PATHS]
    .flatMap(group => Object.values(group));
  assert.deepEqual([...ethereumRouteDefinitions.keys()].sort(), paths.sort());
  for (const path of paths) {
    const expected = path === addresses ? ['GET', 'POST'] : reads.has(path) ? ['GET'] : ['POST'];
    assert.deepEqual(ethereumRouteDefinitions.get(path)?.methods, expected, path);
  }
});

test('storefront config and cached statistics reach the client through the Worker without a provider read', async t => {
  const { env } = ethereumApiWorker(t);
  env.ETHEREUM_111K_CONTRACT_ADDRESS = '';
  const disabled = await ethereumApi.config();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.contractAddress, null);
  env.ETHEREUM_111K_CONTRACT_ADDRESS = testCollection.contractAddress;
  const stats: EthereumStats = {
    ...testCollection, owner: null, allocatedCrates: 0, warehousesMinted: 0, relicsAllocated: 0, relicsMinted: 0,
    publicRelicsMinted: 0, artworksMinted: 0, cratePriceWei: config.cratePriceWei, warehousePriceWei: config.warehousePriceWei,
    saleActive: true, remainingCrates: 5555, remainingWarehouses: 505, remainingRelics: 0,
    discountMerkleRoot: '0x' + '0'.repeat(64), discountCratePriceWei: '0', discountAllowance: 1, discountUsed: 0,
  };
  env.ETHEREUM_PUBLIC_READ_CACHE = { getByName: () => ({
    storefrontStats: async () => ({ ok: true, value: { value: stats, expiresAtMs: Date.now() + 1000 } }),
    stats: async () => assert.fail('Unexpected collection read'),
    ownerIds: async () => assert.fail('Unexpected inventory read'),
  }) };
  assert.deepEqual(await ethereumApi.stats(config, null), stats);
  stats.discountAllowance = 0;
  t.mock.method(console, 'error', () => undefined);
  await assert.rejects(ethereumApi.stats(config, null), { status: 503, code: 'unavailable' });
});

test('inventory and confirmations match each token to its onchain kind and display number', async t => {
  const request = { ...testCollection, owner, cursor: null };
  const confirm = { ...testCollection, transactionHash };
  const items = ([
    ['artwork', 1, '1'], ['crate', 1, '111112'], ['warehouse', 1, '116667'], ['relic', 1, '117172'],
    ['artwork_receipt', 222222, '1222222'], ['crate_receipt', 1, '2000001'], ['relic_receipt', 18, '3000018'],
  ] as const).map(([kind, displayId, tokenId]) => ({
    ...testCollection, owner, tokenId, kind, displayId, id: ethereumAssetId(config.chainId, testCollection.contractAddress, tokenId),
    name: kind, image: 'https://example.org/a.png',
  }));
  const page = { items, observedBlock: 1, nextCursor: null };
  const result = { status: 'confirmed' as const, items, burnedTokenIds: [], confirmations: 3 };
  let response: unknown;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(response));
  response = validatedResult(routes.inventory, request, page);
  assert.deepEqual((await ethereumApi.inventory(config, owner, null)).items, items);
  response = validatedResult(routes.transactionsConfirm, confirm, result);
  assert.deepEqual((await ethereumApi.confirm(transactionHash, config, owner)).items, items);
  for (const item of [{ ...items[0], displayId: 2 }, { ...items[0], kind: 'crate' as const }]) {
    const badPage = { ...page, items: [item] };
    response = badPage;
    assert.throws(() => validatedResult(routes.inventory, request, badPage), ApiResponseError);
    await assert.rejects(ethereumApi.inventory(config, owner, null), /invalid response/);
    const badResult = { ...result, items: [item] };
    response = badResult;
    assert.throws(() => validatedResult(routes.transactionsConfirm, confirm, badResult), ApiResponseError);
    await assert.rejects(ethereumApi.confirm(transactionHash, config, owner), /invalid response/);
  }
});

test('supplemental inventory accepts only a subset of the requested IDs and cannot advance pagination', async t => {
  const expectedTokenIds = ['0x1', '2'];
  const request = { ...testCollection, owner, cursor: null, expectedTokenIds, expectedOnly: true };
  const item = { ...testCollection, owner, tokenId: '1', kind: 'artwork' as const, displayId: 1,
    id: ethereumAssetId(config.chainId, testCollection.contractAddress, '1'), name: 'Artwork', image: 'https://example.org/a.png' };
  const other = { ...item, tokenId: '3', displayId: 3, id: ethereumAssetId(config.chainId, testCollection.contractAddress, '3') };
  const page = { items: [item], observedBlock: 1, nextCursor: null };
  let response: unknown;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(response));
  const read = () => ethereumApi.inventory(config, owner, null, undefined, expectedTokenIds, { expectedOnly: true });
  for (const items of [[], [item]]) {
    response = validatedResult(routes.inventory, request, { ...page, items });
    assert.deepEqual((await read()).items, items);
  }
  for (const bad of [{ ...page, nextCursor: 'more' }, { ...page, items: [other] }, { ...page, items: [item, item] }]) {
    response = bad;
    assert.throws(() => validatedResult(routes.inventory, request, bad), ApiResponseError);
    await assert.rejects(read(), /invalid response/);
  }
});

test('mixed-case collection selectors match the returned scope, inventory items and logs', () => {
  const contractAddress = '0x' + 'ab'.repeat(20);
  const scope = { chainId: config.chainId, contractAddress, deploymentId: 'test-sepolia', dropId: config.dropId, catalogRevision: 1 };
  const selected = { ...scope, contractAddress: '0x' + 'Ab'.repeat(20), scoped: true };
  const item = { chainId: config.chainId, contractAddress, owner, kind: 'crate', displayId: 1, tokenId: '111112',
    id: ethereumAssetId(config.chainId, contractAddress, '111112'), name: 'Crate', image: 'https://example.org/crate.png' };
  const page = { ...scope, items: [item], observedBlock: 1, nextCursor: null };
  const confirmation = { ...scope, items: [item], status: 'confirmed', confirmations: 1, burnedTokenIds: [],
    logs: [{ address: contractAddress, data: '0x', topics: [], transactionHash }] };
  assert.deepEqual(routes.inventory.decode(page, { ...selected, owner, cursor: null }), page);
  assert.deepEqual(routes.transactionsConfirm.decode(confirmation, { ...selected, transactionHash }), confirmation);
});

test('inventory and confirmations reject mismatched identities, invalid nested traits and repeated cursors on either side', async t => {
  const request = { ...testCollection, owner, cursor: 'first' };
  const item = { ...testCollection, owner, tokenId: '1', kind: 'artwork' as const, displayId: 1,
    id: ethereumAssetId(config.chainId, testCollection.contractAddress, '1'), name: 'Artwork', image: 'https://example.org/a.png' };
  const page = { items: [item], observedBlock: 1, nextCursor: 'next' };
  const confirm = { ...testCollection, transactionHash };
  const result = { status: 'confirmed' as const, items: [item], burnedTokenIds: [], confirmations: 3,
    logs: [{ address: item.contractAddress, data: '0x', topics: [], transactionHash }] };
  let response: unknown;
  const fetch = mockMethod(t, globalThis, 'fetch', async () => Response.json(response));
  await assert.rejects(requestEthereumRoute(routes.transactionsConfirm, confirm), /method/);
  assert.equal(fetch.mock.callCount(), 0);
  for (const bad of [{ ...page, nextCursor: 'first' }, { ...page, items: [{ ...item, owner: item.contractAddress }] },
    { ...page, items: [{ ...item, id: 'other' }] }]) {
    response = bad;
    assert.throws(() => validatedResult(routes.inventory, request, bad), ApiResponseError);
    await assert.rejects(ethereumApi.inventory(config, owner, 'first'), /invalid response/);
  }
  response = { ...page, items: [{ ...item, attributes: [{ trait_type: 'seed', value: { rawJSON: '2' } }] }] };
  assert.throws(() => routes.inventory.decode(response, request), /invalid response/);
  await assert.rejects(ethereumApi.inventory(config, owner, 'first'), /invalid response/);
  const wrong = { ...result, logs: [{ ...result.logs[0], transactionHash: '0x' + 'cb'.repeat(32) }] };
  response = wrong;
  assert.throws(() => validatedResult(routes.transactionsConfirm, confirm, wrong), ApiResponseError);
  await assert.rejects(ethereumApi.confirm(transactionHash, config, owner), /invalid response/);
  response = validatedResult(routes.transactionsConfirm, confirm, result);
  assert.deepEqual((await ethereumApi.confirm(transactionHash, config, owner)).items, [item]);
});

test('empty inventory and pending confirmations preserve scoped identity and reject partial or foreign collections', async t => {
  const scope = { ...testCollection, deploymentId: 'test-sepolia', dropId: config.dropId, catalogRevision: 4 };
  const selected = { ...config, deploymentId: scope.deploymentId, catalogRevision: 3 };
  const inventory = { items: [], nextCursor: null, observedBlock: 1 };
  const pending = { status: 'pending' as const, confirmations: 0, items: [], burnedTokenIds: [] };
  const pageRequest = { ...selected, owner, cursor: null };
  const confirmation = { ...selected, transactionHash };
  let payload: unknown;
  mockMethod(t, globalThis, 'fetch', async () => Response.json(payload));
  const page = () => ethereumApi.inventory(selected, owner, null);
  const confirm = () => ethereumApi.confirm(transactionHash, selected, owner);

  payload = { ...inventory, ...scope };
  assert.deepEqual(await page(), payload);
  payload = { ...pending, ...scope };
  assert.deepEqual(await confirm(), payload);
  for (const change of [{ chainId: 1 }, { contractAddress: owner }, { deploymentId: 'another' },
    { dropId: 'other' }, { catalogRevision: -1 }, { deploymentId: null }]) {
    payload = { ...inventory, ...scope, ...change };
    await assert.rejects(page(), /invalid response/);
    payload = { ...pending, ...scope, ...change };
    await assert.rejects(confirm(), /invalid response/);
  }
  for (const key of Object.keys(scope)) {
    const partial = Object.fromEntries(Object.entries(scope).filter(([field]) => field !== key));
    assert.equal(routes.inventory.decode({ ...inventory, ...partial }, pageRequest), null);
    assert.equal(routes.transactionsConfirm.decode({ ...pending, ...partial }, confirmation), null);
  }

  const legacy = { ...inventory, deploymentId: scope.deploymentId, catalogRevision: 4 };
  assert.deepEqual(routes.inventory.decode(legacy, pageRequest), legacy);
  assert.deepEqual(routes.transactionsConfirm.decode(pending, confirmation), pending);
  assert.equal(routes.inventory.decode(legacy, { ...pageRequest, scoped: true }), null);
  assert.equal(routes.transactionsConfirm.decode(pending, { ...confirmation, scoped: true }), null);
});
