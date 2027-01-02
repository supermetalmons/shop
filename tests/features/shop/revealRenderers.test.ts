import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, beforeEach, mock, type TestContext } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { createElement } from 'react';
import type ClearCardRevealOverlay from '../../../src/components/ClearCardRevealOverlay.tsx';
import type MiNotePackRevealOverlay from '../../../src/components/MiNotePackRevealOverlay.tsx';
import type { InteractiveCardPackRevealOverlayProps } from '../../../src/components/PonchoRevealOverlay.tsx';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import { resolveDropContent } from '../../../src/lib/dropContent.ts';
import { getInteractiveCardPackCardsByFigureIds } from '../../../src/lib/interactiveCardPackReveal.ts';
import type { ShopRevealOptions } from '../../../src/shop/reveal/contracts.ts';
import { REVEAL_OUTSIDE_TAP_DISMISS_LOCK_MS } from '../../../src/shop/reveal/sounds.ts';
import type { ShopRevealController } from '../../../src/shop/reveal/useShopReveal.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { mockCardAssetImages } from '../../helpers/cardAssets.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const { soundPlayer } = await import('../../../src/lib/SoundPlayer.ts');
const publicKey = new PublicKey(new Uint8Array(32).fill(4));
const owner = publicKey.toBase58();
let pack: InteractiveCardPackRevealOverlayProps;
let clear: Parameters<typeof ClearCardRevealOverlay>[0];
let note: Parameters<typeof MiNotePackRevealOverlay>[0];
let ids: number[];
const missingCards = new Set<number>();
const bridge = '__shopRendererTest';
const targets = {
  pack(props: typeof pack) { pack = props; return null; },
  clear(props: typeof clear) { clear = props; return null; },
  note(props: typeof note) { note = props; return null; },
  revealDudes: async () => ({ dudeIds: ids }),
  cards: (dropId: string, values: readonly number[]) =>
    getInteractiveCardPackCardsByFigureIds(dropId, values.filter(id => !missingCards.has(id))),
};
Object.defineProperty(globalThis, bridge, { configurable: true, value: targets });
const imports = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/reveal/transactions.ts') && specifier === '../../api/commerce') {
      return { url: 'test:renderer-api', shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/renderers/interactivePack.ts') && specifier.endsWith('/interactiveCardPackReveal')) {
      return { url: 'test:renderer-cards', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const bind = (source: string) => ({ format: 'module' as const, source, shortCircuit: true });
    if (url === 'test:renderer-cards') return bind(`
      export * from ${JSON.stringify(new URL('../../../src/lib/interactiveCardPackReveal.ts', import.meta.url).href)};
      export const getInteractiveCardPackCardsByFigureIds = globalThis.${bridge}.cards;
    `);
    if (url === 'test:renderer-api') return bind(`
      export const revealDudes = () => globalThis.${bridge}.revealDudes();
      export const revealDudesSubmissionUnknownDetails = () => null;
    `);
    if (url.endsWith('/components/PonchoRevealOverlay.tsx')) return bind(`
      export const InteractiveCardPackRevealOverlay = globalThis.${bridge}.pack;
      export const PonchoCardViewerOverlay = () => null;
    `);
    if (url.endsWith('/components/ClearCardRevealOverlay.tsx')) return bind(`export default globalThis.${bridge}.clear;`);
    if (url.endsWith('/components/MiNotePackRevealOverlay.tsx')) return bind(`export default globalThis.${bridge}.note;`);
    return next(url, context);
  },
});
const { ShopRevealLayer } = await import('../../../src/shop/reveal/ShopRevealLayer.tsx');
const { useShopReveal } = await import('../../../src/shop/reveal/useShopReveal.ts');
const { useShopRevealPreloading } = await import('../../../src/shop/reveal/useShopRevealPreloading.ts');
imports.deregister();

beforeEach(() => {
  ids = [1, 2, 3];
  missingCards.clear();
  mock.method(soundPlayer, 'initializeOnUserInteraction', async () => {});
  mock.method(soundPlayer, 'preloadSound', async () => {});
  mock.method(soundPlayer, 'playSound', async () => {});
  mock.method(globalThis, 'fetch', async () => Response.json({ image: 'https://example.test/card.webp' }));
  mock.method(globalThis, 'requestAnimationFrame', () => 1);
});
afterEach(() => { cleanup(); mock.restoreAll(); dom.window.localStorage.clear(); });
after(() => { Reflect.deleteProperty(globalThis, bridge); dom.window.close(); });

function shop(dropId: string) {
  const forbidden = () => assert.fail('Viewing or continuing a pending reveal must not submit a wallet transaction');
  const item: InventoryItem = { id: 'asset', dropId, name: 'Pack', kind: 'box', boxId: '9' };
  const toasts: string[] = [];
  const credited: number[][] = [];
  const drop = getFrontendDrop(dropId)!;
  const options: ShopRevealOptions = {
    connectedWallet: owner, publicKey, owner, localAccountWallet: owner, inventory: [item], routeDrop: drop,
    suspended: false, isViewerMode: false, walletModalVisible: false, receiptTransferOpen: false,
    getDropConfig: () => drop, getDropContent: resolveDropContent, requireKnownDropConfig: () => drop,
    getDropConnection: forbidden, sendAndConfirmViaConnection: forbidden, retryAfterBlockhashExpiry: forbidden,
    openWalletModal: forbidden, showSubmissionWarning: forbidden, addLocalPendingReveal: forbidden, markAssetsHidden: forbidden,
    ensureSignedIn: async () => true, blockViewerModeAction: () => false, clearSelection: () => {},
    boxLabelForDropId: () => 'pack', figureLabelForDropId: () => 'card', figureReferenceForDropId: (_, id) => `Card ${id}`,
    openGerundForDropId: () => 'opening', canOpenBoxesForDropId: () => true, showToast: text => toasts.push(text),
    figureMetadataByKey: {}, pendingOpenBoxes: [], refetchInventory: async () => {}, refetchPendingOpenBoxes: async () => {},
    removeLocalPendingReveal: () => {}, rememberRecentReveal: () => {}, addLocalRevealedDudes: values => credited.push(values),
  };
  const requests = mock.method(targets, 'revealDudes');
  let controller!: ShopRevealController;
  let guarded = 0;
  let advances = 0;
  function Shop() {
    const reveal = useShopReveal(options);
    useShopRevealPreloading(reveal, true);
    controller = reveal;
    return createElement(ShopRevealLayer, {
      reveal: {
        ...reveal,
        requestReveal: () => { guarded++; return reveal.requestReveal(); },
        handleRevealOverlayClick: () => { advances++; return reveal.handleRevealOverlayClick(); },
      },
      suspended: false,
    });
  }
  const view = render(createElement(Shop));
  return {
    view, item, toasts, credited, requests,
    get current() { return controller; },
    get guarded() { return guarded; },
    get advances() { return advances; },
    open: () => act(async () => { await controller.openPendingReveal(item, new dom.window.DOMRect(0, 0, 100, 140)); }),
  };
}

for (const [dropId, source] of [['poncho_drifella', 'card'], ['card_nft_2', 'row']] as const) {
  test(`${dropId} preloads the displayed cards and observes ${source} dismissal timing`, async () => {
    let now = 5000;
    mock.method(Date, 'now', () => now);
    const fixture = shop(dropId);
    const cache = fixture.current.resources.interactive.cache;
    assert.equal(cache.pending.size > 0, source === 'card');
    await fixture.open();
    assert.equal(pack.imageCache, cache);
    assert.ok(pack.packSequence && cache.pending.has(pack.packSequence.initialFrameUrl));
    await act(async () => { assert.equal(await pack.onRequestReveal!(), 'resolved'); });
    assert.equal(fixture.guarded, 1);
    const all = getInteractiveCardPackCardsByFigureIds(dropId, ids);
    if (source === 'row') assert.deepEqual(pack.cards, all);
    else {
      assert.equal(pack.cards?.length, 1);
      assert.ok(all.some(card => card.imageSrc === pack.cards![0].imageSrc));
    }
    for (const card of pack.cards!) assert.ok(cache.pending.has(card.imageSrc));
    const cards = pack.cards;
    await act(async () => { await pack.onRequestReveal!(); });
    assert.equal(pack.cards, cards);
    assert.equal(fixture.requests.mock.callCount(), 1);
    pack.onRevealCompleteChange!(true);
    act(() => pack.onDismiss!());
    assert.ok(fixture.current.revealOverlay);
    pack.onDismissReadyChange!(true, source);
    if (source === 'card') {
      now += 1299;
      act(() => pack.onDismiss!());
      assert.ok(fixture.current.revealOverlay);
      now++;
    }
    assert.deepEqual(fixture.credited, []);
    act(() => pack.onDismiss!());
    assert.equal(fixture.current.revealOverlay, null);
    assert.deepEqual(fixture.credited, [ids]);
    fixture.view.unmount();
    assert.equal(cache.pending.size, 0);
  });
}

test('a malformed Clear Card result can retry without crediting inventory or changing the renderer', async () => {
  const fixture = shop('clear_cards');
  await fixture.open();
  await act(async () => { assert.equal(await clear.onRequestReveal!(), 'retry'); });
  assert.equal(clear.cardId, undefined);
  assert.match(fixture.toasts[0], /Clear Card is unavailable/);
  assert.deepEqual(fixture.credited, []);
  ids = [37];
  await act(async () => { assert.equal(await clear.onRequestReveal!(), 'resolved'); });
  assert.equal(clear.cardId, 37);
  clear.onRevealCompleteChange!(true);
  clear.onDismissReadyChange!(true);
  act(() => clear.onDismiss!());
  assert.deepEqual(fixture.credited, [[37]]);
  assert.equal(fixture.guarded, 2);
});

test('sealed viewers never receive transaction controls', () => {
  const fixture = shop('mi_note_cards');
  act(() => { fixture.current.viewItem(fixture.item); });
  assert.equal(note.viewerOnly, true);
  assert.equal(note.packMediaId, 9);
  assert.equal(note.onRequestReveal, undefined);
  assert.equal(note.onBeforeAdvance, undefined);
  act(() => note.onDismiss!());
  act(() => { fixture.current.viewItem({ ...fixture.item, dropId: 'clear_cards' }); });
  assert.equal(clear.viewerMode, 'pack');
  assert.equal(clear.onRequestReveal, undefined);
  assert.equal(clear.onPlayHit, undefined);
  assert.equal(fixture.requests.mock.callCount(), 0);
});

test('a missing interactive card waits for pack taps and permits Escape after playback', async () => {
  let now = 5000;
  mock.method(Date, 'now', () => now);
  const fixture = shop('poncho_drifella');
  ids = [1];
  missingCards.add(1);
  await fixture.open();
  await act(async () => { await pack.onRequestReveal!(); });
  const button = fixture.view.getByRole('button', { name: 'Reveal Pack' });
  const { frames, clickMax, frameCount } = pack.packSequence!.revealFrameSequence;
  assert.equal(fixture.current.plan?.renderer.view, 'frames');
  now += REVEAL_OUTSIDE_TAP_DISMISS_LOCK_MS;
  act(fixture.current.handleRevealOverlayDismiss);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(fixture.current.revealOverlay?.autoOpening, false);
  assert.equal(button.querySelector('img')?.src, frames[0]);
  fireEvent.click(button);
  assert.equal(button.querySelector('img')?.src, frames[1]);
  for (let i = 1; i < clickMax; i++) fireEvent.click(button);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(fixture.current.revealOverlay?.autoOpening, true);
  act(() => {
    for (let i = clickMax + 1; i < frameCount; i++) fixture.current.playback.tick();
  });
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(fixture.current.revealOverlay, null);
  assert.deepEqual(fixture.credited, [ids]);
  assert.equal(fixture.requests.mock.callCount(), 1);
});

for (const missing of [[2], [1, 3]]) {
  test(`a stack with missing definitions (${missing.join(', ')}) stays interactive and credits all results`, async () => {
    let now = 5000;
    mock.method(Date, 'now', () => now);
    const fixture = shop('card_nft_2');
    fixture.item.boxId = '4';
    missing.forEach(id => missingCards.add(id));
    await fixture.open();
    const sequence = pack.packSequence;
    const originalPlan = fixture.current.plan;
    await act(async () => { await pack.onRequestReveal!(); });
    const available = ids.filter(id => !missingCards.has(id));
    assert.equal(fixture.current.plan, originalPlan);
    assert.equal(pack.packSequence, sequence);
    assert.deepEqual(pack.cards, getInteractiveCardPackCardsByFigureIds('card_nft_2', available));
    assert.deepEqual(fixture.current.revealOverlay?.revealedIds, ids);
    assert.deepEqual(fixture.credited, []);
    pack.onRevealCompleteChange!(true);
    pack.onDismissReadyChange!(true, available.length > 1 ? 'row' : 'card');
    act(() => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })));
    if (available.length === 1) {
      assert.ok(fixture.current.revealOverlay);
      now += 1300;
      act(() => pack.onDismiss!());
    }
    assert.deepEqual(fixture.credited, [ids]);
    assert.equal(fixture.requests.mock.callCount(), 1);
  });
}

test('a stack without any displayable cards keeps the standard reveal controls and original box image', async () => {
  let now = 5000;
  mock.method(Date, 'now', () => now);
  const fixture = shop('card_nft_2');
  fixture.item.boxId = '4';
  ids.forEach(id => missingCards.add(id));
  await fixture.open();
  const initial = pack.packSequence!.initialFrameUrl;
  const { clickMax, frameCount } = pack.packSequence!.revealFrameSequence;
  await act(async () => { await pack.onRequestReveal!(); });
  assert.equal(fixture.current.plan?.renderer.view, 'frames');
  assert.equal(fixture.current.plan?.content, resolveDropContent('card_nft_2'));
  const button = fixture.view.getByRole('button', { name: 'Reveal Pack' });
  assert.equal(button.querySelector('img')?.src, initial);
  for (let i = 0; i < clickMax; i++) fireEvent.click(button);
  act(() => {
    for (let i = clickMax + 1; i < frameCount; i++) fixture.current.playback.tick();
  });
  assert.equal(fixture.current.revealOverlay?.phase, 'revealed');
  assert.equal(fixture.view.getByRole('button', { name: 'Reveal Pack' }), button);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(button.querySelector('img')?.src, initial);
  assert.equal(fixture.view.queryByRole('status'), null);
  assert.equal(document.querySelector('.reveal-overlay__media')?.className, 'reveal-overlay__media reveal-overlay__media--visible');
  fireEvent.click(button);
  assert.ok(fixture.current.revealOverlay);
  const backdrop = document.querySelector('.reveal-overlay__backdrop')!;
  fireEvent.click(backdrop);
  assert.ok(fixture.current.revealOverlay);
  assert.deepEqual(fixture.credited, []);
  now += REVEAL_OUTSIDE_TAP_DISMISS_LOCK_MS;
  fireEvent.click(backdrop);
  assert.equal(fixture.current.revealOverlay, null);
  assert.deepEqual(fixture.credited, [ids]);
  assert.equal(fixture.requests.mock.callCount(), 1);
  assert.equal(fixture.advances, clickMax);
});

test('the fallback retries only missing sequence frames at handoff and on subsequent taps', async t => {
  const images = mockCardAssetImages(t);
  const fixture = shop('poncho_drifella');
  ids = [1];
  missingCards.add(1);
  await fixture.open();
  const { frames } = pack.packSequence!.revealFrameSequence;
  const load = (url: string) => images.find(image => image.src === url)!;
  const count = images.length;
  load(frames[2]).load();
  load(frames[3]).onerror!();
  await act(async () => { await pack.onRequestReveal!(); });
  assert.deepEqual(images.slice(count).map(image => image.src), [frames[3]]);
  const last = frames.at(-1)!;
  load(last).onerror!();
  const button = fixture.view.getByRole('button', { name: 'Reveal Pack' });
  fireEvent.click(button);
  assert.equal(fixture.current.revealOverlay?.frame, 2);
  assert.deepEqual(images.slice(count).map(image => image.src), [frames[3], last]);
  fireEvent.click(button);
  assert.equal(images.length, count + 2);
  load(last).load();
  act(fixture.current.handleRevealOverlayDismiss);
  assert.equal(images.length, count + 2);
  assert.equal(fixture.requests.mock.callCount(), 1);
});

function mockPortraitViewport(t: TestContext) {
  const { innerWidth, innerHeight } = window;
  t.after(() => { Object.assign(window, { innerWidth, innerHeight }); });
  Object.assign(window, { innerWidth: 390, innerHeight: 844 });
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (frame: FrameRequestCallback) => {
    frames.set(++next, frame);
    return next;
  });
  t.mock.method(globalThis, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
  return {
    resize(width: number, height: number) {
      Object.assign(window, { innerWidth: width, innerHeight: height });
      act(() => window.dispatchEvent(new window.Event('resize')));
    },
    paint() {
      const queued = [...frames.values()];
      frames.clear();
      act(() => queued.forEach(frame => frame(0)));
    },
  };
}

test('a queued rotation reaches the fallback even when the pack renderer unmounts before the next frame', async t => {
  const { resize, paint } = mockPortraitViewport(t);
  const fixture = shop('card_nft_2');
  ids.forEach(id => missingCards.add(id));
  await fixture.open();
  paint();
  paint();
  const outgoing = fixture.current;
  assert.ok(outgoing.revealOverlayActive);
  assert.ok(outgoing.revealOverlay!.targetRect.width > window.innerWidth);
  resize(844, 390);
  await act(async () => { await pack.onRequestReveal!(); });
  assert.equal(fixture.current.plan?.renderer.view, 'frames');
  assert.equal(outgoing.isCurrentPresentation(), false);
  paint();
  const { left, top, width, height } = fixture.current.revealOverlay!.targetRect;
  assert.ok(Math.abs(left + width / 2 - window.innerWidth / 2) <= 1);
  assert.ok(top >= 0 && top + height <= window.innerHeight);
  assert.deepEqual(fixture.current.revealOverlay?.revealedIds, ids);
  assert.equal(fixture.requests.mock.callCount(), 1);
});

test('outgoing pack callbacks cannot dismiss or advance the fallback', async () => {
  const fixture = shop('poncho_drifella');
  ids = [1];
  missingCards.add(1);
  await fixture.open();
  const outgoing = pack;
  await act(async () => { await outgoing.onRequestReveal!(); });
  outgoing.onRevealCompleteChange!(true);
  outgoing.onDismissReadyChange!(true, 'row');
  act(() => outgoing.onDismiss!());
  assert.equal(fixture.current.revealOverlay?.autoOpening, false);
  act(fixture.current.handleRevealOverlayDismiss);
  assert.equal(fixture.current.revealOverlay?.frame, 1);
  assert.deepEqual(fixture.credited, []);
  act(fixture.current.closeRevealOverlay);
  assert.deepEqual(fixture.credited, [ids]);
});

test('a queued pack sound cannot start during the closing transition', async t => {
  const { paint } = mockPortraitViewport(t);
  const initializing = Promise.withResolvers<void>();
  t.mock.method(soundPlayer, 'initializeOnUserInteraction', () => initializing.promise);
  const playing = t.mock.method(soundPlayer, 'playSound', async () => {});
  const fixture = shop('card_nft_2');
  await fixture.open();
  paint();
  paint();
  pack.onPlayClick!();
  act(fixture.current.closeRevealOverlay);
  assert.equal(fixture.current.revealOverlayClosing, true);
  await act(async () => { initializing.resolve(); await initializing.promise; });
  assert.equal(playing.mock.callCount(), 0);
});

test('dismissing a pack silences both queued sounds and late player callbacks', async t => {
  const initializing = Promise.withResolvers<void>();
  t.mock.method(soundPlayer, 'initializeOnUserInteraction', () => initializing.promise);
  const playing = t.mock.method(soundPlayer, 'playSound', async () => {});
  const fixture = shop('card_nft_2');
  await fixture.open();
  const old = pack;
  old.onPlayClick!();
  act(fixture.current.discardRevealOverlay);
  await fixture.open();
  await act(async () => { initializing.resolve(); await initializing.promise; });
  assert.equal(playing.mock.callCount(), 0);
  await act(async () => { old.onPlayClick!(); });
  assert.equal(playing.mock.callCount(), 0);
  await act(async () => { pack.onPlayClick!(); });
  assert.equal(playing.mock.callCount(), 1);
});

test('frame playback uses the guarded click and releases preloaded videos after dismissal', async t => {
  t.mock.method(dom.window.HTMLMediaElement.prototype, 'load', () => {});
  const pause = t.mock.method(dom.window.HTMLMediaElement.prototype, 'pause', () => {});
  const fixture = shop('little_swag_boxes');
  await fixture.open();
  const button = fixture.view.getByRole('button', { name: 'Reveal Pack' });
  await act(async () => { fireEvent.click(button); });
  assert.equal(fixture.current.revealOverlay?.frame, 2);
  assert.equal(fixture.advances, 1);
  assert.equal(fixture.requests.mock.callCount(), 1);
  assert.deepEqual(fixture.current.revealOverlay?.revealedIds, ids);
  const videos = [...document.querySelectorAll('[data-reveal-video-preload] video')];
  assert.ok(videos.length);
  fireEvent.click(button);
  assert.equal(fixture.current.revealOverlay?.frame, 3);
  assert.equal(fixture.advances, 2);
  assert.equal(fixture.requests.mock.callCount(), 1);
  act(() => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })));
  assert.equal(fixture.current.revealOverlay, null);
  assert.equal(pause.mock.callCount(), videos.length);
  assert.ok(videos.every(video => !video.isConnected));
  assert.deepEqual(fixture.credited, [ids]);
});
