import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { getInteractiveCardPackRevealSequenceForDropId } from '../../../src/lib/interactiveCardPackReveal.ts';
import {
  createPonchoDrifellaImageCache,
  createPonchoDrifellaRevealPlayer,
  type PonchoDrifellaRevealPlayerViewState,
} from '../../../src/lib/ponchoDrifellaReveal.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
after(() => dom.window.close());

function playerFixture(t: TestContext, dropId: string, ready = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pack = getInteractiveCardPackRevealSequenceForDropId(dropId, 4);
  const cache = createPonchoDrifellaImageCache();
  for (const src of pack.allPackFrameUrls) {
    cache.fetched.add(src);
    cache.resident.set(src, Object.assign(new Image(), { src }));
  }
  const states: PonchoDrifellaRevealPlayerViewState[] = [];
  const frames: [string, string | undefined][] = [];
  const unavailable = new Set<string>();
  const sounds: string[] = [];
  const request = t.mock.fn(() => Promise.resolve('retry' as const));
  const player = createPonchoDrifellaRevealPlayer({
    active: true, phase: 'ready', boxLabel: 'pack', packSequence: pack, imageCache: cache,
    cardReady: ready, cardAssetsReady: ready, onRequestReveal: request,
    onPlayClick: () => sounds.push('click'), onPlayReveal: () => sounds.push('reveal'),
    host: {
      clearVisuals: () => {},
      onStateChange: state => states.push(state),
      commitVisual({ boxImage, foregroundImage }) {
        if (unavailable.has(boxImage.src)) return false;
        frames.push([boxImage.src, foregroundImage?.src]);
        return true;
      },
    },
  });
  return {
    pack, cache, player, sounds, request, frames, states, unavailable,
    tick: (ms: number) => t.mock.timers.tick(ms),
    playManualSegments() {
      for (const segment of [pack.segment11FrameUrls, pack.segment12FrameUrls]) {
        player.handleAdvance();
        for (const _ of segment) t.mock.timers.tick(100);
      }
    },
    get state() { return states.at(-1)!; },
    get frame() { return frames.at(-1)!; },
  };
}

for (const drop of ['poncho_drifella', 'card_nft_2']) {
  test(`${drop} preserves every manual frame, foreground handoff and autoplay deadline`, t => {
    const view = playerFixture(t, drop);
    const { pack, player, tick } = view;
    player.setCardImageReady(true);
    assert.deepEqual(view.frame, [pack.initialFrameUrl, undefined]);
    for (const segment of [pack.segment11FrameUrls, pack.segment12FrameUrls]) {
      player.handleAdvance();
      for (const url of segment) {
        const expected = [url, url === pack.initialOvertopFrameUrl ? url : undefined];
        assert.deepEqual(view.frame, expected);
        tick(99);
        assert.deepEqual(view.frame, expected);
        tick(1);
      }
      const count = view.frames.length;
      tick(1_000);
      assert.equal(view.frames.length, count);
      assert.equal(view.state.cardVisible, false);
    }
    assert.equal(view.state.stageVisible, true);
    player.handleAdvance();
    for (const [index, url] of pack.segmentAutoplayFrameUrls.entries()) {
      const expected = [url, pack.segmentAutoplayOvertopFrameUrls[index]];
      assert.deepEqual(view.frame, expected);
      assert.equal(view.state.advanceLocked, true);
      assert.equal(view.state.cardVisible, true);
      player.handleAdvance();
      tick(49);
      assert.deepEqual(view.frame, expected);
      assert.equal(view.state.revealComplete, false);
      tick(1);
    }
    assert.equal(view.state.revealComplete, true);
    assert.equal(view.state.packDiscarded, true);
    tick(799);
    assert.equal(view.state.cardInteractive, false);
    tick(1);
    assert.equal(view.state.cardInteractive, true);
    assert.deepEqual(view.sounds, ['click', 'click', 'click', 'reveal']);
    assert.equal(view.request.mock.callCount(), 0);
    player.dispose();
    assert.equal(view.cache.resident.size, 0);
  });
}

test('punches retry a failed request without interrupting the current frames', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  const view = playerFixture(t, 'card_nft_2', false);
  const { player, tick, request, pack } = view;
  player.handleAdvance();
  player.handleAdvance();
  assert.equal(request.mock.callCount(), 1);
  await Promise.resolve();
  tick(99);
  player.handleAdvance();
  assert.equal(request.mock.callCount(), 2);
  assert.equal(view.frame[0], pack.punchFrameUrlsByVariant[1][0]);
  tick(1);
  assert.equal(view.frame[0], pack.punchFrameUrlsByVariant[1][1]);
  tick(100);
  assert.equal(view.frame[0], pack.punchFrameUrlsByVariant[1][2]);
  tick(100);
  assert.equal(view.frame[0], pack.initialFrameUrl);
  player.dispose();
});

test('a synchronous reveal failure allows a retry while the punch keeps playing', async t => {
  const view = playerFixture(t, 'card_nft_2', false);
  const { player, tick } = view;
  let attempts = 0;
  player.update({
    onRequestReveal() {
      if (++attempts === 1) throw new Error('Request interrupted');
      return 'resolved';
    },
  });
  player.handleAdvance();
  assert.equal(view.state.stage, 'punch');
  player.handleAdvance();
  await Promise.resolve();
  player.handleAdvance();
  assert.equal(attempts, 2);
  for (const _ of view.pack.punchFrameUrlsByVariant[0]) tick(100);
  assert.equal(view.state.stage, 'idle');
  player.dispose();
});

test('incomplete punches use the longest contiguous prefix and fall back to the sealed image', t => {
  const view = playerFixture(t, 'card_nft_2', false);
  const { pack, player, cache, tick } = view;
  const [first, second, third] = pack.punchFrameUrlsByVariant;
  cache.resident.delete(first[1]);
  cache.resident.delete(second[0]);
  cache.resident.delete(third[2]);
  player.handleAdvance();
  assert.equal(view.frame[0], third[0]);
  tick(100);
  assert.equal(view.frame[0], third[1]);
  tick(100);
  assert.equal(view.frame[0], pack.initialFrameUrl);
  cache.resident.delete(first[0]);
  cache.resident.delete(third[0]);
  player.handleAdvance();
  assert.equal(view.frame[0], pack.initialFrameUrl);
  tick(100);
  assert.equal(view.state.stage, 'idle');
  player.dispose();
});

test('a rejected first autoplay draw holds the pack and plays no reveal sound until the next successful tap', t => {
  const view = playerFixture(t, 'poncho_drifella');
  const { pack, player, tick } = view;
  player.setCardImageReady(true);
  view.playManualSegments();
  view.unavailable.add(pack.segmentAutoplayFrameUrls[0]);
  player.handleAdvance();
  tick(1_000);
  assert.deepEqual(view.frame, [pack.initialOvertopFrameUrl, pack.initialOvertopFrameUrl]);
  assert.equal(view.state.advanceLocked, false);
  assert.equal(view.state.cardVisible, false);
  assert.deepEqual(view.sounds, ['click', 'click', 'click']);
  view.unavailable.clear();
  player.handleAdvance();
  assert.equal(view.state.cardVisible, true);
  assert.deepEqual(view.sounds, ['click', 'click', 'click', 'click', 'reveal']);
  player.dispose();
});

for (const active of [true, false]) {
  test(`a queued final tap locks the ${active ? 'active' : 'inactive'} player until the card is ready`, t => {
    const view = playerFixture(t, 'poncho_drifella');
    const { player, tick } = view;
    tick(96);
    view.playManualSegments();
    player.update({ active, cardAssetsReady: false });
    player.handleAdvance();
    assert.equal(view.state.advanceLocked, true);
    tick(1_000);
    assert.equal(view.state.cardVisible, false);
    player.update({ active: true, cardAssetsReady: true });
    tick(95);
    assert.equal(view.state.cardVisible, false);
    tick(1);
    assert.equal(view.state.cardVisible, true);
    player.dispose();
    const counts = [view.frames.length, view.states.length];
    tick(3_000);
    assert.deepEqual([view.frames.length, view.states.length], counts);
    assert.deepEqual(view.sounds, ['click', 'click', 'click', 'reveal']);
  });
}
