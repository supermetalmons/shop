import { joinDropAssetUrl } from '../../../lib/dropContent';
import { getMediaIdForFigureId } from '../../../lib/figureMediaMap';
import { preloadRevealFrames } from '../../../lib/revealFrameSequence';
import { calcRevealTargetRectInViewport } from '../layout';
import { DEFAULT_BOX_SOUND_CLICK_URL, DEFAULT_BOX_SOUND_REVEAL_URL } from '../sounds';
import type { RevealRenderer } from './types';

function releaseVideos(root: HTMLDivElement) {
  root.querySelectorAll('video').forEach(video => {
    video.pause();
    video.removeAttribute('src');
    video.querySelectorAll('source').forEach(source => source.removeAttribute('src'));
    video.load();
  });
  root.replaceChildren();
}

function scheduleIdle(callback: () => void) {
  if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
    const handle = window.requestIdleCallback(callback, { timeout: 1500 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(callback, 750);
  return () => window.clearTimeout(handle);
}

export function createFrameAssets() {
  let loaded = new Set<string>();
  let pending = new Map<string, HTMLImageElement>();
  let root: HTMLDivElement | undefined;
  let videoKey = '';
  let cancelIdle: (() => void) | undefined;

  function clearVideos() {
    videoKey = '';
    if (root) releaseVideos(root);
  }

  function preloadVideos(baseUrl: string | undefined, mediaIds: number[]) {
    if (typeof document === 'undefined' || !baseUrl) return;
    const ids = [...new Set(mediaIds.filter(id => Number.isFinite(id) && id > 0))];
    const key = `${baseUrl}|${ids.join(',')}`;
    if (!ids.length || videoKey === key) return;
    if (!root) {
      root = document.createElement('div');
      root.dataset.revealVideoPreload = 'true';
      root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none';
      document.body.appendChild(root);
    }
    clearVideos();
    videoKey = key;
    for (const id of ids) {
      const mov = joinDropAssetUrl(baseUrl, `${id}.mov`);
      const webm = joinDropAssetUrl(baseUrl, `${id}.webm`);
      if (!mov || !webm) continue;
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.setAttribute('aria-hidden', 'true');
      for (const [src, type] of [[mov, 'video/quicktime; codecs="hvc1"'], [webm, 'video/webm']]) {
        const source = document.createElement('source');
        source.src = src;
        source.type = type;
        video.appendChild(source);
      }
      root.appendChild(video);
      video.load();
    }
  }

  return {
    preloadVideos, clearVideos,
    onIdle(run: () => void) {
      cancelIdle?.();
      const cancel = () => {
        if (cancelIdle !== cancel) return;
        cancelIdle = undefined;
        stop();
      };
      cancelIdle = cancel;
      const stop = scheduleIdle(() => {
        if (cancelIdle !== cancel) return;
        cancelIdle = undefined;
        run();
      });
      return cancel;
    },
    preloadFrames(sequence: Parameters<typeof preloadRevealFrames>[0], from: number, to: number) {
      if (typeof window !== 'undefined') preloadRevealFrames(sequence, loaded, pending, from, to);
    },
    reset() {
      cancelIdle?.();
      pending.forEach(image => {
        image.onload = null;
        image.onerror = null;
        image.src = '';
      });
      loaded = new Set();
      pending = new Map();
      clearVideos();
      root?.remove();
      root = undefined;
    },
  };
}

export const framesRenderer: RevealRenderer = {
  view: 'frames',
  playback: {
    canAdvance(overlay, { reveal }) {
      return overlay.phase === 'ready' && !overlay.autoOpening &&
        (reveal.mode !== 'animated' || overlay.frame < (reveal.frameTiming?.frameCount ?? 1));
    },
    step(action, overlay, { reveal }) {
      const { frameCount = 1, clickMax = 1, autoplayStart = 1, mediaStart = 1 } = reveal.frameTiming ?? {};
      const results = Boolean(overlay.revealedIds?.length);
      if (action === 'tick') {
        if (!overlay.autoOpening) return;
        const frame = Math.min(overlay.frame + 1, frameCount);
        return { frame, autoOpening: frame < frameCount, phase: results && frame >= mediaStart ? 'revealed' : overlay.phase };
      }
      if (overlay.phase !== 'ready' || overlay.autoOpening) return;
      if (action === 'fast-forward') return results ? { autoOpening: true, hasRevealAttempted: true } : undefined;
      if (reveal.mode !== 'animated') return { hasRevealAttempted: true };
      const frame = overlay.frame < clickMax ? overlay.frame + 1
        : overlay.frame === clickMax && results ? autoplayStart : overlay.frame;
      return { frame, hasRevealAttempted: true, autoOpening: results && frame === autoplayStart && frame !== overlay.frame };
    },
  },
  target: (viewport, ratio) => calcRevealTargetRectInViewport(ratio, viewport),
  sounds: () => ({ click: [DEFAULT_BOX_SOUND_CLICK_URL], reveal: DEFAULT_BOX_SOUND_REVEAL_URL }),
  preload({ resources, content, stage }) {
    const { frameTiming, frameSequence, mode } = content.reveal;
    if (typeof window === 'undefined' || mode !== 'animated' || !frameTiming) return;
    const { clickMax, autoplayStart, frameCount } = frameTiming;
    const { preloadFrames } = resources.frames;
    if (stage !== 'visible') preloadFrames(frameSequence, 1, clickMax);
    const autoplay = () => preloadFrames(frameSequence, autoplayStart, frameCount);
    if (stage === 'initial') return resources.frames.onIdle(autoplay);
    autoplay();
  },
  release: resources => resources.frames.clearVideos(),
  prepareResult({ resources, plan: { content }, drop, revealedIds }) {
    if (content.figures.revealPresentation !== 'videos') return;
    const ids = revealedIds.map(id => getMediaIdForFigureId(id, drop.figureMedia)).filter((id): id is number => Boolean(id));
    resources.frames.preloadVideos(content.figures.revealVideoBaseUrl, ids);
  },
  dismissal({ overlay, content, escape, pending, locked }) {
    if (escape) return 'close';
    const results = Boolean(overlay.revealedIds?.length);
    if (results && content.reveal.mode === 'animated' && overlay.frame < (content.reveal.frameTiming?.frameCount ?? 1)) {
      return 'fast-forward';
    }
    return (overlay.hasRevealAttempted && pending) || (results && locked) ? 'wait' : 'close';
  },
};
