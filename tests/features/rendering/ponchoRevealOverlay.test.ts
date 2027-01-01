import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { createElement } from 'react';
import { getDrifCardAssetSources, getDrifCardByFigureId } from '../../../src/drifCards.ts';
import { PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE as pack } from '../../../src/lib/interactiveCardPackReveal.ts';
import { createPonchoDrifellaImageCache } from '../../../src/lib/ponchoDrifellaReveal.ts';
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

function openPack(t: TestContext, count: number) {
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
  endAnimation(box, 'wip-pack-discard');
  tick(800);
  const card = () => view.getByRole('button', { name: 'Revealed card' });
  const outside = () => fireEvent.click(view.getByRole('dialog'));
  return { ...view, cards, card, outside, tick, sounds, dismiss, ready };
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
