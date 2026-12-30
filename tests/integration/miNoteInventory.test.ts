import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handlePost } from '../../cloud/workers/api/src/shopInventory.ts';
import { defaultDependencies, type ProviderFetch } from '../../cloud/workers/api/src/publicRouteSupport.ts';
import { releaseInput } from '../../scripts/shared/workerReleaseInputs.ts';
import { DEPLOYMENT_DROPS } from '../../shared/deploymentRegistry.ts';
import { canDeliverItemKind } from '../../shared/shipping.ts';
import { resolveDropContent } from '../../src/lib/dropContent.ts';
import { fetchInventory } from '../../src/lib/shopApi.ts';
import { resolveItemViewer } from '../../src/shop/reveal/itemViewer.ts';

function conversions(directory: 'mi-note-cards/preorder-upgrade' | 'mi-note-cards-devnet/preorder-upgrade') {
  return JSON.parse(readFileSync(releaseInput(directory, 'manifest.json'), 'utf8')) as {
    preorderId: string;
    collection: string;
    assets: { id: number; address: string; target: { uri: string }; original: { name: string } }[];
  };
}

test('every converted Mi Note identity uses the normal card inventory, viewer and shipping paths', async t => {
  const mainnet = conversions('mi-note-cards/preorder-upgrade');
  const devnet = conversions('mi-note-cards-devnet/preorder-upgrade');
  const owner = '11111111111111111111111111111111';
  const providerFetch: ProviderFetch = async (input, init) => {
    const rpc = JSON.parse(String(init?.body));
    assert.equal(rpc.method, 'searchAssets');
    const network = new URL(String(input)).hostname === 'devnet.helius-rpc.com' ? devnet : mainnet;
    const items = rpc.params.cursor ? [] : network.assets.map(asset => ({
      id: asset.address, interface: 'MplCoreAsset', burnt: false, ownership: { owner },
      grouping: [{ group_key: 'collection', group_value: network.collection }],
      content: { json_uri: asset.target.uri, metadata: { name: asset.original.name } },
    }));
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
      limit: rpc.params.limit, items, ...(items.length ? { cursor: 'next' } : {}),
    } });
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/inventory');
    assert.deepEqual(JSON.parse(String(init?.body)), { owner, includeDevnet: true });
    request.headers.set('Origin', 'https://mons.shop');
    const { response } = await handlePost(request, {
      HELIUS_API_KEY: 'fixture', PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    }, '/inventory', { ...defaultDependencies, providerFetch, log() {} }, {
      upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0,
    });
    return response;
  });
  const items = await fetchInventory(owner, { includeDevnet: true });
  assert.equal(items.length, mainnet.assets.length + devnet.assets.length);
  const byId = new Map(items.map(item => [item.id, item]));
  for (const network of [mainnet, devnet]) {
    const drop = DEPLOYMENT_DROPS[network.preorderId];
    const renderer = resolveDropContent(drop.dropId).reveal.renderer;
    for (const { id, address } of network.assets) {
      const item = byId.get(address)!;
      assert.equal(item.dropId, drop.dropId);
      assert.equal(item.kind, 'dude');
      assert.equal(item.dudeId, id);
      assert.equal(item.name, `Card #${id}`);
      assert.equal(item.image, `https://cdn.lil.org/nft/mi_note_cards/clean/${id}.webp`);
      assert.equal(resolveItemViewer(item, renderer)?.mode, 'poncho-card');
      assert.ok(canDeliverItemKind(drop.dropFamily, item.kind));
      assert.ok(!drop.inventoryManifest!.cardIds.includes(id));
    }
  }
});
