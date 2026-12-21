import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '@tanstack/react-query';
import { CARD_NFT_2_PACK_BASE_URL } from '../../src/config/dropMediaDefaults.ts';
import { FRONTEND_DROPS } from '../../src/config/deployment.ts';
import { isOpenableBoxMinterItemsPerBox } from '../../shared/boxMinterProtocol.ts';
import {
  SHOP_API_MAX_RESPONSE_ITEMS,
  SHOP_INVENTORY_BOX_ID_MAX_UTF8_BYTES,
  SHOP_INVENTORY_NAME_MAX_UTF8_BYTES,
  SHOP_INVENTORY_RAW_IMAGE_MAX_UTF8_BYTES,
  SHOP_INVENTORY_STREAM_TYPE,
  SHOP_PENDING_OPEN_MAX_DUDE_ASSET_IDS,
  isExactShopInventoryResponse,
  isExactShopPendingOpenBoxesResponse,
} from '../../shared/shopApi.ts';
import { createShopApiClient } from '../../src/api/shop.ts';
import { fetchInventory, fetchPackStatus, fetchPendingOpenBoxes } from '../../src/lib/shopApi.ts';
import { rpcEndpointForCluster, SHOP_SOLANA_CONNECTION_CONFIG } from '../../src/lib/shopRpc.ts';

const OWNER = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';

const PACK_STATUS = {
  dropId: 'card_nft_2',
  total: 11133,
  totalInitialSupply: 3711,
  totalCards: 11133,
  cardsPerPack: 3,
  unsealedOnline: 2,
  unsealedCards: 6,
  redeemedIrl: 3,
  redeemedIrlNormal: 1,
  redeemedIrlStripe: 2,
  redeemedUnsealedCards: 1,
  redeemedCards: 10,
  items: [
    { key: 'unsealed', label: 'Unpacked', amount: 6, percentage: 0.05 },
    { key: 'redeemed', label: 'Redeemed', amount: 10, percentage: 0.09 },
    { key: 'total', label: 'Total', amount: 11133, percentage: 100 },
  ],
} as const;

test('frontend RPC endpoints and connection policy use the shared mons API origin', () => {
  assert.equal(rpcEndpointForCluster('mainnet-beta'), 'https://api.mons.shop/rpc/mainnet-beta');
  assert.equal(rpcEndpointForCluster('devnet'), 'https://api.mons.shop/rpc/devnet');
  assert.deepEqual(SHOP_SOLANA_CONNECTION_CONFIG, {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
  });
  assert.equal(Object.isFrozen(SHOP_SOLANA_CONNECTION_CONFIG), true);
});

async function withFetch(fetchImpl: typeof fetch, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

function stalledBodyResponse(signal: AbortSignal, onBodyStarted: () => void): Response {
  return {
    ok: true,
    status: 200,
    json: () => new Promise<never>((_resolve, reject) => {
      onBodyStarted();
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }),
  } as unknown as Response;
}

test('inventory client uses api.mons.shop, no-store, abort signals, and display-image normalization', async () => {
  await withFetch((async (input, init) => {
    assert.equal(String(input), 'https://api.mons.shop/inventory');
    assert.equal(init?.cache, 'no-store');
    assert.ok(init?.signal);
    assert.deepEqual(JSON.parse(String(init?.body)), { owner: OWNER });
    return Response.json({
      ok: true,
      items: [{
        id: 'pack-one',
        dropId: 'card_nft_2',
        name: 'pack 184',
        kind: 'box',
        rawImage: 'https://legacy.example/pack.webp',
        attributes: [{ trait_type: 'serial', value: '184' }],
        boxId: '184',
      }],
    });
  }) as typeof fetch, async () => {
    const items = await fetchInventory(OWNER);
    assert.equal(items[0].image, `${CARD_NFT_2_PACK_BASE_URL}/4/initial.webp`);
    assert.equal(items[0].boxId, '184');
    assert.equal(Object.prototype.hasOwnProperty.call(items[0], 'attributes'), false);
  });
});

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  test(`${dropId} inventory normalizes cards, packs and receipts while preserving preorder artwork`, async () => {
    const rawImage = 'https://metadata.example/art.png';
    const items = [
      { id: 'pack', kind: 'box', boxId: '704' },
      { id: 'pending-pack', kind: 'box' },
      { id: 'card', kind: 'dude', dudeId: 1430 },
      { id: 'pack-receipt', kind: 'certificate', boxId: '704' },
      { id: 'card-receipt', kind: 'certificate', dudeId: 1430 },
      { id: 'preorder', kind: 'preorder', preorderId: 1 },
    ].map(item => ({ ...item, name: item.id, dropId, rawImage }));
    await withFetch(async () => Response.json({ ok: true, items }), async () => {
      const inventory = await fetchInventory(OWNER, { includeDevnet: true });
      assert.deepEqual(inventory.map(item => item.image), [
        'https://cdn.lil.org/nft/mi_note_cards/packs/clean/2.webp',
        'https://cdn.lil.org/nft/mi_note_cards/packs/clean/placeholder.webp',
        'https://cdn.lil.org/nft/mi_note_cards/clean/1430.webp',
        'https://cdn.lil.org/nft/mi_note_cards/receipts/packs/2.webp',
        'https://cdn.lil.org/nft/mi_note_cards/receipts/cards/1430.webp',
        rawImage,
      ]);
    });
  });
}

test('inventory client serializes expected asset IDs by cluster without changing the default request', async () => {
  const mainnetAsset = '11111111111111111111111111111111';
  const devnetAsset = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
  await withFetch((async (_input, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), {
      owner: OWNER,
      includeDevnet: true,
      expectedAssetIds: {
        'mainnet-beta': [mainnetAsset],
        devnet: [devnetAsset],
      },
    });
    return Response.json({ ok: true, items: [] });
  }) as typeof fetch, async () => {
    await fetchInventory(OWNER, {
      includeDevnet: true,
      expectedAssetIds: {
        'mainnet-beta': [mainnetAsset],
        devnet: [devnetAsset],
      },
    });
  });
});

for (const drop of Object.values(FRONTEND_DROPS).filter(drop => isOpenableBoxMinterItemsPerBox(drop.itemsPerBox))) {
  test(`${drop.dropId} pending packs use the same artwork as unopened inventory`, async () => {
    const metadata = { name: 'Pack #184', boxId: '184', rawImage: 'https://metadata.example/pack.webp' };
    const pending = {
      dropId: drop.dropId, pendingPda: 'pending', boxAssetId: 'pack',
      dudeAssetIds: Array.from({ length: drop.itemsPerBox }, (_, index) => `dude-${index}`),
      ...metadata,
    };
    await withFetch(async (input, init) => {
      if (String(input).endsWith('/pending-open-boxes')) {
        assert.deepEqual(JSON.parse(String(init?.body)), { owner: OWNER, includeDevnet: true, includeBoxMetadata: true });
        return Response.json({ ok: true, items: [pending] });
      }
      return Response.json({ ok: true, items: [{ id: 'pack', dropId: drop.dropId, kind: 'box', ...metadata }] });
    }, async () => {
      const [unopened] = await fetchInventory(OWNER, { includeDevnet: true });
      const [opening] = await fetchPendingOpenBoxes(OWNER, { includeDevnet: true });
      assert.ok(opening.image);
      assert.equal(opening.image, unopened.image);
      assert.equal(opening.boxId, unopened.boxId);
      assert.equal(opening.name, unopened.name);
      assert.equal(Object.hasOwn(opening, 'rawImage'), false);
      if (drop.dropFamily === 'mi_note_cards') assert.equal(opening.image.includes('placeholder'), false);
    });
  });
}

test('pending metadata requests remain compatible with an older API', async () => {
  const pending = { dropId: 'mi_note_cards', pendingPda: 'pending', boxAssetId: 'pack', dudeAssetIds: ['left', 'right'] };
  let requests = 0;
  await withFetch(async (_input, init) => {
    requests += 1;
    const body = JSON.parse(String(init?.body));
    if (requests === 1) {
      assert.equal(body.includeBoxMetadata, true);
      return Response.json({ ok: false, error: 'invalid-request' }, { status: 400 });
    }
    assert.deepEqual(body, { owner: OWNER, includeDevnet: true });
    return Response.json({ ok: true, items: [pending] });
  }, async () => {
    assert.deepEqual(await fetchPendingOpenBoxes(OWNER, { includeDevnet: true }), [pending]);
    assert.equal(requests, 2);
  });
});

test('pending metadata requests do not disguise provider failures as legacy API responses', async () => {
  let requests = 0;
  await withFetch(async () => {
    requests += 1;
    return Response.json({ ok: false, error: 'provider-unavailable' }, { status: 502 });
  }, async () => {
    await assert.rejects(fetchPendingOpenBoxes(OWNER), /provider-unavailable/);
    assert.equal(requests, 1);
  });
});

test('inventory client opts into validated preorder resolution receipts only for a consumer', async () => {
  const assetId = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
  const receipts: string[][] = [];
  await withFetch((async (_input, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { owner: OWNER, includePreorderResolutions: true });
    return Response.json({ ok: true, items: [], resolvedPreorderAssetIds: [assetId] });
  }) as typeof fetch, async () => {
    assert.deepEqual(await fetchInventory(OWNER, { onResolvedPreorderAssetIds: (ids) => { receipts.push([...ids]); } }), []);
  });
  assert.deepEqual(receipts, [[assetId]]);
  await withFetch((async () => Response.json({ ok: true, items: [], resolvedPreorderAssetIds: ['invalid'] })) as typeof fetch, async () => {
    await assert.rejects(fetchInventory(OWNER, { onResolvedPreorderAssetIds: () => assert.fail('Invalid receipt must not resolve optimism') }), /invalid inventory response/);
  });
});

test('inventory slot proofs send known floors and require valid matching ownership metadata', async () => {
  const assetId = OWNER;
  const resolutions = [{ id: assetId, slot: 250, owned: false }];
  const observed: unknown[] = [];
  const options = { expectedAssetIds: { 'mainnet-beta': [assetId] }, preorderMinContextSlots: { [assetId]: 250 },
    onPreorderAssetResolutions: (proofs: unknown) => { observed.push(proofs); } };
  await withFetch((async (_input, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { owner: OWNER, expectedAssetIds: options.expectedAssetIds,
      includePreorderResolutions: true, includePreorderResolutionSlots: true, supportsConvertedPreorders: true, preorderMinContextSlots: { [assetId]: 250 } });
    return Response.json({ ok: true, items: [], resolvedPreorderAssetIds: [assetId], preorderAssetResolutions: resolutions });
  }) as typeof fetch, async () => { assert.deepEqual(await fetchInventory(OWNER, options), []); });
  assert.deepEqual(observed, [resolutions]);
  for (const proof of [{ id: assetId, slot: -1, owned: false }, { id: assetId, slot: 1.5, owned: false },
    { id: assetId, slot: '250', owned: false }, { id: assetId, slot: 250, owned: true },
    { id: assetId, owned: false }, { id: 'invalid', slot: 250, owned: false }]) {
    await withFetch((async () => Response.json({ ok: true, items: [], resolvedPreorderAssetIds: [assetId], preorderAssetResolutions: [proof] })) as typeof fetch,
      async () => { await assert.rejects(fetchInventory(OWNER, options), /invalid inventory response/); });
  }
  assert.equal(observed.length, 1);
});

test('a legacy inventory response never becomes a slot proof for a new consumer', async () => {
  await withFetch((async () => Response.json({ ok: true, items: [], resolvedPreorderAssetIds: [OWNER] })) as typeof fetch, async () => {
    assert.deepEqual(await fetchInventory(OWNER, { onPreorderAssetResolutions: () => assert.fail('Legacy receipt has no finalized slot') }), []);
  });
});

test('converted preorder proofs preserve hidden ownership and require the matching network visibility', async () => {
  const proof = { id: OWNER, slot: 300, owned: true, kind: 'dude', visible: false };
  const observed: unknown[] = [];
  const response = { ok: true, items: [], resolvedPreorderAssetIds: [OWNER], preorderAssetResolutions: [proof] };
  await withFetch((async (_input, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.supportsConvertedPreorders, true);
    assert.equal(request.includePreorderResolutions, true);
    assert.equal(request.includePreorderResolutionSlots, true);
    assert.equal(request.includeDevnet, undefined);
    return Response.json(response);
  }) as typeof fetch, async () => {
    assert.deepEqual(await fetchInventory(OWNER, { onPreorderAssetResolutions: value => observed.push(value) }), []);
  });
  assert.deepEqual(observed, [[proof]]);
  await withFetch((async () => Response.json(response)) as typeof fetch, async () => {
    await assert.rejects(fetchInventory(OWNER, { includeDevnet: true, onPreorderAssetResolutions() {} }), /invalid inventory response/);
    await assert.rejects(fetchInventory(OWNER, { onResolvedPreorderAssetIds() {} }), /invalid inventory response/);
  });
});

test('pack-status client uses api.mons.shop GET without browser caching', async () => {
  await withFetch((async (input, init) => {
    assert.equal(String(input), 'https://api.mons.shop/pack-status/card_nft_2');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.body, undefined);
    assert.ok(init?.signal);
    return Response.json({ ok: true, packStatus: PACK_STATUS });
  }) as typeof fetch, async () => {
    assert.deepEqual(await fetchPackStatus('card_nft_2'), PACK_STATUS);
  });
});

test('pack-status client accepts null and rejects malformed or mismatched responses', async () => {
  await withFetch((async () => Response.json({ ok: true, packStatus: null })) as typeof fetch, async () => {
    assert.equal(await fetchPackStatus('card_nft_2'), null);
  });
  for (const payload of [
    { ok: true, packStatus: { ...PACK_STATUS, extra: true } },
    { ok: true, packStatus: { ...PACK_STATUS, dropId: 'poncho_drifella' } },
    { ok: true, packStatus: { ...PACK_STATUS, items: PACK_STATUS.items.slice(0, 2) } },
  ]) {
    await withFetch((async () => Response.json(payload)) as typeof fetch, async () => {
      await assert.rejects(fetchPackStatus('card_nft_2'), /invalid pack-status response/);
    });
  }
});

test('pack-status client propagates aborts and API errors', async () => {
  await withFetch((async (_input, init) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    throw new Error('unexpected');
  }) as typeof fetch, async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('aborted', 'AbortError'));
    await assert.rejects(fetchPackStatus('card_nft_2', controller.signal), { name: 'AbortError' });
  });
  await withFetch((async () => Response.json(
    { ok: false, error: 'provider-unavailable' },
    { status: 502 },
  )) as typeof fetch, async () => {
    await assert.rejects(fetchPackStatus('card_nft_2'), /provider-unavailable/);
  });
});

test('pack-status frontend client delegates only to the shop transport', async () => {
  const calls: string[] = [];
  const client = createShopApiClient({
    fetchPackStatus: async (dropId) => {
      calls.push(dropId);
      return null;
    },
  });
  assert.equal(await client.getDropPackStatus(' CARD_NFT_2 '), null);
  assert.deepEqual(calls, ['card_nft_2']);
});

test('inventory client accepts exact string bounds and rejects each over-limit field', async () => {
  const boundaryItem = {
    id: 'boundary-item',
    dropId: 'card_nft_2',
    name: 'é'.repeat(SHOP_INVENTORY_NAME_MAX_UTF8_BYTES / 2),
    kind: 'box',
    rawImage: 'i'.repeat(SHOP_INVENTORY_RAW_IMAGE_MAX_UTF8_BYTES),
    boxId: 'b'.repeat(SHOP_INVENTORY_BOX_ID_MAX_UTF8_BYTES),
  } as const;
  await withFetch((async () => Response.json({ ok: true, items: [boundaryItem] })) as typeof fetch, async () => {
    const items = await fetchInventory(OWNER);
    assert.equal(items[0].name, boundaryItem.name);
    assert.equal(items[0].boxId, boundaryItem.boxId);
  });

  for (const item of [
    { ...boundaryItem, name: `${boundaryItem.name}n` },
    { ...boundaryItem, rawImage: `${boundaryItem.rawImage}i` },
    { ...boundaryItem, boxId: `${boundaryItem.boxId}b` },
  ]) {
    await withFetch((async () => Response.json({ ok: true, items: [item] })) as typeof fetch, async () => {
      await assert.rejects(fetchInventory(OWNER), /invalid inventory response/);
    });
  }
});

test('shop response decoders enforce protocol array bounds', () => {
  const inventoryItem = {
    id: 'bounded-item',
    dropId: 'card_nft_2',
    name: 'Bounded item',
    kind: 'box',
  } as const;
  assert.equal(isExactShopInventoryResponse({
    ok: true,
    items: Array(SHOP_API_MAX_RESPONSE_ITEMS).fill(inventoryItem),
  }), true);
  assert.equal(isExactShopInventoryResponse({
    ok: true,
    items: Array(SHOP_API_MAX_RESPONSE_ITEMS + 1).fill(inventoryItem),
  }), false);

  const pendingItem = {
    dropId: 'card_nft_2',
    pendingPda: 'pending',
    boxAssetId: 'box',
    dudeAssetIds: Array(SHOP_PENDING_OPEN_MAX_DUDE_ASSET_IDS).fill('dude'),
  };
  assert.equal(isExactShopPendingOpenBoxesResponse({ ok: true, items: [pendingItem] }), true);
  assert.equal(isExactShopPendingOpenBoxesResponse({
    ok: true,
    items: [{ ...pendingItem, dudeAssetIds: [] }],
  }), false);
  assert.equal(isExactShopPendingOpenBoxesResponse({
    ok: true,
    items: [{ ...pendingItem, dudeAssetIds: [...pendingItem.dudeAssetIds, 'extra'] }],
  }), false);
});

test('client rejects malformed success responses', async () => {
  await withFetch((async () => Response.json({ ok: true, items: [{ id: 'missing-fields' }] })) as typeof fetch, async () => {
    await assert.rejects(fetchInventory(OWNER), /invalid inventory response/);
  });
  await withFetch((async () => Response.json({
    ok: true,
    items: [{ id: 'dude-zero', dropId: 'drop', name: 'Dude #0', kind: 'dude', dudeId: 0 }],
  })) as typeof fetch, async () => {
    await assert.rejects(fetchInventory(OWNER), /invalid inventory response/);
  });
  await withFetch((async () => Response.json({ ok: true, items: [{ dropId: 'x', pendingPda: 'p', boxAssetId: 'b', dudeAssetIds: [], extra: true }] })) as typeof fetch, async () => {
    await assert.rejects(fetchPendingOpenBoxes(OWNER), /invalid pending-open response/);
  });
});

test('external abort remains active while the shop API response body is stalled', async () => {
  const controller = new AbortController();
  let bodyStarted!: () => void;
  const bodyStartedPromise = new Promise<void>((resolve) => {
    bodyStarted = resolve;
  });
  await withFetch((async (_input, init) => {
    assert.ok(init?.signal);
    return stalledBodyResponse(init.signal, bodyStarted);
  }) as typeof fetch, async () => {
    const pending = fetchInventory(OWNER, { signal: controller.signal });
    await bodyStartedPromise;
    controller.abort(new DOMException('aborted', 'AbortError'));
    await assert.rejects(pending, { name: 'AbortError' });
  });
});

test('shop API timeout remains active while the response body is stalled', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let bodyStarted!: () => void;
  const bodyStartedPromise = new Promise<void>((resolve) => {
    bodyStarted = resolve;
  });
  await withFetch((async (_input, init) => {
    assert.ok(init?.signal);
    return stalledBodyResponse(init.signal, bodyStarted);
  }) as typeof fetch, async () => {
    const pending = fetchInventory(OWNER);
    await bodyStartedPromise;
    t.mock.timers.tick(70_000);
    await assert.rejects(pending, { name: 'TimeoutError' });
  });
});

test('client propagates aborts and React Query preserves last-good inventory after a refresh failure', async () => {
  await withFetch((async (_input, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    throw new Error('unexpected');
  }) as typeof fetch, async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(fetchInventory(OWNER, { signal: controller.signal }), { name: 'AbortError' });
  });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ['inventory', OWNER, false];
  const lastGood = [{ id: 'last-good' }];
  queryClient.setQueryData(key, lastGood);
  await assert.rejects(queryClient.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('refresh failed'); } }));
  assert.deepEqual(queryClient.getQueryData(key), lastGood);
});

test('a streaming request still validates a legacy JSON response before applying proofs', async () => {
  await withFetch(async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('Accept'), SHOP_INVENTORY_STREAM_TYPE);
    return Response.json({ ok: true, items: [], resolvedPreorderAssetIds: [OWNER],
      preorderAssetResolutions: [{ id: OWNER, slot: 700, owned: true }] });
  }, async () => {
    await assert.rejects(fetchInventory(OWNER, {
      onMainnetInventory: () => assert.fail('JSON must not trigger a preview'),
      onPreorderAssetResolutions: () => assert.fail('Ownership requires the matching item'),
    }), /invalid inventory response/);
  });
});

test('devnet items, devnet receipts and hidden owned conversions in the first stream frame fail before any callback', async () => {
  const pack = { id: 'pack', dropId: 'card_nft_2', name: 'Pack', kind: 'box' };
  const preorder = { id: OWNER, dropId: 'mi_note_cards_devnet', name: 'Preorder #1', kind: 'preorder', preorderId: 1 };
  const devnetPack = { ...pack, id: 'devnet-pack', dropId: 'clear_cards_devnet_v3' };
  const devnetId = '11111111111111111111111111111111';
  const hidden = { id: OWNER, slot: 700, owned: true, kind: 'dude', visible: false };
  const unexpected = () => assert.fail('Invalid first frame reached an inventory callback');
  const headers = { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE };
  for (const first of [
    { ok: true, items: [preorder], resolvedPreorderAssetIds: [OWNER], preorderAssetResolutions: [{ id: OWNER, slot: 700, owned: true }] },
    { ok: true, items: [pack, devnetPack] },
    { ok: true, items: [], resolvedPreorderAssetIds: [devnetId] },
    { ok: true, items: [], resolvedPreorderAssetIds: [devnetId], preorderAssetResolutions: [{ id: devnetId, slot: 700, owned: false }] },
    { ok: true, items: [], resolvedPreorderAssetIds: [hidden.id], preorderAssetResolutions: [hidden] },
  ]) {
    const stream = [JSON.stringify(first), JSON.stringify({ ok: true, items: [pack] }), ''].join('\n');
    await withFetch(async () => new Response(stream, { headers }), async () => {
      await assert.rejects(fetchInventory(OWNER, {
        expectedAssetIds: { devnet: [devnetId] },
        onMainnetInventory: unexpected, onIncompleteInventory: unexpected,
        onResolvedPreorderAssetIds: unexpected, onPreorderAssetResolutions: unexpected,
      }), /Invalid mainnet inventory/);
    });
  }
  await withFetch(async () => Response.json({ ok: true, items: [pack, preorder] }), async () => {
    const items = await fetchInventory(OWNER, { onMainnetInventory: unexpected });
    assert.deepEqual(items.map(item => item.id), [pack.id, preorder.id]);
  });
});

test('a devnet frame resolving a requested mainnet ID preserves only the mainnet proofs and marks inventory incomplete', async () => {
  const mainnetId = '11111111111111111111111111111111';
  const absent = { id: OWNER, slot: 700, owned: false, kind: 'dude', visible: false };
  const first = { ok: true, items: [], resolvedPreorderAssetIds: [OWNER], preorderAssetResolutions: [absent] };
  const headers = { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE };
  for (const proof of [
    { id: mainnetId, slot: 900, owned: false },
    { id: mainnetId, slot: 900, owned: true, kind: 'dude', visible: false },
  ]) {
    const second = { ok: true, items: [], resolvedPreorderAssetIds: [mainnetId], preorderAssetResolutions: [proof] };
    const stream = [JSON.stringify(first), JSON.stringify(second), ''].join('\n');
    const events: unknown[] = [];
    await withFetch(async () => new Response(stream, { headers }), async () => {
      const items = await fetchInventory(OWNER, {
        expectedAssetIds: { 'mainnet-beta': [mainnetId] },
        onMainnetInventory: (_, proofs) => { events.push(proofs); },
        onIncompleteInventory: () => events.push('incomplete'),
        onResolvedPreorderAssetIds: ids => events.push(ids),
        onPreorderAssetResolutions: proofs => events.push(proofs),
      });
      assert.deepEqual(items, []);
      assert.deepEqual(events, [[absent], 'incomplete', [OWNER], [absent]]);
    });
  }
});

test('valid stream frames must still fit the combined inventory limit', async () => {
  const items = Array.from({ length: SHOP_API_MAX_RESPONSE_ITEMS }, (_, index) => ({
    id: String(index), dropId: 'mi_note_cards', name: 'Pack', kind: 'box',
  }));
  const extra = [{ id: OWNER, dropId: 'mi_note_cards_devnet', name: 'Preorder #1', kind: 'preorder', preorderId: 1 }];
  const stream = [items, extra].map(items => JSON.stringify({ ok: true, items }) + '\n').join('');
  await withFetch(async () => new Response(stream, { headers: { 'Content-Type': SHOP_INVENTORY_STREAM_TYPE } }), async () => {
    let incomplete = false;
    const inventory = await fetchInventory(OWNER, {
      onMainnetInventory() {}, onIncompleteInventory() { incomplete = true; },
    });
    assert.equal(incomplete, true);
    assert.equal(inventory.length, SHOP_API_MAX_RESPONSE_ITEMS);
  });
});

test('streamed inventory preserves slot proofs across split UTF-8 chunks and hidden devnet conversions', async () => {
  const mainnetId = '11111111111111111111111111111111';
  const item = { id: mainnetId, dropId: 'mi_note_cards', name: 'Preorder №1', kind: 'preorder', preorderId: 1 };
  const proof = { id: item.id, slot: 700, owned: true };
  const converted = { id: OWNER, slot: 900, owned: true, kind: 'dude', visible: false };
  const page = { ok: true, items: [item], resolvedPreorderAssetIds: [item.id], preorderAssetResolutions: [proof] };
  const extra = { ok: true, items: [], resolvedPreorderAssetIds: [OWNER], preorderAssetResolutions: [converted] };
  const bytes = new TextEncoder().encode([JSON.stringify(page), JSON.stringify(extra), ''].join('\n'));
  const boundary = bytes.indexOf(0xe2) + 1;
  assert.ok(boundary > 0);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, boundary));
      controller.enqueue(bytes.slice(boundary));
      controller.close();
    },
  });
  const events: string[] = [];
  await withFetch(async () => new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } }), async () => {
    const items = await fetchInventory(OWNER, {
      onMainnetInventory: (mainnet, proofs) => {
        assert.equal(mainnet[0].name, item.name);
        assert.deepEqual(proofs, [proof]);
        events.push('mainnet');
      },
      onPreorderAssetResolutions: proofs => {
        assert.deepEqual(proofs, [proof, converted]);
        events.push('complete');
      },
    });
    assert.deepEqual(items.map(value => value.id), [item.id]);
  });
  assert.deepEqual(events, ['mainnet', 'complete']);
});

test('invalid optional inventory cannot replace a validated mainnet response', async () => {
  const item = { id: OWNER, dropId: 'mi_note_cards', name: 'Pack #1', kind: 'box', boxId: '1' };
  const primary = JSON.stringify({ ok: true, items: [item] });
  const headers = { 'Content-Type': 'application/x-ndjson' };
  const options = { onMainnetInventory() {} };
  for (const optional of ['{', primary, JSON.stringify({ ok: true, items: [
    { id: OWNER, dropId: 'mi_note_cards_devnet', name: 'Preorder #1', kind: 'preorder', preorderId: 1 },
  ] })]) {
    await withFetch(async () => new Response(primary + '\n' + optional + '\n', { headers }), async () => {
      const items = await fetchInventory(OWNER, options);
      assert.deepEqual(items.map(value => value.kind), ['box']);
    });
  }
  await withFetch(async () => new Response('{"ok":false}\n', { headers }), async () => {
    await assert.rejects(fetchInventory(OWNER, options), /Invalid inventory stream/);
  });
});
