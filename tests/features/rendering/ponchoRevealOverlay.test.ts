import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement } from 'react';
import { getDrifCardAssetSources, getDrifCardByFigureId } from '../../../src/drifCards.ts';
import {
  getInteractiveCardPackCardsByFigureIds,
  PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE as pack,
} from '../../../src/lib/interactiveCardPackReveal.ts';
import { clearPonchoDrifellaImageCache, createPonchoDrifellaImageCache } from '../../../src/lib/ponchoDrifellaReveal.ts';
import { mockCardAssetImages } from '../../helpers/cardAssets.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
Object.defineProperty(dom.window, 'AnimationEvent', { configurable: true, value: dom.window.Event });
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const imports = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context);
  },
});
const { PonchoRevealOverlay } = await import('../../../src/components/PonchoRevealOverlay.tsx');
imports.deregister();
afterEach(cleanup);
after(() => dom.window.close());

function endAnimation(element: Element, animationName: string) {
  fireEvent(element, Object.assign(new dom.window.Event('animationend', { bubbles: true }), { animationName }));
}

function openPack(t: TestContext, count: number, signalDiscard = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms: number) => act(() => { t.mock.timers.tick(ms); });
  t.mock.getter(dom.window.Element.prototype, 'clientWidth', () => 200);
  t.mock.getter(dom.window.Element.prototype, 'clientHeight', () => 300);
  t.mock.getter(dom.window.HTMLImageElement.prototype, 'complete', () => true);
  t.mock.getter(dom.window.HTMLImageElement.prototype, 'naturalWidth', () => 200);
  t.mock.getter(dom.window.HTMLImageElement.prototype, 'naturalHeight', () => 300);
  t.mock.method(dom.window.HTMLCanvasElement.prototype, 'getContext',
    (() => ({ clearRect() {}, drawImage() {} })) as unknown as HTMLCanvasElement['getContext']);
  const imageCache = createPonchoDrifellaImageCache();
  const cards = Array.from({ length: count }, (_, index) => getDrifCardByFigureId(index + 1)!);
  for (const src of [...pack.allPackFrameUrls, ...cards.flatMap(getDrifCardAssetSources)]) {
    imageCache.fetched.add(src);
    imageCache.resident.set(src, new Image());
  }
  const sounds: string[] = [];
  const dismiss = t.mock.fn();
  const ready = t.mock.fn();
  const props = {
    active: true, closing: false, phase: 'ready' as const, boxLabel: 'pack', boxName: 'Pack',
    imageCache, resetKey: 'pack', onDismiss: dismiss, onDismissReadyChange: ready,
    onPlayCardSwipe: () => sounds.push('swipe'), onPlayCardSpread: () => sounds.push('spread'),
  };
  const view = render(createElement(PonchoRevealOverlay, { ...props, cards: [], cardReady: false }));
  assert.equal(view.container.querySelector('.wip-reveal__card-item'), null);
  view.rerender(createElement(PonchoRevealOverlay, { ...props, cards, cardReady: true }));
  const box = view.getByRole('button', { name: 'Reveal Pack' });
  for (const segment of [pack.segment11FrameUrls, pack.segment12FrameUrls, pack.segmentAutoplayFrameUrls]) {
    fireEvent.click(box);
    for (const _frame of segment) tick(segment === pack.segmentAutoplayFrameUrls ? 50 : 100);
  }
  assert.ok(box.classList.contains('wip-reveal__pack-layer--discarded'));
  assert.deepEqual(ready.mock.calls.at(-1)?.arguments, [false, undefined]);
  if (signalDiscard) {
    endAnimation(box, 'wip-pack-discard');
    tick(800);
  }
  const card = () => view.getByRole('button', { name: 'Revealed card' });
  const outside = () => fireEvent.click(view.getByRole('dialog'));
  const reset = () => view.rerender(createElement(PonchoRevealOverlay, {
    ...props, active: false, cards, cardReady: false, resetKey: 'next',
  }));
  return { ...view, cards, card, outside, tick, sounds, dismiss, ready, reset };
}

test('a single Poncho card stays interactive until an outside tap dismisses the pack', t => {
  const view = openPack(t, 1);
  assert.deepEqual(view.ready.mock.calls.at(-1)?.arguments, [true, 'card']);
  const card = view.card();
  fireEvent.click(card);
  view.tick(1_000);
  assert.equal(view.card(), card);
  assert.deepEqual(view.sounds, []);
  assert.equal(view.dismiss.mock.callCount(), 0);
  view.outside();
  assert.equal(view.dismiss.mock.callCount(), 1);
});

test('the stack hands off, cycles, settles and spreads at the original fallback deadlines', t => {
  const view = openPack(t, 2, false);
  const has = (name: string) => Boolean(view.container.querySelector('.wip-reveal__' + name));
  view.tick(919);
  assert.equal(has('stack-layer--visible'), false);
  view.tick(1);
  assert.equal(has('stack-layer--visible'), true);
  const card = view.card();
  fireEvent.click(card);
  view.tick(240);
  assert.equal(has('card-item--cycling-out'), true);
  view.tick(1);
  assert.equal(has('card-item--cycling-in'), true);
  view.tick(398);
  assert.equal(has('card-item--cycling-in'), true);
  view.tick(1);
  assert.equal(has('card-item--cycling'), false);
  view.tick(119);
  assert.equal(has('card-item--cycle-settled'), true);
  view.tick(1);
  assert.equal(has('card-item--cycle-settled'), false);
  fireEvent.click(view.card());
  view.tick(699);
  view.outside();
  assert.equal(view.dismiss.mock.callCount(), 0);
  view.tick(1);
  assert.deepEqual(view.ready.mock.calls.at(-1)?.arguments, [true, 'row']);
  assert.equal(view.getAllByRole('button', { name: 'Revealed card' })[0], card);
  view.outside();
  assert.equal(view.dismiss.mock.callCount(), 1);
});

test('resetting during a cycle cancels the pending restack and restores the sealed pack', t => {
  const view = openPack(t, 3);
  fireEvent.click(view.card());
  view.tick(120);
  view.reset();
  view.tick(2_000);
  assert.deepEqual(view.sounds, ['swipe']);
  assert.equal(view.container.querySelector('.wip-reveal__stack-layer'), null);
  assert.equal(view.container.querySelector('.wip-reveal__card-item--cycling'), null);
  assert.equal(view.getByRole('button', { name: 'Reveal Pack' }).getAttribute('aria-disabled'), 'false');
  assert.deepEqual(view.ready.mock.calls.at(-1)?.arguments, [false, undefined]);
});

test('a preview reset that reuses the first card keeps its pending image available', async t => {
  t.mock.method(dom.window.HTMLCanvasElement.prototype, 'getContext', () => null);
  const images = mockCardAssetImages(t);
  const imageCache = createPonchoDrifellaImageCache();
  const cards = getInteractiveCardPackCardsByFigureIds('card_nft_2', [1, 2, 3, 4]);
  const previous = cards.slice(0, 3);
  const next = [cards[0], cards[3], cards[1]];
  const props = {
    active: true, closing: false, phase: 'ready' as const, boxLabel: 'pack', boxName: 'Pack',
    imageCache, cardReady: false,
  };
  const view = render(createElement(PonchoRevealOverlay, { ...props, cards: previous, resetKey: 1 }));
  try {
    const src = cards[0].imageSrc;
    const image = images.find(image => image.src === src)!;
    const pending = imageCache.pending.get(src);
    assert.ok(image && pending);
    imageCache.resident.set(cards[2].imageSrc, new Image());
    view.rerender(createElement(PonchoRevealOverlay, { ...props, cards: next, resetKey: 2 }));
    assert.equal(imageCache.resident.has(cards[2].imageSrc), false);
    await act(async () => {
      image.load();
      image.resolveDecode();
      await pending;
    });
    assert.equal(imageCache.resident.get(src), image);
    assert.equal(image.decodeCalls, 1);
  } finally {
    view.unmount();
    const released = !imageCache.resident.has(cards[0].imageSrc);
    clearPonchoDrifellaImageCache(imageCache);
    assert.ok(released);
  }
});

function mobileStack(t: TestContext) {
  t.mock.getter(dom.window.Navigator.prototype, 'userAgent', () => 'Android Mobile');
  const view = openPack(t, 3);
  const card = view.card();
  function touch(type: string, x = 100) {
    const point = { identifier: 4, clientX: x, clientY: 100 };
    const list = { length: 1, item: () => point };
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    fireEvent(card, Object.assign(event, { changedTouches: list, touches: list }));
    if (type === 'touchstart') assert.equal(event.defaultPrevented, true);
  }
  return { view, card, touch };
}

test('a touch on the previous card cannot advance the next one after a keyboard activation', t => {
  const { view, card, touch } = mobileStack(t);
  touch('touchstart');
  fireEvent.click(card, { detail: 0 });
  view.tick(640);
  assert.notEqual(view.card(), card);
  touch('touchend');
  assert.deepEqual(view.sounds, ['swipe']);
});

test('mobile stack input ignores drags and canceled touches, then accepts a tap only once', t => {
  const { view, card, touch } = mobileStack(t);
  touch('touchstart');
  touch('touchmove', 113);
  touch('touchend');
  touch('touchstart');
  touch('touchcancel');
  touch('touchend');
  assert.deepEqual(view.sounds, []);
  touch('touchstart');
  touch('touchmove', 112);
  touch('touchend');
  fireEvent.click(card);
  assert.deepEqual(view.sounds, ['swipe']);
});

for (const count of [2, 3]) {
  test(`a ${count}-card pack cycles in order and dismisses only after the row spreads`, t => {
    const view = openPack(t, count);
    for (const [index, card] of view.cards.entries()) {
      view.outside();
      assert.equal(view.dismiss.mock.callCount(), 0);
      const active = view.card();
      assert.equal(active.querySelector('img')?.src, card.imageSrc);
      fireEvent.click(active);
      if (index === count - 1) break;
      fireEvent.click(active);
      if (count === 2) {
        view.tick(700);
      } else {
        endAnimation(active, 'wip-card-stack-cycle-out');
        endAnimation(active, 'wip-card-stack-cycle-in');
      }
    }
    assert.deepEqual(view.sounds, [...Array(count - 1).fill('swipe'), 'spread']);
    const row = view.getAllByRole('button', { name: 'Revealed card' });
    assert.deepEqual(row.map(card => card.querySelector('img')?.src), view.cards.map(card => card.imageSrc));
    endAnimation(row[0], 'wip-card-row-spread');
    view.outside();
    assert.equal(view.dismiss.mock.callCount(), 0);
    if (count === 2) view.tick(750);
    else endAnimation(row.at(-1)!, 'wip-card-row-spread');
    assert.deepEqual(view.ready.mock.calls.at(-1)?.arguments, [true, 'row']);
    fireEvent.click(row[0]);
    assert.equal(view.dismiss.mock.callCount(), 0);
    view.outside();
    assert.equal(view.dismiss.mock.callCount(), 1);
  });
}
