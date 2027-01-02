import type { RevealOverlayPhase, RevealRequestStatus } from '../shop/reveal';
import {
  PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE,
  type InteractiveCardPackRevealSequence,
} from '../lib/interactiveCardPackReveal.ts';
import { preloadPlayerFrames } from './assets.ts';
import type { PonchoDrifellaImageCache } from './imageCache.ts';
import { CARD_IMAGE_SETTLE_MS, CARD_UNLOCK_MS } from './motion.ts';
import {
  advanceLocked, frameAt, frameDelay, isManualAnimation, needsAutoplayFrames,
  nextPosition, selectPunch, tapAction, type Frame, type Position,
} from './timeline.ts';

export type PackView = {
  phase: RevealOverlayPhase;
  stage: Position['stage'];
  advanceLocked: boolean;
  revealComplete: boolean;
  cardInteractive: boolean;
  packDiscarded: boolean;
  stageVisible: boolean;
  cardVisible: boolean;
};

export type PackVisual = {
  boxImage: HTMLImageElement;
  foregroundImage?: HTMLImageElement;
  stageVisible: boolean;
  cardVisible: boolean;
};

export type PlayerConfig = {
  active: boolean;
  phase: RevealOverlayPhase;
  boxLabel: string;
  cardReady: boolean;
  cardAssetsReady: boolean;
  packSequence?: InteractiveCardPackRevealSequence;
  imageCache: PonchoDrifellaImageCache;
  onRequestReveal?: () => RevealRequestStatus | void | Promise<RevealRequestStatus | void>;
  onPlayClick?: () => void;
  onPlayReveal?: () => void;
  autoplayDelayMs?: number;
};

type PlayerHost = {
  clearVisuals: () => void;
  commitVisual: (visual: PackVisual) => boolean;
  onStateChange: (state: PackView) => void;
};

function stopTimer(timer: number | undefined) {
  if (timer !== undefined) window.clearTimeout(timer);
}

export function initialPackView(phase: RevealOverlayPhase): PackView {
  return {
    phase, stage: 'idle', advanceLocked: false, revealComplete: false, cardInteractive: false,
    packDiscarded: false, stageVisible: false, cardVisible: false,
  };
}

export function createPonchoDrifellaRevealPlayer({ host, ...config }: PlayerConfig & { host: PlayerHost }) {
  let sequence = config.packSequence ?? PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE;
  let position: Position = { stage: 'idle', index: 0 };
  let punch = sequence.punchFrameUrlsByVariant[0];
  let committed: Frame | null = null;
  let queued = false;
  let unlocked = false;
  let revealSoundPlayed = false;
  let request: 'idle' | 'pending' | 'sent' = 'idle';
  let openingReady = false;
  let autoplayReady = false;
  let imageReady = false;
  let imageSettled = false;
  let disposed = false;

  let frameTimer: number | undefined;
  let unlockTimer: number | undefined;
  let imageTimer: number | undefined;
  let loading: AbortController | undefined;

  function emit() {
    if (disposed) return;
    const { stage } = position;
    const revealComplete = stage === 'revealed';
    const phase = config.phase === 'preparing' ? 'preparing' : revealComplete && config.cardReady ? 'revealed' : 'ready';
    const stageVisible = Boolean(committed?.foreground);
    const cardVisible = Boolean(committed?.cardVisible);
    const packDiscarded = phase === 'revealed' && stageVisible && cardVisible;
    if (!revealSoundPlayed && (stage === 'autoplay' || phase === 'revealed')) {
      revealSoundPlayed = true;
      config.onPlayReveal?.();
    }
    host.onStateChange({
      phase, stage, advanceLocked: advanceLocked(stage, queued), revealComplete,
      cardInteractive: packDiscarded && unlocked, packDiscarded, stageVisible, cardVisible,
    });
  }

  function refreshReadiness() {
    openingReady = sequence.openingResidentFrameUrls.every(config.imageCache.ready);
    autoplayReady = sequence.autoplayResidentFrameUrls.every(config.imageCache.ready);
  }

  function canAutoplay() {
    return config.cardReady && config.cardAssetsReady && (imageReady || imageSettled) && autoplayReady;
  }

  function visualFor(frame: Frame): PackVisual | null {
    if (disposed || (frame.cardVisible && !canAutoplay())) return null;
    const { resident } = config.imageCache;
    const boxImage = resident.get(frame.box);
    const foregroundImage = frame.foreground ? resident.get(frame.foreground) : undefined;
    if (!boxImage || ((frame.foreground || frame.cardVisible) && !foregroundImage)) return null;
    return { boxImage, foregroundImage, stageVisible: Boolean(frame.foreground), cardVisible: frame.cardVisible };
  }

  function draw() {
    const frame = frameAt(position, sequence, punch);
    const visual = visualFor(frame);
    if (visual) {
      if (!host.commitVisual(visual)) return;
      committed = frame;
    }
    emit();
  }

  function scheduleTick() {
    stopTimer(frameTimer);
    frameTimer = undefined;
    if (disposed || !config.active || config.phase !== 'ready' || typeof window === 'undefined') return;
    const delay = frameDelay(position.stage, config.autoplayDelayMs);
    if (!delay) return;
    frameTimer = window.setTimeout(() => {
      frameTimer = undefined;
      const next = nextPosition(position, sequence, punch);
      if (!next) return emit();
      position = next;
      draw();
      if (next.stage === 'revealed') {
        stopTimer(unlockTimer);
        unlockTimer = window.setTimeout(() => {
          unlockTimer = undefined;
          unlocked = true;
          emit();
        }, CARD_UNLOCK_MS);
        emit();
      }
      scheduleTick();
    }, delay);
  }

  function startQueuedAutoplay() {
    if (!config.active || config.phase !== 'ready') return;
    if (!queued || position.stage !== 'segment_1_2_hold' || !canAutoplay()) return emit();
    const start: Position = { stage: 'autoplay', index: 0 };
    const frame = frameAt(start, sequence, punch);
    const visual = visualFor(frame);
    if (!visual) return emit();
    queued = false;
    if (!host.commitVisual(visual)) return emit();
    position = start;
    committed = frame;
    emit();
    scheduleTick();
  }

  function syncImageReadiness() {
    if (!config.cardReady) imageReady = false;
    if (!config.cardReady || !config.cardAssetsReady || imageReady) {
      stopTimer(imageTimer);
      imageTimer = undefined;
      imageSettled = false;
      return;
    }
    if (imageSettled || imageTimer !== undefined || typeof window === 'undefined') return;
    imageTimer = window.setTimeout(() => {
      imageTimer = undefined;
      if (disposed || !config.active || !config.cardReady || !config.cardAssetsReady || imageReady) return;
      imageSettled = true;
      startQueuedAutoplay();
      draw();
    }, CARD_IMAGE_SETTLE_MS);
  }

  function syncAssets() {
    refreshReadiness();
    syncImageReadiness();
    if (!config.active) return;
    loading?.abort();
    loading = new AbortController();
    preloadPlayerFrames(config.imageCache, sequence, loading.signal, {
      prepareAutoplay: needsAutoplayFrames(position.stage, config.cardReady),
      shouldPause: () => isManualAnimation(position.stage),
      onOpeningReady() { refreshReadiness(); draw(); },
      onAutoplayReady() { refreshReadiness(); startQueuedAutoplay(); },
      onInitialReady() { refreshReadiness(); if (!committed) draw(); },
    });
  }

  function requestReveal() {
    if (!config.onRequestReveal || request !== 'idle') return;
    request = 'pending';
    let result: ReturnType<typeof config.onRequestReveal>;
    try {
      result = config.onRequestReveal();
    } catch {
      request = 'idle';
      return;
    }
    void Promise.resolve(result).then(status => {
      if (!disposed) request = status === 'resolved' ? 'sent' : 'idle';
    }).catch(() => {
      if (!disposed) request = 'idle';
    });
  }

  function handleAdvance() {
    if (disposed || config.phase !== 'ready' || advanceLocked(position.stage, queued)) return;
    refreshReadiness();
    config.onPlayClick?.();
    const action = tapAction(position.stage, config.cardReady, openingReady && canAutoplay());
    if (action === 'ignore') return emit();
    if (action === 'request') {
      requestReveal();
      return emit();
    }
    if (action === 'autoplay') {
      queued = true;
      if (!canAutoplay()) return emit();
      return startQueuedAutoplay();
    }

    stopTimer(frameTimer);
    frameTimer = undefined;
    if (action === 'punch') punch = selectPunch(sequence, config.imageCache.ready);
    position = { stage: action, index: 0 };
    unlocked = false;
    if (action === 'punch' && !config.cardReady) requestReveal();
    draw();
    scheduleTick();
  }

  syncAssets();
  draw();
  emit();

  return {
    handleAdvance,
    update(next: Partial<PlayerConfig>) {
      if (disposed) return;
      Object.assign(config, next);
      sequence = config.packSequence ?? PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE;
      syncAssets();
      draw();
      startQueuedAutoplay();
      scheduleTick();
    },
    setCardImageReady(ready: boolean) {
      if (!ready || disposed) return;
      imageReady = true;
      imageSettled = false;
      stopTimer(imageTimer);
      imageTimer = undefined;
      startQueuedAutoplay();
      draw();
    },
    refreshVisuals() {
      if (disposed) return;
      draw();
      startQueuedAutoplay();
    },
    dispose() {
      disposed = true;
      stopTimer(frameTimer);
      stopTimer(unlockTimer);
      stopTimer(imageTimer);
      loading?.abort();
      host.clearVisuals();
      config.imageCache.release(sequence.allPackFrameUrls);
    },
  };
}

export type PackPlayer = ReturnType<typeof createPonchoDrifellaRevealPlayer>;
