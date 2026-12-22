import type { DropRevealMode } from '../../config/dropsExtraContent';
import type { InventoryItem, PendingOpenBox } from '../../types';
import { applyRevealRequestRetry, resolveRevealOverlayPhaseAfterReveal } from '../reveal';
import type { OverlayRect, RevealOverlayCloseMode, RevealOverlayState } from './types';

export type Presentation = {
  generation: number;
  overlay: RevealOverlayState;
  inventory: InventoryItem[];
  pendingOpenBoxes: PendingOpenBox[];
} & ({ stage: 'entering' | 'active' } | { stage: 'closing'; mode: RevealOverlayCloseMode });

export type RevealResult = {
  revealedIds: number[];
  revealMode: DropRevealMode;
  usesAssetGatedFlow: boolean;
  usesInteractiveCardPackFlow: boolean;
  interactiveRevealCardId?: number;
};

export type OverlayEvent =
  | { type: 'activate' | 'dismiss' | 'ready' | 'fast-forward' }
  | { type: 'close'; mode: RevealOverlayCloseMode }
  | { type: 'resize'; targetRect: OverlayRect }
  | { type: 'identity'; packMediaId: number; name?: string; image?: string }
  | { type: 'advance'; mode: DropRevealMode; clickMax: number; autoplayStart: number }
  | { type: 'retry'; generation: number; boxAssetId: string; dropId: string }
  | { type: 'result'; result: RevealResult; mediaStart: number }
  | { type: 'tick'; frameCount: number; mediaStart: number };

export function transitionOverlay(view: Presentation, event: OverlayEvent): Presentation | null {
  if (event.type === 'dismiss') return null;
  if (view.stage === 'closing') return view;
  const { overlay } = view;
  const update = (changes: Partial<RevealOverlayState>) => ({ ...view, overlay: { ...overlay, ...changes } });
  switch (event.type) {
    case 'activate':
      return view.stage === 'entering' ? { ...view, stage: 'active' } : view;
    case 'close':
      return view.stage === 'entering' ? null : { ...view, stage: 'closing', mode: event.mode };
    case 'ready':
      return overlay.phase === 'preparing' ? update({ phase: 'ready' }) : view;
    case 'resize':
      return update({ targetRect: event.targetRect });
    case 'identity':
      return overlay.packMediaId ? view : update({
        packMediaId: event.packMediaId, name: event.name || overlay.name, image: event.image,
      });
    case 'advance': {
      if (overlay.phase !== 'ready' || overlay.autoOpening) return view;
      if (event.mode !== 'animated') return update({ hasRevealAttempted: true, advanceClicks: 0 });
      const results = Boolean(overlay.revealedIds?.length);
      const frame = overlay.frame < event.clickMax ? overlay.frame + 1
        : overlay.frame === event.clickMax && results ? event.autoplayStart : overlay.frame;
      const autoplay = results && frame === event.autoplayStart && frame !== overlay.frame;
      return update({ frame, hasRevealAttempted: true, advanceClicks: 0, ...(autoplay && { autoOpening: true, autoMode: 'normal' }) });
    }
    case 'retry': {
      const next = applyRevealRequestRetry(overlay, {
        status: 'retry', requestSession: event.generation, currentSession: view.generation,
        boxAssetId: event.boxAssetId, dropId: event.dropId,
      });
      return next && next !== overlay ? { ...view, overlay: next } : view;
    }
    case 'result': {
      const { revealedIds, usesInteractiveCardPackFlow, interactiveRevealCardId, revealMode, usesAssetGatedFlow } = event.result;
      const hasResults = revealedIds.length > 0;
      return update({
        phase: resolveRevealOverlayPhaseAfterReveal({
          currentPhase: overlay.phase, revealMode, usesAssetGatedFlow, frame: overlay.frame, mediaStart: event.mediaStart, hasResults,
        }),
        revealedIds,
        interactiveRevealCardId: usesInteractiveCardPackFlow && hasResults
          ? overlay.interactiveRevealCardId ?? interactiveRevealCardId : undefined,
      });
    }
    case 'fast-forward':
      return overlay.autoOpening || overlay.phase !== 'ready' || !overlay.revealedIds?.length ? view
        : update({ autoOpening: true, autoMode: 'fast', hasRevealAttempted: true, advanceClicks: 0 });
    case 'tick': {
      if (!overlay.autoOpening) return view;
      const frame = Math.min(overlay.frame + 1, event.frameCount);
      return update({
        frame,
        phase: overlay.revealedIds?.length && frame >= event.mediaStart ? 'revealed' : overlay.phase,
        ...(frame >= event.frameCount && { autoOpening: false, autoMode: undefined }),
      });
    }
  }
}
