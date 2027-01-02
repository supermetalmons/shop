import { dropPolicy } from '../../../config/dropsExtraContent';
import { preloadDrifCardVisualAssets } from '../../../lib/drifCardVisualAssets';
import {
  getInteractiveCardPackCardByFigureId,
  getInteractiveCardPackCardsByFigureIds,
  getInteractiveCardPackRevealFigureIds,
  getInteractiveCardPackRevealSequenceForDropId,
  normalizeInteractiveCardPackMediaId,
  selectInteractiveCardPackRevealCardIdForDrop,
} from '../../../lib/interactiveCardPackReveal';
import { interactiveCardPackRevealSoundUrlsForDropId } from '../../../lib/interactiveCardPackRevealSounds';
import {
  clearPonchoDrifellaImageCache,
  createPonchoDrifellaImageCache,
  preloadPonchoDrifellaCardAssets,
  preloadPonchoDrifellaImageSources,
  preloadPonchoDrifellaPackAssets,
} from '../../../lib/ponchoDrifellaReveal';
import {
  calcContainedMediaRect,
  calcPonchoDrifellaRevealTargetRectInViewport,
  ponchoDrifellaRevealOverlayStyleVars,
} from '../../../lib/revealOverlayLayout';
import type { InventoryItem } from '../../../types';
import { calcInteractiveCardViewerTargetRectInViewport } from '../layout';
import { framesRenderer } from './frames';
import { packMediaId, waitForAnimation } from './pack';
import type { ItemViewer, RevealRenderer } from './types';

const warm = { mode: 'warm', priority: 'low' } as const;

export function createInteractiveAssets() {
  const cache = createPonchoDrifellaImageCache();
  const packs = new Set<string>();
  return {
    cache,
    preload(dropId: string, id?: number) {
      const mediaId = normalizeInteractiveCardPackMediaId(id);
      if (mediaId === undefined && dropPolicy(dropId).reveal?.packFrames === 'by_media_id') return;
      const sequence = getInteractiveCardPackRevealSequenceForDropId(dropId, mediaId);
      if (packs.has(sequence.packBaseUrl)) return;
      packs.add(sequence.packBaseUrl);
      preloadPonchoDrifellaPackAssets(cache, warm, sequence);
    },
    reset() {
      packs.clear();
      clearPonchoDrifellaImageCache(cache);
    },
  };
}

export function cardViewer({ kind, dropId, dudeId }: InventoryItem): ItemViewer | null {
  if (kind !== 'dude' || typeof dudeId !== 'number') return null;
  const card = getInteractiveCardPackCardByFigureId(dropId, dudeId);
  return card ? {
    mode: 'poncho-card', cards: [card], preload: () => preloadDrifCardVisualAssets(card),
  } : null;
}

export const cardRenderer: RevealRenderer = {
  view: 'card',
  target: calcInteractiveCardViewerTargetRectInViewport,
  origin: (origin, target) => calcContainedMediaRect(origin, target.width / Math.max(1, target.height)),
  style: overlay => ponchoDrifellaRevealOverlayStyleVars({ ...overlay, mode: 'poncho-card' }),
  dismissal: () => 'close',
};

export const interactivePackRenderer: RevealRenderer = {
  view: 'interactivePack',
  target: calcPonchoDrifellaRevealTargetRectInViewport,
  style: overlay => ponchoDrifellaRevealOverlayStyleVars({ ...overlay, cardCount: overlay.cards?.length || undefined }),
  dismissal: waitForAnimation,
  packMediaId,
  itemViewer: cardViewer,
  sounds: interactiveCardPackRevealSoundUrlsForDropId,
  preload({ resources, dropId, packMediaId }) {
    resources.interactive.preload(dropId, packMediaId);
  },
  prepareResult({ resources, plan, drop, revealedIds }) {
    const selected = selectInteractiveCardPackRevealCardIdForDrop(drop, revealedIds);
    const ids = getInteractiveCardPackRevealFigureIds(drop, revealedIds, selected);
    const cards = getInteractiveCardPackCardsByFigureIds(drop.dropId, ids);
    if (revealedIds.length && !cards.length) {
      return { fallback: { ...plan, renderer: missingCardRenderer } };
    }
    for (const card of cards) preloadPonchoDrifellaCardAssets(card, resources.interactive.cache, warm);
    return { cards };
  },
};

const missingCardRenderer: RevealRenderer = {
  view: framesRenderer.view,
  playback: framesRenderer.playback,
  target: interactivePackRenderer.target,
  style: interactivePackRenderer.style,
  sounds: interactivePackRenderer.sounds,
  dismissal: ({ overlay, locked }) =>
    overlay.phase === 'revealed' && !overlay.autoOpening && !locked ? 'close' : 'wait',
  preload({ resources, content }) {
    const frames = content.reveal.frameSequence?.frames;
    if (frames) preloadPonchoDrifellaImageSources(frames, resources.interactive.cache, warm);
  },
};
