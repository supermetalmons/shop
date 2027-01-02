import { useCallback, useEffect, useRef, useState } from 'react';
import { useSoundReadiness } from '../../hooks/useSoundReadiness';
import { preloadMiNotePackSounds } from '../../lib/miNotePackSounds';
import { soundPlayer } from '../../lib/SoundPlayer';
import { createFrameAssets } from './renderers/frames';
import { createInteractiveAssets } from './renderers/interactivePack';
import type { RevealPlan } from './renderers/types';
import { pickRandomSoundUrl } from './sounds';

function createResources() {
  return {
    frames: createFrameAssets(),
    interactive: createInteractiveAssets(),
    miNote: { preloadSounds: preloadMiNotePackSounds },
  };
}

export type RevealResources = ReturnType<typeof createResources>;
type Sound = 'click' | 'reveal' | 'cardSwipe' | 'cardSpread';

function preloadSound(url: string | undefined) {
  if (url) void soundPlayer.preloadSound(url).catch(() => undefined);
}

export function useRevealAssets() {
  const [resources] = useState(createResources);
  const { ensureSoundReady, soundInitPromiseRef } = useSoundReadiness();
  const generation = useRef(0);
  const timers = useRef(new Set<number>());
  const openingCleanup = useRef<(() => void) | undefined>(undefined);

  const cancelPending = useCallback(() => {
    generation.current++;
    timers.current.forEach(timer => window.clearTimeout(timer));
    timers.current.clear();
    const cleanup = openingCleanup.current;
    openingCleanup.current = undefined;
    cleanup?.();
  }, []);

  const preloadOpening = useCallback(({ renderer, content }: RevealPlan, dropId: string, packMediaId?: number) => {
    cancelPending();
    const sounds = renderer.sounds?.(dropId);
    if (sounds) {
      const key = generation.current;
      const urls = [sounds.reveal, ...sounds.click, sounds.cardSwipe, sounds.cardSpread];
      urls.forEach(preloadSound);
      void ensureSoundReady().then(() => {
        if (key === generation.current) urls.forEach(preloadSound);
      });
    }
    const cleanup = renderer.preload?.({ resources, content, dropId, packMediaId, stage: 'opening' });
    if (cleanup) openingCleanup.current = cleanup;
  }, [resources, ensureSoundReady, cancelPending]);

  const playSound = useCallback(({ renderer, content }: RevealPlan, dropId: string, sound: Sound) => {
    const urls = renderer.sounds?.(dropId);
    if (!urls) return;
    const key = generation.current;
    const isActive = () => generation.current === key;
    const url = sound === 'click' ? pickRandomSoundUrl(urls.click) : urls[sound];
    if (!url) return;
    const { clickVolume, revealVolume } = content.reveal.sound;
    const play = () => {
      if (!isActive()) return;
      void soundPlayer.playSound(url, sound === 'reveal' ? revealVolume : clickVolume, isActive);
      if (sound !== 'click') return;
      const preload = () => {
        if (isActive()) [urls.cardSwipe, urls.cardSpread].forEach(preloadSound);
      };
      if (typeof window === 'undefined') return preload();
      const timer = window.setTimeout(() => { timers.current.delete(timer); preload(); }, 0);
      timers.current.add(timer);
    };
    if (sound !== 'click' && soundPlayer.isInitialized) return play();
    const pending = sound === 'reveal' ? soundInitPromiseRef.current : ensureSoundReady();
    void pending?.then(play);
  }, [ensureSoundReady, soundInitPromiseRef]);

  const releasePresentation = useCallback(({ renderer }: RevealPlan) => {
    cancelPending();
    renderer.release?.(resources);
  }, [resources, cancelPending]);

  const resetRevealAssets = useCallback(() => {
    cancelPending();
    resources.frames.reset();
    resources.interactive.reset();
  }, [resources, cancelPending]);

  useEffect(() => resetRevealAssets, [resetRevealAssets]);

  return { resources, preloadOpening, playSound, releasePresentation, resetRevealAssets };
}
