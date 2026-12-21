import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { createElement, type PropsWithChildren } from 'react';
import { getPreorderConfig, preorderMetadataUri } from '../../shared/preorders.ts';
import { DEPLOYMENT_DROPS } from '../../shared/deploymentRegistry.ts';
import { SHOP_INVENTORY_STREAM_TYPE } from '../../shared/shopApi.ts';
import { createCommerceD1Harness } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { setupFrontendDom } from '../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { WalletContext } = await import('@solana/wallet-adapter-react');
const { useInventory } = await import('../../src/hooks/useInventory.ts');
const { handlePost } = await import(new URL('../../cloud/workers/api/src/shopInventory.ts', import.meta.url).href);
const { defaultDependencies } = await import(new URL('../../cloud/workers/api/src/publicRouteSupport.ts', import.meta.url).href);

const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed));
const owner = key(11).toBase58();
const wallet = {
  autoConnect: false, wallets: [], wallet: null, publicKey: key(11),
  connecting: false, connected: true, disconnecting: false,
  select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
  sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
  signMessage: undefined, signIn: undefined,
};
const devnet = getPreorderConfig('mi_note_cards_devnet')!;
const mainnet = DEPLOYMENT_DROPS.card_nft_2;
const packId = key(12).toBase58();
const preorderId = key(13).toBase58();
const pack = {
  id: packId, interface: 'MplCoreAsset', burnt: false, ownership: { owner },
  grouping: [{ group_key: 'collection', group_value: mainnet.collectionMint }],
  content: { json_uri: `${mainnet.metadataBase}/b1.json` },
};
const preorder = {
  ...pack, id: preorderId, grouping: [{ group_key: 'collection', group_value: devnet.collection }],
  content: { json_uri: preorderMetadataUri(devnet, 1) },
};
afterEach(cleanup);
after(() => dom.window.close());

for (const hasPack of [true, false]) test(hasPack
  ? 'mainnet renders while devnet is blocked and late preorder refreshes cannot overwrite a newer request'
  : 'devnet-only preorders stay loading until the first optional result and stay visible during refresh', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  t.after(() => client.clear());
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client },
    createElement(WalletContext.Provider, { value: wallet }, children));
  const calls: string[] = [];
  const commerce = createCommerceD1Harness({ observeStatement: ({ sql }) => {
    if (sql.includes('ORDER BY preorder.created_at_ms')) calls.push('history');
  } });
  t.after(() => commerce.database.close());
  let gate = Promise.withResolvers<void>();
  let aborted = false;
  let includePreorder = true;
  let unavailable = false;
  const providerFetch: typeof fetch = async (input, init) => {
    const rpc = JSON.parse(String(init?.body));
    const optional = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
    if (optional && unavailable) return new Response(null, { status: 400 });
    if (!rpc.params.cursor) {
      calls.push(optional ? 'devnet' : 'mainnet');
      if (optional) {
        init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
        await gate.promise;
      }
    }
    const items = rpc.params.cursor ? [] : optional ? (includePreorder ? [preorder] : []) : hasPack ? [pack] : [];
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
      limit: rpc.params.limit, items, ...(items.length ? { cursor: 'next' } : {}),
    } });
  };
  const http = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set('Origin', 'https://mons.shop');
    const { response } = await handlePost(request, {
      HELIUS_API_KEY: 'fixture-key', COMMERCE_DB: commerce.db, PUBLIC_SHOP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    }, '/inventory', { ...defaultDependencies, providerFetch, log: () => {} }, {
      upstreamCalls: 0, providerDurationMs: 0, expectedAssetIds: 0, expectedAssetRecoveryFailures: 0, expectedAssetResolved: 0,
    });
    assert.equal(response.headers.get('Content-Type'), SHOP_INVENTORY_STREAM_TYPE);
    return response;
  });
  const { result } = renderHook(() => useInventory(owner, { usePreorderRecovery: true }), { wrapper });
  const state = () => client.getQueryState(['inventory', owner, false]);
  const ids = () => result.current.data?.map(item => item.id);
  const primary = hasPack ? [packId] : [];
  await waitFor(() => assert.deepEqual(calls, ['history', 'mainnet', 'devnet']));
  await waitFor(() => assert.deepEqual(ids(), hasPack ? primary : undefined));
  assert.equal(result.current.isFetched, hasPack);
  assert.equal(state()?.fetchStatus, 'fetching');
  await act(async () => { gate.resolve(); });
  await waitFor(() => assert.deepEqual(ids(), [...primary, preorderId]));
  assert.equal(http.mock.callCount(), 1);
  unavailable = true;
  await act(async () => { await result.current.refetch(); });
  await waitFor(() => assert.equal(state()?.status, 'error'));
  assert.deepEqual(ids(), [...primary, preorderId]);
  unavailable = false;
  calls.length = 0;
  gate = Promise.withResolvers<void>();
  await act(async () => { void result.current.refetch(); });
  await waitFor(() => assert.deepEqual(calls, ['history', 'mainnet', 'devnet']));
  assert.deepEqual(ids(), [...primary, preorderId]);
  const stalled = gate;
  gate = Promise.withResolvers<void>();
  gate.resolve();
  includePreorder = false;
  await act(async () => { await result.current.refetch(); });
  await waitFor(() => assert.deepEqual(ids(), primary));
  assert.equal(aborted, true);
  includePreorder = true;
  await act(async () => { stalled.resolve(); });
  assert.deepEqual(ids(), primary);
  assert.equal(http.mock.callCount(), 4);
});
