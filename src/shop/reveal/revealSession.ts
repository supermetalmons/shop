import type { DropRevealMode } from '../../config/dropsExtraContent';
import { runDeferredOverlayActions, type DeferredOverlayAction, type DeferredOverlayActionKind } from '../../lib/deferredOverlayActions';
import type { PonchoRevealDismissReadySource } from '../../components/PonchoRevealOverlay';
import type { RevealRequestStatus } from '../reveal';
import type { ShopRevealOptions } from './contracts';
import { transitionOverlay, type Presentation, type OverlayEvent, type RevealResult } from './overlayState';
import { closeModeForOverlay } from './layout';
import { PONCHO_OUTSIDE_TAP_DISMISS_LOCK_MS, REVEAL_OUTSIDE_TAP_DISMISS_LOCK_MS } from './sounds';
import type { RevealOverlayState } from './types';
import type { RevealAssets } from './useRevealAssets';

export type RevealSessionOptions = Pick<ShopRevealOptions,
  'connectedWallet' | 'owner' | 'localAccountWallet' | 'suspended' |
  'walletModalVisible' | 'receiptTransferOpen' | 'inventory' | 'pendingOpenBoxes'
> & {
  assets: Pick<RevealAssets,
    'usesClearCard3dRevealForDropId' | 'usesAssetGatedRevealForDropId' |
    'dropRevealIsAnimated' | 'revealFrameCountForDropId' | 'revealMediaStartForDropId' |
    'revealClickMaxForDropId' | 'revealAutoplayStartForDropId' |
    'revealRendererForDropId' | 'boxAspectRatioForDropId' | 'clearRevealVideos' | 'resetRevealAssets'
  >;
};

type Opening = {
  id: string;
  generation: number;
  confirmation: Promise<boolean>;
  settle: (confirmed: boolean) => void;
};

type State = {
  view: Presentation | null;
  startOpenLoading: string | null;
  request: { id: string; controller: AbortController } | null;
};

export function createRevealSession(initial: RevealSessionOptions) {
  let options = initial;
  let mounted = true;
  let generation = 0;
  let state: State = { view: null, startOpenLoading: null, request: null };
  let shopSnapshot = state;
  let pendingOpening: Opening | null = null;
  let deferred: Array<DeferredOverlayAction & { owner: string | undefined }> = [];
  let complete = false;
  let dismissReady = false;
  let lockedUntil = 0;
  const listeners = new Set<() => void>();

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function publish(next: Partial<State>, frameOnly = false) {
    state = { ...state, ...next };
    if (!frameOnly) shopSnapshot = state;
    for (const listener of listeners) listener();
  }

  const getCurrentOverlay = () => state.view?.overlay ?? null;
  const isClosing = () => state.view?.stage === 'closing';
  const isPresentationLoading = () => Boolean(state.startOpenLoading || state.request);
  const isCurrent = (key: number) => mounted && !options.suspended && key === generation && !isClosing();

  function queueOverlayAction(run: () => void, kind: DeferredOverlayActionKind = 'reconcile', owner = options.owner) {
    if (!mounted) return;
    if (state.view || owner !== options.owner || (kind === 'presentation' && (options.suspended || isPresentationLoading()))) {
      deferred.push({ kind, run, owner });
    } else run();
  }

  function flush() {
    if (state.view || !deferred.length) return;
    const actions = deferred.filter(action => action.owner === options.owner);
    if (!actions.length) return;
    const includePresentation = !options.suspended && !isPresentationLoading();
    deferred = deferred.filter(action => action.owner !== options.owner || (!includePresentation && action.kind === 'presentation'));
    runDeferredOverlayActions(actions, { includePresentation });
  }

  function resetDismissal() {
    complete = dismissReady = false;
    lockedUntil = 0;
  }

  function transition(key: number, event: OverlayEvent) {
    if (!state.view || state.view.generation !== key) return;
    const view = transitionOverlay(state.view, event);
    if (view === state.view) return;
    if (view && view.stage !== 'closing') {
      const frameOnly = event.type === 'tick' && view.overlay.phase === state.view.overlay.phase &&
        view.overlay.autoOpening === state.view.overlay.autoOpening;
      return publish({ view }, frameOnly);
    }
    state.request?.controller.abort();
    pendingOpening?.settle(false);
    if (!view) {
      generation++;
      resetDismissal();
      options.assets.clearRevealVideos();
    }
    publish({ view, startOpenLoading: null, request: null });
    flush();
  }

  function present(overlay: RevealOverlayState, inventory = options.inventory) {
    if (!mounted || options.suspended) return false;
    resetDismissal();
    state.request?.controller.abort();
    pendingOpening?.settle(false);
    const view: Presentation = {
      stage: 'entering', generation: ++generation, overlay, inventory, pendingOpenBoxes: options.pendingOpenBoxes,
    };
    publish({ view, request: null });
    return true;
  }

  function closeRevealOverlay() {
    const { view } = state;
    if (!view || view.stage === 'closing') return;
    const mode = view.stage === 'active' ? closeModeForOverlay(view.overlay) : 'fade';
    transition(view.generation, { type: 'close', mode });
  }

  function cancelOperations() {
    state.request?.controller.abort();
    pendingOpening?.settle(false);
    pendingOpening = null;
  }

  function discardRevealOverlay() {
    generation++;
    cancelOperations();
    deferred = [];
    resetDismissal();
    options.assets.clearRevealVideos();
    publish({ view: null, startOpenLoading: null, request: null });
  }

  function sync(next: RevealSessionOptions) {
    const previous = options;
    options = next;
    mounted = true;
    const localChanged = previous.localAccountWallet !== next.localAccountWallet;
    if (localChanged || previous.connectedWallet !== next.connectedWallet) {
      discardRevealOverlay();
      if (localChanged) next.assets.resetRevealAssets();
      return;
    }
    if (previous.owner !== next.owner) {
      // A viewer override ends the interaction but leaves the wallet's submitted opening intact.
      state.request?.controller.abort();
      pendingOpening?.settle(false);
      publish({ startOpenLoading: null, request: null });
      closeRevealOverlay();
    }
    if (next.suspended && state.view) transition(state.view.generation, { type: 'dismiss' });
  }

  function dispose() {
    mounted = false;
    generation++;
    cancelOperations();
    state = { view: null, startOpenLoading: null, request: null };
    shopSnapshot = state;
    deferred = [];
  }

  function beginRevealRequest(id: string, wallet: string) {
    const key = generation;
    if (state.request || !isCurrent(key) || options.connectedWallet !== wallet) return null;
    const controller = new AbortController();
    const request = { id, controller };
    publish({ request });
    return {
      signal: controller.signal,
      isCurrent: () => state.request === request && isCurrent(key) && !controller.signal.aborted,
      finish() {
        if (state.request !== request) return;
        publish({ request: null });
        flush();
      },
    };
  }

  function beginBoxOpening(id: string) {
    const key = generation;
    const { owner } = options;
    let settle!: (confirmed: boolean) => void;
    const confirmation = new Promise<boolean>(resolve => { settle = resolve; });
    const opening = { id, generation: key, confirmation, settle };
    pendingOpening = opening;
    publish({ startOpenLoading: id });
    const ownsOpening = () => pendingOpening === opening;
    const current = () => ownsOpening() && options.owner === owner && isCurrent(key);
    const cancelled = new Error('Box opening cancelled.');
    const assertCurrent = () => { if (!current()) throw cancelled; };
    let walletRequested = false;
    return {
      isCurrent: current,
      assertCurrent,
      beforeWalletRequest(allowEarlyInteraction: boolean) {
        assertCurrent();
        walletRequested = true;
        if (allowEarlyInteraction) transition(key, { type: 'ready' });
      },
      reportError(error: unknown, report: () => void) {
        if (!ownsOpening() || error === cancelled || (!walletRequested && !current())) return;
        if (owner !== options.owner || options.suspended) queueOverlayAction(report, 'presentation', owner);
        else report();
      },
      confirm(reconcile: () => void) {
        // A confirmed transfer still belongs to this account after the overlay closes.
        if (!ownsOpening()) return;
        if (current()) transition(key, { type: 'ready' });
        settle(current());
        queueOverlayAction(reconcile, 'reconcile', owner);
      },
      finish() {
        settle(false);
        if (!ownsOpening()) return;
        pendingOpening = null;
        publish({ startOpenLoading: null });
        flush();
      },
    };
  }

  function revealAfterOpeningConfirmation(reveal: () => Promise<RevealRequestStatus>) {
    const opening = pendingOpening;
    if (!opening) return reveal();
    return opening.confirmation.then(confirmed =>
      confirmed && isCurrent(opening.generation) ? reveal() : 'resolved' as const);
  }

  function canDismissAssetGatedRevealOverlay(overlay: Pick<RevealOverlayState, 'revealedIds'>) {
    return complete && (!overlay.revealedIds?.length || (dismissReady && Date.now() >= lockedUntil));
  }

  function dismissWhenReady(key: number, escape = false) {
    const overlay = getCurrentOverlay();
    if (!overlay || !isCurrent(key)) return;
    if (escape && (options.walletModalVisible || options.receiptTransferOpen)) return;
    if (overlay.viewerMode) return closeRevealOverlay();
    const { assets } = options;
    if (assets.usesAssetGatedRevealForDropId(overlay.dropId)) {
      if (canDismissAssetGatedRevealOverlay(overlay)) closeRevealOverlay();
      return;
    }
    if (!escape) {
      const results = Boolean(overlay.revealedIds?.length);
      if (results && assets.dropRevealIsAnimated(overlay.dropId) && overlay.frame < assets.revealFrameCountForDropId(overlay.dropId)) {
        return transition(key, { type: 'fast-forward' });
      }
      if (overlay.hasRevealAttempted && state.request?.id === overlay.id) return;
      if (results && Date.now() < lockedUntil) return;
    }
    closeRevealOverlay();
  }

  function forPresentation(key: number) {
    return {
      playback: {
        subscribe,
        getSnapshot: () => state.view?.generation === key ? state.view.overlay.frame : 0,
        tick() {
          if (!isCurrent(key) || !state.view) return;
          const { dropId } = state.view.overlay;
          transition(key, {
            type: 'tick',
            frameCount: options.assets.revealFrameCountForDropId(dropId),
            mediaStart: options.assets.revealMediaStartForDropId(dropId),
          });
        },
      },
      isCurrentPresentation: () => state.view !== null && isCurrent(key),
      beginRevealAttempt(boxAssetId: string, dropId: string, mode: DropRevealMode) {
        const { assets } = options;
        transition(key, {
          type: 'advance', mode,
          clickMax: assets.revealClickMaxForDropId(dropId),
          autoplayStart: assets.revealAutoplayStartForDropId(dropId),
        });
        return {
          finish(status: RevealRequestStatus) {
            if (status === 'retry') transition(key, { type: 'retry', generation: key, boxAssetId, dropId });
          },
        };
      },
      resolveReveal(id: string, result: RevealResult) {
        const overlay = getCurrentOverlay();
        if (!overlay || overlay.id !== id || !isCurrent(key)) return;
        transition(key, { type: 'result', result, mediaStart: options.assets.revealMediaStartForDropId(overlay.dropId) });
      },
      lockRevealDismissal() {
        if (generation === key) lockedUntil = Date.now() + REVEAL_OUTSIDE_TAP_DISMISS_LOCK_MS;
      },
      finalizeRevealOverlayDismissal() {
        if (isClosing()) transition(key, { type: 'dismiss' });
      },
      dismissRevealWhenReady: () => dismissWhenReady(key),
      updateAssetGatedRevealComplete(value: boolean) {
        if (generation === key) complete = value;
      },
      updatePonchoDismissReady(ready: boolean, source?: PonchoRevealDismissReadySource) {
        if (generation !== key) return;
        dismissReady = ready;
        if (ready) lockedUntil = source === 'row' ? 0 : Date.now() + PONCHO_OUTSIDE_TAP_DISMISS_LOCK_MS;
      },
      updateClearCardDismissReady(ready: boolean) {
        if (generation !== key) return;
        dismissReady = ready;
        lockedUntil = 0;
      },
      resolvePackIdentity({ id, dropId, packMediaId, name, image }: {
        id: string; dropId: string; packMediaId: number; name?: string; image?: string;
      }) {
        const overlay = getCurrentOverlay();
        if (overlay?.id === id && overlay.dropId === dropId) transition(key, { type: 'identity', packMediaId, name, image });
      },
    };
  }

  return {
    sync, dispose, transition, forPresentation, flush, subscribe,
    getShopSnapshot: () => shopSnapshot,
    onEscape: () => dismissWhenReady(generation, true),
    commands: {
      getSessionGeneration: () => generation,
      getCurrentOverlay, isCurrent, isClosing, isPresentationLoading,
      isRevealRequestPending: () => Boolean(state.request),
      openingBox: () => pendingOpening?.id,
      canOpenFor: (wallet: string, owner: string | undefined) =>
        mounted && !pendingOpening && !options.suspended && options.connectedWallet === wallet && options.owner === owner,
      beginBoxOpening, beginRevealRequest, revealAfterOpeningConfirmation,
      queueOverlayAction, presentRevealOverlay: present, closeRevealOverlay, discardRevealOverlay, canDismissAssetGatedRevealOverlay,
      dismissRevealOverlay: () => transition(generation, { type: 'dismiss' }),
    },
  };
}
