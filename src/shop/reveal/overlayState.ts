import { sameRevealOverlayRect, type RevealOverlayViewport } from '../../lib/revealOverlayLayout';
import type { InventoryItem, PendingOpenBox } from '../../types';
import { applyRevealRequestRetry, resolveRevealOverlayPhaseAfterReveal } from '../reveal';
import type { PreparedReveal, RevealPlan } from './renderers/types';
import type { RevealOverlayCloseMode, RevealOverlayState } from './types';

export type Presentation = {
  generation: number;
  overlay: RevealOverlayState;
  plan: RevealPlan;
  inventory: InventoryItem[];
  pendingOpenBoxes: PendingOpenBox[];
} & ({ stage: 'entering' | 'active' } | { stage: 'closing'; mode: RevealOverlayCloseMode });

export type RevealResult = PreparedReveal & { revealedIds: number[] };

export type OverlayEvent =
  | { type: 'activate' | 'dismiss' | 'ready' | 'advance' | 'fast-forward' | 'tick' }
  | { type: 'close'; mode: RevealOverlayCloseMode }
  | { type: 'resize'; viewport: RevealOverlayViewport }
  | { type: 'identity'; packMediaId: number; name?: string; image?: string }
  | { type: 'retry'; generation: number; boxAssetId: string; dropId: string }
  | { type: 'result'; result: RevealResult };

export function transitionOverlay(view: Presentation, event: OverlayEvent): Presentation | null {
  if (event.type === 'dismiss') return null;
  if (view.stage === 'closing') return view;
  const { overlay, plan } = view;
  const update = (changes: Partial<RevealOverlayState>, nextPlan = plan) =>
    ({ ...view, plan: nextPlan, overlay: { ...overlay, ...changes } });
  switch (event.type) {
    case 'activate':
      return view.stage === 'entering' ? { ...view, stage: 'active' } : view;
    case 'close':
      return view.stage === 'entering' ? null : { ...view, stage: 'closing', mode: event.mode };
    case 'ready':
      return overlay.phase === 'preparing' ? update({ phase: 'ready' }) : view;
    case 'resize': {
      const ratio = overlay.viewerMode
        ? overlay.targetRect.width / Math.max(1, overlay.targetRect.height)
        : plan.content.box.aspectRatio;
      const targetRect = plan.renderer.target(event.viewport, ratio, overlay.imageViewerSize);
      return sameRevealOverlayRect(overlay.targetRect, targetRect) ? view : update({ targetRect });
    }
    case 'identity':
      return overlay.packMediaId ? view : update({
        packMediaId: event.packMediaId, name: event.name || overlay.name, image: event.image,
      });
    case 'advance':
    case 'fast-forward':
    case 'tick': {
      const changes = plan.renderer.playback?.step(event.type, overlay, plan.content);
      return changes ? update(changes) : view;
    }
    case 'retry': {
      const next = applyRevealRequestRetry(overlay, {
        status: 'retry', requestSession: event.generation, currentSession: view.generation,
        boxAssetId: event.boxAssetId, dropId: event.dropId,
      });
      return next && next !== overlay ? { ...view, overlay: next } : view;
    }
    case 'result': {
      const { revealedIds, cards, fallback: nextPlan = plan } = event.result;
      const { reveal } = nextPlan.content;
      return update({
        phase: resolveRevealOverlayPhaseAfterReveal({
          currentPhase: overlay.phase, revealMode: reveal.mode, usesAssetGatedFlow: !nextPlan.renderer.playback,
          frame: overlay.frame, mediaStart: reveal.frameTiming?.mediaStart ?? 1, hasResults: revealedIds.length > 0,
        }),
        revealedIds,
        cards: overlay.cards ?? cards,
      }, nextPlan);
    }
  }
}
