import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider, QueryObserver } = await import('@tanstack/react-query');
const { useStripeCheckoutInventoryRecovery } = await import('../../../src/hooks/useStripeCheckoutInventoryRecovery.ts');
const { IncompleteDevnetInventoryError } = await import('../../../src/lib/inventoryQuery.ts');
afterEach(() => cleanup());
after(() => dom.window.close());

const checkout = (owner = 'wallet-a', key = 'checkout-1') => ({ owner, recoveredProfile: { owner, key } });
const inventoryKey = ['inventory', 'wallet-a', false];

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => undefined);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
  t.after(() => client.clear());
  function observe(queryKey: readonly unknown[]) {
    const reads: PromiseWithResolvers<unknown[]>[] = [];
    const observer = new QueryObserver(client, {
      queryKey,
      initialData: [],
      queryFn: () => {
        const read = Promise.withResolvers<unknown[]>();
        reads.push(read);
        return read.promise;
      },
    });
    t.after(observer.subscribe(() => {}));
    return reads;
  }
  const inventory = observe(inventoryKey);
  const boxes = observe(['pendingOpenBoxes', 'wallet-a', false]);
  const tick = (ms = 0) => act(async () => t.mock.timers.tick(ms));
  const view = renderHook(useStripeCheckoutInventoryRecovery, {
    initialProps: checkout(),
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    reactStrictMode: true,
  });
  await tick();
  return { ...view, client, inventory, boxes, observe, tick, warn };
}

test('StrictMode and duplicate checkouts share one refresh that settles before pending boxes', async t => {
  const { inventory, boxes, result, rerender, tick } = await setup(t);
  rerender(checkout());
  await tick();
  assert.equal(result.current, true);
  assert.deepEqual([inventory.length, boxes.length], [1, 1]);
  await act(async () => inventory[0].resolve([]));
  assert.equal(result.current, false);
  await act(async () => boxes[0].resolve([]));
  rerender(checkout());
  await tick();
  assert.deepEqual([inventory.length, boxes.length], [1, 1]);
});

test('a new checkout for the same wallet needs its own inventory response', async t => {
  const { inventory, result, rerender, tick } = await setup(t);
  rerender(checkout('wallet-a', 'checkout-2'));
  await tick();
  assert.equal(inventory.length, 2);
  await act(async () => inventory[0].resolve([]));
  assert.equal(result.current, true);
  await act(async () => inventory[1].resolve([]));
  assert.equal(result.current, false);
});

test('a late response for a previous wallet cannot settle the current checkout', async t => {
  const { observe, inventory, result, rerender, tick } = await setup(t);
  const second = observe(['inventory', 'wallet-b', false]);
  rerender(checkout('wallet-b'));
  await tick();
  await act(async () => inventory[0].resolve([]));
  assert.equal(result.current, true);
  await act(async () => second[0].resolve([]));
  assert.equal(result.current, false);
});

test('a missing optional preorder page ends recovery without a retry', async t => {
  const { inventory, result, tick, warn } = await setup(t);
  await act(async () => inventory[0].reject(new IncompleteDevnetInventoryError()));
  assert.equal(result.current, false);
  await tick(5_000);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(inventory.length, 1);
});

test('box results and manual inventory writes cannot settle a failed checkout refresh', async t => {
  const { client, inventory, boxes, result, tick } = await setup(t);
  await act(async () => inventory[0].reject(new Error('offline')));
  await act(async () => boxes[0].resolve([]));
  await act(async () => { client.setQueryData(inventoryKey, ['preview']); });
  assert.equal(result.current, true);
  void client.refetchQueries({ queryKey: inventoryKey });
  await act(async () => inventory[1].resolve([]));
  assert.equal(result.current, false);
  await tick(5_000);
  assert.equal(inventory.length, 2);
});

test('a failed inventory refresh retries after five seconds', async t => {
  const { inventory, result, tick, warn } = await setup(t);
  const error = new Error('offline');
  await act(async () => inventory[0].reject(error));
  assert.equal(warn.mock.calls[0].arguments[1], error);
  await tick(4_999);
  assert.equal(inventory.length, 1);
  await tick(1);
  assert.equal(inventory.length, 2);
  assert.equal(result.current, true);
  await act(async () => inventory[1].resolve([]));
  assert.equal(result.current, false);
});

test('unmount cancels a scheduled inventory retry', async t => {
  const { inventory, unmount, tick } = await setup(t);
  await act(async () => inventory[0].reject(new Error('offline')));
  unmount();
  await tick(5_000);
  assert.equal(inventory.length, 1);
});
