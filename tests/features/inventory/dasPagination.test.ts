import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchCollectionAssets, paginateDasAssets, tokenAccountPages } from '../../../scripts/shared/dasPagination.ts';

test('collection exports fall back only after an empty search and retain the metadata options', async () => {
  const calls: unknown[] = [];
  const result = await fetchCollectionAssets('collection-id', async (method, params) => {
    calls.push({ method, params });
    return { items: method === 'searchAssets' ? [] : [{ id: 'asset' }] };
  });
  const options = { page: 1, limit: 1_000, displayOptions: { showCollectionMetadata: true, showUnverifiedCollections: true } };
  assert.deepEqual(calls, [
    { method: 'searchAssets', params: { ...options, grouping: ['collection', 'collection-id'] } },
    { method: 'getAssetsByGroup', params: { ...options, groupKey: 'collection', groupValue: 'collection-id' } },
  ]);
  assert.deepEqual(result, { method: 'getAssetsByGroup', assets: [{ id: 'asset' }] });
});

test('collection exports follow full pages despite capped totals and keep first-seen order', async () => {
  const pages = [
    { page: 1, total: 2, limit: 2, items: [{ id: 'a' }, { id: 'b', owner: 'wallet' }] },
    { page: 2, total: 2, limit: 2, items: [{ owner: 'wallet', id: 'b' }, { id: 'c' }] },
    { page: 3, total: 2, limit: 2, items: [] },
  ];
  const result = await fetchCollectionAssets('collection-id', async (method, params) => {
    assert.equal(method, 'searchAssets');
    const page = pages.shift();
    assert.equal((params as { page: number }).page, page?.page);
    return page;
  });
  assert.equal(pages.length, 0);
  assert.deepEqual(result.assets.map(asset => asset.id), ['a', 'b', 'c']);
});

test('collection exports reject malformed or conflicting pages without returning a partial list', async () => {
  for (const invalid of [
    null, {}, { items: 'invalid' }, { items: [], page: 1 }, { items: [], limit: 2 },
    { items: [{ id: 'a' }, { id: 'b' }] }, { items: [null] }, { items: [{ id: ' ' }] },
    { items: [{ id: 1 }] }, { items: [{ id: 'a', owner: 'changed' }] },
  ]) {
    let calls = 0;
    await assert.rejects(fetchCollectionAssets('collection-id', async method => {
      assert.equal(method, 'searchAssets');
      return ++calls === 1 ? { limit: 1, items: [{ id: 'a' }] } : invalid;
    }), /Malformed DAS page 2|Missing asset ID on DAS page 2|Conflicting duplicate DAS asset a/);
    assert.equal(calls, 2);
  }
  await assert.rejects(fetchCollectionAssets('collection-id', async () => ({})), /Malformed DAS page 1/);
  await assert.rejects(fetchCollectionAssets('collection-id', async method =>
    method === 'searchAssets' ? { items: [] } : {}), /Malformed DAS page 1/);
});

test('the IRL claim audit accepts a matching or omitted limit without falling back to another search', async () => {
  for (const page of [{ items: [] }, { limit: 1_000, items: [{ id: 'one' }] }]) {
    let calls = 0;
    const result = await fetchCollectionAssets('collection-id', async method => {
      assert.equal(method, 'searchAssets');
      assert.equal(++calls, 1);
      return page;
    }, { mode: 'claim-audit' });
    assert.deepEqual(result.assets, page.items);
  }
});

test('the IRL claim audit rejects inconsistent limits before treating a page as terminal', async () => {
  for (const limit of [1, 0, 1_001, '1000', null]) {
    await assert.rejects(fetchCollectionAssets('collection-id', async () =>
      ({ limit, items: [{ id: 'one' }] }), { mode: 'claim-audit' }), /Expected a limit of 1000 on DAS page 1/);
  }
  const pages = [
    { items: Array.from({ length: 1_000 }, (_, id) => ({ id: String(id) })) },
    { limit: 1, items: [] },
  ];
  await assert.rejects(fetchCollectionAssets('collection-id', async () => pages.shift(),
    { mode: 'claim-audit' }), /Expected a limit of 1000 on DAS page 2/);
});

test('migration, export and audit scans fail at their separate page limits', async () => {
  const full = async () => ({ limit: 1, items: [{ id: 'asset' }] });
  await assert.rejects(paginateDasAssets(full), /exceeded 100 pages/);
  await assert.rejects(fetchCollectionAssets('collection-id', full), /exceeded 1000 pages/);
  const items = Array.from({length: 1_000}, (_, id) => ({id: String(id)}));
  await assert.rejects(fetchCollectionAssets('collection-id', async () => ({items}), {mode: 'claim-audit'}), /exceeded 19 pages/);
});

test('SPL holder exports follow cursors and count each token account once', async () => {
  const requests: unknown[] = [];
  const pages = tokenAccountPages('mint', async (method, params) => {
    assert.equal(method, 'getTokenAccounts');
    requests.push(params);
    return requests.length === 1
      ? { token_accounts: [{ address: 'first' }], cursor: 'next' }
      : { token_accounts: [{ address: 'first' }, { address: 'second' }], cursor: null };
  });
  assert.deepEqual(await Array.fromAsync(pages), [
    { page: 1, addresses: ['first'] }, { page: 2, addresses: ['second'] },
  ]);
  assert.deepEqual(requests, [{ mint: 'mint', limit: 1_000 }, { mint: 'mint', limit: 1_000, cursor: 'next' }]);
});

test('SPL holder exports reject malformed pages and repeated cursors', async () => {
  for (const invalid of [null, {}, { token_accounts: [null] }, { token_accounts: [{}] },
    { token_accounts: [], cursor: 1 }, { token_accounts: [], cursor: 'repeated' }]) {
    let calls = 0;
    const pages = tokenAccountPages('mint', async () => ++calls === 1
      ? { token_accounts: [{ address: 'first' }], cursor: 'repeated' } : invalid);
    await assert.rejects(Array.fromAsync(pages), /page 2/);
    assert.equal(calls, 2);
  }
});
