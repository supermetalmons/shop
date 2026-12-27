import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fulfillmentOrderFromRecord } from '../../../shared/fulfillmentReadModel.ts';
import { createFulfillmentApiClient } from '../../../src/api/fulfillment.ts';
import { loadEthereumFulfillmentPreview } from '../../../src/fulfillment/EthereumFulfillmentCard.tsx';
import { parseDeliveryOrderSummary } from '../../../shared/deliveryOrderSummary.ts';

const HASH = `0x${'ab'.repeat(32)}`;
const fields = {
  source: 'ethereum', chainId: 11155111, deliverySignature: HASH,
  status: 'ready_to_ship', owner: '0x1111111111111111111111111111111111111111', items: [],
};
const options = { canViewSensitiveAddress: false, decryptAddress: () => null, dropId: '111k_devnet' };

test('relic delivery identities survive fulfillment and profile adapters without crate claims', async () => {
  const items = [{ kind: 'relic', refId: 18 }, { kind: 'dude', refId: 7 }, { kind: 'relic', refId: 1 }];
  const order = fulfillmentOrderFromRecord('42', { ...fields, items }, options)!;
  assert.deepEqual(order.relics, [1, 18]);
  assert.deepEqual(order.boxes, []);
  assert.deepEqual(order.looseDudes, [7]);
  assert.deepEqual(order.cardClaims, []);
  const api = createFulfillmentApiClient(async () => ({ orders: [order] }));
  assert.deepEqual((await api.listFulfillmentOrders({ dropId: options.dropId })).orders[0].relics, [1, 18]);
  assert.deepEqual(parseDeliveryOrderSummary({ ...fields, dropId: options.dropId, deliveryId: 42, items })?.items, items);
});

test('fulfillment API defaults legacy relic lists and rejects malformed lists', async () => {
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  assert.deepEqual(order.relics, []);
  const legacy = { ...order, relics: undefined };
  const api = createFulfillmentApiClient(async () => ({ orders: [legacy] }));
  assert.deepEqual((await api.listFulfillmentOrders({ dropId: options.dropId })).orders[0].relics, []);
  for (const relics of [null, {}, '1', [0], [-1], [1.5], ['1'], [NaN]]) {
    const invalid = createFulfillmentApiClient(async () => ({ orders: [{ ...order, relics }] }));
    await assert.rejects(invalid.listFulfillmentOrders({ dropId: options.dropId }), /Invalid fulfillment orders response/);
  }
});

test('Ethereum fulfillment transactions survive the stored order and API adapters', async () => {
  for (const chainId of [11155111, 31337]) {
    const order = fulfillmentOrderFromRecord('42', {
      ...fields, chainId, deliverySignature: `0x${'AB'.repeat(32)}`,
    }, options);
    assert.deepEqual(order?.ethereumTransaction, { chainId, hash: HASH });
    const api = createFulfillmentApiClient(async () => ({ orders: [order] }));
    const response = await api.listFulfillmentOrders({ dropId: options.dropId });
    assert.deepEqual(response.orders[0].ethereumTransaction, { chainId, hash: HASH });
  }
});

test('fulfillment adapters omit invalid or unrelated stored Ethereum transactions', () => {
  for (const changes of [
    { source: 'onchain' }, { source: undefined }, { chainId: 1 }, { chainId: '11155111' },
    { chainId: undefined }, { deliverySignature: null }, { deliverySignature: '0xab' },
    { deliverySignature: `https://example.com/${HASH}` },
  ]) {
    const order = fulfillmentOrderFromRecord('42', { ...fields, ...changes }, options);
    assert.ok(order);
    assert.equal(order.ethereumTransaction, undefined);
  }
});

test('fulfillment API rejects malformed transaction references and accepts legacy orders', async () => {
  const order = fulfillmentOrderFromRecord('42', fields, options)!;
  for (const ethereumTransaction of [
    { chainId: 1, hash: HASH }, { chainId: '11155111', hash: HASH },
    { chainId: 11155111, hash: 'javascript:alert(1)' }, { chainId: 11155111 },
    { chainId: 11155111, hash: HASH, explorerUrl: 'https://example.com' }, null,
  ]) {
    const api = createFulfillmentApiClient(async () => ({ orders: [{ ...order, ethereumTransaction }] }));
    await assert.rejects(api.listFulfillmentOrders({ dropId: options.dropId }), /Invalid fulfillment orders response/);
  }
  const api = createFulfillmentApiClient(async () => ({ orders: [{ ...order, ethereumTransaction: undefined }] }));
  assert.equal((await api.listFulfillmentOrders({ dropId: options.dropId })).orders.length, 1);
});

test('fulfillment previews deduplicate only pending reads within the same scope and refetch later edits', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let image = 'data:image/svg+xml;base64,Zmlyc3Q=';
  const requests: RequestInit[] = [];
  const fetch = mockMethod(t, globalThis, 'fetch', async (_input, init) => {
    requests.push(init ?? {});
    await held;
    return Response.json({ name: 'Receipt', image });
  });
  const first = loadEthereumFulfillmentPreview('artwork_receipt', 222222, 'deployment-a');
  const duplicate = loadEthereumFulfillmentPreview('artwork_receipt', 222222, 'deployment-a');
  const other = loadEthereumFulfillmentPreview('artwork_receipt', 222222, 'deployment-b');
  assert.equal(first, duplicate);
  assert.notEqual(first, other);
  assert.equal(fetch.mock.callCount(), 2);
  release();
  assert.deepEqual(await Promise.all([first, duplicate, other]), [image, image, image]);
  image = 'https://future-cdn.example/artwork-receipt.webp';
  assert.equal(await loadEthereumFulfillmentPreview('artwork_receipt', 222222, 'deployment-a'), image);
  assert.equal(fetch.mock.callCount(), 3);
  assert.ok(requests.every(request => request.cache === 'no-store'));
});

test('cancelling an export keeps a shared on-screen Ethereum preview loading', async t => {
  const response = Promise.withResolvers<Response>();
  const fetch = mockMethod(t, globalThis, 'fetch', () => response.promise);
  const controller = new AbortController();
  const exporting = loadEthereumFulfillmentPreview('crate_receipt', 1, 'shared', controller.signal);
  const display = loadEthereumFulfillmentPreview('crate_receipt', 1, 'shared');
  controller.abort();
  await assert.rejects(exporting, { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1]?.signal?.aborted, false);
  const image = 'https://cdn.example/receipt.webp';
  response.resolve(Response.json({ name: 'Receipt', image }));
  assert.equal(await display, image);
});

test('the last cancelled preview reader stops the fetch and an immediate retry starts fresh', async t => {
  const stale = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  const fetch = mockMethod(t, globalThis, 'fetch', () => fresh.promise);
  fetch.mock.mockImplementationOnce(() => stale.promise);
  const preview = (signal?: AbortSignal) => loadEthereumFulfillmentPreview('crate_receipt', 2, 'retry', signal);
  await assert.rejects(preview(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
  const first = new AbortController();
  const second = new AbortController();
  const one = preview(first.signal);
  const two = preview(second.signal);
  assert.equal(fetch.mock.callCount(), 1);
  const signal = fetch.mock.calls[0].arguments[1]?.signal;
  first.abort();
  assert.equal(signal?.aborted, false);
  second.abort();
  assert.equal(signal?.aborted, true);
  const retry = preview();
  assert.equal(fetch.mock.callCount(), 2);
  stale.reject(new Error('Late fetch failure'));
  await Promise.all([assert.rejects(one, { name: 'AbortError' }), assert.rejects(two, { name: 'AbortError' })]);
  assert.equal(preview(), retry);
  const image = 'https://cdn.example/retry.webp';
  fresh.resolve(Response.json({ name: 'Receipt', image }));
  assert.equal(await retry, image);
});

test('a throttled preview shares the retry and uses a fresh timeout after Retry-After', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const image = 'https://cdn.example/receipt.webp';
  const fetch = mockMethod(t, globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image }));
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 429, headers: { 'Retry-After': '60.5' } }));
  const exportJob = new AbortController();
  const pending = loadEthereumFulfillmentPreview('crate_receipt', 3, 'shared', exportJob.signal);
  await new Promise(resolve => setImmediate(resolve));
  const display = loadEthereumFulfillmentPreview('crate_receipt', 3, 'shared');
  exportJob.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  t.mock.timers.tick(60_499);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(await display, image);
  assert.equal(fetch.mock.callCount(), 2);
  const [first, retry] = fetch.mock.calls;
  assert.equal(first.arguments[0], retry.arguments[0]);
  assert.notEqual(first.arguments[1]?.signal, retry.arguments[1]?.signal);
  assert.equal(retry.arguments[1]?.signal?.aborted, false);
});

test('cancelling the last preview reader during backoff prevents a retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const fetch = mockMethod(t, globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const pending = loadEthereumFulfillmentPreview('crate_receipt', 4, 'cancel', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 1);
});

test('preview throttling falls back to 60 seconds and stops after two retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = mockMethod(t, globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const pending = loadEthereumFulfillmentPreview('crate_receipt', 5);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(59_999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetch.mock.callCount(), attempt);
    t.mock.timers.tick(1);
  }
  await assert.rejects(pending, /temporarily unavailable/);
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(loadEthereumFulfillmentPreview('crate_receipt', 5), /temporarily unavailable/);
  assert.equal(fetch.mock.callCount(), 4);
});

test('fulfillment previews reject unsafe image URLs', async t => {
  let image = '';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ name: 'Receipt', image }));
  for (image of ['http://example.com/receipt.webp', 'https://user@example.com/receipt.webp', 'javascript:alert(1)']) {
    await assert.rejects(loadEthereumFulfillmentPreview('crate_receipt', 1), /Invalid Ethereum preview/);
  }
});
