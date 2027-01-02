import { clearCardModelIdFromRevealResult, clearCardModelUrl } from '../../../lib/clearCardModels';
import { interactiveCardPackRevealSoundUrlsForDropId } from '../../../lib/interactiveCardPackRevealSounds';
import {
  calcClearCardRevealTargetRect,
  calcContainedMediaRevealOriginRect,
  offsetRevealOverlayRectForViewport,
} from '../../../lib/revealOverlayLayout';
import { waitForAnimation } from './pack';
import type { RevealRenderer } from './types';

export const clearCardRenderer: RevealRenderer = {
  view: 'clearCard',
  freezePage: true,
  allowEarlyInteraction: true,
  target: viewport => offsetRevealOverlayRectForViewport(
    calcClearCardRevealTargetRect(viewport.width, viewport.height), viewport,
  ),
  origin: calcContainedMediaRevealOriginRect,
  dismissal: waitForAnimation,
  sounds: interactiveCardPackRevealSoundUrlsForDropId,
  itemViewer({ kind, dudeId }) {
    if (kind === 'box') return { mode: 'clear-pack' };
    if (kind !== 'dude' || typeof dudeId !== 'number' || !clearCardModelUrl(dudeId)) return null;
    return { mode: 'clear-card', revealedIds: [dudeId] };
  },
  prepareResult({ revealedIds }) {
    if (clearCardModelIdFromRevealResult(revealedIds) === undefined) {
      return { retryMessage: 'The revealed Clear Card is unavailable. Tap the pack to retry.' };
    }
  },
};
