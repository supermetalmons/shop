import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../../shared/ethereum/dmxStripe.ts';
import { FRONTEND_DROPS } from '../../../src/config/deployment.ts';
import { figureMetadataCacheKey, type FigureMetadataRecord } from '../../../src/lib/figureMetadata.ts';
import { resolveAppRoute } from '../../../src/routes.ts';
import type { FulfillmentOrder } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useFulfillmentExports } = await import('../../../src/fulfillment/useFulfillmentExports.ts');

type Options = Parameters<typeof useFulfillmentExports>[0];
type Dependencies = NonNullable<Parameters<typeof useFulfillmentExports>[1]>;
const cardDrop = FRONTEND_DROPS.card_nft_2;

afterEach(() => {
  cleanup();
  mock.restoreAll();
  dom.reconfigure({ url: 'https://mons.shop/' });
});

function zipPercent(progress: ReturnType<typeof useFulfillmentExports>['progress']) {
  assert.equal(progress?.stage, 'zip');
  return progress.percent;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function order(): FulfillmentOrder {
  return {
    dropId: cardDrop.dropId,
    deliveryId: 7,
    owner: 'owner-wallet',
    status: 'ready_to_ship',
    address: { full: 'Ada\n123 Main St\nUS', countryCode: 'US', email: 'ada@example.com' },
    boxes: [{ boxId: 11, receiptClaimCode: 'PACK-SECRET', dudeIds: [101] }],
    relics: [],
    cardClaims: [{ figureId: 102, receiptClaimCode: 'CARD-SECRET', receiptClaimStatus: 'unclaimed' }],
    looseDudes: [],
  };
}

function metadata(id: number): FigureMetadataRecord {
  return { dropId: cardDrop.dropId, id, image: `https://assets.example.com/${id}.webp` };
}

function options() {
  return {
    displayedOrders: [order()],
    selectedDropId: cardDrop.dropId,
    selectedDropIds: [cardDrop.dropId],
    scopeVersion: 1,
    isCurrentScope: () => true,
    orderVisibilityFilter: 'all' as const,
    dropById: new Map([[cardDrop.dropId, cardDrop]]),
    figureMetadataByKey: {} as Options['figureMetadataByKey'],
    fulfillmentFigureMetadataTargets: [101, 102].map((figureId) => ({ dropId: cardDrop.dropId, figureId })),
    statusPending: false,
    onMenuClose: mock.fn<Options['onMenuClose']>(),
  } satisfies Options;
}

function dependencies() {
  return {
    loadAllFulfillmentOrders: mock.fn<Dependencies['loadAllFulfillmentOrders']>(async () => [order()]),
    loadFigureMetadataBatch: mock.fn<Dependencies['loadFigureMetadataBatch']>(async (targets) =>
      targets.map(({ figureId }) => metadata(figureId))),
    buildSecretCodePngBlob: mock.fn<Dependencies['buildSecretCodePngBlob']>(async () => new Blob(['png'])),
    buildSecretCodesZipBlob: mock.fn<Dependencies['buildSecretCodesZipBlob']>(async () => new Blob(['zip'])),
    downloadBlobFile: mock.fn<Dependencies['downloadBlobFile']>(),
    downloadJsonFile: mock.fn<Dependencies['downloadJsonFile']>(),
  };
}

test('Ethereum PNG and ZIP claim links stay on the local app origin', async () => {
  dom.reconfigure({ url: 'http://localhost:5173/fulfillment' });
  const inputs = options();
  inputs.displayedOrders = [{ ...order(), dropId: '111k_devnet', source: 'ethereum',
    boxes: [{ boxId: 5555, claimCode: 'ABCDEF123456', dudeIds: [111081] }], cardClaims: [] }];
  inputs.fulfillmentFigureMetadataTargets = [];
  const image = 'https://cdn.lil.org/nft/111k/placeholder.png';
  const fetchPreview = mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image }));
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => { await result.current.downloadSecretCodePng(inputs.displayedOrders[0], { kind: 'box', index: 0 }); });
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  const claimUrl = 'http://localhost:5173/111k_devnet?receiptId=2005555&claim=ABCDEF123456';
  assert.equal(files.buildSecretCodePngBlob.mock.calls[0].arguments[0].claimUrl, claimUrl);
  assert.equal(files.buildSecretCodesZipBlob.mock.calls[0].arguments[0][0].claimUrl, claimUrl);
  assert.deepEqual(files.buildSecretCodePngBlob.mock.calls[0].arguments[0].previewImages, [{ src: image }]);
  assert.deepEqual(files.buildSecretCodesZipBlob.mock.calls[0].arguments[0][0].previewImages, [{ src: image }]);
  assert.ok(fetchPreview.mock.callCount() > 0);
  for (const call of fetchPreview.mock.calls) {
    const params = new URL(String(call.arguments[0])).searchParams;
    assert.equal(params.get('kind'), 'crate_receipt');
    assert.equal(params.get('displayId'), '5555');
  }
  assert.equal(result.current.error, null);
});

test('mixed Solana and DMX exports only load previews and print claim links for Solana', async () => {
  dom.reconfigure({ url: 'http://localhost:5173/fulfillment' });
  const dmxOrders = [DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID].map(dropId => ({ ...order(), dropId }));
  const inputs = { ...options(), selectedDropId: '', selectedDropIds: [cardDrop.dropId, ...dmxOrders.map(o => o.dropId)],
    displayedOrders: [order(), ...dmxOrders] };
  const fetchPreview = mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected Ethereum preview'); });
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  assert.equal(result.current.displayedSecretCodeCount, 2);
  for (const dmx of dmxOrders) {
    await act(async () => {
      await result.current.downloadSecretCodePng(dmx, { kind: 'box', index: 0 });
      await result.current.downloadSecretCodePng(dmx, { kind: 'card-claim', index: 0 });
    });
  }
  assert.equal(files.buildSecretCodePngBlob.mock.callCount(), 0);
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(result.current.error, null);
  assert.equal(fetchPreview.mock.callCount(), 0);
  const entries = files.buildSecretCodesZipBlob.mock.calls[0].arguments[0];
  assert.equal(entries.length, 2);
  for (const [index, entry] of entries.entries()) {
    const url = new URL(entry.claimUrl);
    assert.equal(url.origin, 'https://mons.shop');
    const route = resolveAppRoute(url);
    assert.equal(route.kind, 'claim');
    assert.equal(route.claimDeepLinkCode, index === 0 ? 'PACK-SECRET' : 'CARD-SECRET');
    assert.deepEqual(entry.previewImages, [{ src: metadata(101 + index).image }]);
  }
});

test('ZIP previews stay with their product when deliveries and box numbers coincide', async () => {
  const solana = order();
  const ethereum = { ...order(), dropId: '111k_devnet', source: 'ethereum', cardClaims: [],
    boxes: [{ boxId: solana.boxes[0].boxId, claimCode: 'ABCDEF123456', dudeIds: [101] }] };
  const inputs = { ...options(), displayedOrders: [solana, ethereum], selectedDropId: '',
    selectedDropIds: [solana.dropId, ethereum.dropId] };
  const image = 'https://cdn.lil.org/nft/111k/placeholder.png';
  const preview = mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image }));
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(result.current.error, null);
  assert.equal(preview.mock.callCount(), 1);
  const entries = files.buildSecretCodesZipBlob.mock.calls[0].arguments[0];
  assert.deepEqual(entries.map(entry => [entry.filename, entry.previewImages]), [
    ['7-1.png', [{ src: metadata(101).image }]],
    ['7-2.png', [{ src: metadata(102).image }]],
    ['7-1-2.png', [{ src: image }]],
  ]);
});

test('Ethereum ZIP previews load four at a time and preparation progress continues into ZIP generation', async () => {
  const inputs = options();
  const ids = [4601, 4602, 4603, 4604, 4605, 4606];
  inputs.displayedOrders = [{ ...order(), dropId: '111k_devnet', source: 'ethereum', cardClaims: [],
    boxes: ids.map((boxId) => ({ boxId, claimCode: 'ABCDEF123456', dudeIds: [111081] })) }];
  inputs.fulfillmentFigureMetadataTargets = [];
  const previews = ids.map(() => deferred<Response>());
  const image = (id: number) => `data:image/svg+xml;base64,${Buffer.from(`<svg>${id}</svg>`).toString('base64')}`;
  let active = 0;
  let maxActive = 0;
  const fetchPreview = mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const index = ids.indexOf(Number(new URL(String(input)).searchParams.get('displayId')));
    assert.ok(index >= 0);
    maxActive = Math.max(maxActive, ++active);
    return previews[index].promise.finally(() => { active--; });
  });
  const files = dependencies();
  const zip = deferred<Blob>();
  files.buildSecretCodesZipBlob.mock.mockImplementation((_entries, onProgress) => {
    onProgress?.(0);
    return zip.promise;
  });
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'loaded'); });
  assert.equal(fetchPreview.mock.callCount(), 4);
  assert.equal(active, 4);
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);

  await act(async () => { previews[2].resolve(Response.json({ name: 'Receipt', image: image(ids[2]) })); });
  assert.ok(zipPercent(result.current.progress) > 0);
  assert.equal(result.current.busy, true);
  await act(async () => {
    for (const index of [0, 1, 3]) previews[index].resolve(Response.json({ name: 'Receipt', image: image(ids[index]) }));
  });
  assert.equal(fetchPreview.mock.callCount(), 6);
  assert.equal(maxActive, 4);
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
  await act(async () => {
    for (const index of [4, 5]) previews[index].resolve(Response.json({ name: 'Receipt', image: image(ids[index]) }));
  });
  assert.equal(zipPercent(result.current.progress), 20);
  assert.deepEqual(files.buildSecretCodesZipBlob.mock.calls[0].arguments[0].map((entry) => entry.previewImages),
    ids.map((id) => [{ src: image(id) }]));
  act(() => { files.buildSecretCodesZipBlob.mock.calls[0].arguments[1]?.(50); });
  assert.equal(zipPercent(result.current.progress), 60);
  await act(async () => { zip.resolve(new Blob(['zip'])); await download; });
  assert.equal(files.downloadBlobFile.mock.callCount(), 1);
  assert.equal(result.current.progress, null);
});

test('a throttled 111K export resumes at the affected crate without restarting earlier previews', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const files = dependencies();
  const inputs = { ...options(), selectedDropId: '111k_devnet', selectedDropIds: ['111k_devnet'] };
  files.loadAllFulfillmentOrders.mock.mockImplementation(async () => Array.from({ length: 601 }, (_, i) => ({
    ...order(), dropId: '111k_devnet', deliveryId: i + 1, source: 'ethereum', cardClaims: [],
    boxes: [{ boxId: i + 1, claimCode: 'ABCDEF123456', dudeIds: [111081] }],
  })));
  const reads: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    reads.push(Number(new URL(String(url)).searchParams.get('displayId')));
    if (reads.length === 601) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return Response.json({ name: 'Receipt', image: 'https://cdn.example/preview.webp' });
  });
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => {
    download = result.current.download('secret-codes', 'all');
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  assert.equal(result.current.busy, true);
  assert.equal(files.downloadBlobFile.mock.callCount(), 0);
  t.mock.timers.tick(59_999);
  assert.equal(reads.length, 601);
  await act(async () => { t.mock.timers.tick(1); await download; });
  assert.equal(reads.length, 602);
  assert.deepEqual(reads.slice(-2), [601, 601]);
  assert.equal(files.buildSecretCodesZipBlob.mock.calls[0].arguments[0].length, 601);
  assert.equal(files.downloadBlobFile.mock.callCount(), 1);
  assert.equal(result.current.error, null);
});

test('failed Ethereum previews finish their batch before unlocking exports and skip later batches', async () => {
  const inputs = options();
  inputs.displayedOrders = [{ ...order(), dropId: '111k_devnet', source: 'ethereum', cardClaims: [],
    boxes: [4701, 4702, 4703, 4704, 4705].map((boxId) => ({ boxId, claimCode: 'ABCDEF123456', dudeIds: [111081] })) }];
  inputs.fulfillmentFigureMetadataTargets = [];
  const previews = Array.from({ length: 4 }, () => deferred<Response>());
  let nextPreview = 0;
  const fetchPreview = mock.method(globalThis, 'fetch', () => previews[nextPreview++].promise);
  mock.method(console, 'error', () => undefined);
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'loaded'); });
  await act(async () => { previews[0].reject(new Error('Preview unavailable')); });
  assert.equal(result.current.progress?.stage, 'zip');
  assert.equal(fetchPreview.mock.callCount(), 4);
  await act(async () => {
    for (const preview of previews.slice(1)) preview.resolve(Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' }));
    await download;
  });
  assert.equal(fetchPreview.mock.callCount(), 4);
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
  assert.equal(files.downloadBlobFile.mock.callCount(), 0);
  assert.equal(result.current.busy, false);
  assert.equal(result.current.error, 'Preview unavailable');

  fetchPreview.mock.mockImplementation(async () => Response.json({ name: 'Receipt', image: 'data:image/svg+xml;base64,PHN2Zy8+' }));
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(files.downloadBlobFile.mock.callCount(), 1);
  assert.equal(result.current.error, null);
});

test('ZIP uses refreshed metadata, reports progress, and blocks PNG downloads until completion', async () => {
  const inputs = options();
  inputs.figureMetadataByKey[figureMetadataCacheKey(cardDrop.dropId, 101)] = {
    ...metadata(101), image: 'https://assets.example.com/stale.webp',
  };
  const files = dependencies();
  const pending = deferred<Blob>();
  files.buildSecretCodesZipBlob.mock.mockImplementation((_entries, onProgress) => {
    onProgress?.(37.6);
    return pending.promise;
  });
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'loaded'); });

  assert.equal(inputs.onMenuClose.mock.callCount(), 1);
  assert.equal(result.current.progress?.stage, 'zip');
  assert.equal(result.current.busy, true);
  assert.equal(zipPercent(result.current.progress), 38);
  assert.deepEqual(files.loadFigureMetadataBatch.mock.calls[0].arguments[0], inputs.fulfillmentFigureMetadataTargets);
  assert.deepEqual(files.buildSecretCodesZipBlob.mock.calls[0].arguments[0].map((entry) => entry.previewImages), [
    [{ src: metadata(101).image }], [{ src: metadata(102).image }],
  ]);
  await act(async () => { await result.current.downloadSecretCodePng(inputs.displayedOrders[0], { kind: 'box', index: 0 }); });
  assert.equal(files.buildSecretCodePngBlob.mock.callCount(), 0);

  const zip = new Blob(['finished zip']);
  await act(async () => { pending.resolve(zip); await download; });
  assert.equal(result.current.progress, null);
  assert.equal(result.current.busy, false);
  assert.match(files.downloadBlobFile.mock.calls[0].arguments[0], /^secret-codes-card-nft-2-all-.*\.zip$/);
  assert.equal(files.downloadBlobFile.mock.calls[0].arguments[1], zip);
});

test('failed ZIP downloads clear progress and allow a successful retry', async () => {
  const inputs = options();
  const files = dependencies();
  const pending = deferred<Blob>();
  files.buildSecretCodesZipBlob.mock.mockImplementation((_entries, onProgress) => {
    onProgress?.(95);
    return pending.promise;
  });
  mock.method(console, 'error', () => undefined);
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'loaded'); });
  await act(async () => { pending.reject(new Error('Image unavailable')); await download; });

  assert.equal(result.current.progress, null);
  assert.equal(result.current.busy, false);
  assert.equal(result.current.error, 'Image unavailable');
  assert.equal(files.downloadBlobFile.mock.callCount(), 0);

  files.buildSecretCodesZipBlob.mock.mockImplementation(async () => new Blob(['retry']));
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(files.downloadBlobFile.mock.callCount(), 1);
  assert.equal(result.current.error, null);
});

test('individual PNGs hydrate only the selected box or card and block ZIP downloads while pending', async () => {
  const inputs = options();
  const files = dependencies();
  const pending = deferred<Blob>();
  files.buildSecretCodePngBlob.mock.mockImplementation(() => pending.promise);
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => {
    download = result.current.downloadSecretCodePng(inputs.displayedOrders[0], { kind: 'box', index: 0 });
  });
  assert.equal(result.current.busy, true);
  assert.equal(result.current.progress?.stage, 'png');
  assert.equal(inputs.onMenuClose.mock.callCount(), 0);
  assert.deepEqual(files.loadFigureMetadataBatch.mock.calls[0].arguments[0], [{ dropId: cardDrop.dropId, figureId: 101 }]);
  assert.deepEqual(files.buildSecretCodePngBlob.mock.calls[0].arguments[0].previewImages, [{ src: metadata(101).image }]);
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
  assert.equal(inputs.onMenuClose.mock.callCount(), 1);
  await act(async () => { pending.resolve(new Blob(['box'])); await download; });
  assert.equal(result.current.busy, false);

  files.buildSecretCodePngBlob.mock.mockImplementation(async () => new Blob(['card']));
  await act(async () => {
    await result.current.downloadSecretCodePng(inputs.displayedOrders[0], { kind: 'card-claim', index: 0 });
  });
  assert.deepEqual(files.loadFigureMetadataBatch.mock.calls[1].arguments[0], [{ dropId: cardDrop.dropId, figureId: 102 }]);
  assert.equal(files.buildSecretCodePngBlob.mock.calls[1].arguments[0].secretCode, 'CARD-SECRET');
  assert.deepEqual(files.downloadBlobFile.mock.calls.map((call) => call.arguments[0]), ['7-1.png', '7-2.png']);
});

test('missing codes, missing targets, and used card receipts do not start PNG downloads', async () => {
  const inputs = options();
  const invalidOrder = order();
  invalidOrder.boxes[0].receiptClaimCode = '';
  invalidOrder.cardClaims = [
    { figureId: 102, receiptClaimCode: 'USED', receiptClaimStatus: 'claimed' },
    { figureId: 103, receiptClaimCode: 'PENDING', receiptClaimStatus: 'processing' },
    { figureId: 104, receiptClaimCode: '   ' },
  ];
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => {
    for (const index of [0, 1]) await result.current.downloadSecretCodePng(invalidOrder, { kind: 'box', index });
    for (const index of [0, 1, 2, 3]) await result.current.downloadSecretCodePng(invalidOrder, { kind: 'card-claim', index });
  });
  assert.equal(result.current.busy, false);
  assert.equal(files.loadFigureMetadataBatch.mock.callCount(), 0);
  assert.equal(files.buildSecretCodePngBlob.mock.callCount(), 0);
  assert.equal(result.current.error, null);
});

test('loaded JSON downloads keep the displayed orders and figure IDs without reading more pages', async () => {
  const inputs = options();
  const metadataDrop = FRONTEND_DROPS.little_swag_hoodies;
  inputs.dropById.set(metadataDrop.dropId, metadataDrop);
  inputs.displayedOrders = [{ ...order(), dropId: metadataDrop.dropId, boxes: [], cardClaims: [], looseDudes: [101] }];
  inputs.figureMetadataByKey[figureMetadataCacheKey(metadataDrop.dropId, 101)] = {
    dropId: metadataDrop.dropId, id: 101, name: '321',
  };
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => { await result.current.download('orders', 'loaded'); });
  await act(async () => { await result.current.download('addresses-sensitive', 'loaded'); });
  assert.equal(inputs.onMenuClose.mock.callCount(), 2);
  assert.equal(files.loadAllFulfillmentOrders.mock.callCount(), 0);
  for (const call of files.downloadJsonFile.mock.calls) assert.match(call.arguments[0], /-loaded-/);
  assert.deepEqual(files.downloadJsonFile.mock.calls[0].arguments[1], [
    { orderId: 'little_swag_hoodies:7', country: 'United States', looseFigures: [101] },
  ]);
  assert.deepEqual(files.downloadJsonFile.mock.calls[1].arguments[1], {
    'little_swag_hoodies:7': { address: ['Ada', '123 Main St', 'United States'], email: 'ada@example.com' },
  });
  assert.equal(files.loadFigureMetadataBatch.mock.callCount(), 0);
});

test('an empty ZIP selection closes the menu without starting an export', async () => {
  const inputs = { ...options(), displayedOrders: [] };
  const files = dependencies();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => { await result.current.download('secret-codes', 'loaded'); });
  assert.equal(result.current.displayedSecretCodeCount, 0);
  assert.equal(result.current.busy, false);
  assert.equal(inputs.onMenuClose.mock.callCount(), 1);
  assert.equal(files.loadFigureMetadataBatch.mock.callCount(), 0);
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
});

test('all matching ZIP uses fresh orders, including offscreen previews, and suppresses used codes', async () => {
  const inputs = { ...options(), displayedOrders: [], fulfillmentFigureMetadataTargets: [] };
  const files = dependencies();
  const fresh = { ...order(), deliveryId: 9 };
  fresh.boxes[0].receiptClaimStatus = 'claimed';
  fresh.cardClaims[0].figureId = 501;
  files.loadAllFulfillmentOrders.mock.mockImplementation(async () => [fresh]);
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => { await result.current.download('secret-codes', 'all'); });
  assert.deepEqual(files.loadFigureMetadataBatch.mock.calls[0].arguments[0], [{ dropId: cardDrop.dropId, figureId: 501 }]);
  const entries = files.buildSecretCodesZipBlob.mock.calls[0].arguments[0];
  assert.deepEqual(entries.map(entry => entry.secretCode), ['CARD-SECRET']);
  assert.deepEqual(entries[0].previewImages, [{ src: metadata(501).image }]);
  assert.equal(result.current.notice, 'Exported 1 PNG from 1 matching order.');
  assert.equal(files.downloadBlobFile.mock.callCount(), 1);
});

test('empty full exports explain the result without saving an empty JSON or ZIP', async () => {
  const files = dependencies();
  const inputs = options();
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  files.loadAllFulfillmentOrders.mock.mockImplementation(async () => []);
  await act(async () => { await result.current.download('orders', 'all'); });
  assert.match(result.current.notice, /No orders match/);
  files.loadAllFulfillmentOrders.mock.mockImplementation(async () => [{ ...order(), boxes: [], cardClaims: [] }]);
  await act(async () => { await result.current.download('secret-codes', 'all'); });
  assert.match(result.current.notice, /No available secret codes/);
  assert.equal(files.downloadJsonFile.mock.callCount(), 0);
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
  assert.equal(files.downloadBlobFile.mock.callCount(), 0);
});

test('cancelled reads cannot save or unlock a later download', async () => {
  const inputs = options();
  const files = dependencies();
  const first = deferred<FulfillmentOrder[]>();
  const second = deferred<FulfillmentOrder[]>();
  files.loadAllFulfillmentOrders.mock.mockImplementationOnce(() => first.promise);
  files.loadAllFulfillmentOrders.mock.mockImplementationOnce(() => second.promise, 1);
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  await act(async () => {
    void result.current.download('addresses-sensitive', 'all');
    void result.current.download('orders', 'all');
  });
  assert.equal(files.loadAllFulfillmentOrders.mock.callCount(), 1);
  const previous = files.loadAllFulfillmentOrders.mock.calls[0].arguments[0];
  act(() => result.current.cancelExport());
  assert.equal(previous.isCurrentScope(), false);
  assert.equal(previous.signal?.aborted, true);
  await act(async () => { void result.current.download('orders', 'all'); });
  await act(async () => { previous.onProgress?.(99); first.resolve([order()]); });
  assert.deepEqual(result.current.progress, { stage: 'reading', count: 0 });
  assert.equal(files.downloadJsonFile.mock.callCount(), 0);
  await act(async () => { second.resolve([order()]); });
  assert.equal(files.downloadJsonFile.mock.callCount(), 1);
  assert.match(files.downloadJsonFile.mock.calls[0].arguments[0], /^orders-/);
});

for (const change of ['wallet', 'filter', 'unmount'] as const) {
  test(`ZIP generation discards the download on ${change} transition`, async () => {
    const inputs: Options = options();
    const files = dependencies();
    const zip = deferred<Blob>();
    files.buildSecretCodesZipBlob.mock.mockImplementation(() => zip.promise);
    const { result, rerender, unmount } = renderHook((props: Options) => useFulfillmentExports(props, files), { initialProps: inputs });
    await act(async () => { void result.current.download('secret-codes', 'all'); });
    assert.equal(result.current.progress?.stage, 'zip');
    if (change === 'unmount') unmount();
    else rerender(change === 'wallet' ? { ...inputs, scopeVersion: 2 } : { ...inputs, orderVisibilityFilter: 'shipped' });
    assert.equal(files.buildSecretCodesZipBlob.mock.calls[0].arguments[2]?.aborted, true);
    await act(async () => { zip.resolve(new Blob(['old'])); });
    assert.equal(files.downloadBlobFile.mock.callCount(), 0);
    if (change !== 'unmount') assert.equal(result.current.busy, false);
  });
}

test('status saves block every export until the order update settles', async () => {
  const inputs: Options = { ...options(), statusPending: true };
  const files = dependencies();
  const { result, rerender } = renderHook((props: Options) => useFulfillmentExports(props, files), { initialProps: inputs });
  assert.equal(result.current.busy, true);
  await act(async () => {
    await result.current.download('orders', 'loaded');
    await result.current.download('addresses-sensitive', 'all');
    await result.current.download('secret-codes', 'loaded');
    await result.current.downloadSecretCodePng(inputs.displayedOrders[0], { kind: 'box', index: 0 });
  });
  assert.equal(files.loadAllFulfillmentOrders.mock.callCount(), 0);
  assert.equal(files.downloadJsonFile.mock.callCount(), 0);
  assert.equal(files.downloadBlobFile.mock.callCount(), 0);
  rerender({ ...inputs, statusPending: false });
  assert.equal(result.current.busy, false);
  await act(async () => { await result.current.download('orders', 'all'); });
  assert.equal(files.downloadJsonFile.mock.callCount(), 1);
});

test('cancelling ZIP preparation stops the metadata batch without starting PNG generation', async () => {
  const inputs = options();
  const files = dependencies();
  const pending = deferred<FigureMetadataRecord[]>();
  files.loadFigureMetadataBatch.mock.mockImplementation(() => pending.promise);
  const { result } = renderHook(() => useFulfillmentExports(inputs, files));
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'all'); });
  const signal = files.loadFigureMetadataBatch.mock.calls[0].arguments[1];
  assert.equal(signal?.aborted, false);
  act(() => result.current.cancelExport());
  assert.equal(signal?.aborted, true);
  await act(async () => { pending.resolve([]); await download; });
  assert.equal(files.buildSecretCodesZipBlob.mock.callCount(), 0);
  assert.equal(result.current.error, null);
});

test('ZIP progress only redraws when the displayed percentage changes', async () => {
  const inputs = options();
  const files = dependencies();
  const zip = deferred<Blob>();
  files.buildSecretCodesZipBlob.mock.mockImplementation(() => zip.promise);
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useFulfillmentExports(inputs, files);
  });
  let download!: Promise<void>;
  await act(async () => { download = result.current.download('secret-codes', 'all'); });
  const report = files.buildSecretCodesZipBlob.mock.calls[0].arguments[1]!;
  const before = renders;
  for (const percent of [0, 0.1, 0.4, 0.5, 1, 1.3, 1.5, 2, 2.1]) act(() => report(percent));
  assert.equal(renders - before, 2);
  assert.equal(zipPercent(result.current.progress), 2);
  await act(async () => { zip.resolve(new Blob()); await download; });
  assert.doesNotMatch(files.downloadBlobFile.mock.calls[0].arguments[0], /-part-/);
});

for (const cancel of [false, true]) {
  test(`multipart ZIP waits for each download and ${cancel ? 'discards a cancelled part' : 'numbers the final part'}`, async () => {
    const inputs = options();
    const files = dependencies();
    const firstZip = new Blob(['first']);
    const lastZip = new Blob(['last']);
    files.buildSecretCodesZipBlob.mock.mockImplementation(async (_entries, _report, _signal, options) => {
      await options!.onPart!(firstZip, 1);
      return lastZip;
    });
    const { result } = renderHook(() => useFulfillmentExports(inputs, files));
    let download!: Promise<void>;
    await act(async () => { download = result.current.download('secret-codes', 'all'); });
    const partReady = (number: number) => {
      const progress = result.current.progress;
      assert.equal(progress?.stage, 'part');
      assert.deepEqual([progress.part, progress.first, progress.last, progress.count], [number, number, number, 2]);
      return progress.save;
    };
    assert.equal(files.downloadBlobFile.mock.callCount(), 0);
    const saveFirst = partReady(1);
    await act(async () => { saveFirst(); saveFirst(); });
    assert.equal(files.downloadBlobFile.mock.callCount(), 1);
    const [name, blob] = files.downloadBlobFile.mock.calls[0].arguments;
    assert.match(name, /-part-001\.zip$/);
    assert.equal(blob, firstZip);
    const saveLast = partReady(2);
    if (cancel) {
      await act(async () => { result.current.cancelExport(); await download; saveLast(); });
      assert.equal(files.downloadBlobFile.mock.callCount(), 1);
      assert.equal(result.current.notice, 'Exported 1 of 2 PNGs.');
    } else {
      await act(async () => { saveLast(); await download; });
      assert.equal(files.downloadBlobFile.mock.callCount(), 2);
      assert.deepEqual(files.downloadBlobFile.mock.calls[1].arguments, [name.replace('001.zip', '002.zip'), lastZip]);
      assert.equal(result.current.notice, 'Exported 2 PNGs from 1 matching order.');
    }
    assert.equal(result.current.error, null);
    assert.equal(result.current.busy, false);
  });
}
