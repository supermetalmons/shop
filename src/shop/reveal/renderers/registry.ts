import type { DropRevealRenderer } from '../../../config/dropsExtraContent';
import type { ResolvedDropContent } from '../../../lib/dropContent';
import type { RevealOverlayState } from '../types';
import { clearCardRenderer } from './clearCard';
import { framesRenderer } from './frames';
import { imageRenderer } from './image';
import { cardRenderer, interactivePackRenderer } from './interactivePack';
import { miNotePackRenderer } from './miNotePack';
import type { RevealPlan, RevealRenderer } from './types';

export const revealRenderers = {
  default: framesRenderer,
  interactive_card_pack: interactivePackRenderer,
  poncho_drifella: interactivePackRenderer,
  clear_card_3d: clearCardRenderer,
  mi_note_pack_3d: miNotePackRenderer,
} satisfies Record<DropRevealRenderer, RevealRenderer>;

const viewers = {
  'poncho-card': cardRenderer,
  'clear-card': clearCardRenderer,
  'clear-pack': clearCardRenderer,
  'mi-note-pack': miNotePackRenderer,
  'receipt-image': imageRenderer,
} satisfies Record<NonNullable<RevealOverlayState['viewerMode']>, RevealRenderer>;

export function planReveal(content: ResolvedDropContent, viewerMode?: RevealOverlayState['viewerMode']): RevealPlan {
  return { content, renderer: viewerMode ? viewers[viewerMode] : revealRenderers[content.reveal.renderer] };
}
