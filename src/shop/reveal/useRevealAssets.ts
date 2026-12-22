import { useCallback, useEffect, useRef } from 'react';
import type { FrontendDropConfig } from '../../config/deployment';
import { useSoundReadiness } from '../../hooks/useSoundReadiness';
import {
  dropPolicy,
  usesAssetGatedRevealFlow,
  usesClearCard3dRevealFlow,
  usesInteractiveCardPackRevealFlow,
  usesMiNotePack3dRevealFlow,
} from '../../config/dropsExtraContent';
import { joinDropAssetUrl, resolveBoxMediaIdForDrop } from '../../lib/dropContent';
import { getMediaIdForFigureId } from '../../lib/figureMediaMap';
import { clearCardModelIdFromRevealResult } from '../../lib/clearCardModels';
import { soundPlayer } from '../../lib/SoundPlayer';
import { preloadMiNotePackSounds } from '../../lib/miNotePackSounds';
import {
  clearPonchoDrifellaImageCache,
  createPonchoDrifellaImageCache,
  preloadPonchoDrifellaCardAssets,
  preloadPonchoDrifellaPackAssets,
} from '../../lib/ponchoDrifellaReveal';
import {
  getInteractiveCardPackCardsByFigureIds,
  getInteractiveCardPackRevealFigureIds,
  getInteractiveCardPackRevealSequenceForDropId,
  normalizeInteractiveCardPackMediaId,
  selectInteractiveCardPackRevealCardIdForDrop,
} from '../../lib/interactiveCardPackReveal';
import { interactiveCardPackRevealSoundUrlsForDropId } from '../../lib/interactiveCardPackRevealSounds';
import { preloadRevealFrames } from '../../lib/revealFrameSequence';
import { DEFAULT_BOX_SOUND_CLICK_URL, DEFAULT_BOX_SOUND_REVEAL_URL, pickRandomSoundUrl } from './sounds';
import type { RevealDropContext } from './contracts';
import type { RevealResult } from './overlayState';

function releasePreloadVideos(root: HTMLDivElement): void {
  root.querySelectorAll('video').forEach(video => {
    video.pause();
    video.removeAttribute('src');
    video.querySelectorAll('source').forEach(source => source.removeAttribute('src'));
    video.load();
  });
  root.replaceChildren();
}

function preloadSound(url: string): void {
  void soundPlayer.preloadSound(url).catch(() => undefined);
}

export function useRevealAssets({ getDropConfig, getDropContent }: Pick<RevealDropContext, 'getDropConfig' | 'getDropContent'>) {
  const preloadedBoxFramesRef = useRef<Set<string>>(new Set());
  const boxFramePreloadImagesRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const ponchoImageCacheRef = useRef(createPonchoDrifellaImageCache());
  const preloadedInteractivePackKeysRef = useRef<Set<string>>(new Set());
  const { ensureSoundReady, soundInitPromiseRef } = useSoundReadiness();
  const assetsGenerationRef = useRef(0);
  const soundPreloadTimersRef = useRef(new Set<number>());
  const videoPreloadRootRef = useRef<HTMLDivElement | null>(null);
  const videoPreloadKeyRef = useRef<string>('');
  const dropRevealIsAnimated = useCallback(
    (dropId?: string) => {
      const content = getDropContent(dropId);
      return content.reveal.mode === 'animated' && Boolean(content.reveal.frameTiming);
    },
    [getDropContent],
  );
  const revealFrameCountForDropId = useCallback(
    (dropId?: string) => getDropContent(dropId).reveal.frameTiming?.frameCount || 1,
    [getDropContent],
  );
  const revealClickMaxForDropId = useCallback(
    (dropId?: string) => getDropContent(dropId).reveal.frameTiming?.clickMax || 1,
    [getDropContent],
  );
  const revealAutoplayStartForDropId = useCallback(
    (dropId?: string) => getDropContent(dropId).reveal.frameTiming?.autoplayStart || 1,
    [getDropContent],
  );
  const revealMediaStartForDropId = useCallback(
    (dropId?: string) => getDropContent(dropId).reveal.frameTiming?.mediaStart || 1,
    [getDropContent],
  );
  const revealRendererForDropId = useCallback(
    (dropId?: string) => getDropContent(dropId).reveal.renderer,
    [getDropContent],
  );
  const usesInteractiveCardPackRevealForDropId = useCallback(
    (dropId?: string) => usesInteractiveCardPackRevealFlow(revealRendererForDropId(dropId)),
    [revealRendererForDropId],
  );
  const usesClearCard3dRevealForDropId = useCallback(
    (dropId?: string) => usesClearCard3dRevealFlow(revealRendererForDropId(dropId)),
    [revealRendererForDropId],
  );
  const usesAssetGatedRevealForDropId = useCallback(
    (dropId?: string) => usesAssetGatedRevealFlow(revealRendererForDropId(dropId)),
    [revealRendererForDropId],
  );
  const usesMiNotePack3dRevealForDropId = useCallback(
    (dropId?: string) => usesMiNotePack3dRevealFlow(revealRendererForDropId(dropId)),
    [revealRendererForDropId],
  );
  const resolveInteractiveCardPackMediaIdForBox = useCallback(
    (dropId?: string, boxId?: string | number) => {
      if (!usesInteractiveCardPackRevealForDropId(dropId) && !usesMiNotePack3dRevealForDropId(dropId)) return undefined;
      const dropConfig = getDropConfig(dropId);
      return resolveBoxMediaIdForDrop(dropConfig || dropId, boxId) || undefined;
    },
    [getDropConfig, usesInteractiveCardPackRevealForDropId, usesMiNotePack3dRevealForDropId],
  );
  const revealSoundUrlsForDropId = useCallback(
    (dropId?: string) => {
      const { sound } = getDropContent(dropId).reveal;
      if (
        usesInteractiveCardPackRevealForDropId(dropId) ||
        usesClearCard3dRevealForDropId(dropId)
      ) {
        const { click, reveal, cardSwipe, cardSpread } = interactiveCardPackRevealSoundUrlsForDropId(dropId);
        return {
          click,
          reveal,
          cardSwipe,
          cardSpread,
          clickVolume: sound.clickVolume,
          revealVolume: sound.revealVolume,
        };
      }
      return {
        click: [DEFAULT_BOX_SOUND_CLICK_URL],
        reveal: DEFAULT_BOX_SOUND_REVEAL_URL,
        clickVolume: sound.clickVolume,
        revealVolume: sound.revealVolume,
      };
    },
    [getDropContent, usesClearCard3dRevealForDropId, usesInteractiveCardPackRevealForDropId],
  );
  const preloadInteractiveCardPackRevealPackAssetsForDropId = useCallback(
    (dropId?: string, packMediaId?: number) => {
      if (!usesInteractiveCardPackRevealForDropId(dropId)) return;
      const dropConfig = getDropConfig(dropId);
      const sequencePackMediaId = normalizeInteractiveCardPackMediaId(packMediaId);
      if (sequencePackMediaId === undefined && dropPolicy(dropConfig ?? dropId).reveal?.packFrames === 'by_media_id') return;
      const preloadKey = `${dropConfig?.dropId || dropId || 'current'}:${sequencePackMediaId ?? 'default'}`;
      if (preloadedInteractivePackKeysRef.current.has(preloadKey)) return;
      preloadedInteractivePackKeysRef.current.add(preloadKey);
      preloadPonchoDrifellaPackAssets(
        ponchoImageCacheRef.current,
        { mode: 'warm', priority: 'low' },
        getInteractiveCardPackRevealSequenceForDropId(dropId, sequencePackMediaId),
      );
    },
    [getDropConfig, usesInteractiveCardPackRevealForDropId],
  );
  const boxImageForDropId = useCallback(
    (dropId?: string): string | undefined => {
      const content = getDropContent(dropId);
      return content.box.previewImageUrl;
    },
    [getDropContent],
  );
  const boxAspectRatioForDropId = useCallback(
    (dropId?: string): number => {
      const content = getDropContent(dropId);
      return content.box.aspectRatio;
    },
    [getDropContent],
  );
  const revealFrameSequenceForDropId = useCallback(
    (dropId?: string) => {
      const content = getDropContent(dropId);
      return content.reveal.frameSequence;
    },
    [getDropContent],
  );
  const revealMediaBaseForDropId = useCallback(
    (dropId?: string): string | undefined => {
      const content = getDropContent(dropId);
      return content.figures.revealVideoBaseUrl;
    },
    [getDropContent],
  );
  const preloadBoxFrames = useCallback(
    (fromFrame = 1, toFrame?: number, dropId?: string) => {
      if (typeof window === 'undefined') return;
      if (usesInteractiveCardPackRevealForDropId(dropId)) return;
      preloadRevealFrames(
        revealFrameSequenceForDropId(dropId),
        preloadedBoxFramesRef.current,
        boxFramePreloadImagesRef.current,
        fromFrame,
        toFrame,
      );
    },
    [revealFrameSequenceForDropId, usesInteractiveCardPackRevealForDropId],
  );

  const ensureVideoPreloadRoot = useCallback(() => {
    if (typeof document === 'undefined') return null;
    if (videoPreloadRootRef.current) return videoPreloadRootRef.current;
    const root = document.createElement('div');
    root.setAttribute('data-reveal-video-preload', 'true');
    root.style.position = 'absolute';
    root.style.width = '0px';
    root.style.height = '0px';
    root.style.overflow = 'hidden';
    root.style.opacity = '0';
    root.style.pointerEvents = 'none';
    document.body.appendChild(root);
    videoPreloadRootRef.current = root;
    return root;
  }, []);

  const preloadRevealVideos = useCallback(
    (mediaIds: number[], dropId?: string) => {
      if (typeof document === 'undefined') return;
      const revealMediaBase = revealMediaBaseForDropId(dropId);
      if (!revealMediaBase) return;
      const root = ensureVideoPreloadRoot();
      if (!root) return;
      const ids = Array.from(new Set(mediaIds.filter((mediaId) => Number.isFinite(mediaId) && mediaId > 0)));
      if (!ids.length) return;
      const key = `${revealMediaBase}|${ids.join(',')}`;
      if (videoPreloadKeyRef.current === key) return;
      videoPreloadKeyRef.current = key;
      releasePreloadVideos(root);
      ids.forEach((mediaId) => {
        const movSrc = joinDropAssetUrl(revealMediaBase, `${mediaId}.mov`);
        const webmSrc = joinDropAssetUrl(revealMediaBase, `${mediaId}.webm`);
        if (!movSrc || !webmSrc) return;
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.setAttribute('aria-hidden', 'true');
        const sourceMov = document.createElement('source');
        sourceMov.src = movSrc;
        sourceMov.type = 'video/quicktime; codecs="hvc1"';
        const sourceWebm = document.createElement('source');
        sourceWebm.src = webmSrc;
        sourceWebm.type = 'video/webm';
        video.appendChild(sourceMov);
        video.appendChild(sourceWebm);
        root.appendChild(video);
        video.load();
      });
    },
    [ensureVideoPreloadRoot, revealMediaBaseForDropId],
  );

  function prepareRevealResult(drop: FrontendDropConfig, revealedIds: number[]): RevealResult | null {
    const { reveal, figures } = getDropContent(drop.dropId);
    if (usesClearCard3dRevealFlow(reveal.renderer) && clearCardModelIdFromRevealResult(revealedIds) === undefined) return null;
    const usesInteractiveCardPackFlow = usesInteractiveCardPackRevealFlow(reveal.renderer);
    let interactiveRevealCardId: number | undefined;
    if (usesInteractiveCardPackFlow) {
      interactiveRevealCardId = selectInteractiveCardPackRevealCardIdForDrop(drop, revealedIds);
      const ids = getInteractiveCardPackRevealFigureIds(drop, revealedIds, interactiveRevealCardId);
      for (const card of getInteractiveCardPackCardsByFigureIds(drop.dropId, ids)) {
        preloadPonchoDrifellaCardAssets(card, ponchoImageCacheRef.current, { mode: 'warm', priority: 'low' });
      }
    } else if (figures.revealPresentation === 'videos') {
      const ids = revealedIds.map(id => getMediaIdForFigureId(id, drop.figureMedia)).filter((id): id is number => Boolean(id));
      if (ids.length) preloadRevealVideos(ids, drop.dropId);
    }
    return {
      revealedIds, revealMode: reveal.mode, usesAssetGatedFlow: usesAssetGatedRevealFlow(reveal.renderer),
      usesInteractiveCardPackFlow, interactiveRevealCardId,
    };
  }

  const preloadRevealSounds = useCallback((dropId?: string) => {
    if (usesMiNotePack3dRevealForDropId(dropId)) {
      void preloadMiNotePackSounds();
      return;
    }
    const generation = assetsGenerationRef.current;
    const { click, reveal, cardSwipe, cardSpread } = revealSoundUrlsForDropId(dropId);
    const motionSounds = [cardSwipe, cardSpread].filter((soundUrl): soundUrl is string => Boolean(soundUrl));
    preloadSound(reveal);
    click.forEach(preloadSound);
    motionSounds.forEach(preloadSound);
    void ensureSoundReady().then(() => {
      if (assetsGenerationRef.current !== generation) return;
      preloadSound(reveal);
      click.forEach(preloadSound);
      motionSounds.forEach(preloadSound);
    });
  }, [ensureSoundReady, revealSoundUrlsForDropId, usesMiNotePack3dRevealForDropId]);
  const preloadCardMotionSoundsForDropId = useCallback(
    (dropId?: string) => {
      const { cardSwipe, cardSpread } = revealSoundUrlsForDropId(dropId);
      [cardSwipe, cardSpread].forEach((motionUrl) => {
        if (motionUrl) {
          preloadSound(motionUrl);
        }
      });
    },
    [revealSoundUrlsForDropId],
  );
  const scheduleCardMotionSoundPreloadForDropId = useCallback(
    (dropId?: string) => {
      if (typeof window === 'undefined') {
        preloadCardMotionSoundsForDropId(dropId);
        return;
      }
      const generation = assetsGenerationRef.current;
      const timer = window.setTimeout(() => {
        soundPreloadTimersRef.current.delete(timer);
        if (assetsGenerationRef.current !== generation) return;
        preloadCardMotionSoundsForDropId(dropId);
      }, 0);
      soundPreloadTimersRef.current.add(timer);
    },
    [preloadCardMotionSoundsForDropId],
  );
  const playCardMotionSoundForDropId = useCallback(
    (dropId: string | undefined, soundKey: 'cardSwipe' | 'cardSpread') => {
      const soundUrls = revealSoundUrlsForDropId(dropId);
      const motionUrl = soundUrls[soundKey];
      if (!motionUrl) return;
      const generation = assetsGenerationRef.current;
      const isActive = () => assetsGenerationRef.current === generation;
      const play = () => {
        if (isActive()) void soundPlayer.playSound(motionUrl, soundUrls.clickVolume, isActive);
      };
      if (soundPlayer.isInitialized) {
        play();
        return;
      }
      const pending = soundInitPromiseRef.current;
      if (pending) {
        void pending.then(play);
        return;
      }
      void ensureSoundReady().then(play);
    },
    [ensureSoundReady, revealSoundUrlsForDropId],
  );
  const playRevealSoundForDropId = useCallback(
    (dropId?: string) => {
      const { reveal, revealVolume } = revealSoundUrlsForDropId(dropId);
      const generation = assetsGenerationRef.current;
      const isActive = () => assetsGenerationRef.current === generation;
      const play = () => {
        if (isActive()) void soundPlayer.playSound(reveal, revealVolume, isActive);
      };
      if (soundPlayer.isInitialized) {
        play();
        return;
      }
      const pending = soundInitPromiseRef.current;
      if (pending) {
        void pending.then(play);
      }
    },
    [revealSoundUrlsForDropId],
  );
  const playClickSoundForDropId = useCallback(
    (dropId?: string) => {
      const { click, clickVolume } = revealSoundUrlsForDropId(dropId);
      const clickUrl = pickRandomSoundUrl(click);
      const generation = assetsGenerationRef.current;
      const isActive = () => assetsGenerationRef.current === generation;
      void ensureSoundReady().then(() => {
        if (!isActive()) return;
        void soundPlayer.playSound(clickUrl, clickVolume, isActive);
        scheduleCardMotionSoundPreloadForDropId(dropId);
      });
    },
    [ensureSoundReady, revealSoundUrlsForDropId, scheduleCardMotionSoundPreloadForDropId],
  );

  const preloadRevealAssetsForPackMedia = useCallback(
    (dropId?: string, packMediaId?: number) => {
      preloadRevealSounds(dropId);
      if (usesAssetGatedRevealForDropId(dropId)) {
        if (usesInteractiveCardPackRevealForDropId(dropId)) {
          preloadInteractiveCardPackRevealPackAssetsForDropId(dropId, packMediaId);
        }
        return;
      }
      preloadBoxFrames(1, revealClickMaxForDropId(dropId), dropId);
      preloadBoxFrames(revealAutoplayStartForDropId(dropId), revealFrameCountForDropId(dropId), dropId);
    },
    [
      preloadBoxFrames,
      preloadInteractiveCardPackRevealPackAssetsForDropId,
      preloadRevealSounds,
      revealAutoplayStartForDropId,
      revealClickMaxForDropId,
      revealFrameCountForDropId,
      usesAssetGatedRevealForDropId,
      usesInteractiveCardPackRevealForDropId,
    ],
  );

  const clearRevealVideos = useCallback(() => {
    videoPreloadKeyRef.current = '';
    if (videoPreloadRootRef.current) {
      releasePreloadVideos(videoPreloadRootRef.current);
    }
  }, []);

  const resetRevealAssets = useCallback(() => {
    assetsGenerationRef.current += 1;
    soundPreloadTimersRef.current.forEach(timer => window.clearTimeout(timer));
    soundPreloadTimersRef.current.clear();
    boxFramePreloadImagesRef.current.forEach(image => {
      image.onload = null;
      image.onerror = null;
      image.src = '';
    });
    preloadedBoxFramesRef.current = new Set();
    boxFramePreloadImagesRef.current = new Map();
    preloadedInteractivePackKeysRef.current.clear();
    clearPonchoDrifellaImageCache(ponchoImageCacheRef.current);
    clearRevealVideos();
    if (videoPreloadRootRef.current) {
      videoPreloadRootRef.current.remove();
      videoPreloadRootRef.current = null;
    }
  }, [clearRevealVideos]);

  useEffect(() => resetRevealAssets, [resetRevealAssets]);

  return {
    dropRevealIsAnimated,
    revealFrameCountForDropId,
    revealClickMaxForDropId,
    revealAutoplayStartForDropId,
    revealMediaStartForDropId,
    revealRendererForDropId,
    usesInteractiveCardPackRevealForDropId,
    usesClearCard3dRevealForDropId,
    usesMiNotePack3dRevealForDropId,
    usesAssetGatedRevealForDropId,
    resolveInteractiveCardPackMediaIdForBox,
    revealSoundUrlsForDropId,
    boxImageForDropId,
    boxAspectRatioForDropId,
    revealFrameSequenceForDropId,
    revealMediaBaseForDropId,
    preloadBoxFrames,
    preloadRevealVideos,
    prepareRevealResult,
    preloadInteractiveCardPackRevealPackAssetsForDropId,
    preloadRevealAssetsForPackMedia,
    ensureSoundReady,
    playClickSoundForDropId,
    playRevealSoundForDropId,
    playCardMotionSoundForDropId,
    clearRevealVideos,
    resetRevealAssets,
    ponchoImageCacheRef,
  };
}

export type RevealAssets = ReturnType<typeof useRevealAssets>;
