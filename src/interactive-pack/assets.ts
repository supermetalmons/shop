import { getDrifCardAssetSources, type DrifCardConfig } from '../drifCards.ts';
import { PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE, type InteractiveCardPackRevealSequence } from '../lib/interactiveCardPackReveal.ts';
import type { ImagePreload, PonchoDrifellaImageCache } from './imageCache.ts';

const RETRY_DELAY_MS = 180;
const MAX_RETRY_DELAY_MS = 2_880;
const PRELOAD_PAUSE_MS = 48;
const resident = { mode: 'resident', priority: 'high' } as const;

export function preloadPonchoDrifellaImageSources(
  sources: readonly string[],
  cache: PonchoDrifellaImageCache,
  options?: ImagePreload,
) {
  for (const src of sources) void cache.load(src, options).catch(() => undefined);
}

export function preloadPonchoDrifellaPackAssets(
  cache: PonchoDrifellaImageCache,
  options?: ImagePreload,
  sequence = PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE,
) {
  preloadPonchoDrifellaImageSources(sequence.allPackFrameUrls, cache, options);
}

export function preloadPonchoDrifellaCardAssets(
  card: DrifCardConfig | undefined,
  cache: PonchoDrifellaImageCache,
  options?: ImagePreload,
) {
  preloadPonchoDrifellaImageSources(getDrifCardAssetSources(card), cache, options);
}

export function releasePonchoDrifellaCardAssets(card: DrifCardConfig | undefined, cache: PonchoDrifellaImageCache) {
  cache.release(getDrifCardAssetSources(card));
}

export function arePonchoDrifellaCardAssetsReady(card: DrifCardConfig | undefined, cache: PonchoDrifellaImageCache) {
  return getDrifCardAssetSources(card).every(cache.ready);
}

function wait(signal: AbortSignal, ms: number, afterPaint = false) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    let frame: number | undefined;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const finish = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      globalThis.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve(!signal.aborted);
    };
    const start = () => {
      frame = undefined;
      timer = globalThis.setTimeout(finish, ms);
    };
    signal.addEventListener('abort', finish, { once: true });
    if (afterPaint && typeof window !== 'undefined') frame = window.requestAnimationFrame(start);
    else start();
  });
}

async function retryLoad(load: () => Promise<void>, signal: AbortSignal) {
  let delay = RETRY_DELAY_MS;
  while (!signal.aborted) {
    try {
      await load();
      return true;
    } catch {
      if (!await wait(signal, delay)) return false;
      delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
    }
  }
  return false;
}

export async function loadProgressively(
  sources: readonly string[],
  cache: PonchoDrifellaImageCache,
  signal: AbortSignal,
  shouldPause?: () => boolean,
) {
  for (const src of sources) {
    while (!signal.aborted && shouldPause?.()) {
      if (!await wait(signal, PRELOAD_PAUSE_MS)) return false;
    }
    if (cache.ready(src)) continue;
    if (!await retryLoad(() => cache.load(src, resident), signal)) return false;
    if (!await wait(signal, 0, true)) return false;
  }
  return true;
}

export function preloadPlayerFrames(
  cache: PonchoDrifellaImageCache,
  sequence: InteractiveCardPackRevealSequence,
  signal: AbortSignal,
  options: {
    prepareAutoplay: boolean;
    shouldPause: () => boolean;
    onOpeningReady: () => void;
    onAutoplayReady: () => void;
    onInitialReady: () => void;
  },
) {
  const { openingResidentFrameUrls, autoplayResidentFrameUrls, initialFrameUrl } = sequence;
  preloadPonchoDrifellaPackAssets(cache, { mode: 'warm', priority: 'low' }, sequence);

  function prepare(sources: readonly string[], onReady: () => void) {
    if (sources.every(cache.ready)) return;
    void loadProgressively(sources, cache, signal, options.shouldPause).then(() => {
      if (!signal.aborted) onReady();
    });
  }

  prepare(openingResidentFrameUrls, options.onOpeningReady);
  if (options.prepareAutoplay) prepare(autoplayResidentFrameUrls, options.onAutoplayReady);
  if (!cache.ready(initialFrameUrl)) {
    void retryLoad(() => cache.load(initialFrameUrl, resident), signal).then(() => {
      if (!signal.aborted) options.onInitialReady();
    });
  }
}
