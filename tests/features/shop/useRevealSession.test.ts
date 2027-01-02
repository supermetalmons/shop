import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { createElement } from 'react';
import { resolveDropContent } from '../../../src/lib/dropContent.ts';
import type { DropRevealFrameSourceSequence } from '../../../src/config/dropsExtraContent.ts';
import type { InventoryItem, PendingOpenBox } from '../../../src/types.ts';
import type { RevealOverlayState, ViewerOverlayInput } from '../../../src/shop/reveal/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();

const { act, cleanup, render, renderHook } = await import('@testing-library/react');
const { RevealFrame } = await import('../../../src/shop/reveal/DefaultRevealOverlay.tsx');
const { useRevealSession } = await import('../../../src/shop/reveal/useRevealSession.ts');

type Options = Parameters<typeof useRevealSession>[0];

afterEach(() => {
  cleanup();
  mock.restoreAll();
});

function options(overrides: Partial<Options> = {}): Options {
  return {
    connectedWallet: 'wallet-a',
    owner: 'wallet-a',
    localAccountWallet: 'wallet-a',
    suspended: false,
    walletModalVisible: false,
    receiptTransferOpen: false,
    inventory: [],
    pendingOpenBoxes: [],
    getDropContent: resolveDropContent,
    resetRevealAssets: () => undefined,
    releasePresentation: () => undefined,
    ...overrides,
  };
}

function overlay(overrides: Partial<RevealOverlayState> = {}): RevealOverlayState {
  return {
    id: 'box-a',
    dropId: 'drop-a',
    name: 'Box A',
    originRect: { left: 10, top: 20, width: 30, height: 40 },
    targetRect: { left: 100, top: 100, width: 200, height: 200 },
    phase: 'ready',
    frame: 1,
    ...overrides,
  };
}

function viewerInput(overrides: Partial<ViewerOverlayInput> = {}): ViewerOverlayInput {
  return {
    id: 'receipt-a',
    dropId: 'drop-a',
    name: 'Receipt A',
    originRect: { left: 10, top: 20, width: 30, height: 40 },
    targetRect: { left: 100, top: 100, width: 200, height: 200 },
    viewerMode: 'receipt-image',
    ...overrides,
  };
}

function item(id: string): InventoryItem {
  return { id, dropId: 'drop-a', name: id, kind: 'box' };
}

function pending(id: string): PendingOpenBox {
  return { dropId: 'drop-a', pendingPda: `pending-${id}`, boxAssetId: id, dudeAssetIds: [] };
}

function scheduler() {
  let nextId = 0;
  let frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const requestFrame = (callback: FrameRequestCallback) => {
    const id = ++nextId;
    frames.set(id, callback);
    return id;
  };
  const cancelFrame = (id: number) => { frames.delete(id); };
  const setTimer = (callback: TimerHandler, delay = 0) => {
    assert.equal(typeof callback, 'function');
    const id = ++nextId;
    timers.set(id, { callback: callback as () => void, delay });
    return id;
  };
  const clearTimer = (id: number | undefined) => { if (id !== undefined) timers.delete(id); };
  mock.method(globalThis, 'requestAnimationFrame', requestFrame);
  mock.method(globalThis, 'cancelAnimationFrame', cancelFrame);
  mock.method(window, 'requestAnimationFrame', requestFrame);
  mock.method(window, 'cancelAnimationFrame', cancelFrame);
  mock.method(window, 'setTimeout', setTimer);
  mock.method(window, 'clearTimeout', clearTimer);
  mock.method(globalThis, 'clearTimeout', clearTimer);
  return {
    frames: () => frames,
    timers,
    flushFrame() {
      const pending = frames;
      frames = new Map();
      pending.forEach((callback) => callback(0));
    },
    fireTimer(delay: number) {
      const entry = [...timers].find(([, value]) => value.delay === delay);
      assert.ok(entry, `Missing timer with delay ${delay}`);
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}

test('a reveal holds both inventory snapshots until dismissal and flushes queued work once', () => {
  scheduler();
  const initialInventory = [item('old')];
  const initialPending = [pending('old')];
  const initial = options({ inventory: initialInventory, pendingOpenBoxes: initialPending });
  const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
  act(() => {
    result.current.presentRevealOverlay(overlay());
  });
  const nextInventory = [item('new')];
  const nextPending = [pending('new')];
  rerender({ ...initial, inventory: nextInventory, pendingOpenBoxes: nextPending });
  const calls: string[] = [];
  act(() => {
    result.current.queueOverlayAction(() => calls.push('reconcile'));
    result.current.queueOverlayAction(() => calls.push('presentation'), 'presentation');
  });
  assert.equal(result.current.inventoryView, initialInventory);
  assert.equal(result.current.pendingOpenBoxesView, initialPending);
  assert.deepEqual(calls, []);
  act(() => result.current.closeRevealOverlay());
  assert.equal(result.current.revealOverlay, null);
  assert.equal(result.current.inventoryView, nextInventory);
  assert.equal(result.current.pendingOpenBoxesView, nextPending);
  assert.deepEqual(calls, ['reconcile', 'presentation']);
  act(() => result.current.closeRevealOverlay());
  assert.deepEqual(calls, ['reconcile', 'presentation']);
});

for (const override of [undefined, [item('claimed')], []]) {
  test(`a viewer preserves ${override === undefined ? 'current' : override.length ? 'overridden' : 'empty'} inventory until animated dismissal`, () => {
    const clock = scheduler();
    const releasePresentation = mock.fn<Options['releasePresentation']>();
    const initial = options({ inventory: [item('old')], pendingOpenBoxes: [pending('old')], releasePresentation });
    const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
    act(() => {
      result.current.updateRevealComplete(true);
      result.current.updateDismissReady(true);
      assert.equal(result.current.presentViewerOverlay(viewerInput(), { inventorySnapshot: override }), true);
    });
    assert.equal(result.current.plan?.renderer.view, 'image');
    act(() => clock.flushFrame());
    assert.equal(result.current.revealOverlayActive, false);
    act(() => clock.flushFrame());
    assert.equal(result.current.revealOverlayActive, true);
    const next = { ...initial, inventory: [item('new')], pendingOpenBoxes: [pending('new')] };
    rerender(next);
    assert.equal(result.current.inventoryView, override ?? initial.inventory);
    assert.equal(result.current.pendingOpenBoxesView, initial.pendingOpenBoxes);
    let reconciled = 0;
    act(() => {
      result.current.queueOverlayAction(() => { reconciled += 1; });
      result.current.closeRevealOverlay();
    });
    assert.equal(result.current.inventoryView, override ?? initial.inventory);
    assert.equal(reconciled, 0);
    assert.equal(releasePresentation.mock.callCount(), 1);
    assert.equal(releasePresentation.mock.calls[0].arguments[0], result.current.plan);
    act(() => clock.fireTimer(380));
    assert.equal(releasePresentation.mock.callCount(), 1);
    assert.equal(result.current.revealOverlay, null);
    assert.equal(result.current.inventoryView, next.inventory);
    assert.equal(result.current.pendingOpenBoxesView, next.pendingOpenBoxes);
    assert.equal(reconciled, 1);
    act(() => result.current.closeRevealOverlay());
    assert.equal(reconciled, 1);
  });
}

test('a suspended viewer attempt returns false without creating a renderer or scheduling presentation', () => {
  const clock = scheduler();
  const sourceElement = document.createElement('button');
  sourceElement.style.setProperty('visibility', 'visible', 'important');
  const initial = options({ suspended: true, inventory: [item('old')], pendingOpenBoxes: [pending('old')] });
  const { result } = renderHook(useRevealSession, { initialProps: initial });
  act(() => {
    result.current.updateRevealComplete(true);
    result.current.updateDismissReady(true);
    assert.equal(result.current.presentViewerOverlay(viewerInput({ sourceElement }), { inventorySnapshot: [] }), false);
  });
  assert.equal(sourceElement.style.visibility, 'visible');
  assert.equal(sourceElement.style.getPropertyPriority('visibility'), 'important');
  assert.equal(result.current.revealOverlay, null);
  assert.equal(result.current.plan, undefined);
  assert.equal(result.current.inventoryView, initial.inventory);
  assert.equal(result.current.pendingOpenBoxesView, initial.pendingOpenBoxes);
  assert.equal(clock.frames().size, 0);
  assert.equal(clock.timers.size, 0);
});

for (const completion of ['transition', 'fallback'] as const) {
  test(`a viewer hides its source until closing finishes by ${completion}`, (t) => {
    const clock = scheduler();
    const sourceElement = document.createElement('button');
    document.body.append(sourceElement);
    t.after(() => sourceElement.remove());
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    act(() => {
      assert.equal(result.current.presentViewerOverlay(viewerInput({ sourceElement })), true);
    });
    assert.equal(result.current.revealOverlayActive, false);
    assert.equal(sourceElement.style.visibility, 'hidden');
    act(() => clock.flushFrame());
    assert.equal(sourceElement.style.visibility, 'hidden');
    act(() => clock.flushFrame());
    assert.equal(result.current.revealOverlayActive, true);
    assert.equal(sourceElement.style.visibility, 'hidden');
    act(() => result.current.closeRevealOverlay());
    assert.equal(result.current.revealOverlayClosing, true);
    assert.equal(result.current.revealOverlayCloseMode, 'return');
    assert.equal(sourceElement.style.visibility, 'hidden');
    act(() => {
      if (completion === 'transition') result.current.finalizeRevealOverlayDismissal();
      else clock.fireTimer(380);
    });
    assert.equal(result.current.revealOverlay, null);
    assert.equal(sourceElement.style.getPropertyValue('visibility'), '');
    assert.equal(sourceElement.style.getPropertyPriority('visibility'), '');
    assert.equal(clock.timers.size, 0);
  });
}

for (const reason of ['missing-source', 'identical-geometry'] as const) {
  test(`a viewer fades with ${reason} and leaves its source visible during closing`, (t) => {
    const clock = scheduler();
    const sourceElement = document.createElement('button');
    sourceElement.style.setProperty('visibility', 'visible', 'important');
    document.body.append(sourceElement);
    t.after(() => sourceElement.remove());
    const input = viewerInput({ sourceElement: reason === 'missing-source' ? undefined : sourceElement });
    if (reason === 'identical-geometry') input.originRect = { ...input.targetRect };
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    act(() => result.current.presentViewerOverlay(input));
    assert.equal(sourceElement.style.visibility, reason === 'missing-source' ? 'visible' : 'hidden');
    act(() => clock.flushFrame());
    act(() => clock.flushFrame());
    act(() => result.current.closeRevealOverlay());
    assert.equal(result.current.revealOverlayClosing, true);
    assert.equal(result.current.revealOverlayCloseMode, 'fade');
    assert.notEqual(result.current.revealOverlay, null);
    assert.equal(sourceElement.style.visibility, 'visible');
    assert.equal(sourceElement.style.getPropertyPriority('visibility'), 'important');
    act(() => clock.fireTimer(380));
    assert.equal(result.current.revealOverlay, null);
    assert.equal(sourceElement.style.visibility, 'visible');
    assert.equal(clock.timers.size, 0);
    act(() => result.current.presentViewerOverlay(viewerInput({ sourceElement })));
    assert.equal(result.current.revealOverlayCloseMode, 'return');
    assert.equal(sourceElement.style.visibility, 'hidden');
  });
}

for (const dimension of ['left', 'top', 'width', 'height'] as const) {
  test(`a viewer fades when its connected source ${dimension} changes`, (t) => {
    const clock = scheduler();
    const sourceElement = document.createElement('button');
    let sourceRect = { left: 10, top: 20, width: 30, height: 40 };
    sourceElement.getBoundingClientRect = () => new window.DOMRect(sourceRect.left, sourceRect.top, sourceRect.width, sourceRect.height);
    document.body.append(sourceElement);
    t.after(() => sourceElement.remove());
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    act(() => result.current.presentViewerOverlay(viewerInput({ sourceElement })));
    assert.deepEqual(result.current.revealOverlay?.originSourceRect, sourceRect);
    act(() => clock.flushFrame());
    act(() => clock.flushFrame());
    sourceRect = { ...sourceRect, [dimension]: sourceRect[dimension] + 2 };
    act(() => result.current.closeRevealOverlay());
    assert.equal(sourceElement.isConnected, true);
    assert.equal(result.current.revealOverlayClosing, true);
    assert.equal(result.current.revealOverlayCloseMode, 'fade');
    assert.equal(sourceElement.style.visibility, '');
  });
}

test('a viewer tolerates source bounds rounding within one CSS pixel', (t) => {
  const clock = scheduler();
  const sourceElement = document.createElement('button');
  let sourceRect = new window.DOMRect(10, 20, 30, 40);
  sourceElement.getBoundingClientRect = () => sourceRect;
  document.body.append(sourceElement);
  t.after(() => sourceElement.remove());
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  act(() => result.current.presentViewerOverlay(viewerInput({ sourceElement })));
  act(() => clock.flushFrame());
  act(() => clock.flushFrame());
  sourceRect = new window.DOMRect(10.5, 19.5, 31, 39);
  act(() => result.current.closeRevealOverlay());
  assert.equal(result.current.revealOverlayCloseMode, 'return');
  assert.equal(sourceElement.style.visibility, 'hidden');
});

for (const interruption of ['early-close', 'discard', 'suspension', 'unmount'] as const) {
  test(`${interruption} restores the source visibility without waiting for an animation`, (t) => {
    const clock = scheduler();
    const sourceElement = document.createElement('button');
    sourceElement.style.setProperty('visibility', 'visible', 'important');
    document.body.append(sourceElement);
    t.after(() => sourceElement.remove());
    const initial = options();
    const { result, rerender, unmount } = renderHook(useRevealSession, { initialProps: initial });
    act(() => result.current.presentViewerOverlay(viewerInput({ sourceElement })));
    assert.equal(sourceElement.style.visibility, 'hidden');
    if (interruption !== 'early-close') {
      act(() => clock.flushFrame());
      act(() => clock.flushFrame());
      act(() => result.current.closeRevealOverlay());
      assert.equal(result.current.revealOverlayClosing, true);
      assert.equal(sourceElement.style.visibility, 'hidden');
    }
    if (interruption === 'suspension') rerender({ ...initial, suspended: true });
    else if (interruption === 'unmount') unmount();
    else act(() => {
      if (interruption === 'discard') result.current.discardRevealOverlay();
      else result.current.closeRevealOverlay();
    });
    assert.equal(sourceElement.style.visibility, 'visible');
    assert.equal(sourceElement.style.getPropertyPriority('visibility'), 'important');
    assert.equal(clock.frames().size, 0);
    assert.equal(clock.timers.size, 0);
  });
}

test('replacing a viewer restores its old source and preserves the new source inline visibility', () => {
  scheduler();
  const firstSource = document.createElement('button');
  const secondSource = document.createElement('button');
  secondSource.style.setProperty('visibility', 'collapse');
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  act(() => result.current.presentViewerOverlay(viewerInput({ sourceElement: firstSource })));
  assert.equal(firstSource.style.visibility, 'hidden');
  act(() => result.current.presentViewerOverlay(viewerInput({ id: 'receipt-b', sourceElement: secondSource })));
  assert.equal(firstSource.style.getPropertyValue('visibility'), '');
  assert.equal(secondSource.style.visibility, 'hidden');
  act(() => result.current.dismissRevealOverlay());
  assert.equal(secondSource.style.visibility, 'collapse');
  assert.equal(secondSource.style.getPropertyPriority('visibility'), '');
});

test('transactional presentation preserves its preparing state during the opening request', () => {
  scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  const preparing = overlay({ phase: 'preparing', hasRevealAttempted: false });
  act(() => {
    result.current.beginBoxOpening(preparing.id);
    result.current.presentRevealOverlay(preparing);
  });
  assert.equal(result.current.startOpenLoading, preparing.id);
  assert.equal(result.current.revealOverlay, preparing);
});

test('suspension reconciles data immediately and defers presentation until the feature resumes', () => {
  scheduler();
  const initial = options();
  const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
  const calls: string[] = [];
  act(() => {
    result.current.presentRevealOverlay(overlay());
    result.current.queueOverlayAction(() => calls.push('presentation'), 'presentation');
    result.current.queueOverlayAction(() => calls.push('reconcile'));
  });
  rerender({ ...initial, suspended: true });
  assert.equal(result.current.revealOverlay, null);
  assert.deepEqual(calls, ['reconcile']);
  rerender(initial);
  assert.deepEqual(calls, ['reconcile', 'presentation']);
});

test('a wallet change aborts the previous reveal session and discards its deferred actions', () => {
  scheduler();
  const initial = options();
  const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
  let request!: NonNullable<ReturnType<typeof result.current.beginRevealRequest>>;
  const requestSession = result.current.getSessionGeneration();
  const calls: string[] = [];
  act(() => {
    result.current.presentRevealOverlay(overlay());
    request = result.current.beginRevealRequest('box-a', 'wallet-a')!;
    result.current.queueOverlayAction(() => calls.push('reconcile'));
    result.current.queueOverlayAction(() => calls.push('presentation'), 'presentation');
  });
  rerender({ ...initial, connectedWallet: 'wallet-b', owner: 'wallet-b', localAccountWallet: 'wallet-b' });
  assert.equal(request.signal.aborted, true);
  assert.ok(result.current.getSessionGeneration() > requestSession);
  assert.equal(request.isCurrent(), false);
  assert.equal(result.current.isRevealRequestPending(), false);
  assert.equal(result.current.revealLoading, null);
  assert.equal(result.current.revealOverlay, null);
  assert.deepEqual(calls, []);
});

for (const kind of ['opening', 'reveal']) {
  test(`starting the ${kind} request immediately defers presentation until it finishes`, () => {
    scheduler();
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    const calls: string[] = [];
    let request!: { finish: () => void };
    act(() => {
      request = kind === 'opening'
        ? result.current.beginBoxOpening('box-a')
        : result.current.beginRevealRequest('box-a', 'wallet-a')!;
      assert.equal(result.current.isPresentationLoading(), true);
      result.current.queueOverlayAction(() => calls.push('presentation'), 'presentation');
      result.current.queueOverlayAction(() => calls.push('reconcile'));
    });
    assert.deepEqual(calls, ['reconcile']);
    act(() => {
      request.finish();
      assert.equal(result.current.isPresentationLoading(), false);
    });
    assert.deepEqual(calls, ['reconcile', 'presentation']);
  });
}

test('finishing a discarded request cannot release a newer request for the same box', () => {
  scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  let first!: NonNullable<ReturnType<typeof result.current.beginRevealRequest>>;
  let second!: typeof first;
  act(() => {
    result.current.presentRevealOverlay(overlay());
    first = result.current.beginRevealRequest('box-a', 'wallet-a')!;
    assert.equal(result.current.beginRevealRequest('box-b', 'wallet-a'), null);
  });
  assert.equal(result.current.revealLoading, 'box-a');
  act(() => result.current.discardRevealOverlay());
  assert.equal(first.signal.aborted, true);
  assert.equal(first.isCurrent(), false);
  act(() => {
    result.current.presentRevealOverlay(overlay());
    second = result.current.beginRevealRequest('box-a', 'wallet-a')!;
    first.finish();
  });
  assert.equal(second.isCurrent(), true);
  assert.equal(second.signal.aborted, false);
  assert.equal(result.current.revealLoading, 'box-a');
  assert.equal(result.current.isRevealRequestPending(), true);
  act(() => second.finish());
  assert.equal(result.current.revealLoading, null);
  assert.equal(result.current.isRevealRequestPending(), false);
});

for (const action of ['discard', 'close']) {
  test(`a late retry after ${action} cannot reset a new attempt for the same box`, () => {
    scheduler();
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    let attempt!: ReturnType<typeof result.current.beginRevealAttempt>;
    act(() => result.current.presentRevealOverlay(overlay()));
    act(() => { attempt = result.current.beginRevealAttempt('box-a', 'drop-a'); });
    assert.equal(result.current.revealOverlay?.hasRevealAttempted, true);
    act(action === 'discard' ? result.current.discardRevealOverlay : result.current.closeRevealOverlay);
    act(() => result.current.presentRevealOverlay(overlay()));
    act(() => result.current.beginRevealAttempt('box-a', 'drop-a'));
    act(() => attempt.finish('retry'));
    assert.equal(result.current.revealOverlay?.hasRevealAttempted, true);
  });
}

test('a discarded opening cannot unlock, reveal or reconcile a new opening of the same box', async () => {
  scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options(), reactStrictMode: true });
  const show = () => {
    act(() => { result.current.presentRevealOverlay(overlay({ phase: 'preparing' })); });
    let opening!: ReturnType<typeof result.current.beginBoxOpening>;
    act(() => { opening = result.current.beginBoxOpening('box-a'); });
    return opening;
  };
  const first = show();
  const old = result.current;
  const stale = () => assert.fail('discarded opening ran');
  const tap = old.revealAfterOpeningConfirmation(stale);
  act(() => old.discardRevealOverlay());
  const second = show();
  act(() => {
    assert.throws(() => first.beforeWalletRequest(), /cancelled/);
    first.confirm(stale);
    first.finish();
    old.resolveReveal('box-a', {
      revealedIds: [1],
    });
  });
  assert.equal(await tap, 'resolved');
  assert.equal(old.isCurrentPresentation(), false);
  assert.equal(second.isCurrent(), true);
  assert.equal(result.current.startOpenLoading, 'box-a');
  assert.equal(result.current.revealOverlay?.phase, 'preparing');
  assert.equal(result.current.revealOverlay?.revealedIds, undefined);
  act(() => second.finish());
});

test('animated closing keeps snapshots until its fallback completes and releases them once', () => {
  const clock = scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  const calls: string[] = [];
  act(() => result.current.presentRevealOverlay(overlay()));
  act(() => clock.flushFrame());
  assert.equal(result.current.revealOverlayActive, false);
  act(() => clock.flushFrame());
  assert.equal(result.current.revealOverlayActive, true);
  act(() => {
    result.current.queueOverlayAction(() => calls.push('reconciled'));
    result.current.closeRevealOverlay();
    assert.equal(result.current.isClosing(), true);
  });
  assert.equal(result.current.revealOverlayActive, true);
  assert.equal(result.current.revealOverlayClosing, true);
  assert.notEqual(result.current.revealOverlay, null);
  assert.deepEqual(calls, []);
  act(() => {
    clock.fireTimer(380);
    assert.equal(result.current.isClosing(), false);
    assert.equal(result.current.getCurrentOverlay(), null);
  });
  assert.equal(result.current.revealOverlay, null);
  assert.deepEqual(calls, ['reconciled']);
});

for (const late of ['fallback', 'transition']) {
  test(`a late close ${late} cannot finalize a queued replacement even while it is closing`, () => {
    const clock = scheduler();
    const { result } = renderHook(useRevealSession, { initialProps: options() });
    act(() => { result.current.presentViewerOverlay(viewerInput()); });
    act(clock.flushFrame);
    act(clock.flushFrame);
    act(() => {
      result.current.queueOverlayAction(() => result.current.presentViewerOverlay(viewerInput({ name: 'Next' })), 'presentation');
      result.current.closeRevealOverlay();
    });
    const transition = result.current.finalizeRevealOverlayDismissal;
    const fallback = [...clock.timers.values()].find(timer => timer.delay === 380);
    assert.ok(fallback);
    act(() => late === 'fallback' ? transition() : clock.fireTimer(380));
    assert.equal(result.current.revealOverlay?.name, 'Next');
    act(clock.flushFrame);
    act(clock.flushFrame);
    act(() => result.current.closeRevealOverlay());
    act(() => late === 'fallback' ? fallback.callback() : transition());
    assert.equal(result.current.revealOverlay?.name, 'Next');
    assert.equal(result.current.revealOverlayClosing, true);
    act(() => clock.fireTimer(380));
    assert.equal(result.current.revealOverlay, null);
  });
}

function pressEscape() {
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
}

function mountPlayback(sequence: DropRevealFrameSourceSequence) {
  const initial = options();
  const content = resolveDropContent('little_swag_boxes');
  initial.getDropContent = () => ({
    ...content, reveal: { ...content.reveal, frameTiming: sequence, frameSequence: sequence },
  });
  let current!: ReturnType<typeof useRevealSession>;
  let renders = 0;
  function Shop() {
    current = useRevealSession(initial);
    renders++;
    return current.revealOverlay && createElement(RevealFrame, { reveal: current, sequence });
  }
  const { container, unmount } = render(createElement(Shop));
  return {
    get current() { return current; },
    get renders() { return renders; },
    get image() { return container.querySelector('img')?.src; },
    unmount,
  };
}

for (const tap of ['box', 'outside']) {
  test(`${tap} taps start autoplay after results arrive and reveal media at frame seven`, () => {
    const clock = scheduler();
    const result = mountPlayback({
      baseUrl: 'https://example.test/frames/', ext: 'webp', frameCount: 10, clickMax: 5, autoplayStart: 6, mediaStart: 7,
    });
    const advance = () => { result.current.beginRevealAttempt('box-a', 'drop-a'); };
    act(() => result.current.presentRevealOverlay(overlay({ frame: 4 })));
    act(clock.flushFrame);
    act(clock.flushFrame);
    act(advance);
    act(advance);
    assert.equal(result.current.revealOverlay?.frame, 5);
    assert.equal(clock.timers.size, 0);
    act(() => result.current.resolveReveal('box-a', {
      revealedIds: [1],
    }));
    act(tap === 'box' ? advance : result.current.dismissRevealWhenReady);
    assert.equal(result.current.revealOverlay?.autoOpening, true);
    for (let frame = tap === 'box' ? 6 : 5; frame <= 10; frame++) {
      assert.equal(result.image, `https://example.test/frames/${frame}.webp`);
      assert.equal(result.current.getCurrentOverlay()?.frame, frame);
      assert.equal(result.current.revealOverlay?.phase, frame < 7 ? 'ready' : 'revealed');
      if (frame < 10) act(() => clock.fireTimer(30));
    }
    assert.equal(result.current.revealOverlay?.autoOpening, false);
    assert.equal(clock.timers.size, 0);
  });
}

test('Little Swag Boxes autoplay renders each image while the shop updates only at reveal and completion', () => {
  const clock = scheduler();
  const sequence = resolveDropContent('little_swag_boxes').reveal.frameSequence!;
  const result = mountPlayback(sequence);
  act(() => result.current.presentRevealOverlay(overlay({
    dropId: 'little_swag_boxes', frame: sequence.clickMax, revealedIds: [1],
  })));
  act(clock.flushFrame);
  act(clock.flushFrame);
  act(() => result.current.beginRevealAttempt('box-a', 'little_swag_boxes'));
  const start = result.renders;
  for (let frame = sequence.autoplayStart + 1; frame <= sequence.frameCount; frame++) {
    act(() => clock.fireTimer(30));
    assert.ok(result.image?.endsWith(`/${frame}.webp`));
    assert.equal(result.renders - start, Number(frame >= sequence.mediaStart) + Number(frame === sequence.frameCount));
  }
  assert.equal(clock.timers.size, 0);
});

test('resizing a playing reveal preserves the current image and its next tick', () => {
  const clock = scheduler();
  const result = mountPlayback(resolveDropContent('little_swag_boxes').reveal.frameSequence!);
  act(() => result.current.presentRevealOverlay(overlay({ autoOpening: true, revealedIds: [1] })));
  act(clock.flushFrame);
  act(clock.flushFrame);
  act(() => clock.fireTimer(30));
  const before = result.current.revealOverlay?.targetRect;
  const timers = [...clock.timers.keys()];
  act(() => window.dispatchEvent(new window.Event('resize')));
  act(clock.flushFrame);
  assert.notDeepEqual(result.current.revealOverlay?.targetRect, before);
  assert.ok(result.image?.endsWith('/2.webp'));
  assert.deepEqual([...clock.timers.keys()], timers);
  act(() => clock.fireTimer(30));
  assert.ok(result.image?.endsWith('/3.webp'));
});

test('closing cancels autoplay and a late timer cannot advance a replacement for the same box', () => {
  const clock = scheduler();
  const result = mountPlayback(resolveDropContent('little_swag_boxes').reveal.frameSequence!);
  const open = () => {
    act(() => result.current.presentRevealOverlay(overlay({ autoOpening: true, revealedIds: [1] })));
    act(clock.flushFrame);
    act(clock.flushFrame);
  };
  open();
  act(() => clock.fireTimer(30));
  const timer = [...clock.timers.values()].find(value => value.delay === 30)!;
  act(pressEscape);
  assert.equal(result.current.revealOverlayClosing, true);
  assert.ok(result.image?.endsWith('/2.webp'));
  assert.deepEqual([...clock.timers.values()].map(value => value.delay), [380]);
  act(() => clock.fireTimer(380));
  open();
  act(timer.callback);
  assert.ok(result.image?.endsWith('/1.webp'));
  act(() => clock.fireTimer(30));
  assert.ok(result.image?.endsWith('/2.webp'));
  result.unmount();
  assert.equal(clock.timers.size, 0);
});

test('Escape bypasses the outside tap lock unless the wallet or transfer dialog is open', () => {
  scheduler();
  mock.method(Date, 'now', () => 10_000);
  const initial = options();
  const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
  act(() => result.current.presentRevealOverlay(overlay({ phase: 'revealed', revealedIds: [1] })));
  act(() => {
    result.current.resolveReveal('box-a', { revealedIds: [1] });
    result.current.dismissRevealWhenReady();
  });
  assert.ok(result.current.revealOverlay);
  for (const modal of [{ walletModalVisible: true }, { receiptTransferOpen: true }]) {
    rerender({ ...initial, ...modal });
    act(pressEscape);
    assert.ok(result.current.revealOverlay);
  }
  rerender(initial);
  act(pressEscape);
  assert.equal(result.current.revealOverlay, null);
});

for (const source of ['card', 'row'] as const) {
  test(`Poncho ${source} readiness gates both outside taps and Escape`, () => {
    scheduler();
    let now = 10_000;
    mock.method(Date, 'now', () => now);
    const initial = options();
    initial.getDropContent = () => resolveDropContent('poncho_drifella');
    const { result } = renderHook(useRevealSession, { initialProps: initial });
    act(() => result.current.presentRevealOverlay(overlay({ revealedIds: [1] })));
    act(() => {
      result.current.updateRevealComplete(true);
      pressEscape();
      result.current.dismissRevealWhenReady();
    });
    assert.ok(result.current.revealOverlay);
    act(() => result.current.updateDismissReady(true, source === 'card' ? 1300 : 0));
    if (source === 'card') {
      now += 1_299;
      act(pressEscape);
      act(result.current.dismissRevealWhenReady);
      assert.ok(result.current.revealOverlay);
      now++;
      act(pressEscape);
    } else {
      act(result.current.dismissRevealWhenReady);
    }
    assert.equal(result.current.revealOverlay, null);
  });
}

test('a queued resize cannot move a closing overlay or the next opening of the same box', () => {
  const clock = scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  const first = overlay();
  act(() => result.current.presentRevealOverlay(first));
  act(clock.flushFrame);
  act(clock.flushFrame);
  act(() => window.dispatchEvent(new window.Event('resize')));
  const [resize] = clock.frames().values();
  assert.ok(resize);
  act(result.current.closeRevealOverlay);
  act(clock.flushFrame);
  assert.equal(result.current.revealOverlay, first);
  act(result.current.finalizeRevealOverlayDismissal);
  const replacement = overlay();
  act(() => result.current.presentRevealOverlay(replacement));
  act(() => resize(0));
  assert.equal(result.current.revealOverlay, replacement);
});

test('unmount cancels reveal frames, resize work, closing fallback, and request reconciliation', () => {
  const clock = scheduler();
  const { result, unmount } = renderHook(useRevealSession, { initialProps: options() });
  act(() => result.current.presentRevealOverlay(overlay()));
  act(() => clock.flushFrame());
  act(() => clock.flushFrame());
  let request!: NonNullable<ReturnType<typeof result.current.beginRevealRequest>>;
  act(() => {
    request = result.current.beginRevealRequest('box-a', 'wallet-a')!;
    window.dispatchEvent(new window.Event('resize'));
    result.current.closeRevealOverlay();
  });
  const revealFrames = [...clock.frames().keys()];
  const closeTimer = [...clock.timers.keys()];
  assert.ok(revealFrames.length > 0);
  assert.ok(closeTimer.length > 0);
  unmount();
  assert.equal(request.signal.aborted, true);
  assert.ok(revealFrames.every((id) => !clock.frames().has(id)));
  assert.ok(closeTimer.every((id) => !clock.timers.has(id)));
});

for (const [dropId, early] of [
  ['little_swag_boxes', false], ['poncho_drifella', false], ['card_nft_2', false],
  ['clear_cards', true], ['mi_note_cards', true],
] as const) {
  test(`${dropId} keeps its own layout and wallet timing if drop settings change mid-opening`, async () => {
    const clock = scheduler();
    const initial = options();
    const { result, rerender } = renderHook(useRevealSession, { initialProps: initial });
    act(() => result.current.presentRevealOverlay(overlay({ dropId, phase: 'preparing' })));
    const plan = result.current.plan!;
    const other = early ? 'little_swag_boxes' : 'mi_note_cards';
    rerender({ ...initial, getDropContent: () => resolveDropContent(other) });
    assert.equal(result.current.plan, plan);
    act(() => window.dispatchEvent(new window.Event('resize')));
    act(clock.flushFrame);
    const target = plan.renderer.target(
      { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }, plan.content.box.aspectRatio,
    );
    assert.deepEqual(result.current.revealOverlay?.targetRect, target);
    let opening!: ReturnType<typeof result.current.beginBoxOpening>;
    act(() => {
      opening = result.current.beginBoxOpening('box-a');
      opening.beforeWalletRequest();
    });
    assert.equal(result.current.revealOverlay?.phase, early ? 'ready' : 'preparing');
    let sent = false;
    const request = result.current.revealAfterOpeningConfirmation(async () => { sent = true; return 'resolved'; });
    await Promise.resolve();
    assert.equal(sent, false);
    await act(async () => {
      opening.confirm(() => {});
      opening.finish();
      await request;
    });
    assert.equal(sent, true);
    assert.equal(result.current.revealOverlay?.phase, 'ready');
    act(result.current.discardRevealOverlay);
    act(() => result.current.presentRevealOverlay(overlay({ dropId })));
    assert.equal(result.current.plan?.content, resolveDropContent(other));
  });
}

test('renderer readiness belongs to one opening even when the same asset reopens', () => {
  scheduler();
  const { result } = renderHook(useRevealSession, { initialProps: options() });
  const show = () => act(() => result.current.presentRevealOverlay(overlay({ dropId: 'clear_cards', revealedIds: [1] })));
  show();
  const first = result.current;
  first.updateRevealComplete(true);
  first.updateDismissReady(true);
  act(first.dismissRevealWhenReady);
  assert.equal(result.current.getCurrentOverlay(), null);
  show();
  first.updateRevealComplete(true);
  first.updateDismissReady(true);
  act(result.current.dismissRevealWhenReady);
  assert.ok(result.current.revealOverlay);
  result.current.updateRevealComplete(true);
  act(pressEscape);
  assert.ok(result.current.revealOverlay);
  result.current.updateDismissReady(true);
  act(pressEscape);
  assert.equal(result.current.getCurrentOverlay(), null);
});
