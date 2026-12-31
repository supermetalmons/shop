import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { createElement, useLayoutEffect, type PropsWithChildren } from 'react';
import { PublicKey } from '@solana/web3.js';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { FRONTEND_DROPS, getFrontendDrop } from '../../../src/config/deployment.ts';
import { normalizeBoxDisplayImage, resolveDropContent } from '../../../src/lib/dropContent.ts';
import { isOpenableBoxMinterItemsPerBox } from '../../../shared/boxMinterProtocol.ts';
import { hasDevnetInventoryAccess } from '../../../src/lib/fulfillmentAccess.ts';
import { figureMetadataCacheKey, getFigureMetadataSnapshot, loadFigureMetadata } from '../../../src/lib/figureMetadata.ts';
import type { InventoryItem, PendingOpenBox } from '../../../src/types.ts';
import {
  hiddenInventoryKey,
  loadHiddenAssets,
  loadPendingReveals,
  loadRecentReveals,
  persistHiddenAssets,
  persistPendingReveals,
  persistRecentReveals,
} from '../../../src/shop/persistedState.ts';
import type { RevealOverlayState } from '../../../src/shop/reveal/types.ts';

const { dom, setMediaQueryMatches } = setupFrontendDom();
const { act, cleanup, fireEvent, render, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { WalletContext } = await import('@solana/wallet-adapter-react');
const { useShopActionContinuation } = await import('../../../src/shop/account/useShopActionContinuation.ts');
const { useShopInventoryQueries } = await import('../../../src/shop/inventory/useShopInventoryQueries.ts');
const { useShopInventorySource, useShopInventoryMaintenance } = await import('../../../src/shop/inventory/useShopInventorySource.ts');
const { useShopInventoryView } = await import('../../../src/shop/inventory/useShopInventoryView.ts');
const { useInventorySelectionState, useProductInventorySelection } = await import('../../../src/shop/inventory/useInventorySelection.ts');
const { useShopInventorySelection, useShopInventorySelectionState } = await import('../../../src/shop/inventory/useShopInventorySelection.ts');
const { SolanaSelectionBar } = await import('../../../src/shop/ui/ShopSelectionBar.tsx');
type SourceOptions = Parameters<typeof useShopInventorySource>[0];
type Views = Parameters<typeof useShopInventoryMaintenance>[1];
type ViewOptions = Parameters<typeof useShopInventoryView>[0];
type SelectionOptions = Parameters<typeof useShopInventorySelection>[0];
const clients: InstanceType<typeof QueryClient>[] = [];

test('an ordinary wallet on a devnet route refreshes minted assets and recovers pending packs after reload', async (t) => {
  const { registerRecentExpectedInventoryAssets } = await import('../../../src/lib/recentExpectedInventoryAssets.ts');
  const walletKey = new PublicKey(new Uint8Array(32).fill(31));
  const owner = walletKey.toBase58();
  const packId = new PublicKey(new Uint8Array(32).fill(32)).toBase58();
  assert.equal(hasDevnetInventoryAccess(owner), false);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const calls: Array<{ path: string; body: { includeDevnet?: boolean; expectedAssetIds?: { devnet?: string[] } } }> = [];
  let opening = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), window.location.href).pathname;
    const body = JSON.parse(String(init?.body));
    calls.push({ path, body });
    const items = !body.includeDevnet ? [] : path.endsWith('/inventory')
      ? opening ? [] : [{ id: packId, dropId: 'mi_note_cards_devnet', kind: 'box', name: 'Pack #704', boxId: '704' }]
      : opening ? [{ dropId: 'mi_note_cards_devnet', pendingPda: new PublicKey(new Uint8Array(32).fill(33)).toBase58(),
        boxAssetId: packId, dudeAssetIds: [34, 35].map(seed => new PublicKey(new Uint8Array(32).fill(seed)).toBase58()) }] : [];
    return Response.json({ ok: true, items });
  });
  const wallet = {
    autoConnect: false, wallets: [], wallet: null, publicKey: walletKey,
    connecting: false, connected: true, disconnecting: false,
    select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  };
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client },
    createElement(WalletContext.Provider, { value: wallet }, children));
  const hook = ({ activeCluster }: { activeCluster: 'devnet' | 'mainnet-beta' }) =>
    useShopInventoryQueries(owner, hasDevnetInventoryAccess(owner) || activeCluster === 'devnet', false);
  const first = renderHook(hook, { initialProps: { activeCluster: 'devnet' }, wrapper });
  await waitFor(() => assert.deepEqual(first.result.current.inventory.map(item => item.id), [packId]));
  await waitFor(() => assert.equal(first.result.current.pendingOpenBoxesSuccess, true));
  registerRecentExpectedInventoryAssets(owner, 'devnet', [packId]);
  await act(async () => { await first.result.current.refreshInventoryAfterMint(); });
  assert.ok(calls.some(call => call.path.endsWith('/inventory') && call.body.includeDevnet === true &&
    call.body.expectedAssetIds?.devnet?.includes(packId)));
  assert.ok(calls.some(call => call.path.endsWith('/pending-open-boxes') && call.body.includeDevnet === true));
  opening = true;
  first.unmount();
  client.removeQueries();
  const reloaded = renderHook(hook, { initialProps: { activeCluster: 'devnet' }, wrapper });
  await waitFor(() => assert.deepEqual(reloaded.result.current.pendingOpenBoxes.map(item => item.boxAssetId), [packId]));
  reloaded.rerender({ activeCluster: 'mainnet-beta' });
  await waitFor(() => assert.equal(reloaded.result.current.pendingOpenBoxesSuccess, true));
  assert.deepEqual(reloaded.result.current.pendingOpenBoxes, []);
  assert.deepEqual(reloaded.result.current.inventory, []);
  assert.ok(calls.some(call => call.path.endsWith('/inventory') && call.body.includeDevnet !== true));
  assert.ok(calls.some(call => call.path.endsWith('/pending-open-boxes') && call.body.includeDevnet !== true));
});

afterEach(() => {
  cleanup();
  setMediaQueryMatches('(max-width: 720px)', false);
  clients.splice(0).forEach((client) => client.clear());
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
});
after(() => dom.window.close());

function box(id: string, dropId = 'card_nft_2', boxId?: string): InventoryItem {
  return { id, dropId, name: id, kind: 'box', image: `https://images.example/${id}.webp`, ...(boxId ? { boxId } : {}) };
}

function sourceOptions(overrides: Partial<SourceOptions> = {}): SourceOptions {
  const inventory: InventoryItem[] = [];
  const pendingOpenBoxes: PendingOpenBox[] = [];
  return {
    owner: 'wallet-a',
    connectedWallet: 'wallet-a',
    localAccountWallet: 'wallet-a',
    isViewerMode: false,
    requireKnownDropConfig: (dropId) => {
      const drop = getFrontendDrop(dropId || '');
      if (!drop) throw new Error(`Unknown test drop: ${dropId}`);
      return drop;
    },
    inventory,
    pendingOpenBoxes,
    inventoryFetched: true,
    pendingOpenBoxesSuccess: true,
    watchInventoryChanges: () => () => {},
    refetchInventory: async () => ({ data: inventory } as Awaited<ReturnType<SourceOptions['refetchInventory']>>),
    refetchPendingOpenBoxes: async () => ({ data: pendingOpenBoxes } as Awaited<ReturnType<SourceOptions['refetchPendingOpenBoxes']>>),
    refreshInventoryAfterMint: async () => ({ data: inventory } as Awaited<ReturnType<SourceOptions['refreshInventoryAfterMint']>>),
    ...overrides,
  };
}

const viewDefaults: Omit<ViewOptions, 'source' | keyof Views> = {
  routeDrop: getFrontendDrop('card_nft_2')!,
  receiptOperationHiddenAssets: new Set(),
  stripeCheckoutInventoryRefreshPending: false,
  stripeCheckoutProfileRecoveryPending: false,
  walletIdleReady: true,
  authReady: true,
  cardNft2PackInventoryPreviewVideo: { sources: [] },
  figureReferenceForDropId: (_dropId, reference) => `Figure ${reference}`,
  boxReferenceForDropId: (_dropId, reference) => `Pack ${reference}`,
  boxLabelForDropId: () => 'pack',
  boxImageForDropId: () => 'https://images.example/pack.webp',
};

const selectionDefaults: Omit<SelectionOptions, 'state' | 'inventoryView' | 'inventoryIndex' | 'pendingRevealIds' | 'owner' | 'connectedWallet'> = {
  pendingDeliveryItemIds: new Set(),
  isSignedInWallet: true,
  deliveryCountryCode: 'US',
  dismissalBlocked: false,
  getDropConfig: (dropId) => getFrontendDrop(dropId || 'card_nft_2'),
  canOpenBoxesForDropId: () => true,
  revealRendererForDropId: dropId => resolveDropContent(dropId).reveal.renderer,
};

type InventoryHarnessProps = {
  options: SourceOptions;
  views?: Views;
  viewOptions?: Partial<typeof viewDefaults>;
  selectionOptions?: Partial<typeof selectionDefaults>;
};

function useInventoryHarness({ options, views, viewOptions, selectionOptions }: InventoryHarnessProps) {
  const source = useShopInventorySource(options);
  const state = useShopInventorySelectionState(options);
  const presentation = views || {
    inventoryView: options.inventory,
    pendingOpenBoxesView: options.pendingOpenBoxes,
    revealOverlay: null,
  };
  useShopInventoryMaintenance(source, presentation);
  const view = useShopInventoryView({ ...viewDefaults, ...viewOptions, source, ...presentation });
  const selection = useShopInventorySelection({
    ...selectionDefaults,
    ...selectionOptions,
    state,
    inventoryView: presentation.inventoryView,
    inventoryIndex: view.inventoryIndex,
    pendingRevealIds: view.pendingRevealIds,
    owner: options.owner,
    connectedWallet: options.connectedWallet,
  });
  return { source, view, selection, state };
}

test('the first product selection after a wallet switch works before passive effects run', t => {
  const clearSolanaSelection = t.mock.fn();
  const { result, rerender } = renderHook((scope: string) => {
    const selection = useProductInventorySelection({
      scope, items: [{ id: 'first' }, { id: 'second' }], dismissalBlocked: false,
      solana: { selected: new Set<string>(), toggleSelected: assert.fail }, clearSolanaSelection,
      toggle: (ids, item) => new Set([...ids, item.id]),
    });
    useLayoutEffect(() => {
      if (scope === 'wallet-b') selection.toggleSelected('second');
    }, [scope]);
    return selection;
  }, { initialProps: 'wallet-a' });
  act(() => result.current.toggleSelected('first'));
  rerender('wallet-b');
  assert.deepEqual([...result.current.selected], ['second']);
  assert.equal(clearSolanaSelection.mock.callCount(), 2);
});

test('a late removal from an old product scope leaves the new selection alone', () => {
  const { result, rerender } = renderHook(useInventorySelectionState, { initialProps: 'wallet-a' });
  act(() => result.current.replaceSelection(['card']));
  const removeSubmitted = result.current.removeSelected;
  rerender('wallet-b');
  assert.equal(result.current.selected.size, 0);
  act(() => result.current.replaceSelection(['card', 'other']));
  act(() => removeSubmitted(['card']));
  assert.deepEqual([...result.current.selected], ['card', 'other']);
});

test('Solana selection renders only the applicable actions and keeps progress controls disabled', () => {
  const inventory = [box('pack'), box('clear-pack', 'clear_cards', '1'),
    { id: 'card', kind: 'dude', name: 'Card', dropId: 'clear_cards', dudeId: 1, image: 'https://images.example/card.webp' } as const];
  const options = sourceOptions({ inventory });
  const { result } = renderHook(() => useInventoryHarness({ options }));
  const calls: string[] = [];
  const panel = (startOpenLoading: string | null = null, signingIn = false) => createElement(SolanaSelectionBar, {
    selection: result.current.selection,
    viewItem: item => calls.push('view ' + item.id), openBox: item => calls.push('open ' + item.id),
    handleOpenShip: () => calls.push('ship'), walletActionBusy: signingIn, shippingSignInPending: signingIn,
    startOpenLoading, openActionProgressForDropId: () => 'Opening…', openActionLabelForDropId: () => 'Open',
  });
  const view = render(panel());
  const buttons = () => view.queryAllByRole('button').map(button => button.textContent);
  const select = (id: string) => {
    act(() => result.current.selection.toggleSelected(id));
    view.rerender(panel());
  };
  assert.deepEqual(buttons(), []);
  select('pack');
  assert.deepEqual(buttons(), ['Cancel', 'Open', 'Send']);
  fireEvent.click(view.getByRole('button', { name: 'Open' }));
  view.rerender(panel('pack'));
  assert.deepEqual(buttons(), ['Cancel', 'Opening…', 'Send']);
  assert.ok(view.getByRole('button', { name: 'Opening…' }).hasAttribute('disabled'));
  view.rerender(panel(null, true));
  assert.deepEqual(buttons(), ['Cancel', 'Open', 'Signing in…']);
  assert.ok(view.getByRole('button', { name: 'Signing in…' }).hasAttribute('disabled'));
  assert.ok(view.getByRole('button', { name: 'Open' }).hasAttribute('disabled'));
  select('clear-pack');
  assert.deepEqual(buttons(), ['Cancel', 'View', 'Open']);
  fireEvent.click(view.getByRole('button', { name: 'View' }));
  select('card');
  assert.deepEqual(buttons(), ['Cancel', 'View', 'Send']);
  fireEvent.click(view.getByRole('button', { name: 'Send' }));
  assert.deepEqual(calls, ['open pack', 'view clear-pack', 'ship']);
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  view.rerender(panel());
  assert.deepEqual(buttons(), []);
});

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  test(`${dropId} offers View only for a valid card in the bottom selection panel`, () => {
    const inventory: InventoryItem[] = [box('mi-pack', dropId, '704'),
      { id: 'mi-card', dropId, name: 'Card 1430', kind: 'dude', dudeId: 1430 },
      { id: 'mi-early', dropId, name: 'Card 5', kind: 'dude', dudeId: 5 },
      { id: 'invalid-card', dropId, name: 'Invalid card', kind: 'dude', dudeId: 1431, image: 'https://example.com/card.webp' }];
    const { result } = renderHook(() => useInventoryHarness({ options: sourceOptions({ inventory }) }));
    let viewed = 0;
    const props = () => ({
      selection: result.current.selection,
      viewItem: () => { viewed += 1; }, openBox: () => {}, handleOpenShip: () => {},
      startOpenLoading: null, openActionProgressForDropId: () => 'Opening', openActionLabelForDropId: () => 'Open',
    });
    act(() => result.current.state.replaceSelection(['mi-pack']));
    const panel = render(createElement(SolanaSelectionBar, props()));
    assert.equal(panel.queryByRole('button', { name: 'View' }), null);
    const initialViewableItem = result.current.selection.selectedViewableItem;
    assert.equal(initialViewableItem, null);
    for (const id of ['mi-card', 'mi-early']) {
      act(() => result.current.state.replaceSelection([id]));
      panel.rerender(createElement(SolanaSelectionBar, props()));
      fireEvent.click(panel.getByRole('button', { name: 'View' }));
      assert.equal(result.current.selection.selectedViewableItem?.id, id);
      assert.ok(panel.getByRole('button', { name: 'Send' }));
    }
    assert.equal(viewed, 2);
    for (const ids of [['mi-card', 'mi-pack'], ['invalid-card']]) {
      act(() => result.current.state.replaceSelection(ids));
      panel.rerender(createElement(SolanaSelectionBar, props()));
      assert.equal(panel.queryByRole('button', { name: 'View' }), null);
    }
  });
}

test('wallet hydration preserves each account and late hidden-asset updates stay with the captured wallet', () => {
  const now = Date.now();
  persistHiddenAssets('wallet-a', new Set(['hidden-a']));
  persistHiddenAssets('wallet-b', new Set(['hidden-b']));
  persistPendingReveals('wallet-a', [{ id: 'pending-a', createdAt: now, dropId: 'card_nft_2' }]);
  persistPendingReveals('wallet-b', [{ id: 'pending-b', createdAt: now, dropId: 'card_nft_2' }]);
  persistRecentReveals('wallet-a', ['revealed-a']);
  persistRecentReveals('wallet-b', ['revealed-b']);
  const initial = sourceOptions();
  const { result, rerender } = renderHook(useShopInventorySource, { initialProps: initial });
  assert.deepEqual(result.current.localPendingReveals.map((entry) => entry.id), ['pending-a']);
  assert.deepEqual(result.current.recentRevealedBoxes, ['revealed-a']);
  assert.deepEqual(result.current.hiddenAssets, new Set(['hidden-a']));
  const lateHide = result.current.actions.hideAssetsForWallet;

  rerender({ ...initial, owner: 'wallet-b', connectedWallet: 'wallet-b', localAccountWallet: 'wallet-b' });
  assert.deepEqual(result.current.localPendingReveals.map((entry) => entry.id), ['pending-b']);
  assert.deepEqual(result.current.recentRevealedBoxes, ['revealed-b']);
  assert.deepEqual(loadPendingReveals('wallet-b').map((entry) => entry.id), ['pending-b']);
  assert.deepEqual(loadPendingReveals('wallet-a').map((entry) => entry.id), ['pending-a']);
  act(() => lateHide('wallet-a', ['late-a']));
  assert.deepEqual(loadHiddenAssets('wallet-a'), new Set(['hidden-a', 'late-a']));
  assert.deepEqual(result.current.hiddenAssets, new Set(['hidden-b']));

  persistHiddenAssets('wallet-b', new Set(['external-b']));
  act(() => dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: hiddenInventoryKey('wallet-b') })));
  assert.deepEqual(result.current.hiddenAssets, new Set(['external-b']));
});

test('inventory observes shared metadata and keeps its public snapshot across wallet changes', async () => {
  const figureId = 2;
  const item: InventoryItem = { id: 'metadata-figure', dropId: 'card_nft_2', dudeId: figureId, kind: 'dude', name: 'Card' };
  const initial = { options: sourceOptions({ inventory: [item] }) };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  await act(async () => { await loadFigureMetadata(item.dropId, figureId); });
  const snapshot = result.current.source.figureMetadataByKey;
  const metadata = snapshot[figureMetadataCacheKey(item.dropId, figureId)];
  assert.equal(snapshot, getFigureMetadataSnapshot());
  assert.ok(metadata.image);
  assert.equal(result.current.view.inventoryItems[0].image, metadata.image);

  rerender({ options: sourceOptions({ owner: 'wallet-b', connectedWallet: 'wallet-b', localAccountWallet: 'wallet-b', inventory: [item] }) });
  assert.equal(result.current.source.figureMetadataByKey, snapshot);
  assert.equal(result.current.view.inventoryItems[0].image, metadata.image);
});

test('viewer mode neither persists reveal state nor shows private optimistic or hidden assets', (t) => {
  const item = box('private-hidden', 'card_nft_2', '1');
  persistHiddenAssets('wallet-a', new Set([item.id]));
  persistPendingReveals('wallet-a', [{ id: 'private-pending', createdAt: Date.now(), dropId: 'card_nft_2' }]);
  persistRecentReveals('wallet-a', ['private-revealed']);
  const writes: string[] = [];
  const setItem = dom.window.Storage.prototype.setItem;
  t.mock.method(dom.window.Storage.prototype, 'setItem', function (this: Storage, key: string, value: string) {
    writes.push(key);
    return setItem.call(this, key, value);
  });
  const initial: InventoryHarnessProps = {
    options: sourceOptions({ owner: 'viewed-owner', isViewerMode: true, inventory: [item] }),
    viewOptions: { receiptOperationHiddenAssets: new Set([item.id]) },
  };
  const { result } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => {
    result.current.source.actions.addLocalPendingReveal(box('new-pending'));
    result.current.source.actions.addLocalMintedBoxes(1, 'card_nft_2', ['new-mint']);
    result.current.source.actions.rememberRecentReveal('new-reveal');
    result.current.source.actions.markAssetsHidden(['new-hidden']);
  });
  assert.deepEqual(writes, []);
  assert.deepEqual(result.current.view.inventoryItems.map((entry) => entry.id), [item.id]);
  assert.equal(result.current.view.pendingRevealIds.size, 0);
  assert.deepEqual(loadPendingReveals('wallet-a').map((entry) => entry.id), ['private-pending']);
  assert.deepEqual(loadRecentReveals('wallet-a'), ['private-revealed']);
  assert.deepEqual(loadHiddenAssets('wallet-a'), new Set([item.id]));
  t.mock.restoreAll();
});

const openOverlay: RevealOverlayState = {
  id: 'opened-box', dropId: 'card_nft_2', name: 'Opened pack',
  originRect: { left: 0, top: 0, width: 20, height: 20 },
  targetRect: { left: 0, top: 0, width: 200, height: 200 },
  phase: 'preparing', frame: 1, advanceClicks: 0,
};

test('an open reveal defers pending and minted reconciliation until its frozen snapshot is released', () => {
  const baseline = [box('opened-box', 'card_nft_2', '1')];
  let watches = 0;
  const options = sourceOptions({
    inventory: baseline,
    watchInventoryChanges: () => {
      watches++;
      return () => { watches--; };
    },
  });
  const frozenViews: Views = { inventoryView: baseline, pendingOpenBoxesView: [], revealOverlay: openOverlay };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options, views: frozenViews } });
  act(() => {
    result.current.source.actions.addLocalPendingReveal(baseline[0]);
    result.current.source.actions.rememberRecentReveal(baseline[0].id);
    result.current.source.actions.addLocalMintedBoxes(1, 'card_nft_2', ['new-box'], frozenViews.inventoryView);
  });
  const optimisticId = result.current.source.localMintedBoxes[0].id;
  const latest = [...baseline, box('new-box', 'card_nft_2', '2')];
  rerender({ options: { ...options, inventory: latest }, views: frozenViews });
  assert.equal(result.current.source.localMintedBoxes[0].id, optimisticId);
  assert.deepEqual(result.current.source.localPendingReveals.map((entry) => entry.id), ['opened-box']);
  assert.equal(watches, 0);
  assert.equal(result.current.view.inventoryItems.some((item) => item.id === 'new-box'), false);

  rerender({
    options: { ...options, inventory: latest },
    views: { inventoryView: latest, pendingOpenBoxesView: [], revealOverlay: null },
  });
  assert.deepEqual(result.current.source.localMintedBoxes, []);
  assert.deepEqual(result.current.source.localPendingReveals, []);
  assert.equal(result.current.view.inventoryItems.some((item) => item.id === 'new-box'), true);
  assert.equal(result.current.view.inventoryItems.some((item) => item.id === optimisticId), false);
});

test('reloading a completed unpack never shows its saved pending tile and clears it after verification', () => {
  const saved = { id: 'completed-pack', dropId: 'mi_note_cards_devnet', createdAt: Date.now() };
  persistPendingReveals('wallet-a', [saved]);
  const options = sourceOptions({ pendingOpenBoxesSuccess: false });
  const renderedIds: string[][] = [];
  const { result, rerender } = renderHook((props: InventoryHarnessProps) => {
    const current = useInventoryHarness(props);
    renderedIds.push(current.view.inventoryItems.map(item => item.id));
    return current;
  }, { initialProps: { options } });
  assert.deepEqual(result.current.source.localPendingReveals.map(entry => entry.id), [saved.id]);
  assert.deepEqual(loadPendingReveals('wallet-a').map(entry => entry.id), [saved.id]);
  assert.equal(result.current.view.inventoryItems.length, 0);

  rerender({ options: { ...options, pendingOpenBoxesSuccess: true } });

  assert.deepEqual(result.current.source.localPendingReveals, []);
  assert.deepEqual(loadPendingReveals('wallet-a'), []);
  assert.equal(result.current.view.pendingRevealIds.size, 0);
  assert.ok(renderedIds.every(ids => !ids.includes(saved.id)));
});

test('a failed pending read preserves saved pack metadata for a later verified resume', () => {
  const saved = {
    id: 'restored-pack', dropId: 'mi_note_cards_devnet', createdAt: Date.now() - 5 * 60_000,
    name: 'Mi Note pack #704', boxId: '704', image: 'https://images.example/saved-pack.webp',
  };
  persistPendingReveals('wallet-a', [saved]);
  const options = sourceOptions({ pendingOpenBoxesSuccess: false });
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  assert.deepEqual(result.current.source.localPendingReveals, [saved]);
  assert.deepEqual(loadPendingReveals('wallet-a'), [saved]);
  assert.equal(result.current.view.inventoryItems.length, 0);

  const pending: PendingOpenBox = {
    dropId: saved.dropId, pendingPda: 'pending', boxAssetId: saved.id, dudeAssetIds: ['left', 'right'],
  };
  rerender({ options: { ...options, pendingOpenBoxesSuccess: true, pendingOpenBoxes: [pending] } });

  assert.equal(result.current.view.inventoryItems.length, 1);
  assert.equal(result.current.view.pendingRevealIds.has(saved.id), true);
  assert.equal(result.current.view.inventoryItems[0].name, saved.name);
  assert.equal(result.current.view.inventoryItems[0].boxId, saved.boxId);
  assert.equal(result.current.view.inventoryItems[0].image, 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/2.webp');
  assert.deepEqual(loadPendingReveals('wallet-a'), [saved]);
});

test('an opening started in this session keeps its pending tile while the chain read catches up', () => {
  const pack = box('opening-pack', 'mi_note_cards_devnet', '704');
  const options = sourceOptions();
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  act(() => result.current.source.actions.addLocalPendingReveal(pack));
  rerender({ options: { ...options, pendingOpenBoxes: [] } });

  assert.deepEqual(result.current.view.inventoryItems.map(item => item.id), [pack.id]);
  assert.equal(result.current.view.pendingRevealIds.has(pack.id), true);
  assert.deepEqual(loadPendingReveals('wallet-a').map(entry => entry.id), [pack.id]);

  rerender({ options: { ...options, owner: 'wallet-b', connectedWallet: 'wallet-b', localAccountWallet: 'wallet-b' } });
  rerender({ options });

  assert.equal(result.current.view.inventoryItems.length, 0);
  assert.deepEqual(loadPendingReveals('wallet-a'), []);
});

test('late mint confirmation cannot add a placeholder to the next wallet', () => {
  const options = sourceOptions();
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  const { addLocalMintedBoxes } = result.current.source.actions;
  rerender({ options: { ...options, owner: 'wallet-b', connectedWallet: 'wallet-b', localAccountWallet: 'wallet-b' } });
  act(() => addLocalMintedBoxes(1, 'card_nft_2', ['minted']));
  assert.deepEqual(result.current.source.localMintedBoxes, []);
});

test('an unresolved minted pack stays represented once until its authoritative box ID arrives', () => {
  const baseline = [box('existing', 'card_nft_2', '1')];
  const options = sourceOptions({ inventory: baseline });
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  act(() => result.current.source.actions.addLocalMintedBoxes(1, 'card_nft_2', ['minted']));
  const optimisticId = result.current.source.localMintedBoxes[0].id;
  assert.deepEqual(result.current.view.inventoryItems.map((item) => item.id), [optimisticId, 'existing']);
  rerender({ options: { ...options, inventory: [...baseline, box('minted')] } });
  assert.equal(result.current.source.localMintedBoxes.length, 1);
  assert.equal(typeof result.current.source.localMintedBoxes[0].unresolvedMatchedAt, 'number');
  assert.deepEqual(result.current.view.inventoryItems.map((item) => item.id), [optimisticId, 'existing']);

  rerender({ options: { ...options, inventory: [...baseline, box('minted', 'card_nft_2', '2')] } });
  assert.deepEqual(result.current.source.localMintedBoxes, []);
  assert.deepEqual(result.current.view.inventoryItems.map((item) => item.id), ['existing', 'minted']);
});

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  test(`${dropId} replaces the pending pack placeholder once its ID resolves`, () => {
    const options = sourceOptions();
    const viewOptions = {
      routeDrop: getFrontendDrop(dropId)!,
      boxImageForDropId: (id?: string) => resolveDropContent(id).box.previewImageUrl,
    };
    const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options, viewOptions } });
    act(() => result.current.source.actions.addLocalMintedBoxes(1, dropId, ['minted']));
    assert.equal(result.current.view.inventoryItems.length, 1);
    assert.equal(result.current.view.inventoryItems[0].image,
      'https://cdn.lil.org/nft/mi_note_cards/packs/clean/placeholder.webp');

    rerender({ options: { ...options, inventory: [box('minted', dropId)] }, viewOptions });
    assert.deepEqual(result.current.view.inventoryItems.map(item => item.id), ['minted']);
    assert.equal(result.current.view.inventoryItems[0].image,
      'https://cdn.lil.org/nft/mi_note_cards/packs/clean/placeholder.webp');

    rerender({ options: { ...options, inventory: [box('minted', dropId, '704')] }, viewOptions });
    assert.deepEqual(result.current.source.localMintedBoxes, []);
    assert.deepEqual(result.current.view.inventoryItems.map(item => item.id), ['minted']);
    assert.equal(result.current.view.inventoryItems[0].image,
      'https://cdn.lil.org/nft/mi_note_cards/packs/clean/2.webp');
  });
}

for (const drop of Object.values(FRONTEND_DROPS).filter(drop => isOpenableBoxMinterItemsPerBox(drop.itemsPerBox))) {
  test(`${drop.dropId} recovers pending artwork without owned inventory or local history`, () => {
    const image = normalizeBoxDisplayImage({ dropId: drop.dropId, boxId: '184', imageRaw: 'https://metadata.example/pack.webp' });
    const pending: PendingOpenBox = {
      dropId: drop.dropId, pendingPda: 'pending', boxAssetId: 'opening-pack',
      dudeAssetIds: Array.from({ length: drop.itemsPerBox }, (_, index) => `dude-${index}`),
      name: 'Pack #184', boxId: '184', image,
    };
    const options = sourceOptions({ pendingOpenBoxes: [pending] });
    const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
    const item = result.current.view.inventoryItems[0];
    assert.equal(result.current.view.inventoryItems.length, 1);
    assert.equal(item.dropId, drop.dropId);
    assert.equal(item.boxId, '184');
    assert.equal(item.name, pending.name);
    assert.equal(item.image, image);
    assert.equal(loadPendingReveals('wallet-a')[0].boxId, '184');

    const { name: _name, boxId: _boxId, image: _image, ...withoutMetadata } = pending;
    rerender({ options: { ...options, pendingOpenBoxes: [withoutMetadata] } });
    assert.equal(result.current.view.inventoryItems[0].boxId, '184');
    assert.equal(result.current.view.inventoryItems[0].image, image);
  });
}

test('pending pack metadata replaces a saved placeholder and uses the authoritative pack identity', () => {
  persistPendingReveals('wallet-a', [{
    id: 'opening-pack', createdAt: Date.now(), dropId: 'mi_note_cards_devnet', name: 'Pending pack',
    image: 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/placeholder.webp',
  }]);
  const pending: PendingOpenBox = {
    dropId: 'mi_note_cards_devnet', pendingPda: 'pending', boxAssetId: 'opening-pack', dudeAssetIds: ['left', 'right'],
  };
  const options = sourceOptions({ pendingOpenBoxes: [pending] });
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  assert.equal(result.current.view.inventoryItems[0].image,
    'https://cdn.lil.org/nft/mi_note_cards/packs/clean/placeholder.webp');
  rerender({ options: { ...options, pendingOpenBoxes: [{ ...pending, boxId: '704', name: 'Pack #704' }] } });
  assert.equal(result.current.view.inventoryItems[0].name, 'Pack #704');
  assert.equal(result.current.view.inventoryItems[0].image, 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/2.webp');
  assert.equal(loadPendingReveals('wallet-a')[0].boxId, '704');
});

test('family ordering keeps Mi Note packs and cards first and moves Little Swag to the end of each group', () => {
  const inventory: InventoryItem[] = [
    box('swag-box', 'little_swag_boxes'),
    box('other-box'),
    { ...box('swag-figure', 'little_swag_boxes'), kind: 'dude' },
    { ...box('mi-card', 'mi_note_cards'), kind: 'dude' },
    box('mi-pack', 'mi_note_cards_devnet'),
    { ...box('other-card'), kind: 'dude' },
    { ...box('swag-receipt', 'little_swag_boxes'), kind: 'certificate' },
    { ...box('other-receipt'), kind: 'certificate' },
    { ...box('mi-receipt', 'mi_note_cards'), kind: 'certificate' },
  ];
  const options = sourceOptions({ inventory, pendingOpenBoxes: [
    { dropId: 'little_swag_boxes', boxAssetId: 'pending-swag', pendingPda: 'a', dudeAssetIds: [] },
    { dropId: 'card_nft_2', boxAssetId: 'pending-other', pendingPda: 'b', dudeAssetIds: [] },
  ] });
  const { result } = renderHook(useInventoryHarness, { initialProps: { options } });
  assert.deepEqual(result.current.view.inventoryItems.map(item => item.id), [
    'mi-pack', 'mi-card', 'pending-other', 'pending-swag', 'other-box', 'swag-box', 'other-card', 'swag-figure',
  ]);
  assert.deepEqual(result.current.view.receiptItems.map(item => item.id), ['mi-receipt', 'other-receipt', 'swag-receipt']);
});

test('selection excludes pending delivery/reveal items, follows drop rules and prunes vanished assets', () => {
  const items: InventoryItem[] = [
    box('other-pack-1', 'card_nft_2', '1'), box('other-pack-2', 'card_nft_2', '2'),
    box('clear-pack-1', 'clear_cards', '1'), box('clear-pack-2', 'clear_cards', '2'),
    { id: 'clear-card-1', dropId: 'clear_cards', name: 'Card 1', kind: 'dude' },
    { id: 'clear-card-2', dropId: 'clear_cards', name: 'Card 2', kind: 'dude' },
    { id: 'receipt', dropId: 'clear_cards', name: 'Receipt', kind: 'certificate' },
  ];
  const options = sourceOptions({ inventory: items });
  const initial: InventoryHarnessProps = { options, selectionOptions: { pendingDeliveryItemIds: new Set(['other-pack-2']) } };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.selection.toggleSelected('other-pack-1'));
  act(() => result.current.selection.toggleSelected('other-pack-2'));
  assert.deepEqual(result.current.selection.selected, new Set(['other-pack-1']));
  act(() => result.current.selection.toggleSelected('clear-card-1'));
  act(() => result.current.selection.toggleSelected('clear-card-2'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-card-1', 'clear-card-2']));
  act(() => result.current.selection.toggleSelected('clear-pack-1'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-pack-1']));
  act(() => result.current.selection.toggleSelected('clear-pack-2'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-pack-2']));
  act(() => result.current.selection.toggleSelected('receipt'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-pack-2']));

  const pendingOpenBoxes: PendingOpenBox[] = [{
    dropId: 'clear_cards', pendingPda: 'pending', boxAssetId: 'clear-pack-2', dudeAssetIds: [],
  }];
  rerender({ ...initial, options: { ...options, pendingOpenBoxes } });
  assert.equal(result.current.view.pendingRevealIds.has('clear-pack-2'), true);
  assert.equal(result.current.selection.selected.size, 0);
  act(() => result.current.selection.toggleSelected('clear-pack-2'));
  assert.equal(result.current.selection.selected.size, 0);
  act(() => result.current.selection.toggleSelected('clear-card-1'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-card-1']));
  rerender({ ...initial, options: { ...options, pendingOpenBoxes, inventory: items.filter((item) => item.id !== 'clear-card-1') } });
  assert.equal(result.current.selection.selected.size, 0);
});

test('selection resets on owner or connected-wallet changes and targeted removal preserves other selections', () => {
  const options = sourceOptions({ inventory: [box('pack-a'), box('pack-b')] });
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  const clearSelection = result.current.state.clearSelection;
  act(() => result.current.state.replaceSelection(['pack-a', 'pack-b']));
  rerender({ options: { ...options, inventory: [...options.inventory] } });
  assert.equal(result.current.state.clearSelection, clearSelection);
  assert.deepEqual(result.current.selection.selected, new Set(['pack-a', 'pack-b']));
  act(() => result.current.state.removeSelected(['pack-a']));
  assert.deepEqual(result.current.selection.selected, new Set(['pack-b']));

  rerender({ options: { ...options, owner: 'wallet-b' } });
  assert.equal(result.current.selection.selected.size, 0);
  act(() => result.current.selection.toggleSelected('pack-a'));
  rerender({ options: { ...options, owner: 'wallet-b', connectedWallet: 'wallet-c' } });
  assert.equal(result.current.selection.selected.size, 0);
});

test('first connection to the restored inventory owner keeps the selection through sign-in', () => {
  const options = sourceOptions({ connectedWallet: undefined, inventory: [box('pack-a'), box('pack-b')] });
  const initial: InventoryHarnessProps = { options, selectionOptions: { isSignedInWallet: false } };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.state.replaceSelection(['pack-a', 'pack-b']));
  const selected = result.current.selection.selected;
  assert.equal(result.current.selection.canShipSelected, true);

  rerender({ ...initial, options: { ...options, connectedWallet: options.owner } });
  assert.equal(result.current.selection.selected, selected);
  assert.equal(result.current.selection.selectedCount, 2);
  assert.equal(result.current.selection.canShipSelected, true);

  rerender({ options: { ...options, connectedWallet: options.owner }, selectionOptions: { isSignedInWallet: true } });
  assert.equal(result.current.selection.selected, selected);
  rerender({ ...initial, options });
  assert.equal(result.current.selection.selected.size, 0);
});

test('initial connection to a different wallet or inventory owner still clears selection', () => {
  const options = sourceOptions({ connectedWallet: undefined, inventory: [box('pack-a')] });
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options } });
  act(() => result.current.selection.toggleSelected('pack-a'));
  rerender({ options: { ...options, connectedWallet: 'wallet-b' } });
  assert.equal(result.current.selection.selected.size, 0);

  rerender({ options });
  act(() => result.current.selection.toggleSelected('pack-a'));
  rerender({ options: { ...options, connectedWallet: 'wallet-b', owner: 'wallet-b', localAccountWallet: 'wallet-b' } });
  assert.equal(result.current.selection.selected.size, 0);
});

test('selection keeps the reveal inventory snapshot until it is released', () => {
  const snapshot = [box('snapshot-pack', 'card_nft_2', '1')];
  const options = sourceOptions({ inventory: snapshot });
  const views: Views = { inventoryView: snapshot, pendingOpenBoxesView: [], revealOverlay: openOverlay };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: { options, views } });
  act(() => result.current.selection.toggleSelected('snapshot-pack'));
  rerender({ options: { ...options, inventory: [] }, views });
  assert.deepEqual(result.current.selection.selectedItems, snapshot);
  assert.equal(result.current.selection.canOpenSelected, true);
  rerender({ options: { ...options, inventory: [] }, views: { ...views, inventoryView: [], revealOverlay: null } });
  assert.equal(result.current.selection.selected.size, 0);
});

test('pending delivery disables actions and new toggles without clearing an existing selection', () => {
  const options = sourceOptions({ inventory: [box('pack-a'), box('pack-b')] });
  const initial: InventoryHarnessProps = { options };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.selection.toggleSelected('pack-a'));
  assert.equal(result.current.selection.canShipSelected, true);
  rerender({ ...initial, selectionOptions: { pendingDeliveryItemIds: new Set(['pack-a', 'pack-b']) } });
  act(() => result.current.selection.toggleSelected('pack-b'));
  assert.deepEqual(result.current.selection.selected, new Set(['pack-a']));
  assert.equal(result.current.selection.canShipSelected, false);
  assert.equal(result.current.selection.canOpenSelected, false);
});

test('selection Escape handling respects blocked and already-handled events and cleans up', () => {
  const options = sourceOptions({ inventory: [box('pack-a')] });
  const initial: InventoryHarnessProps = { options, selectionOptions: { dismissalBlocked: true } };
  const { result, rerender, unmount } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.selection.toggleSelected('pack-a'));
  const pressEscape = (prevented = false) => {
    const event = new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    if (prevented) event.preventDefault();
    act(() => dom.window.dispatchEvent(event));
    return event;
  };
  assert.equal(pressEscape().defaultPrevented, false);
  assert.equal(result.current.selection.selectedCount, 1);
  rerender({ ...initial, selectionOptions: { dismissalBlocked: false } });
  pressEscape(true);
  assert.equal(result.current.selection.selectedCount, 1);
  assert.equal(pressEscape().defaultPrevented, true);
  assert.equal(result.current.selection.selectedCount, 0);
  act(() => result.current.selection.toggleSelected('pack-a'));
  unmount();
  assert.equal(pressEscape().defaultPrevented, false);
});

test('automatic selection changes and blocked Escape leave actions alone', () => {
  let dismissed = 0;
  const options = sourceOptions({ inventory: [box('pack-a'), box('pack-b')] });
  const selectionOptions = { onDismissSelection: () => { dismissed += 1; } };
  const initial: InventoryHarnessProps = { options, selectionOptions };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.selection.toggleSelected('pack-a'));
  act(() => result.current.state.clearSelection());
  assert.equal(dismissed, 0);
  act(() => result.current.selection.toggleSelected('pack-a'));
  rerender({ ...initial, options: { ...options, inventory: [box('pack-b')] } });
  assert.equal(result.current.selection.selectedCount, 0);
  assert.equal(dismissed, 0);
  act(() => result.current.selection.toggleSelected('pack-b'));
  rerender({ ...initial, options: { ...options, connectedWallet: 'wallet-b' } });
  assert.equal(result.current.selection.selectedCount, 0);
  assert.equal(dismissed, 0);

  rerender(initial);
  act(() => result.current.selection.toggleSelected('pack-a'));
  rerender({ ...initial, selectionOptions: { ...selectionOptions, dismissalBlocked: true } });
  act(() => dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })));
  assert.equal(dismissed, 0);
  assert.equal(result.current.selection.selectedCount, 1);
  rerender(initial);
  const handled = new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  handled.preventDefault();
  act(() => dom.window.dispatchEvent(handled));
  assert.equal(dismissed, 0);
  act(() => dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })));
  assert.equal(dismissed, 1);
  assert.equal(result.current.selection.selectedCount, 0);
  act(() => dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })));
  assert.equal(dismissed, 1);
});

test('selection dismissal cancels waiting Open and Send actions and leaves an unrelated reveal or mint alone', async () => {
  const options = sourceOptions({ inventory: [box('pack-a')] });
  const { result } = renderHook(() => {
    const continuation = useShopActionContinuation({
      connectedWallet: options.connectedWallet, scopeKey: '/shop',
      ensureSignedIn: async () => true, ensureWalletConnected: async () => 'wallet-a', showToast: assert.fail,
    });
    const { selection } = useInventoryHarness({ options, selectionOptions: { onDismissSelection: continuation.cancelSelectionAction } });
    return { selection, ...continuation };
  });
  for (const key of ['open-box', 'open-ship', 'pending-reveal']) {
    act(() => result.current.selection.toggleSelected('pack-a'));
    let action!: Promise<boolean>;
    await act(async () => {
      action = result.current.run({ key, requirement: 'sign-in', execute: () => true, cancelled: false });
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    assert.equal(result.current.selection.selectedCount, 0);
    assert.equal(await action, key === 'pending-reveal');
  }

  act(() => result.current.selection.toggleSelected('pack-a'));
  const mint = Promise.withResolvers<boolean>();
  let completion!: Promise<boolean>;
  await act(async () => {
    completion = result.current.run({ key: 'mint', requirement: 'wallet', execute: () => mint.promise, cancelled: false });
  });
  assert.equal(result.current.pendingAction?.phase, 'running');
  const panel = render(createElement(SolanaSelectionBar, {
    selection: result.current.selection, walletActionBusy: true,
    viewItem: () => {}, openBox: () => {}, handleOpenShip: () => {},
    startOpenLoading: null, openActionProgressForDropId: () => 'Opening', openActionLabelForDropId: () => 'Open',
  }));
  fireEvent.click(panel.getByRole('button', { name: 'Cancel' }));
  assert.equal(result.current.selection.selectedCount, 0);
  await act(async () => { mint.resolve(true); });
  assert.equal(await completion, true);
});

test('selection preserves shipment limits and action eligibility with country-specific pricing', () => {
  const adminWallet = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
  const items: InventoryItem[] = [
    ...Array.from({ length: 25 }, (_, index) => box(`pack-${index}`, 'card_nft_2', `${index + 1}`)),
    box('clear-pack', 'clear_cards', '1'),
    { id: 'clear-card', dropId: 'clear_cards', name: 'Card', kind: 'dude', dudeId: 1 },
  ];
  const options = sourceOptions({ inventory: items, owner: adminWallet, connectedWallet: adminWallet });
  const initial: InventoryHarnessProps = { options };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  act(() => result.current.selection.toggleSelected('pack-0'));
  assert.equal(result.current.selection.canShipSelected, true);
  assert.equal(result.current.selection.canOpenSelected, true);
  assert.equal(result.current.selection.canViewSelected, false);
  assert.equal(result.current.selection.canShowAdminIrlRedeem, true);
  assert.equal(result.current.selection.selectionSummary, '1 pack');
  assert.equal(result.current.selection.deliveryCtaLabel, 'Send for 0.12 SOL');
  rerender({ ...initial, selectionOptions: { deliveryCountryCode: 'TR', isSignedInWallet: false } });
  assert.equal(result.current.selection.deliveryCtaLabel, 'Send for 0.24 SOL');
  assert.equal(result.current.selection.canShowAdminIrlRedeem, false);
  act(() => {
    for (let index = 1; index < 25; index += 1) result.current.selection.toggleSelected(`pack-${index}`);
  });
  assert.equal(result.current.selection.selectedCount, 24);
  assert.equal(result.current.selection.selected.has('pack-24'), false);
  assert.equal(result.current.selection.canOpenSelected, false);

  act(() => result.current.selection.toggleSelected('clear-pack'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-pack']));
  assert.equal(result.current.selection.canOpenSelected, true);
  assert.equal(result.current.selection.canViewSelected, true);
  assert.equal(result.current.selection.canShipSelected, false);
  act(() => result.current.selection.toggleSelected('clear-card'));
  assert.deepEqual(result.current.selection.selected, new Set(['clear-card']));
  assert.equal(result.current.selection.canOpenSelected, false);
  assert.equal(result.current.selection.canViewSelected, true);
  assert.equal(result.current.selection.canShipSelected, true);
});

test('selection previews retain distinct artwork and resize between five and three thumbnails', () => {
  const items: InventoryItem[] = Array.from({ length: 7 }, (_, index) => ({
    id: `card-${index}`, dropId: 'card_nft_2', name: `Card ${index}`, kind: 'dude',
    image: `https://images.example/${index < 5 ? 'shared' : index}.webp`,
  }));
  const { result } = renderHook(useInventoryHarness, { initialProps: { options: sourceOptions({ inventory: items }) } });
  act(() => result.current.state.replaceSelection(items.map((item) => item.id)));
  assert.equal(result.current.selection.selectedPreview.length, 5);
  assert.equal(result.current.selection.selectedOverflow, 2);
  assert.deepEqual(result.current.selection.selectedPreview.slice(-2).map(({ item }) => item.id), ['card-5', 'card-6']);
  act(() => setMediaQueryMatches('(max-width: 720px)', true));
  assert.equal(result.current.selection.selectedPreview.length, 3);
  assert.equal(result.current.selection.selectedOverflow, 4);
  assert.deepEqual(result.current.selection.selectedPreview.map(({ item }) => item.id), ['card-2', 'card-5', 'card-6']);
});

test('inventory empty states wait for fetch and checkout recovery readiness', () => {
  const options = sourceOptions({ inventoryFetched: false });
  const initial: InventoryHarnessProps = { options };
  const { result, rerender } = renderHook(useInventoryHarness, { initialProps: initial });
  assert.equal(result.current.view.inventoryInitialResponseReady, false);
  assert.equal(result.current.view.inventoryEmptyStateVisibility, 'hidden');
  rerender({ options: { ...options, inventoryFetched: true }, viewOptions: { stripeCheckoutInventoryRefreshPending: true } });
  assert.equal(result.current.view.inventoryInitialResponseReady, true);
  assert.equal(result.current.view.inventoryEmptyStateVisibility, 'hidden');
  rerender({ options: { ...options, inventoryFetched: true } });
  assert.equal(result.current.view.inventoryEmptyStateVisibility, 'visible');
  const anonymousOptions = { ...options, owner: undefined, connectedWallet: undefined, localAccountWallet: undefined };
  rerender({ options: anonymousOptions, viewOptions: { stripeCheckoutProfileRecoveryPending: true } });
  assert.equal(result.current.view.inventoryEmptyStateVisibility, 'hidden');
  rerender({ options: anonymousOptions });
  assert.equal(result.current.view.inventoryEmptyStateVisibility, 'visible');
});

test('inventory query composition keeps owner and devnet caches separate without duplicate loading', async (t) => {
  const walletKey = new PublicKey(new Uint8Array(32).fill(9));
  const owner = walletKey.toBase58();
  const mainnet = [box('mainnet-box', 'card_nft_2', '1')];
  const devnet = [...mainnet, box('devnet-box', 'clear_cards_devnet_v2', '2')];
  const viewed = [box('viewed-box', 'card_nft_2', '3')];
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  clients.push(client);
  for (const [keyOwner, includeDevnet, inventory] of [[owner, false, mainnet], [owner, true, devnet], ['viewed-owner', false, viewed]] as const) {
    client.setQueryData(['inventory', keyOwner, includeDevnet], inventory);
    client.setQueryData(['pendingOpenBoxes', keyOwner, includeDevnet], []);
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected inventory network request'); });
  const wallet = {
    autoConnect: false, wallets: [], wallet: null, publicKey: walletKey,
    connecting: false, connected: true, disconnecting: false,
    select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  };
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client },
    createElement(WalletContext.Provider, { value: wallet }, children));
  const initial = { owner, includeDevnet: false, isViewerMode: false };
  const { result, rerender } = renderHook(({ owner, includeDevnet, isViewerMode }: typeof initial) => (
    useShopInventoryQueries(owner, includeDevnet, isViewerMode)
  ), { initialProps: initial, wrapper });
  assert.equal(result.current.inventory, mainnet);
  assert.equal(result.current.inventoryFetched, true);
  rerender({ ...initial, includeDevnet: true });
  assert.equal(result.current.inventory, devnet);
  rerender({ owner: 'viewed-owner', includeDevnet: false, isViewerMode: true });
  assert.equal(result.current.inventory, viewed);
  rerender(initial);
  assert.equal(result.current.inventory, mainnet);
  await waitFor(() => assert.equal(client.getQueryState(['inventory', owner, false])?.fetchStatus, 'idle'));
  assert.equal(network.mock.callCount(), 0);
});

test('ordinary mint hints require the matching connected wallet and viewer mode opts out', async t => {
  const { registerRecentExpectedInventoryAssets } = await import('../../../src/lib/recentExpectedInventoryAssets.ts');
  const keys = [19, 20].map(value => new PublicKey(new Uint8Array(32).fill(value)));
  const owners = keys.map(key => key.toBase58());
  const ordinary = [23, 24].map(value => new PublicKey(new Uint8Array(32).fill(value)).toBase58());
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } });
  clients.push(client);
  for (const [index, owner] of owners.entries()) {
    registerRecentExpectedInventoryAssets(owner, 'mainnet-beta', [ordinary[index]]);
    client.setQueryData(['inventory', owner, false], []);
    client.setQueryData(['pendingOpenBoxes', owner, false], []);
  }
  const bodies: import('../../../shared/shopApi.ts').ShopInventoryRequest[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, items: [] });
  });
  let connectedKey: PublicKey | null = null;
  const wallet = {
    autoConnect: false, wallets: [], wallet: null,
    connecting: false, disconnecting: false,
    select: () => undefined, connect: async () => undefined, disconnect: async () => undefined,
    sendTransaction: async () => '', signTransaction: undefined, signAllTransactions: undefined,
    signMessage: undefined, signIn: undefined,
  };
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client },
    createElement(WalletContext.Provider, { value: { ...wallet, publicKey: connectedKey, connected: connectedKey !== null } }, children));
  const initial = { owner: owners[0], isViewerMode: false };
  const { result, rerender } = renderHook(({ owner, isViewerMode }: typeof initial) =>
    useShopInventoryQueries(owner, false, isViewerMode), { initialProps: initial, wrapper });
  async function refresh() {
    await act(async () => { await result.current.refetchInventory(); });
    return bodies.at(-1)!;
  }
  assert.equal((await refresh()).expectedAssetIds, undefined);
  connectedKey = keys[0];
  rerender({ ...initial });
  await waitFor(() => assert.deepEqual(bodies.at(-1)?.expectedAssetIds, { 'mainnet-beta': [ordinary[0]] }));
  connectedKey = keys[1];
  rerender({ owner: owners[1], isViewerMode: false });
  const second = await refresh();
  assert.equal(second.owner, owners[1]);
  assert.deepEqual(second.expectedAssetIds, { 'mainnet-beta': [ordinary[1]] });
  rerender({ owner: owners[1], isViewerMode: true });
  assert.equal((await refresh()).expectedAssetIds, undefined);
  rerender({ owner: owners[0], isViewerMode: false });
  assert.equal((await refresh()).expectedAssetIds, undefined);
  connectedKey = null;
  rerender({ owner: owners[1], isViewerMode: false });
  assert.equal((await refresh()).expectedAssetIds, undefined);
});
