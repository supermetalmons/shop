import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { DEPLOYMENT_DROPS } from '../../../../shared/deploymentRegistry.ts';
import type { ShopInventoryResponse } from '../../../../shared/shopApi.ts';
import { PENDING_OPEN_BOX_DISCRIMINATOR } from '../../../../shared/pendingOpenCodec.ts';
import { defaultDependencies, type ProviderFetch } from '../src/publicRouteSupport.ts';
import { handlePost } from '../src/shopInventory.ts';

const drop = DEPLOYMENT_DROPS.mi_note_cards_devnet;
const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed));
const owner = key(41).toBase58();
const pack = key(42);
const mainnetDrop = DEPLOYMENT_DROPS.mi_note_cards;
const asset = (id: string, collection: typeof drop, path: string) => ({
  id, interface: 'MplCoreAsset', burnt: false, ownership: { owner },
  grouping: [{ group_key: 'collection', group_value: collection.collectionMint }],
  content: { json_uri: `${collection.metadataBase}/${path}.json` },
});
const mainnetCard = asset(key(45).toBase58(), mainnetDrop, 'f5');
const devnetCards = [asset(key(43).toBase58(), drop, 'f1'), asset(key(44).toBase58(), drop, 'f1430')];
const api = { HELIUS_API_KEY: 'fixture-key', PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) } };

function requestInventory(includeDevnet: boolean, providerFetch: ProviderFetch, extra: Record<string, unknown> = {}) {
  const request = new Request('https://api.mons.shop/inventory', {
    method: 'POST', headers: { Origin: 'https://mons.shop', 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, includeDevnet, ...extra }),
  });
  return handlePost(request, api, '/inventory', {
    ...defaultDependencies, providerFetch, log: () => {}, sleep: async () => {}, randomUint32: () => 0,
  }, { upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0 });
}

function provider(failDevnet = false): ProviderFetch {
  return async (input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.method, 'searchAssets');
    const devnet = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
    if (failDevnet && devnet) return new Response('', { status: 503 });
    const items = body.params.cursor ? [] : (devnet ? [asset(pack.toBase58(), drop, 'b704'), ...devnetCards] : [mainnetCard])
      .filter(asset => !body.params.grouping || asset.grouping[0].group_value === body.params.grouping[1]);
    return Response.json({ jsonrpc: '2.0', id: body.id, result: {
      limit: body.params.limit, items, ...(items.length ? { cursor: 'next' } : {}),
    } });
  };
}

test('mainnet uses one wallet scan for Mi Note cards even with legacy devnet hints', async () => {
  const calls: string[] = [];
  const load = provider();
  const { response } = await requestInventory(false, async (input, init) => {
    calls.push(new URL(String(input)).hostname);
    return load(input, init);
  }, { includePreorderResolutions: true, expectedAssetIds: { devnet: [pack.toBase58()] } });
  assert.equal(response.status, 200);
  const body = await response.json() as ShopInventoryResponse;
  assert.deepEqual(body.items.map(item => [item.id, item.kind, item.dudeId]), [[mainnetCard.id, 'dude', 5]]);
  assert.deepEqual(calls, ['mainnet.helius-rpc.com', 'mainnet.helius-rpc.com']);
});

test('converted Mi Note assets use the same inventory shape as regular cards on both networks', async () => {
  const { response } = await requestInventory(true, provider());
  assert.equal(response.status, 200);
  const body = await response.json() as ShopInventoryResponse;
  assert.deepEqual(body.items.map(item => [item.id, item.dropId, item.kind, item.dudeId]), [
    [mainnetCard.id, mainnetDrop.dropId, 'dude', 5],
    [pack.toBase58(), drop.dropId, 'box', undefined],
    [devnetCards[0].id, drop.dropId, 'dude', 1],
    [devnetCards[1].id, drop.dropId, 'dude', 1430],
  ]);
  assert.equal(body.items.find(item => item.id === pack.toBase58())?.name, 'Pack #704');
});

test('a devnet outage only affects requests that include devnet', async () => {
  assert.equal((await requestInventory(false, provider(true))).response.status, 200);
  assert.equal((await requestInventory(true, provider(true))).response.status, 502);
});

test('pending-open API resolves operations config B for any requested devnet owner', async () => {
  const program = new PublicKey(drop.boxMinterProgramId);
  const pending = PublicKey.findProgramAddressSync([Buffer.from('open'), pack.toBuffer()], program)[0];
  const count = Buffer.alloc(4); count.writeUInt32LE(2);
  const slot = Buffer.alloc(8); slot.writeBigUInt64LE(100n);
  const data = Buffer.concat([
    Buffer.from(PENDING_OPEN_BOX_DISCRIMINATOR), new PublicKey(owner).toBuffer(), pack.toBuffer(), count,
    key(46).toBuffer(), key(47).toBuffer(), slot, Buffer.from([1]), new PublicKey(drop.operationsConfig!.boxMinterConfigPda).toBuffer(),
  ]);
  for (const includeDevnet of [false, true]) {
    let readOperationsProgram = false;
    const { response } = await handlePost(new Request('https://api.mons.shop/pending-open-boxes', {
      method: 'POST', headers: { Origin: 'https://mons.shop', 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner, includeDevnet }),
    }), api, '/pending-open-boxes', {
      ...defaultDependencies, log: () => {},
      providerFetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.method, 'getProgramAccounts');
        const matches = body.params[0] === drop.boxMinterProgramId;
        readOperationsProgram ||= matches;
        return Response.json({ jsonrpc: '2.0', id: body.id, result: matches ? [{
          pubkey: pending.toBase58(), account: { owner: program.toBase58(), data: [data.toString('base64'), 'base64'] },
        }] : [] });
      },
    }, { upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0 });
    assert.equal(response.status, 200);
    const body = await response.json() as { items: { dropId: string; boxAssetId: string }[] };
    assert.equal(readOperationsProgram, includeDevnet);
    assert.deepEqual(body.items.map(item => [item.dropId, item.boxAssetId]), includeDevnet ? [[drop.dropId, pack.toBase58()]] : []);
  }
});
