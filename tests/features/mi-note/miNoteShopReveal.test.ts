import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, mock } from 'node:test';
import { transactionFailure } from '../../../src/lib/solanaTransaction.ts';
import { Connection, PublicKey } from '@solana/web3.js';
import { WalletSendTransactionError } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import bs58 from 'bs58';
import { classifySignedTransactionSendError, PotentiallySubmittedTransactionError, SubmittedTransactionFailureError } from '../../../src/lib/solana.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import { resolveDropContent } from '../../../src/lib/dropContent.ts';
import type { ShopRevealOptions } from '../../../src/shop/reveal/contracts.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { drifCardVisualAssetsCache } from '../../../src/lib/drifCardVisualAssets.ts';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../shared/solanaProgramAddresses.ts';
import { getMiNotePackPreviewRect } from '../../../src/lib/miNotePackPreviewLayout.ts';
import packRenderSetups from '../../../src/lib/miNotePackRenderSetups.json';
import { loadPendingReveals, loadRecentReveals, persistPendingReveals } from '../../../src/shop/persistedState.ts';

const { dom } = setupFrontendDom();
Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: dom.window.DOMRect });
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const owner = new PublicKey(new Uint8Array(32).fill(21));
const assetId = new PublicKey(new Uint8Array(32).fill(22)).toBase58();
let revealCalls: Array<{ owner: string; assetId: string; dropId: string }> = [];
const bridgeKey = '__miNoteShopRevealTest';
Object.defineProperty(globalThis, bridgeKey, { configurable: true, value: {
  fetchBoxMinterConfig: async () => ({}),
  buildStartOpenBoxTxWithPending: async () => ({ tx: {}, pendingPda: owner }),
  revealDudes: async (owner: string, assetId: string, dropId: string) => {
    revealCalls.push({ owner, assetId, dropId });
    return { signature: 'confirmed-reveal', dudeIds: [1401, 1430] };
  },
} });
const imports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/shop/reveal/transactions.ts')) {
      if (specifier === '../../lib/boxMinter') return { url: 'test:mi-note-box-minter', shortCircuit: true };
      if (specifier === '../../api/commerce') return { url: 'test:mi-note-commerce', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test:mi-note-box-minter') return { format: 'module', shortCircuit: true,
      source: `export const { fetchBoxMinterConfig, buildStartOpenBoxTxWithPending } = globalThis.${bridgeKey};` };
    if (url === 'test:mi-note-commerce') return { format: 'module', shortCircuit: true,
      source: `export const { revealDudes } = globalThis.${bridgeKey}; export const revealDudesSubmissionUnknownDetails = () => null;` };
    return nextLoad(url, context);
  },
});
const { useShopReveal } = await import('../../../src/shop/reveal/useShopReveal.ts');
imports.deregister();
const { useShopInventorySource, useShopInventoryMaintenance } = await import('../../../src/shop/inventory/useShopInventorySource.ts');
const { soundPlayer } = await import('../../../src/lib/SoundPlayer.ts');
mock.method(soundPlayer, 'initializeOnUserInteraction', async () => {});
mock.method(soundPlayer, 'preloadSound', async () => {});
afterEach(() => { cleanup(); drifCardVisualAssetsCache.clear(); revealCalls = []; dom.window.localStorage.clear(); });
after(() => { mock.restoreAll(); Reflect.deleteProperty(globalThis, bridgeKey); dom.window.close(); });

function fixture(dropId: string) {
  const confirmation = Promise.withResolvers<string>();
  const reconciled: number[][] = [];
  const effects: string[] = [];
  const pack: InventoryItem = { id: assetId, dropId, name: 'Pack 704', kind: 'box', boxId: '704' };
  const options: ShopRevealOptions = {
    connectedWallet: owner.toBase58(), publicKey: owner, owner: owner.toBase58(), localAccountWallet: owner.toBase58(),
    isViewerMode: false, suspended: false, walletModalVisible: false, receiptTransferOpen: false,
    routeDrop: getFrontendDrop(dropId)!, inventory: [pack], pendingOpenBoxes: [], figureMetadataByKey: {},
    getDropConfig: id => id ? getFrontendDrop(id) : undefined, getDropContent: resolveDropContent,
    requireKnownDropConfig: id => { assert.ok(id); const drop = getFrontendDrop(id); assert.ok(drop); return drop; },
    getDropConnection: () => new Connection('https://rpc.invalid'),
    boxLabelForDropId: () => 'pack', figureLabelForDropId: () => 'cards', figureReferenceForDropId: (_id, ref) => `Card ${ref}`,
    openGerundForDropId: () => 'Opening', canOpenBoxesForDropId: () => true,
    addLocalPendingReveal: item => { effects.push(`pending:${item.id}`); },
    removeLocalPendingReveal: () => {}, rememberRecentReveal: () => {}, addLocalRevealedDudes: ids => reconciled.push(ids),
    markAssetsHidden: ids => { effects.push(`hidden:${ids.join(',')}`); },
    refetchInventory: async () => { effects.push('inventory'); },
    refetchPendingOpenBoxes: async () => { effects.push('boxes'); },
    ensureSignedIn: async () => true, openWalletModal: () => {},
    blockViewerModeAction: () => false, sendAndConfirmViaConnection: () => confirmation.promise,
    retryAfterBlockhashExpiry: sendOnce => sendOnce(), clearSelection: () => {}, showToast: message => { effects.push(message); },
    showSubmissionWarning: message => { effects.push(message); },
  };
  return { options, confirmation, reconciled, effects, pack };
}

function packAccount(dropId: string) {
  const drop = getFrontendDrop(dropId)!;
  const uri = Buffer.from(`${drop.paths.boxesJsonBase}9.json`);
  const data = Buffer.alloc(75 + uri.length);
  data[0] = 1;
  data.fill(99, 1, 33);
  data[33] = 2;
  data.set(new PublicKey(drop.collectionMint).toBytes(), 34);
  data.writeUInt32LE(uri.length, 70);
  data.set(uri, 74);
  return { data, owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS), executable: false, lamports: 1 };
}

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  for (const mode of ['pending', 'viewer'] as const) {
    test(`${dropId} ${mode} entrance maps the static pack to its contained inventory image`, async t => {
      const f = fixture(dropId);
      const origin = new DOMRect(43, 218, 180, 160);
      const inventoryItem = document.createElement('article');
      inventoryItem.dataset.inventoryId = f.pack.id;
      inventoryItem.innerHTML = '<div class="inventory__media"><img class="inventory__image"></div>';
      document.body.append(inventoryItem);
      t.after(() => inventoryItem.remove());
      t.mock.method(inventoryItem.querySelector('img')!, 'getBoundingClientRect', () => origin);
      const { result } = renderHook(useShopReveal, { initialProps: f.options });
      await act(async () => {
        if (mode === 'pending') await result.current.openPendingReveal(f.pack, origin);
        else result.current.viewItem(f.pack);
      });
      const overlay = result.current.revealOverlay!;
      const style = result.current.overlayStyle as Record<string, string>;
      assert.deepEqual(overlay.originRect, { left: origin.left, top: origin.top, width: origin.width, height: origin.height });
      assert.deepEqual(overlay.targetRect, { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
      const setup = Object.values(packRenderSetups.setups).find(entry => entry.packId === overlay.packMediaId)!;
      const preview = getMiNotePackPreviewRect(setup, overlay.targetRect.width, overlay.targetRect.height);
      const scaleX = Number(style['--reveal-start-scale-x']);
      const scaleY = Number(style['--reveal-start-scale-y']);
      const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.00001, `${actual} != ${expected}`);
      near(scaleX, scaleY);
      near(overlay.targetRect.left + parseFloat(style['--reveal-start-x']) + preview.left * scaleX, 73);
      near(overlay.targetRect.top + parseFloat(style['--reveal-start-y']) + preview.top * scaleY, 218);
      near(preview.width * scaleX, 120);
      near(preview.height * scaleY, 160);
    });
  }

  test(`${dropId} a pack viewer without an inventory element keeps an identity entrance`, () => {
    const f = fixture(dropId);
    const { result } = renderHook(useShopReveal, { initialProps: f.options });
    act(() => result.current.viewItem(f.pack));
    const overlay = result.current.revealOverlay!;
    const style = result.current.overlayStyle as Record<string, string>;
    assert.deepEqual(overlay.originRect, overlay.targetRect);
    assert.equal(style['--reveal-start-x'], '0px');
    assert.equal(style['--reveal-start-y'], '0px');
    assert.equal(style['--reveal-start-scale-x'], '1');
    assert.equal(style['--reveal-start-scale-y'], '1');
  });

  test(`${dropId} resumes a pending pack with no owned inventory or saved numeric ID`, async t => {
    const read = t.mock.method(Connection.prototype, 'getAccountInfo', async () => packAccount(dropId));
    const f = fixture(dropId);
    f.options.inventory = [];
    f.options.pendingOpenBoxes = [{ dropId, pendingPda: 'pending', boxAssetId: assetId, dudeAssetIds: ['left', 'right'] }];
    const { result } = renderHook(useShopReveal, { initialProps: f.options });
    await act(async () => { await result.current.openPendingReveal({ ...f.pack, boxId: undefined }, new DOMRect(0, 0, 100, 140)); });
    await waitFor(() => assert.equal(result.current.revealOverlay?.packMediaId, 9));
    assert.equal(read.mock.callCount(), 1);
    const [requestedAsset] = read.mock.calls[0].arguments;
    assert.ok(requestedAsset);
    assert.equal(requestedAsset.toBase58(), assetId);
    assert.equal(result.current.revealOverlay?.image, 'https://cdn.lil.org/nft/mi_note_cards/packs/clean/9.webp');
    await act(async () => { await result.current.requestReveal(); });
    assert.deepEqual(revealCalls, [{ owner: owner.toBase58(), assetId, dropId }]);
    assert.deepEqual(result.current.revealOverlay?.revealedIds, [1401, 1430]);
  });

  test(`${dropId} queues the first reveal tap behind wallet confirmation and keeps actual cards in the 3D session`, async () => {
    const f = fixture(dropId);
    const { result } = renderHook(useShopReveal, { initialProps: f.options });
    let opening!: Promise<void>;
    await act(async () => { opening = result.current.openSelectedBox(f.pack); });
    assert.equal(result.current.revealOverlay?.phase, 'ready');
    assert.equal(result.current.startOpenLoading, assetId);
    assert.equal(result.current.revealOverlay?.packMediaId, 2);
    assert.equal(result.current.plan?.renderer.view, 'miNotePack');
    let revealing!: ReturnType<typeof result.current.requestReveal>;
    act(() => { revealing = result.current.requestReveal(); });
    await act(async () => {});
    assert.deepEqual(revealCalls, []);
    await act(async () => { f.confirmation.resolve('confirmed-open'); await opening; await revealing; });
    assert.deepEqual(revealCalls, [{ owner: owner.toBase58(), assetId, dropId }]);
    assert.deepEqual(result.current.revealOverlay?.revealedIds, [1401, 1430]);
    assert.equal(result.current.revealOverlay?.phase, 'ready');
    assert.equal(result.current.revealOverlay?.cards, undefined);
    assert.deepEqual(f.reconciled, []);
    act(() => result.current.handleRevealOverlayDismiss());
    assert.ok(result.current.revealOverlay);
    act(() => {
      result.current.updateRevealComplete(true);
      result.current.updateDismissReady(true);
      result.current.handleRevealOverlayDismiss();
    });
    await waitFor(() => assert.equal(result.current.revealOverlay, null));
    assert.deepEqual(f.reconciled, [[1401, 1430]]);
  });

  test(`${dropId} saves completion before a resumed unpacking is visually finished`, async () => {
    const f = fixture(dropId);
    const wallet = owner.toBase58();
    persistPendingReveals(wallet, [{ ...f.pack, createdAt: Date.now() }]);
    f.options.pendingOpenBoxes = [{ dropId, pendingPda: 'pending', boxAssetId: assetId, dudeAssetIds: ['left', 'right'] }];
    const { result, unmount } = renderHook(useShopReveal, { initialProps: f.options });
    await act(async () => { await result.current.openPendingReveal(f.pack, new DOMRect(0, 0, 100, 140)); });
    await act(async () => { await result.current.requestReveal(); });

    assert.deepEqual(loadPendingReveals(wallet), []);
    assert.deepEqual(loadRecentReveals(wallet), [assetId]);
    assert.equal(result.current.revealOverlay?.phase, 'ready');
    assert.deepEqual(result.current.revealOverlay?.revealedIds, [1401, 1430]);
    assert.equal(result.current.plan?.renderer.view, 'miNotePack');
    assert.deepEqual(f.reconciled, []);
    act(() => result.current.handleRevealOverlayDismiss());
    assert.ok(result.current.revealOverlay);

    unmount();
    assert.deepEqual(loadPendingReveals(wallet), []);
    assert.deepEqual(loadRecentReveals(wallet), [assetId]);
  });
}

test('pending pack identity retries a transient RPC failure and stops once resolved', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  t.mock.method(Connection.prototype, 'getAccountInfo', async () => {
    if (++attempts === 1) throw new Error('Temporary RPC failure');
    return packAccount('mi_note_cards');
  });
  const f = fixture('mi_note_cards');
  f.options.inventory = [];
  const { result } = renderHook(useShopReveal, { initialProps: f.options });
  await act(async () => { await result.current.openPendingReveal({ ...f.pack, boxId: undefined }, new DOMRect(0, 0, 100, 140)); });
  assert.equal(attempts, 1);
  assert.equal(result.current.revealOverlay?.packMediaId, undefined);
  await act(async () => { t.mock.timers.tick(3000); });
  assert.equal(attempts, 2);
  assert.equal(result.current.revealOverlay?.packMediaId, 9);
  await act(async () => { t.mock.timers.tick(9000); });
  assert.equal(attempts, 2);
});

test('resizing and inventory refreshes preserve a pending identity lookup until the pack becomes known', async t => {
  const frames: FrameRequestCallback[] = [];
  t.mock.method(globalThis, 'requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  const tick = () => act(() => { frames.splice(0).forEach(frame => frame(0)); });
  const pending = Promise.withResolvers<ReturnType<typeof packAccount>>();
  const read = t.mock.method(Connection.prototype, 'getAccountInfo', () => pending.promise);
  const f = fixture('mi_note_cards');
  const unresolved = { ...f.pack, boxId: undefined };
  const initial: ShopRevealOptions = { ...f.options, inventory: [unresolved] };
  const { result, rerender } = renderHook(useShopReveal, { initialProps: initial });
  await act(async () => { await result.current.openPendingReveal(unresolved, new DOMRect(0, 0, 100, 140)); });
  tick();
  tick();
  assert.equal(result.current.revealOverlayActive, true);
  const width = window.innerWidth;
  t.after(() => { window.innerWidth = width; });
  window.innerWidth += 60;
  act(() => window.dispatchEvent(new window.Event('resize')));
  tick();
  assert.equal(result.current.revealOverlay?.targetRect.width, width + 60);
  rerender({ ...initial, inventory: [{ ...unresolved }, { ...f.pack, id: 'another' }] });
  assert.equal(read.mock.callCount(), 1);
  rerender(f.options);
  assert.equal(result.current.revealOverlay?.packMediaId, 2);
  await act(async () => { pending.resolve(packAccount(f.pack.dropId)); await pending.promise; });
  assert.equal(result.current.revealOverlay?.packMediaId, 2);
  assert.equal(read.mock.callCount(), 1);
});

test('a pending list refresh preserves the displayed pack until its identity lookup resolves', async t => {
  const pending = Promise.withResolvers<ReturnType<typeof packAccount>>();
  const read = t.mock.method(Connection.prototype, 'getAccountInfo', () => pending.promise);
  const f = fixture('mi_note_cards');
  const entry = { dropId: f.pack.dropId, boxAssetId: assetId, pendingPda: 'pending', dudeAssetIds: ['left', 'right'] };
  f.options.inventory = [];
  f.options.pendingOpenBoxes = [entry];
  const { result, rerender } = renderHook(useShopReveal, { initialProps: f.options });
  await act(async () => { await result.current.openPendingReveal({ ...f.pack, boxId: undefined }, new DOMRect(0, 0, 100, 140)); });
  const original = result.current.revealOverlay;
  rerender({ ...f.options, pendingOpenBoxes: [{ ...entry, name: 'Updated name', boxId: '704' }] });
  assert.equal(result.current.revealOverlay, original);
  assert.equal(result.current.pendingOpenBoxesView, f.options.pendingOpenBoxes);
  await act(async () => { pending.resolve(packAccount(f.pack.dropId)); await pending.promise; });
  assert.equal(result.current.revealOverlay?.packMediaId, 9);
  assert.equal(result.current.revealOverlay?.name, f.pack.name);
  assert.equal(read.mock.callCount(), 1);
});

test('a late pack identity response cannot update a replacement card viewer', async t => {
  const pending = Promise.withResolvers<ReturnType<typeof packAccount>>();
  const read = t.mock.method(Connection.prototype, 'getAccountInfo', () => pending.promise);
  const f = fixture('mi_note_cards');
  f.options.inventory = [];
  const { result } = renderHook(useShopReveal, { initialProps: f.options });
  await act(async () => { await result.current.openPendingReveal({ ...f.pack, boxId: undefined }, new DOMRect(0, 0, 100, 140)); });
  act(() => result.current.discardRevealOverlay());
  act(() => result.current.viewItem({ id: 'card', dropId: f.pack.dropId, kind: 'dude', dudeId: 9, name: 'Card 9' }));
  await act(async () => { pending.resolve(packAccount(f.pack.dropId)); await pending.promise; });
  assert.equal(result.current.revealOverlay?.id, 'card');
  assert.equal(result.current.revealOverlay?.packMediaId, undefined);
  assert.equal(read.mock.callCount(), 1);
});

test('rejecting the opening transaction cancels a queued Mi Note reveal without assigning cards', async t => {
  t.mock.method(console, 'error', () => {});
  const f = fixture('mi_note_cards_devnet');
  const { result } = renderHook(useShopReveal, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.openSelectedBox(f.pack); });
  assert.equal(result.current.revealOverlay?.phase, 'ready');
  const revealing = result.current.requestReveal();
  await act(async () => {
    f.confirmation.reject(Object.assign(new Error('User rejected'), { code: 4001 }));
    await opening;
    await revealing;
  });
  assert.deepEqual(revealCalls, []);
  assert.equal(result.current.revealOverlay, null);
  assert.deepEqual(f.reconciled, []);
});

function otherWallet(options: ShopRevealOptions) {
  const publicKey = new PublicKey(new Uint8Array(32).fill(23));
  const wallet = publicKey.toBase58();
  return { ...options, connectedWallet: wallet, publicKey, owner: wallet, localAccountWallet: wallet };
}

function useOpening(options: ShopRevealOptions) {
  const { retryAfterBlockhashExpiry } = useWalletTransactions({} as WalletContextState, options.showToast);
  return useShopReveal({ ...options, retryAfterBlockhashExpiry });
}

async function dismissPendingOpening() {
  const f = fixture('little_swag_boxes');
  let sends = 0;
  f.options.sendAndConfirmViaConnection = async tx => {
    sends++;
    try { return await f.confirmation.promise; }
    catch (error) { throw classifySignedTransactionSendError(tx, error); }
  };
  const view = renderHook(useOpening, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = view.result.current.openSelectedBox(f.pack); });
  assert.equal(sends, 1);
  act(() => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })); });
  await waitFor(() => assert.equal(view.result.current.revealOverlay, null));
  return { ...f, ...view, opening, sends: () => sends };
}

function otherInventory(options: ShopRevealOptions) {
  return { ...options, owner: otherWallet(options).owner, isViewerMode: true, inventory: [] };
}

for (const timing of ['before', 'after']) {
  test(`a confirmation ${timing} returning from another inventory updates the opening wallet once`, async () => {
    const f = await dismissPendingOpening();
    const viewing = otherInventory(f.options);
    f.rerender(viewing);
    if (timing === 'after') f.rerender(f.options);
    await act(async () => { f.confirmation.resolve('confirmed'); await f.opening; });
    if (timing === 'before') {
      assert.equal(f.effects.length, 0);
      f.rerender(f.options);
    }
    f.rerender(viewing);
    f.rerender(f.options);
    assert.deepEqual(f.effects, [`pending:${assetId}`, `hidden:${assetId}`, 'inventory', 'boxes']);
    assert.equal(f.result.current.revealOverlay, null);
    assert.deepEqual(revealCalls, []);
  });
}

test('returning to the wallet merges a deferred opening with a concurrent pending-box refresh', async () => {
  const f = fixture('little_swag_boxes');
  const unused = async () => assert.fail('Unexpected inventory request');
  const { result, rerender } = renderHook((options: ShopRevealOptions) => {
    const source = useShopInventorySource({
      ...options, inventoryFetched: true, pendingOpenBoxesSuccess: true,
      watchInventoryChanges: () => assert.fail('Unexpected inventory polling'),
      refetchInventory: unused, refetchPendingOpenBoxes: unused, refreshInventoryAfterMint: unused,
    });
    const reveal = useShopReveal({ ...options, ...source.actions });
    useShopInventoryMaintenance(source, reveal);
    return { source, reveal };
  }, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.reveal.openSelectedBox(f.pack); });
  act(() => result.current.reveal.closeRevealOverlay());
  await waitFor(() => assert.equal(result.current.reveal.revealOverlay, null));
  rerender(otherInventory(f.options));
  await act(async () => { f.confirmation.resolve('confirmed'); await opening; });
  assert.equal(result.current.source.localPendingReveals.length, 0);
  assert.equal(f.effects.length, 0);
  rerender({ ...f.options, pendingOpenBoxes: [{
    dropId: f.pack.dropId!, pendingPda: 'other-pending', boxAssetId: 'other-box', dudeAssetIds: [],
  }] });
  const expected = [assetId, 'other-box'].sort();
  await waitFor(() => assert.deepEqual(result.current.source.localPendingReveals.map(item => item.id).sort(), expected));
  assert.deepEqual(loadPendingReveals(f.options.owner).map(item => item.id).sort(), expected);
  assert.deepEqual(loadPendingReveals(otherInventory(f.options).owner), []);
  assert.deepEqual(f.effects, ['inventory', 'boxes']);
});

test('a wallet change drops reconciliation waiting for the original inventory', async () => {
  const f = await dismissPendingOpening();
  f.rerender(otherInventory(f.options));
  await act(async () => { f.confirmation.resolve('confirmed'); await f.opening; });
  f.rerender(otherWallet(f.options));
  f.rerender(f.options);
  assert.deepEqual(f.effects, []);
});

test('changing viewed owner during signing still cancels broadcast after returning', async () => {
  const f = fixture('little_swag_boxes');
  const signed = Promise.withResolvers<void>();
  let signing = false;
  let broadcasts = 0;
  f.options.sendAndConfirmViaConnection = async (_tx, _connection, options) => {
    signing = true;
    await signed.promise;
    options?.assertWalletCurrent?.();
    broadcasts++;
    return 'unexpected';
  };
  const view = renderHook(useOpening, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = view.result.current.openSelectedBox(f.pack); });
  assert.equal(signing, true);
  view.rerender(otherInventory(f.options));
  view.rerender(f.options);
  await act(async () => { signed.resolve(); await opening; });
  assert.equal(broadcasts, 0);
  assert.deepEqual(f.effects, []);
});

const signature = bs58.encode(new Uint8Array(64).fill(17));
test('an opening warning waits for the original inventory without replaying or requesting another approval', async () => {
  const f = await dismissPendingOpening();
  const error = new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
  f.rerender(otherInventory(f.options));
  await act(async () => { f.confirmation.reject(error); await f.opening; });
  assert.equal(f.effects.length, 0);
  f.rerender(f.options);
  f.rerender(otherInventory(f.options));
  f.rerender(f.options);
  assert.deepEqual(f.effects, [error.message]);
  assert.equal(f.sends(), 1);
});

for (const error of [new TypeError('Failed to fetch'), new Error('Wallet could not submit transaction')]) {
  test(`an unresolved opening warns the holder to check activity after ${error.message}`, async () => {
    const f = await dismissPendingOpening();
    await act(async () => { f.confirmation.reject(error); await f.opening; });
    assert.equal(f.effects.length, 1);
    assert.match(f.effects[0], /check your wallet activity/i);
    assert.equal(f.sends(), 1);
  });
}

for (const [outcome, error] of [
  ['a confirmation timeout', new PotentiallySubmittedTransactionError(signature, new Error('Transaction confirmation timed out'))],
  ['a deterministic RPC error', new Error('Invalid params')],
  ['an expiry without a second approval prompt', new Error('Blockhash expired')],
] as const) {
  test(`Escape preserves the same wallet's opening feedback for ${outcome}`, async () => {
    const f = await dismissPendingOpening();
    await act(async () => { f.confirmation.reject(error); await f.opening; });
    assert.deepEqual(f.effects, [error.message]);
    assert.equal(f.sends(), 1);
    assert.equal(f.result.current.revealOverlay, null);
  });
}

for (const wrapped of [false, true]) {
  test(`a ${wrapped ? 'wrapped' : 'direct'} on-chain failure keeps its message and signature after Escape`, async () => {
    const f = await dismissPendingOpening();
    const failure = new SubmittedTransactionFailureError(signature, { InstructionError: [0, 'Custom'] });
    const error = wrapped ? new WalletSendTransactionError('Wallet failed', failure) : failure;
    await act(async () => { f.confirmation.reject(error); await f.opening; });
    assert.equal(f.effects.length, 1);
    assert.ok(f.effects[0].includes(failure.message));
    assert.equal(f.effects[0].split(signature).length, 2);
    assert.equal(f.sends(), 1);
  });
}

test('a wrapped uncertain opening reports its original signature once without retrying', async () => {
  const f = fixture('little_swag_boxes');
  const failure = new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
  let sends = 0;
  f.options.sendAndConfirmViaConnection = async () => {
    sends++;
    throw new WalletSendTransactionError(failure.message, failure);
  };
  const { result } = renderHook(useOpening, { initialProps: f.options });
  await act(async () => { await result.current.openSelectedBox(f.pack); });
  assert.equal(sends, 1);
  assert.deepEqual(f.effects, [failure.message]);
});

test('an uncertain submission with an expiry cause never requests a second signature', async () => {
  const f = fixture('little_swag_boxes');
  const error = new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
  let sends = 0;
  f.options.sendAndConfirmViaConnection = async () => { sends++; throw error; };
  const { result } = renderHook(useOpening, { initialProps: f.options });
  await act(async () => { await result.current.openSelectedBox(f.pack); });
  assert.equal(sends, 1);
  assert.deepEqual(f.effects, [error.message]);
});

test('Escape during signing prevents broadcast and stays silent', async () => {
  const f = fixture('little_swag_boxes');
  const signed = Promise.withResolvers<void>();
  let signing = false;
  let broadcasts = 0;
  f.options.sendAndConfirmViaConnection = async (_tx, _connection, options) => {
    signing = true;
    await signed.promise;
    options?.assertWalletCurrent?.();
    broadcasts++;
    return 'unexpected';
  };
  const { result } = renderHook(useOpening, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.openSelectedBox(f.pack); });
  assert.equal(signing, true);
  act(() => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })); });
  await act(async () => { signed.resolve(); await opening; });
  assert.equal(broadcasts, 0);
  assert.deepEqual(f.effects, []);
});

test('a late opening timeout leaves a replacement shipment preview open', async () => {
  const f = await dismissPendingOpening();
  assert.equal(f.result.current.startOpenLoading, null);
  await act(async () => { await f.result.current.openSelectedBox(f.pack); });
  await act(async () => { await f.result.current.openPendingReveal(f.pack, new DOMRect(0, 0, 80, 90)); });
  assert.equal(f.sends(), 1);
  act(() => {
    assert.equal(f.result.current.openImageViewer({
      id: 'shipment', name: 'Shipment', dropId: f.pack.dropId, image: '/shipment.png',
    }, null, { size: 'shipment' }), true);
  });
  const error = new PotentiallySubmittedTransactionError(signature, new Error('Transaction confirmation timed out'));
  await act(async () => { f.confirmation.reject(error); await f.opening; });
  assert.equal(f.result.current.revealOverlay?.id, 'shipment');
  assert.equal(f.result.current.revealOverlayClosing, false);
  assert.deepEqual(f.effects, [error.message]);
});

test('a late opening confirmation respects the replacement receipt viewer’s frozen inventory', async () => {
  const f = await dismissPendingOpening();
  act(() => {
    assert.equal(f.result.current.openReceiptImageViewer({
      id: 'receipt', name: 'Receipt', kind: 'certificate', dropId: f.pack.dropId, image: '/receipt.png',
    }), true);
  });
  await act(async () => { f.confirmation.resolve('confirmed'); await f.opening; });
  assert.equal(f.result.current.revealOverlay?.id, 'receipt');
  assert.deepEqual(f.effects, []);
  act(() => f.result.current.closeRevealOverlay());
  await waitFor(() => assert.equal(f.result.current.revealOverlay, null));
  assert.deepEqual(f.effects, [`pending:${assetId}`, `hidden:${assetId}`, 'inventory', 'boxes']);
});

test('a late timeout after a wallet switch stays silent even if the original wallet reconnects', async () => {
  const f = await dismissPendingOpening();
  f.rerender(otherWallet(f.options));
  f.rerender(f.options);
  const error = new PotentiallySubmittedTransactionError(signature, new Error('Transaction confirmation timed out'));
  await act(async () => { f.confirmation.reject(error); await f.opening; });
  assert.deepEqual(f.effects, []);
});

async function openWithQueuedTap() {
  const f = fixture('mi_note_cards');
  const view = renderHook(useShopReveal, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = view.result.current.openSelectedBox(f.pack); });
  assert.equal(view.result.current.revealOverlay?.phase, 'ready');
  const finished = Promise.all([opening, view.result.current.requestReveal()]);
  return { ...f, ...view, finished };
}

for (const outcome of ['confirmation', 'failure']) {
  test(`a late opening ${outcome} leaves the next wallet's viewer and inventory alone`, async t => {
    t.mock.method(console, 'error', () => {});
    const f = await openWithQueuedTap();
    f.rerender(otherWallet(f.options));
    assert.equal(f.result.current.revealOverlay, null);
    act(() => f.result.current.viewItem({ id: 'card', dropId: f.pack.dropId, kind: 'dude', dudeId: 9, name: 'Card 9' }));
    assert.equal(f.result.current.getCurrentOverlay()?.id, 'card');
    await act(async () => {
      if (outcome === 'confirmation') f.confirmation.resolve('confirmed-open');
      else f.confirmation.reject(new Error('Opening failed'));
      await f.finished;
    });
    assert.deepEqual(revealCalls, []);
    assert.equal(f.result.current.getCurrentOverlay()?.id, 'card');
    assert.equal(f.result.current.revealOverlayClosing, false);
    act(() => f.result.current.closeRevealOverlay());
    await waitFor(() => assert.equal(f.result.current.revealOverlay, null));
    assert.deepEqual(f.effects, []);
  });
}

test('switching wallets before submission cancels the opening signature request', async t => {
  const f = fixture('mi_note_cards');
  const ready = Promise.withResolvers<void>();
  f.options.retryAfterBlockhashExpiry = async send => { await ready.promise; return send(); };
  const send = t.mock.method(f.options, 'sendAndConfirmViaConnection', async () => 'unexpected');
  const { result, rerender } = renderHook(useShopReveal, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.openSelectedBox(f.pack); });
  assert.equal(result.current.startOpenLoading, assetId);
  rerender(otherWallet(f.options));
  await act(async () => { ready.resolve(); await opening; });
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(f.effects, []);
});

test('a retained Open command cannot submit the previous wallet’s pack', async t => {
  const f = fixture('mi_note_cards');
  const send = t.mock.method(f.options, 'sendAndConfirmViaConnection', async () => 'unexpected');
  const { result, rerender } = renderHook(useShopReveal, { initialProps: f.options });
  const open = result.current.openSelectedBox;
  rerender(otherWallet(f.options));
  await act(async () => { await open(f.pack); });
  assert.equal(send.mock.callCount(), 0);
  assert.equal(result.current.revealOverlay, null);
  assert.deepEqual(f.effects, []);
});

test('a signature returned after switching away and back cannot broadcast or retry', async () => {
  const f = fixture('mi_note_cards');
  const signed = Promise.withResolvers<void>();
  let broadcasts = 0;
  let attempts = 0;
  f.options.sendAndConfirmViaConnection = async (_transaction, _connection, options) => {
    attempts++;
    await signed.promise;
    options?.assertWalletCurrent?.();
    broadcasts++;
    return 'confirmed';
  };
  const { result, rerender } = renderHook(useShopReveal, { initialProps: f.options, reactStrictMode: true });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.openSelectedBox(f.pack); });
  assert.equal(attempts, 1);
  rerender(otherWallet(f.options));
  rerender(f.options);
  await act(async () => { signed.resolve(); await opening; });
  assert.equal(broadcasts, 0);
  assert.deepEqual(f.effects, []);
});

test('a fresh blockhash can retry once while a queued tap waits for a recovered opening', async () => {
  const f = fixture('mi_note_cards');
  const expired = transactionFailure({ stage: 'preflight' }, new Error('Blockhash expired'));
  let sends = 0;
  f.options.sendAndConfirmViaConnection = async () => {
    if (++sends === 1) throw expired;
    await f.confirmation.promise;
    return null;
  };
  const { result } = renderHook(useOpening, { initialProps: f.options });
  let opening!: Promise<void>;
  await act(async () => { opening = result.current.openSelectedBox(f.pack); });
  assert.equal(sends, 2);
  const tap = result.current.requestReveal();
  assert.deepEqual(revealCalls, []);
  await act(async () => { f.confirmation.resolve('recovered'); await Promise.all([opening, tap]); });
  assert.equal(revealCalls.length, 1);
  assert.deepEqual(result.current.revealOverlay?.revealedIds, [1401, 1430]);
});

for (const interruption of ['dismissal', 'suspension']) {
  test(`a confirmed opening after ${interruption} reconciles once without revealing or reopening`, async () => {
    const f = await openWithQueuedTap();
    if (interruption === 'dismissal') act(() => f.result.current.closeRevealOverlay());
    else f.rerender({ ...f.options, suspended: true });
    await waitFor(() => assert.equal(f.result.current.revealOverlay, null));
    await act(async () => { f.confirmation.resolve('confirmed-open'); await f.finished; });
    f.rerender(f.options);
    assert.deepEqual(revealCalls, []);
    assert.deepEqual(f.effects, [`pending:${assetId}`, `hidden:${assetId}`, 'inventory', 'boxes']);
    assert.equal(f.result.current.revealOverlay, null);
    assert.equal(f.result.current.startOpenLoading, null);
  });
}

test('unmount cancels a reveal tap waiting for opening confirmation', async () => {
  const f = await openWithQueuedTap();
  f.unmount();
  await act(async () => { f.confirmation.resolve('confirmed-open'); await f.finished; });
  assert.deepEqual(revealCalls, []);
  assert.deepEqual(loadRecentReveals(owner.toBase58()), []);
});

test('a late sign-in cancellation cannot close a replacement preview of the same pack', async () => {
  const f = fixture('mi_note_cards');
  const signIn = Promise.withResolvers<boolean>();
  f.options.ensureSignedIn = () => signIn.promise;
  const { result } = renderHook(useShopReveal, { initialProps: f.options });
  let pending!: Promise<void>;
  act(() => { pending = result.current.openPendingReveal(f.pack, new DOMRect(0, 0, 100, 140)); });
  act(() => result.current.discardRevealOverlay());
  act(() => result.current.viewItem(f.pack));
  assert.equal(result.current.revealOverlay?.viewerMode, 'mi-note-pack');
  await act(async () => { signIn.resolve(false); await pending; });
  assert.equal(result.current.revealOverlay?.viewerMode, 'mi-note-pack');
  assert.equal(result.current.revealOverlayClosing, false);
});
