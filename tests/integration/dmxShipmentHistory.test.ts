import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import { handleEthereumRequest } from '../../cloud/workers/api/src/ethereumHandler.ts';
import { commerceKeys } from '../../cloud/workers/api/src/commerceRepository.ts';
import { seedCommerceDocuments } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { dmxRedemptionWorker, wallet } from '../../cloud/workers/api/test/dmxRedemptionWorker.ts';
import { MAX_SHIPMENT_PAGE_LIMIT } from '../../shared/shipmentHistory.ts';
import { setupFrontendDom } from '../helpers/frontendDom.ts';
import { mockMethod } from '../helpers/mockMethod.ts';

test('DMX refresh reads each loaded page once with fresh cursors and updates older shipments', async t => {
  const { dom } = setupFrontendDom();
  const { act, renderHook, waitFor } = await import('@testing-library/react');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { refreshDmxRedemptionHistory, useDmxRedemptionHistory } = await import('../../src/ethereum/useDmxRedemptionHistory.ts');
  const { dmxRedemptionScope } = await import('../../src/ethereum/dmxRedemption.ts');
  const worker = await dmxRedemptionWorker(t, 1);
  const { session, network, env, state, repository } = worker;
  const { dropId } = session;
  const scope = dmxRedemptionScope(network, wallet);
  const client = new QueryClient();
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const cursors: (number | null)[] = [];
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    request.headers.set('Origin', 'https://mons.shop');
    const url = new URL(request.url);
    assert.equal(url.pathname, '/ethereum/shipments');
    cursors.push(JSON.parse(url.searchParams.get('cursor') ?? 'null')?.sortAtMs ?? null);
    return handleEthereumRequest(request, env, url.pathname, {
      nowMs: () => state.nowMs, fetch: async () => assert.fail('Unexpected provider request'),
    });
  });
  seedCommerceDocuments(worker, Array.from({ length: MAX_SHIPMENT_PAGE_LIMIT + 1 }, (_, index) => ({
    key: commerceKeys.deliveryOrder(dropId, String(index + 1)),
    data: { owner: wallet, status: 'ready_to_ship', createdAt: index + 1, items: [{ kind: 'dude', refId: index + 1 }] },
  })));
  const view = renderHook(() => useDmxRedemptionHistory(scope, session, error => { throw error; }), { wrapper });
  t.after(() => { view.unmount(); client.clear(); dom.window.close(); });
  await waitFor(() => assert.equal(view.result.current.hasMore, true));
  await act(async () => { await view.result.current.fetchMore(); });
  await waitFor(() => assert.equal(view.result.current.orders.length, MAX_SHIPMENT_PAGE_LIMIT + 1));
  assert.deepEqual(cursors, [null, 2]);

  await repository.run(state.nowMs, async unit => {
    await unit.create(commerceKeys.deliveryOrder(dropId, '200'), {
      owner: wallet, status: 'ready_to_ship', createdAt: 200, items: [{ kind: 'dude', refId: 200 }],
    });
    await unit.update(commerceKeys.deliveryOrder(dropId, '1'), { fulfillmentStatus: 'Shipped' });
  });
  await act(async () => { await refreshDmxRedemptionHistory(client, scope); });
  await waitFor(() => assert.equal(view.result.current.orders.at(-1)?.fulfillmentStatus, 'Shipped'));
  assert.deepEqual(cursors, [null, 2, null, 3]);
  assert.equal(view.result.current.orders[0].deliveryId, 200);
  assert.equal(view.result.current.orders.length, MAX_SHIPMENT_PAGE_LIMIT + 2);
  assert.equal(view.result.current.hasMore, false);
});
