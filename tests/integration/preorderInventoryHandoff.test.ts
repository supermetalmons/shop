import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import { PreorderStore, publicPreorder } from '../../cloud/workers/api/src/preorderStore.ts';
import { createCommerceD1Harness } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { getPreorderConfig, preorderMetadataUri, PREORDER_RESERVATION_TTL_MS } from '../../shared/preorders.ts';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { loadInventoryQuery } from '../../src/lib/inventoryQuery.ts';
import { mergePreorderInventory, unresolvedPreorderInventoryAssets } from '../../src/lib/preorderInventory.ts';
import { listPreorderRecoveries, resolvePreorderInventoryAssets, upsertPreorderRecovery } from '../../src/lib/preorderRecovery.ts';
import { installBrowserLocks } from '../helpers/browserLocks.ts';

const { handlePost } = await import(new URL('../../cloud/workers/api/src/shopInventory.ts', import.meta.url).href);
const { defaultDependencies } = await import(new URL('../../cloud/workers/api/src/publicRouteSupport.ts', import.meta.url).href);
type ProviderFetch = typeof fetch;

const assetId = (seed: string) => bs58.encode(createHash('sha256').update(seed).digest());
const rpcResult = (id: string | number, result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
const quietDependencies = (providerFetch: ProviderFetch) => ({ ...defaultDependencies,
  providerFetch, randomUint32: () => 0, sleep: async () => {}, log: () => {} });
const env = (db: D1Database) => ({ COMMERCE_DB: db,
  HELIUS_API_KEY: 'test-key', PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) } });
const request = (pathname: string, body: unknown) => new Request(`https://api.mons.shop${pathname}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' }, body: JSON.stringify(body),
});
async function handleRequest(request: Request, environment: ReturnType<typeof env>, dependencies: ReturnType<typeof quietDependencies>): Promise<Response> {
  return (await handlePost(request, environment, '/inventory', dependencies, {
    upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0,
  })).response;
}
function rpcCursorSearchResult(body: { id: string | number; params: { cursor?: string; limit: number } }, items: unknown[]) {
  const pageItems = body.params.cursor ? [] : items;
  return rpcResult(body.id, { limit: body.params.limit, total: pageItems.length,
    ...(pageItems.length ? { cursor: 'preorder-search' } : {}), items: pageItems });
}
function preorderInventoryAccount(preorderId: string, id: number, owner: string) {
  const config = getPreorderConfig(preorderId)!;
  const string = (value: string) => {
    const bytes = Buffer.from(value), size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  const data = Buffer.concat([Buffer.from([1]), Buffer.from(bs58.decode(owner)), Buffer.from([2]),
    Buffer.from(bs58.decode(config.collection)), string(`Preorder #${id}`), string(preorderMetadataUri(config, id)), Buffer.from([0])]);
  return { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: [data.toString('base64'), 'base64'] };
}

async function finalizedPreorders(t: TestContext, scenario: string) {
  installBrowserLocks(t);
  const { db, database } = createCommerceD1Harness();
  t.after(() => database.close());
  const store = new PreorderStore(db);
  const config = getPreorderConfig('mi_note_cards')!;
  const owner = assetId(`preorder-${scenario}-handoff-owner`);
  const assets = Array.from({ length: 18 }, (_, index) => ({
    id: index + 1, address: assetId(`preorder-${scenario}-handoff-${index}`),
  }));
  for (const asset of assets) {
    const orderId = `${scenario}-handoff-${String(asset.id).padStart(2, '0')}`;
    const reserved = await store.reserve({
      orderId, requestId: orderId, preorderId: config.preorderId, cluster: config.cluster, collection: config.collection,
      buyer: owner, ethereumAddress: '0x0000000000000000000000000000000000000001',
      cardIds: [asset.id], assets: [asset], status: 'prepared', revision: 1,
      createdAtMs: asset.id, expiresAtMs: asset.id + PREORDER_RESERVATION_TTL_MS,
      preparedTransaction: 'prepared', signedTransaction: null, signature: null,
      blockhash: 'blockhash', blockhashContextSlot: 1, lastValidBlockHeight: 100,
    });
    const signature = bs58.encode(new Uint8Array(64).fill(asset.id));
    const submitted = await store.submit(reserved, { transactionBase64: 'signed', signature }, 100);
    const finalized = await store.finish(submitted, 'succeeded', 200, 200);
    assert.equal(finalized.status, 'succeeded');
    assert.equal(finalized.confirmedSlot, 200);
    await upsertPreorderRecovery(publicPreorder(finalized));
  }
  const indexed = assets.map((asset) => ({ id: asset.address, interface: 'MplCoreAsset', burnt: false, ownership: { owner },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, asset.id) } }));
  return { db, config, owner, assets, indexed };
}

test('eighteen finalized preorders remain visible until collection search catches up with account and asset-batch reads', async (t) => {
  const { db, config, owner, assets, indexed } = await finalizedPreorders(t, 'index');
  let searchCaughtUp = false;
  let failAccountRead = false;
  const expectedBatches: string[][] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      if (failAccountRead) throw new Error('Temporary account read failure');
      return rpcResult(body.id, { context: { slot: 200 }, value: (body.params[0] as string[]).map((address) =>
        preorderInventoryAccount(config.preorderId, assets.find((asset) => asset.address === address)!.id, owner)) });
    }
    if (body.method === 'getAssetBatch') return rpcResult(body.id, indexed.filter((asset) => body.params.ids.includes(asset.id)));
    return rpcCursorSearchResult(body, searchCaughtUp && !body.params.grouping ? indexed : []);
  };
  const load = () => loadInventoryQuery(owner, { includeDevnet: false, useRecentExpectedAssets: true }, {
    prepare: () => ({ commit() {} }), reconcile() {}, listPreorders: listPreorderRecoveries, resolvePreorders: resolvePreorderInventoryAssets,
    fetchInventory: async (_owner, options) => {
      assert.ok(options);
      expectedBatches.push(options.expectedAssetIds?.['mainnet-beta'] ?? []);
      const response = await handleRequest(request('/inventory', { owner, includePreorderResolutions: true, includePreorderResolutionSlots: true, supportsConvertedPreorders: true,
        ...(options.preorderMinContextSlots ? { preorderMinContextSlots: options.preorderMinContextSlots } : {}),
        ...(options.expectedAssetIds ? { expectedAssetIds: options.expectedAssetIds } : {}) }),
      env(db), quietDependencies(providerFetch));
      assert.equal(response.status, 200);
      const body = await response.json() as import('../../shared/shopApi.ts').ShopInventoryResponse;
      if (!searchCaughtUp || failAccountRead) assert.equal(body.resolvedPreorderAssetIds, undefined);
      options.onPreorderAssetResolutions?.(body.preorderAssetResolutions ?? []);
      return body.items;
    },
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    failAccountRead = attempt === 2;
    const items = await load();
    assert.equal(mergePreorderInventory(items, listPreorderRecoveries(owner)).length, 18);
    assert.equal(unresolvedPreorderInventoryAssets(listPreorderRecoveries(owner)).length, 18);
  }
  assert.equal(new Set(expectedBatches.flat()).size, 18);
  searchCaughtUp = true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const items = await load();
    assert.equal(items.length, 18);
    assert.equal(mergePreorderInventory(items, listPreorderRecoveries(owner)).length, 18);
  }
  assert.equal(unresolvedPreorderInventoryAssets(listPreorderRecoveries(owner)).length, 0);
  assert.equal((await load()).length, 18);
  assert.ok(expectedBatches.every(batch => batch.length <= 15));
  assert.deepEqual(new Set(expectedBatches.slice(-2).flat()), new Set(assets.map(asset => asset.address)));
});

test('older finalized negative proofs reject stale indexing until a new account read verifies transfer back', async (t) => {
  const { db, config, owner, assets, indexed } = await finalizedPreorders(t, 'negative');
  await resolvePreorderInventoryAssets(owner, assets.map(asset => asset.address), assets.map(asset => asset.address));
  let transferredBack = false;
  let accountFailure: 'none' | 'error' | 'stale' = 'none';
  let accountReads: string[][] = [];
  let expectedIds: string[] = [];
  const selectedIds = new Set<string>();
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      accountReads.push(body.params[0]);
      if (accountFailure === 'error') throw new Error('Temporary RPC failure');
      return rpcResult(body.id, { context: { slot: accountFailure === 'stale' ? 199 : transferredBack ? 251 : 250 }, value: (body.params[0] as string[]).map((address) =>
        address === assets[0].address && !transferredBack ? null
          : preorderInventoryAccount(config.preorderId, assets.find(asset => asset.address === address)!.id, owner)) });
    }
    if (body.method === 'getAssetBatch') return rpcResult(body.id, indexed.filter(asset => body.params.ids.includes(asset.id)));
    return rpcCursorSearchResult(body, !body.params.grouping ? indexed : []);
  };
  let inventory: import('../../src/types.ts').InventoryItem[] = assets.slice(1).map(asset => ({
    id: asset.address, dropId: config.preorderId, name: `Preorder #${asset.id}`, kind: 'preorder', preorderId: asset.id,
  }));
  const visible = () => mergePreorderInventory(inventory, listPreorderRecoveries(owner), new Set(inventory.map(item => item.id)));
  const load = async () => {
    inventory = await loadInventoryQuery(owner, {
      includeDevnet: false, useRecentExpectedAssets: true,
      acknowledgedPreorderAssetIds: new Set(inventory.map(item => item.id)),
    }, {
      prepare: () => ({ commit() {} }), reconcile() {}, listPreorders: listPreorderRecoveries, resolvePreorders: resolvePreorderInventoryAssets,
      fetchInventory: async (_owner, options) => {
        assert.ok(options);
        expectedIds = options.expectedAssetIds?.['mainnet-beta'] ?? [];
        assert.ok(expectedIds.length <= 15);
        for (const id of expectedIds) selectedIds.add(id);
        accountReads = [];
        const response = await handleRequest(request('/inventory', { owner, includePreorderResolutions: true, includePreorderResolutionSlots: true, supportsConvertedPreorders: true,
          ...(options.preorderMinContextSlots ? { preorderMinContextSlots: options.preorderMinContextSlots } : {}),
          ...(options.expectedAssetIds ? { expectedAssetIds: options.expectedAssetIds } : {}) }),
        env(db), quietDependencies(providerFetch));
        assert.equal(response.status, 200);
        const body = await response.json() as import('../../shared/shopApi.ts').ShopInventoryResponse;
        options.onPreorderAssetResolutions?.(body.preorderAssetResolutions ?? []);
        return body.items;
      },
    });
  };
  await load();
  assert.ok(expectedIds.includes(assets[0].address));
  assert.equal(visible().some(item => item.id === assets[0].address), false);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await load();
    assert.equal(visible().some(item => item.id === assets[0].address), false);
  }
  assert.deepEqual(selectedIds, new Set(assets.map(asset => asset.address)));
  accountFailure = 'error';
  await load();
  assert.equal(inventory.some(item => item.id === assets[0].address), true);
  assert.equal(visible().some(item => item.id === assets[0].address), false);
  transferredBack = true;
  for (const failure of ['error', 'stale'] as const) {
    accountFailure = failure;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await load();
      assert.equal(visible().some(item => item.id === assets[0].address), false);
      if (expectedIds.includes(assets[0].address)) break;
    }
    assert.ok(expectedIds.includes(assets[0].address));
  }
  accountFailure = 'none';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await load();
    if (expectedIds.includes(assets[0].address)) break;
  }
  assert.ok(expectedIds.includes(assets[0].address));
  assert.equal(accountReads.flat().includes(assets[0].address), true);
  assert.equal(visible().some(item => item.id === assets[0].address), true);
});
