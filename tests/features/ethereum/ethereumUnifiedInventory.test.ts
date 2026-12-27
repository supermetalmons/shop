import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { resolveEthereum111kConfig } from '../../../shared/ethereum/config.ts';
import type { EthereumInventoryItem, EthereumInventoryResponse } from '../../../shared/ethereum/api.ts';
import { ethereumAssetId, ETHEREUM_MAX_INVENTORY_EXPECTED_IDS } from '../../../shared/ethereum/protocol.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { buildEthereumInventoryItems } from '../../../src/ethereum/inventory.ts';
import { EthereumCatalogChangedError } from '../../../src/ethereum/catalogRevision.ts';

let { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } = await import('@tanstack/react-query');
const { ethereumApi } = await import('../../../src/ethereum/api.ts');
const { ethereumInventoryQueryKey, ethereumInventoryScope, readEthereumExpected, writeEthereumExpected } = await import('../../../src/ethereum/state.ts');
const { readEthereumConfirmedInventory, rememberEthereumConfirmedInventory } = await import('../../../src/ethereum/confirmedInventory.ts');
const { fetchEthereumInventory } = await import('../../../src/ethereum/inventoryQuery.ts');
const { useEthereumInventory } = await import('../../../src/ethereum/useEthereumInventory.ts');
dom.window.close();
const clients: InstanceType<typeof QueryClient>[] = [];
const owner = `0x${'11'.repeat(20)}`;
const config = resolveEthereum111kConfig({ contractAddress: `0x${'33'.repeat(20)}` });

beforeEach(() => { ({ dom } = setupFrontendDom()); });
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); dom.window.close(); });

function token(tokenId: string, kind: EthereumInventoryItem['kind'] = 'artwork'): EthereumInventoryItem {
  return { id: ethereumAssetId(config.chainId, config.contractAddress!, tokenId), tokenId, kind,
    displayId: Number(tokenId), name: `${kind} ${tokenId}`, owner, chainId: config.chainId,
    contractAddress: config.contractAddress!, image: `https://cdn.mons.shop/${tokenId}.webp` };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('one inventory orders pending mints and Ethereum container groups before the unchanged Solana sequence', () => {
  const solanaItems: InventoryItem[] = [
    { id: 'sol-art', kind: 'dude', name: 'Solana art', dropId: 'mi_note_cards' },
    { id: 'sol-box', kind: 'box', name: 'Solana box', dropId: 'mi_note_cards' },
  ];
  const inputs = [token('1'), token('2', 'crate'), token('3', 'warehouse'), token('4', 'relic'), token('5'), token('6', 'crate_receipt')];
  const inventory = buildEthereumInventoryItems({ items: [...inputs, inputs[0]], solanaItems, dropId: '111k', pendingMints: [
    { id: 'older', kind: 'crate', quantity: 2, submittedAt: 10 },
    { id: 'newer', kind: 'warehouse', quantity: 1, submittedAt: 20 },
  ] });
  assert.deepEqual(inventory.items.map(item => item.id), [
    'ethereum-pending:newer:0', 'ethereum-pending:older:0', 'ethereum-pending:older:1',
    inputs[2].id, inputs[3].id, inputs[1].id, inputs[0].id, inputs[4].id, 'sol-art', 'sol-box',
  ]);
  assert.deepEqual([...inventory.busyItemIds], inventory.items.slice(0, 3).map(item => item.id));
  assert.ok(inventory.items.slice(0, -2).every(item => item.dropId === '111k'));
  assert.equal(inventory.items.at(-2), solanaItems[0]);
  assert.equal(inventory.items.at(-1), solanaItems[1]);
  assert.equal(inventory.items[0].image, 'https://cdn.lil.org/nft/111k/warehouse.webp');
  assert.equal(inventory.items[1].image, 'https://cdn.lil.org/nft/111k/crate.webp');
  assert.deepEqual(inputs.map(item => item.tokenId), ['1', '2', '3', '4', '5', '6']);
});

test('settled mint placeholders disappear without marking confirmed tokens busy', () => {
  const inventory = buildEthereumInventoryItems({ items: [token('1', 'crate')], pendingMints: [], solanaItems: [], dropId: config.dropId });
  assert.deepEqual(inventory.items.map(item => item.id), [token('1').id]);
  assert.equal(inventory.busyItemIds.size, 0);
  assert.equal(inventory.items[0].status, undefined);
});

test('all inventory cursor pages load sequentially, deduplicate tokens and send expected IDs only on the first page', async t => {
  const calls: Array<{ cursor: string | null; expected: string[] }> = [];
  let active = 0;
  const pages: EthereumInventoryResponse[] = [
    { items: [token('1'), token('2')], nextCursor: 'second', observedBlock: 10 },
    { items: [], nextCursor: 'third', observedBlock: 11 },
    { items: [{ ...token('2'), name: 'Updated artwork' }, token('3')], nextCursor: null, observedBlock: 12 },
  ];
  mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, cursor, _signal, expected = []) => {
    assert.equal(active++, 0);
    calls.push({ cursor, expected });
    await Promise.resolve();
    active--;
    return pages[calls.length - 1];
  });
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, ['99']);
  assert.deepEqual(calls, [{ cursor: null, expected: ['99'] }, { cursor: 'second', expected: [] }, { cursor: 'third', expected: [] }]);
  assert.deepEqual(result.items.map(item => item.tokenId), ['1', '2', '3']);
  assert.equal(result.items[1].name, 'Updated artwork');
  assert.equal(result.nextCursor, null);
  assert.equal(result.observedBlock, 10);
});

test('a 300-item wallet previews after one page and grows without rebuilding the grid on every response', async t => {
  const items = Array.from({ length: 300 }, (_, i) => token(String(i + 1)));
  const previews: EthereumInventoryItem[][] = [];
  const request = mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, cursor) => {
    const start = Number(cursor);
    const end = start + 30;
    if (start === 30) assert.deepEqual(previews, [items.slice(0, 30)]);
    return { items: items.slice(start, end), nextCursor: end < items.length ? String(end) : null, observedBlock: 10 + start };
  });
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, [], page => previews.push(page));
  assert.equal(request.mock.callCount(), 10);
  assert.deepEqual(previews.map(page => page.length), [30, 60, 120, 240]);
  for (const preview of previews) assert.deepEqual(preview, items.slice(0, preview.length));
  assert.deepEqual(result, { items, nextCursor: null, observedBlock: 10 });
});

test('empty and receipt-only pages do not delay the first visible preview', async t => {
  const pages = [[], [token('1', 'crate_receipt')], [token('2')], [token('3')]];
  let count = 0;
  const previews: number[] = [];
  t.mock.method(ethereumApi, 'inventory', async () => ({
    items: pages[count++], nextCursor: count === pages.length ? null : String(count), observedBlock: 1,
  }));
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, [], () => previews.push(count));
  assert.deepEqual(previews, [3]);
  assert.deepEqual(result.items, pages.flat());
});

test('repeated inventory cursor cycles fail instead of fetching indefinitely', async t => {
  let count = 0;
  t.mock.method(ethereumApi, 'inventory', async () => ({ items: [], observedBlock: 1, nextCursor: ++count === 2 ? 'other' : 'repeated' }));
  await assert.rejects(fetchEthereumInventory(config, owner, new AbortController().signal), /Couldn’t load your collection/);
  assert.equal(count, 3);
});

test('concurrent expected-ID inventory requests cannot merge different catalog identities', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], nextCursor: null, observedBlock: 1,
    deploymentId: ++calls === 1 ? 'first' : 'second', catalogRevision: 0 }));
  await assert.rejects(ethereumApi.inventory(config, owner, null, undefined,
    Array.from({ length: 101 }, (_, index) => String(index + 1))), EthereumCatalogChangedError);
  assert.equal(calls, 2);
});

for (const stage of ['cursor', 'expected'] as const) test(`catalog changes during ${stage} inventory aggregation retry internally`, async t => {
  let calls = 0;
  t.mock.method(ethereumApi, 'inventory', async () => ({ items: [token(String(++calls))], observedBlock: calls,
    nextCursor: stage === 'cursor' && calls === 1 ? 'more' : null, deploymentId: 'v17', catalogRevision: calls - 1 }));
  const expected = stage === 'expected' ? Array.from({ length: ETHEREUM_MAX_INVENTORY_EXPECTED_IDS + 1 }, (_, index) => String(index + 1)) : [];
  const previews: string[][] = [];
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, expected,
    items => previews.push(items.map(item => item.tokenId)));
  assert.deepEqual(previews, stage === 'cursor' ? [['1'], []] : [['1'], [], ['3'], []]);
  assert.equal(calls, stage === 'cursor' ? 3 : 4);
  assert.equal(result.catalogRevision, calls - 1);
  assert.equal(result.items[0].tokenId, '3');
});

test('refreshing an unchanged inventory does not rerender the grid after a preview', async t => {
  notifyManager.setScheduler(queueMicrotask);
  t.after(() => notifyManager.setScheduler(defaultScheduler));
  const first = deferred<void>();
  const second = deferred<void>();
  let reads = 0;
  mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, cursor) => {
    if (cursor) await (++reads === 1 ? first : second).promise;
    return { items: [token(cursor ?? '1')], nextCursor: cursor ? null : '2', observedBlock: 10 };
  });
  const client = new QueryClient();
  clients.push(client);
  const scope = ethereumInventoryScope(config, owner)!;
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  let renders = 0;
  const view = renderHook(() => {
    const { query: { data, error, isPending }, previewItems } = useEthereumInventory(config, owner, scope);
    renders++;
    return { data, error, isPending, previewItems };
  }, { wrapper });
  await waitFor(() => assert.deepEqual(view.result.current.previewItems, [token('1')]));
  await act(async () => first.resolve());
  assert.deepEqual(view.result.current.data?.items, [token('1'), token('2')]);
  const settled = renders;
  let refresh!: Promise<void>;
  await act(async () => { refresh = client.invalidateQueries({ queryKey: ethereumInventoryQueryKey(scope, config) }); });
  assert.equal(reads, 2);
  await act(async () => { second.resolve(); await refresh; });
  assert.equal(renders, settled);
});

test('a catalog revision refresh keeps visible inventory and lets an in-flight read finish', async t => {
  const stale = deferred<EthereumInventoryResponse>();
  const before = { ...config, deploymentId: 'v17', catalogRevision: 0 };
  const after = { ...before, catalogRevision: 1 };
  let staleSignal!: AbortSignal;
  let calls = 0;
  mockMethod(t, ethereumApi, 'inventory', async (requested, _owner, _cursor, signal) => {
    if (requested.catalogRevision === 1) return { items: [{ ...token('2'), metadataRevision: 2 }], nextCursor: null, observedBlock: 2,
      deploymentId: 'v17', catalogRevision: 1 };
    if (++calls === 1) return { items: [token('1')], nextCursor: null, observedBlock: 1, deploymentId: 'v17', catalogRevision: 0 };
    staleSignal = signal!;
    return stale.promise;
  });
  const client = new QueryClient();
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(current => useEthereumInventory(current, owner, ethereumInventoryScope(current, owner)).query, {
    wrapper, initialProps: before,
  });
  await waitFor(() => assert.deepEqual(view.result.current.data?.items, [token('1')]));
  let pending!: Promise<unknown>;
  await act(async () => { pending = view.result.current.refetch(); });
  assert.ok(staleSignal);
  view.rerender(after);
  assert.deepEqual(view.result.current.data?.items, [token('1')]);
  assert.equal(staleSignal.aborted, false);
  await act(async () => stale.resolve({ items: [token('3')], nextCursor: null, observedBlock: 1, deploymentId: 'v17', catalogRevision: 0 }));
  await act(async () => { await pending; });
  await waitFor(() => assert.deepEqual(view.result.current.data?.items, [{ ...token('2'), metadataRevision: 2 }]), { timeout: 3_000 });
  assert.equal(view.result.current.data?.catalogRevision, 1);
});

test('an aborted inventory read stops before requesting another cursor', async t => {
  const controller = new AbortController();
  const request = t.mock.method(ethereumApi, 'inventory', async () => {
    controller.abort();
    return { items: [token('1')], observedBlock: 1, nextCursor: 'more' };
  });
  await assert.rejects(fetchEthereumInventory(config, owner, controller.signal), { name: 'AbortError' });
  assert.equal(request.mock.callCount(), 1);
});

test('an older item revision cannot replace newer metadata in the same inventory cache', async t => {
  const scoped = { ...config, deploymentId: 'v17', catalogRevision: 1 };
  const painting = { ...token('1'), metadataRevision: 3, category: 'painting' as const,
    image: 'https://cdn.lil.org/nft/111k/paintings/30991.png', revealStatus: 'revealed' as const };
  const egg = { ...painting, metadataRevision: 0, category: 'egg' as const, image: 'https://cdn.lil.org/nft/111k/eggs/76642.png' };
  let reads = 0;
  t.mock.method(ethereumApi, 'inventory', async () => ({ items: [++reads === 1 ? painting : egg], nextCursor: null,
    observedBlock: reads, deploymentId: 'v17', catalogRevision: 1 }));
  const client = new QueryClient();
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => useEthereumInventory(scoped, owner, ethereumInventoryScope(scoped, owner)).query, { wrapper });
  await waitFor(() => assert.equal(view.result.current.data?.items[0].image, painting.image));
  await act(async () => { await view.result.current.refetch(); });
  await waitFor(() => assert.equal(view.result.current.data?.observedBlock, 2));
  assert.equal(view.result.current.data?.items[0].image, painting.image);
  assert.equal(view.result.current.data?.items[0].metadataRevision, 3);
});

for (const change of ['owner', 'contract', 'deployment'] as const) test(`inventory ${change} changes abort stale pages and isolate the new collection`, async t => {
  const stale = deferred<EthereumInventoryResponse>();
  let staleSignal!: AbortSignal;
  const nextOwner = change === 'owner' ? `0x${'22'.repeat(20)}` : owner;
  const nextConfig = change === 'contract' ? resolveEthereum111kConfig({ contractAddress: `0x${'44'.repeat(20)}` })
    : change === 'deployment' ? { ...config, deploymentId: 'replacement' } : config;
  const nextToken = { ...token('3'), owner: nextOwner, contractAddress: nextConfig.contractAddress!,
    id: ethereumAssetId(nextConfig.chainId, nextConfig.contractAddress!, '3') };
  const expected: string[][] = [];
  mockMethod(t, ethereumApi, 'inventory', async (requestedConfig, requestedOwner, cursor, signal, expectedIds = []) => {
    if (requestedConfig === config && requestedOwner === owner) {
      if (cursor === null) return { items: [token('1')], nextCursor: 'more', observedBlock: 1 };
      staleSignal = signal!;
      return stale.promise;
    }
    expected.push(expectedIds);
    return { items: [nextToken], nextCursor: null, observedBlock: 2, deploymentId: nextConfig.deploymentId };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const nextScope = ethereumInventoryScope(nextConfig, nextOwner)!;
  writeEthereumExpected(nextScope, ['3']);
  const view = renderHook(({ currentConfig, currentOwner }) => useEthereumInventory(
    currentConfig, currentOwner, ethereumInventoryScope(currentConfig, currentOwner)), {
    wrapper, initialProps: { currentConfig: config, currentOwner: owner },
  });
  await waitFor(() => assert.deepEqual(view.result.current.previewItems, [token('1')]));
  const initial = view.result.current.query;
  assert.equal(initial.isPending, true);
  assert.equal(client.getQueryData(ethereumInventoryQueryKey(ethereumInventoryScope(config, owner), config)), undefined);
  view.rerender({ currentConfig: nextConfig, currentOwner: nextOwner });
  assert.equal(view.result.current.previewItems, undefined);
  await waitFor(() => assert.equal(view.result.current.query.data?.items[0]?.id, nextToken.id));
  assert.equal(staleSignal.aborted, true);
  assert.deepEqual(expected, [['3']]);
  await act(async () => { stale.resolve({ items: [token('2')], nextCursor: 'another', observedBlock: 1 }); });
  assert.deepEqual(view.result.current.query.data?.items, [nextToken]);
});

for (const cached of [false, true]) test(`a failed later page ${cached ? 'preserves the last complete inventory' : 'discards the initial preview'}`, async t => {
  const last = Promise.withResolvers<EthereumInventoryResponse>();
  const cursors: Array<string | null> = [];
  mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, cursor) => {
    cursors.push(cursor);
    if (cursor) return last.promise;
    return cursors.length === 1 ? { items: [token('2')], nextCursor: 'more', observedBlock: 2 }
      : { items: [token('3')], nextCursor: null, observedBlock: 3 };
  });
  const client = new QueryClient();
  clients.push(client);
  const scope = ethereumInventoryScope(config, owner)!;
  const key = ethereumInventoryQueryKey(scope, config);
  const previous = cached ? { items: [token('1')], nextCursor: null, observedBlock: 1 } : undefined;
  if (previous) client.setQueryData(key, previous, { updatedAt: 1 });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => useEthereumInventory(config, owner, scope), { wrapper });
  await waitFor(() => assert.equal(cursors.length, 2));
  await waitFor(() => assert.deepEqual(view.result.current.previewItems, cached ? undefined : [token('2')]));
  assert.equal(view.result.current.query.isError, false);
  assert.deepEqual(view.result.current.query.data, previous);
  assert.deepEqual(client.getQueryData(key), previous);
  await act(async () => last.reject(new Error('Connection lost')));
  await waitFor(() => assert.equal(view.result.current.query.isError, true));
  assert.equal(view.result.current.previewItems, undefined);
  assert.deepEqual(view.result.current.query.data, previous);
  assert.deepEqual(client.getQueryData(key), previous);
  await act(async () => { await view.result.current.query.refetch(); });
  await waitFor(() => assert.deepEqual(view.result.current.query.data?.items, [token('3')]));
  assert.deepEqual(cursors, [null, 'more', null]);
});

for (const count of [600, 611]) test(`${count} confirmed unpack outputs survive index lag without restoring transferred tokens`, async t => {
  const scope = ethereumInventoryScope(config, owner)!;
  const ids = Array.from({ length: count }, (_, index) => String(index + 1));
  writeEthereumExpected(scope, ids);
  assert.equal(readEthereumExpected(scope).length, 500);
  rememberEthereumConfirmedInventory(scope, 'first-unpack', ids.slice(0, 300), ['111112'], Date.now());
  rememberEthereumConfirmedInventory(scope, 'second-unpack', ids.slice(300), ['111113'], Date.now());
  const otherScope = ethereumInventoryScope(config, `0x${'22'.repeat(20)}`)!;
  rememberEthereumConfirmedInventory(otherScope, 'another-owner', ['9001'], [], Date.now());
  const requested: string[][] = [];
  let transferred = false;
  let active = 0;
  let maximum = 0;
  mockMethod(t, globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    const expected = url.searchParams.get('expectedTokenIds')?.split(',') ?? [];
    requested.push(expected);
    maximum = Math.max(maximum, ++active);
    await Promise.resolve();
    active--;
    return Response.json({ items: expected.filter(id => !transferred || id !== '1').map(id => token(id)),
      nextCursor: null, observedBlock: 42 });
  });
  const client = new QueryClient();
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => useEthereumInventory(config, owner, scope).query, { wrapper });
  await waitFor(() => assert.equal(view.result.current.data?.items.length, count));
  assert.equal(maximum, 2);
  assert.ok(requested.every(chunk => chunk.length <= 100));
  assert.deepEqual(new Set(requested.flat()), new Set(ids));
  assert.equal(requested.flat().length, count);
  transferred = true;
  await act(async () => { await view.result.current.refetch(); });
  await waitFor(() => assert.equal(view.result.current.data?.items.length, count - 1));
  assert.equal(view.result.current.data?.items.some(item => item.tokenId === '1'), false);
  assert.equal(readEthereumExpected(scope).length, 500);
});

test('confirmed hints over the API limit use capped batches without repeating hints on cursor pages', async t => {
  const ids = Array.from({ length: 1505 }, (_, index) => String(index + 1));
  const requests: Array<{ cursor: string | null; expected: string[] }> = [];
  let active = 0;
  mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, cursor, _signal, expected = []) => {
    assert.equal(active++, 0);
    requests.push({ cursor, expected });
    assert.ok(expected.length <= 1000);
    await Promise.resolve();
    active--;
    return { items: expected.map(id => token(id)), nextCursor: cursor === null ? 'last-page' : null, observedBlock: 42 };
  });
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, [...ids, '1']);
  assert.equal(result.items.length, 1505);
  assert.deepEqual(requests.map(request => [request.cursor, request.expected.length]), [[null, 1000], ['last-page', 0], [null, 505]]);
  assert.deepEqual(requests.flatMap(request => request.expected), ids);
});

test('confirmed source burns prune old hints while authoritative ownership can restore a source after reorg', async t => {
  const scope = ethereumInventoryScope(config, owner)!;
  const submittedAt = Date.now();
  rememberEthereumConfirmedInventory(scope, 'mint', ['111112', '111113'], [], submittedAt);
  rememberEthereumConfirmedInventory(scope, 'unpack', ['1', '2'], ['111112'], submittedAt);
  writeEthereumExpected(scope, ['111112']);
  const requested: string[][] = [];
  mockMethod(t, ethereumApi, 'inventory', async (_config, _owner, _cursor, _signal, expected = []) => {
    requested.push(expected);
    return { items: [token('111112', 'crate')], nextCursor: null, observedBlock: 43 };
  });
  const client = new QueryClient();
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => useEthereumInventory(config, owner, scope).query, { wrapper });
  await waitFor(() => assert.equal(view.result.current.isSuccess, true));
  assert.deepEqual(new Set(requested.flat()), new Set(['111113', '1', '2']));
  assert.deepEqual(view.result.current.data?.items.map(item => item.tokenId), ['111112']);
});

test('confirmed hints and burn tombstones keep their original expiry and remain scoped by deployment and owner', t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const scope = ethereumInventoryScope(config, owner)!;
  const otherOwner = ethereumInventoryScope(config, `0x${'22'.repeat(20)}`)!;
  const otherContract = ethereumInventoryScope({ ...config, contractAddress: `0x${'44'.repeat(20)}` }, owner)!;
  const submittedAt = now - 25 * 60_000;
  rememberEthereumConfirmedInventory(scope, 'unpack', ['1'], ['111112'], submittedAt);
  rememberEthereumConfirmedInventory(scope, 'unpack', ['2'], ['111113'], now);
  assert.deepEqual(readEthereumConfirmedInventory(scope), { tokenIds: ['1', '2'], burnedTokenIds: ['111112', '111113'] });
  assert.deepEqual(readEthereumConfirmedInventory(otherOwner), { tokenIds: [], burnedTokenIds: [] });
  assert.deepEqual(readEthereumConfirmedInventory(otherContract), { tokenIds: [], burnedTokenIds: [] });
  assert.deepEqual(readEthereumConfirmedInventory(scope, submittedAt + 30 * 60_000), { tokenIds: [], burnedTokenIds: [] });
  assert.equal(window.localStorage.length, 0);
});

test('confirmed outputs survive storage write failure within the active tab', t => {
  const scope = ethereumInventoryScope(config, owner)!;
  const saving = t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('Storage full'); });
  rememberEthereumConfirmedInventory(scope, 'unpack', ['1', '2'], ['111112'], Date.now());
  assert.equal(saving.mock.callCount(), 1);
  assert.equal(window.localStorage.length, 0);
  assert.deepEqual(readEthereumConfirmedInventory(scope), { tokenIds: ['1', '2'], burnedTokenIds: ['111112'] });
});

test('an inventory update during a storage outage keeps previous hints and yields to a changed peer record', t => {
  const scope = ethereumInventoryScope(config, owner)!;
  const key = `ethereum111k:confirmed-inventory:v1:${scope}:unpack`;
  const submittedAt = Date.now() - 1000;
  const initial = { tokenIds: ['1'], burnedTokenIds: ['111112'] };
  window.localStorage.setItem(key, JSON.stringify({ ...initial, submittedAt }));
  assert.deepEqual(readEthereumConfirmedInventory(scope), initial);
  const blocked = t.mock.getter(window, 'localStorage', () => { throw new Error('Blocked'); });
  rememberEthereumConfirmedInventory(scope, 'unpack', ['2'], ['111113'], Date.now());
  const merged = { tokenIds: ['1', '2'], burnedTokenIds: ['111112', '111113'] };
  assert.deepEqual(readEthereumConfirmedInventory(scope), merged);
  blocked.mock.restore();
  assert.deepEqual(readEthereumConfirmedInventory(scope), merged);
  const peer = { tokenIds: ['3'], burnedTokenIds: ['111114'] };
  window.localStorage.setItem(key, JSON.stringify({ ...peer, submittedAt }));
  window.dispatchEvent(new window.Event('focus'));
  assert.deepEqual(readEthereumConfirmedInventory(scope), peer);
});
