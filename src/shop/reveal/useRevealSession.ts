import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type TransitionEvent } from 'react';
import { usesMiNotePack3dRevealFlow } from '../../config/dropsExtraContent';
import { useOverlayScrollLock } from '../../hooks/useOverlayScrollLock';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import { getRevealOverlayViewport as getOverlayViewport, sameRevealOverlayRect, toRevealOverlayRect } from '../../lib/revealOverlayLayout';
import type { InventoryItem } from '../../types';
import { calcInteractiveCardViewerTargetRectInViewport, calcReceiptViewerTargetRectInViewport, calcRevealTargetRectForRendererInViewport } from './layout';
import { createRevealSession, type RevealSessionOptions } from './revealSession';
import { REVEAL_CLOSE_FALLBACK_MS } from './sounds';
import type { ViewerOverlayInput } from './types';

export function useRevealSession(options: RevealSessionOptions) {
  const [session] = useState(() => createRevealSession(options));
  const { view, startOpenLoading, request } = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  useLayoutEffect(() => { session.sync(options); });
  useLayoutEffect(() => session.dispose, [session]);
  useEffect(session.flush, [session, options.owner, options.suspended]);

  const { assets, walletModalVisible, receiptTransferOpen } = options;
  const {
    revealRendererForDropId, boxAspectRatioForDropId, revealFrameCountForDropId, revealMediaStartForDropId,
  } = assets;
  const revealOverlay = view?.overlay ?? null;
  const revealOverlayClosing = view?.stage === 'closing';
  const revealOverlayCloseMode = view?.stage === 'closing' ? view.mode : 'return';
  const key = view?.generation ?? session.commands.getSessionGeneration();
  const callbacks = useMemo(() => session.forPresentation(key), [session, key]);
  const { finalizeRevealOverlayDismissal } = callbacks;

  const sourceElement = revealOverlay?.sourceElement;
  const hideSource = !revealOverlayClosing || revealOverlayCloseMode === 'return';
  useLayoutEffect(() => {
    if (!sourceElement || !hideSource) return;
    const visibility = sourceElement.style.getPropertyValue('visibility');
    const priority = sourceElement.style.getPropertyPriority('visibility');
    sourceElement.style.setProperty('visibility', 'hidden');
    return () => {
      if (visibility) sourceElement.style.setProperty('visibility', visibility, priority);
      else sourceElement.style.removeProperty('visibility');
    };
  }, [hideSource, sourceElement]);

  useLayoutEffect(() => {
    if (view?.stage === 'closing') {
      const timeout = window.setTimeout(finalizeRevealOverlayDismissal, REVEAL_CLOSE_FALLBACK_MS);
      return () => window.clearTimeout(timeout);
    }
    if (view?.stage !== 'entering') return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => session.transition(key, { type: 'activate' }));
    });
    return () => cancelAnimationFrame(frame);
  }, [session, key, view?.stage, finalizeRevealOverlayDismissal]);

  useEffect(() => {
    if (!revealOverlay?.autoOpening || revealOverlayClosing) return;
    const { dropId } = revealOverlay;
    const frameCount = revealFrameCountForDropId(dropId);
    const mediaStart = revealMediaStartForDropId(dropId);
    const timeout = window.setTimeout(() => session.transition(key, { type: 'tick', frameCount, mediaStart }), 30);
    return () => window.clearTimeout(timeout);
  }, [session, key, revealOverlay, revealOverlayClosing, revealFrameCountForDropId, revealMediaStartForDropId]);

  const freezePage = Boolean(revealOverlay && !revealOverlay.viewerMode &&
    (assets.usesClearCard3dRevealForDropId(revealOverlay.dropId) || usesMiNotePack3dRevealFlow(revealRendererForDropId(revealOverlay.dropId))));
  useOverlayScrollLock({
    active: Boolean(view), escapeEnabled: !walletModalVisible && !receiptTransferOpen, freezePage, onEscape: session.onEscape,
  });

  const open = Boolean(view);
  useEffect(() => {
    if (!open) return;
    let frame: number | undefined;
    const resize = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const overlay = session.commands.getCurrentOverlay();
        if (!overlay || !session.commands.isCurrent(key)) return;
        const viewport = getOverlayViewport();
        const { viewerMode, targetRect, dropId } = overlay;
        const target = viewerMode === 'poncho-card'
          ? calcInteractiveCardViewerTargetRectInViewport(viewport)
          : viewerMode === 'receipt-image'
            ? calcReceiptViewerTargetRectInViewport(targetRect.width / Math.max(1, targetRect.height), overlay.imageViewerSize, viewport)
            : calcRevealTargetRectForRendererInViewport(revealRendererForDropId(dropId), boxAspectRatioForDropId(dropId), viewport);
        if (!sameRevealOverlayRect(targetRect, target)) session.transition(key, { type: 'resize', targetRect: target });
      });
    };
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('orientationchange', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [session, key, open, boxAspectRatioForDropId, revealRendererForDropId]);

  const handleRevealOverlayTransitionEnd = useCallback(
    (evt: TransitionEvent<HTMLDivElement>) => {
      if (!revealOverlayClosing) return;
      const returningReceipt = revealOverlay?.viewerMode === 'receipt-image' &&
        revealOverlay.imageViewerSize === 'receipt' && revealOverlayCloseMode === 'return';
      const outlineImage = returningReceipt
        ? evt.currentTarget.querySelector<HTMLImageElement>('img.receipt-viewer-overlay__image:not([hidden])')
        : null;
      if (outlineImage) {
        if (evt.propertyName !== 'box-shadow' || evt.target !== outlineImage) return;
      } else {
        if (evt.target !== evt.currentTarget) return;
        const closingProperty = revealOverlay?.viewerMode && revealOverlayCloseMode === 'return' ? 'transform' : 'opacity';
        if (evt.propertyName !== closingProperty) return;
      }
      finalizeRevealOverlayDismissal();
    },
    [finalizeRevealOverlayDismissal, revealOverlay?.viewerMode, revealOverlay?.imageViewerSize, revealOverlayCloseMode, revealOverlayClosing],
  );

  const presentViewerOverlay = useCallback((input: ViewerOverlayInput, overrides?: { inventorySnapshot?: InventoryItem[] }) =>
    session.commands.presentRevealOverlay({
      originViewport: getOverlayViewport(),
      originSourceRect: input.sourceElement ? toRevealOverlayRect(getInventoryRevealRect(input.sourceElement)) : undefined,
      phase: 'revealed', frame: 1, advanceClicks: 0, hasRevealAttempted: true, autoOpening: false, ...input,
    }, overrides?.inventorySnapshot), [session]);

  return {
    ...session.commands, ...callbacks,
    revealOverlay, revealOverlayOpen: open,
    revealOverlayActive: view?.stage === 'active' || revealOverlayClosing,
    revealOverlayClosing, revealOverlayCloseMode,
    inventoryView: view?.inventory ?? options.inventory,
    pendingOpenBoxesView: view?.pendingOpenBoxes ?? options.pendingOpenBoxes,
    startOpenLoading, revealLoading: request?.id ?? null,
    presentViewerOverlay, handleRevealOverlayTransitionEnd,
  };
}
