import { isDropFamily } from '../../config/deployment';
import {
  usesClearCard3dRevealFlow,
  usesInteractiveCardPackRevealFlow,
  type DropRevealRenderer,
} from '../../config/dropsExtraContent';
import type { DrifCardConfig } from '../../drifCards';
import { clearCardModelUrl } from '../../lib/clearCardModels';
import { getInteractiveCardPackCardByFigureId } from '../../lib/interactiveCardPackReveal';
import type { InventoryItem } from '../../types';

export type CardViewer =
  | { mode: 'clear-pack'; dropId: string }
  | { mode: 'clear-card'; dropId: string; figureId: number }
  | { mode: 'poncho-card'; dropId: string; figureId: number; card: DrifCardConfig };

export function resolveItemViewer(
  { kind, dropId, dudeId }: Pick<InventoryItem, 'kind' | 'dropId' | 'dudeId'>,
  renderer: DropRevealRenderer,
): CardViewer | { mode: 'preorder' } | null {
  if (kind === 'preorder') return { mode: 'preorder' };
  if (kind === 'box') return usesClearCard3dRevealFlow(renderer) ? { mode: 'clear-pack', dropId } : null;
  if (kind !== 'dude' || typeof dudeId !== 'number') return null;
  if (usesClearCard3dRevealFlow(renderer) && clearCardModelUrl(dudeId)) {
    return { mode: 'clear-card', dropId, figureId: dudeId };
  }
  if (usesInteractiveCardPackRevealFlow(renderer) || isDropFamily(dropId, 'mi_note_cards')) {
    const card = getInteractiveCardPackCardByFigureId(dropId, dudeId);
    if (card) return { mode: 'poncho-card', dropId, figureId: dudeId, card };
  }
  return null;
}
