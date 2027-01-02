import { PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE } from './interactiveCardPackReveal.ts';
import type { PonchoDrifellaImageCache } from '../interactive-pack/imageCache.ts';

export { createPonchoDrifellaImageCache, type PonchoDrifellaImageCache } from '../interactive-pack/imageCache.ts';
export {
  preloadPonchoDrifellaCardAssets,
  preloadPonchoDrifellaImageSources,
  preloadPonchoDrifellaPackAssets,
  releasePonchoDrifellaCardAssets,
} from '../interactive-pack/assets.ts';
export {
  createPonchoDrifellaRevealPlayer,
  type PackView as PonchoDrifellaRevealPlayerViewState,
} from '../interactive-pack/player.ts';

export const PONCHO_DRIFELLA_REVEAL_FRAME_SEQUENCE = Object.freeze({
  ...PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE.revealFrameSequence,
  frames: [...PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE.revealFrameSequence.frames],
});

export function clearPonchoDrifellaImageCache(cache: PonchoDrifellaImageCache) {
  cache.clear();
}
