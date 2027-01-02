import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type AnimationEvent } from 'react';
import { arePonchoDrifellaCardAssetsReady } from './assets';
import { clearLayer, drawPackFrame } from './canvas';
import { CARD_READY_FALLBACK_MS, DISCARD_FALLBACK_MS } from './motion';
import {
  createPonchoDrifellaRevealPlayer, initialPackView, type PackPlayer, type PackView, type PlayerConfig,
} from './player';
import { isManualAnimation } from './timeline';
import { useCardAssets } from './useCardAssets';
import type { CardStackState } from './useCardStack';

export type DismissReadySource = 'card' | 'row';

export type PackPlaybackProps = Omit<PlayerConfig, 'cardAssetsReady' | 'autoplayDelayMs'> & {
  resetKey: string | number;
  closing: boolean;
  onRevealCompleteChange?: (complete: boolean) => void;
  onDismissReadyChange?: (ready: boolean, source?: DismissReadySource) => void;
};

function sameView(a: PackView, b: PackView) {
  return a.phase === b.phase && a.stage === b.stage && a.advanceLocked === b.advanceLocked &&
    a.revealComplete === b.revealComplete && a.cardInteractive === b.cardInteractive &&
    a.packDiscarded === b.packDiscarded && a.stageVisible === b.stageVisible && a.cardVisible === b.cardVisible;
}

function useDiscard(active: boolean, resetKey: string | number, stackKey: string, view: PackView) {
  const [complete, setComplete] = useState(false);
  useEffect(() => setComplete(false), [active, resetKey, stackKey]);
  useEffect(() => {
    if (!view.revealComplete) setComplete(false);
  }, [view.revealComplete]);
  useEffect(() => {
    if (!active || !view.packDiscarded || complete) return;
    const timer = window.setTimeout(() => setComplete(true), DISCARD_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [active, complete, view.packDiscarded]);

  function onDiscardEnd(event: AnimationEvent<HTMLElement>) {
    if (event.animationName === 'wip-pack-discard' && view.packDiscarded) setComplete(true);
  }

  return { complete, onDiscardEnd };
}

export function usePackPlayer(props: PackPlaybackProps, stack: CardStackState) {
  const {
    active, closing, resetKey, phase, boxLabel, cardReady, packSequence, imageCache,
    onRequestReveal, onPlayClick, onPlayReveal, onRevealCompleteChange, onDismissReadyChange,
  } = props;
  const { activeCard, activeKey, stackKey, multiple, motion } = stack;
  const generation = useSyncExternalStore(imageCache.subscribe, imageCache.getGeneration, imageCache.getGeneration);
  const player = useRef<PackPlayer | null>(null);
  const boxCanvas = useRef<HTMLCanvasElement>(null);
  const foregroundCanvas = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [view, setView] = useState(() => initialPackView(phase));
  const cardAssetsReady = useCardAssets(stack, imageCache, {
    generation, active, cardVisible: view.cardVisible, paused: isManualAnimation(view.stage),
  });
  const discard = useDiscard(active, resetKey, stackKey, view);

  const imageReady = useRef(false);
  const [readyKey, setReadyKey] = useState('');
  const [fallbackKey, setFallbackKey] = useState('');
  useEffect(() => {
    imageReady.current = false;
    setReadyKey('');
    setFallbackKey('');
  }, [active, resetKey, stackKey]);

  const onImageReadyChange = useCallback((key: string, ready: boolean) => {
    if (key !== activeKey) return;
    if (ready) {
      setReadyKey(key);
      setFallbackKey(current => current === key ? '' : current);
    } else {
      setReadyKey(current => current === key ? '' : current);
    }
    const wasReady = imageReady.current;
    imageReady.current = ready;
    if (ready && !wasReady) player.current?.setCardImageReady(true);
  }, [activeKey]);

  const assetsReady = cardAssetsReady && arePonchoDrifellaCardAssetsReady(activeCard, imageCache);
  const visibleImageReady = Boolean(activeKey && assetsReady && (readyKey === activeKey || fallbackKey === activeKey));
  const unlocked = view.cardInteractive && discard.complete;
  useEffect(() => {
    if (!active || !activeKey || !unlocked || !assetsReady || visibleImageReady) return;
    const timer = window.setTimeout(() => setFallbackKey(activeKey), CARD_READY_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [active, activeKey, unlocked, assetsReady, visibleImageReady]);

  const cardInteractive = unlocked && visibleImageReady;
  const dismissReady = multiple ? motion === 'row' && !closing : cardInteractive;
  useEffect(() => {
    onDismissReadyChange?.(dismissReady, dismissReady ? (multiple ? 'row' : 'card') : undefined);
  }, [dismissReady, onDismissReadyChange, multiple]);
  useEffect(() => () => onDismissReadyChange?.(false), [onDismissReadyChange]);

  const resultReady = cardReady && Boolean(activeCard);
  const config = useMemo(() => ({
    active, phase, boxLabel, cardReady: resultReady, cardAssetsReady, packSequence, imageCache,
    onRequestReveal, onPlayClick, onPlayReveal,
  }), [active, phase, boxLabel, resultReady, cardAssetsReady, packSequence, imageCache, onRequestReveal, onPlayClick, onPlayReveal]);

  useEffect(() => {
    const clearVisuals = () => {
      clearLayer(boxCanvas.current);
      clearLayer(foregroundCanvas.current);
    };
    setHasFrame(false);
    setView(initialPackView(phase));
    if (!active) {
      imageReady.current = false;
      clearVisuals();
      return;
    }
    const current = createPonchoDrifellaRevealPlayer({
      ...config,
      host: {
        clearVisuals,
        commitVisual(frame) {
          if (!drawPackFrame(boxCanvas.current, foregroundCanvas.current, frame)) return false;
          setHasFrame(true);
          return true;
        },
        onStateChange(next) { setView(previous => sameView(previous, next) ? previous : next); },
      },
    });
    player.current = current;
    if (imageReady.current) current.setCardImageReady(true);
    return () => {
      player.current = null;
      imageReady.current = false;
      current.dispose();
    };
  }, [active, packSequence, boxLabel, imageCache, generation, resetKey]);

  useEffect(() => { player.current?.update(config); }, [config]);
  useEffect(() => { onRevealCompleteChange?.(view.revealComplete); }, [onRevealCompleteChange, view.revealComplete]);

  useEffect(() => {
    if (!boxCanvas.current) return;
    const redraw = () => player.current?.refreshVisuals();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(redraw);
      observer.observe(boxCanvas.current);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', redraw);
    return () => window.removeEventListener('resize', redraw);
  }, []);

  return {
    view, boxCanvas, foregroundCanvas, hasFrame,
    discardComplete: discard.complete, onDiscardEnd: discard.onDiscardEnd,
    visibleImageReady, cardInteractive, dismissReady, onImageReadyChange,
    advance: () => player.current?.handleAdvance(),
  };
}
