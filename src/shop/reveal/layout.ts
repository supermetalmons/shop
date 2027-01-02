import type { CSSProperties } from 'react';
import type { RevealPlan } from './renderers/types';
import {
  getRevealOverlayViewport as getOverlayViewport,
  INTERACTIVE_CARD_CLOSEUP_MAX_HEIGHT_RATIO,
  INTERACTIVE_CARD_CLOSEUP_MAX_WIDTH_RATIO,
  revealOverlayStyleVars,
  sameRevealOverlayRect,
  offsetRevealOverlayRectForViewport
} from '../../lib/revealOverlayLayout';
import type { ImageViewerSize, OverlayRect, RevealOverlayState, RevealOverlayCloseMode } from './types';
import { getInventoryMediaImage, getInventoryRevealRect } from '../../lib/inventoryMediaRect';

export function closeModeForOverlay(overlay: RevealOverlayState): RevealOverlayCloseMode {
  const { viewerMode, sourceElement, originSourceRect, originViewport, originRect, targetRect } = overlay;
  if (!viewerMode || !sourceElement?.isConnected || !originSourceRect || sameRevealOverlayRect(originRect, targetRect)) return 'fade';
  if (originViewport && !sameRevealOverlayRect(originViewport, getOverlayViewport())) return 'fade';
  const current = getInventoryRevealRect(sourceElement);
  return (['left', 'top', 'width', 'height'] as const).every(key => Math.abs(originSourceRect[key] - current[key]) <= 1)
    ? 'return' : 'fade';
}

export function calcInteractiveCardViewerTargetRectInViewport(
  viewport = getOverlayViewport(),
): OverlayRect {
  const aspectRatio = 5 / 7;
  const width = Math.max(1, Math.min(
    viewport.width * INTERACTIVE_CARD_CLOSEUP_MAX_WIDTH_RATIO,
    viewport.height * INTERACTIVE_CARD_CLOSEUP_MAX_HEIGHT_RATIO * aspectRatio,
  ));
  const height = width / aspectRatio;
  return offsetRevealOverlayRectForViewport({
    left: (viewport.width - width) / 2,
    top: (viewport.height - height) / 2,
    width,
    height,
  }, viewport);
}

function calcRevealTargetRect(viewportWidth: number, viewportHeight: number, aspectRatio: number): OverlayRect {
  const maxWidth = viewportWidth * 0.65;
  const maxHeight = viewportHeight * 0.43;
  const safeAspectRatio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  const width = Math.max(1, Math.floor(Math.min(maxWidth, maxHeight * safeAspectRatio)));
  const height = Math.max(1, Math.floor(width / safeAspectRatio));
  const lift = Math.round(height * 0.42);
  return {
    left: Math.round((viewportWidth - width) / 2),
    top: Math.max(16, Math.round((viewportHeight - height) / 2) - lift),
    width,
    height,
  };
}

function calcReceiptViewerTargetRect(
  viewportWidth: number,
  viewportHeight: number,
  aspectRatio: number,
  size: ImageViewerSize = 'receipt',
): OverlayRect {
  const safeAspectRatio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  const figureSize = size === 'shipment-figure';
  const maxWidth =
    figureSize
      ? Math.min(viewportWidth * 0.86, 760)
      : size === 'shipment'
        ? Math.min(viewportWidth * 0.82, 640)
        : Math.min(viewportWidth * 0.84, 620);
  const maxHeight =
    figureSize
      ? Math.min(viewportHeight * 0.72, 660)
      : size === 'shipment'
        ? Math.min(viewportHeight * 0.72, 640)
        : Math.min(viewportHeight * 0.78, 760);
  let width = Math.max(1, Math.floor(Math.min(maxWidth, maxHeight * safeAspectRatio)));
  let height = Math.max(1, Math.floor(width / safeAspectRatio));
  if (height > maxHeight) {
    height = Math.max(1, Math.floor(maxHeight));
    width = Math.max(1, Math.floor(height * safeAspectRatio));
  }
  return {
    left: Math.round((viewportWidth - width) / 2),
    top: Math.max(16, Math.round((viewportHeight - height) / 2)),
    width,
    height,
  };
}

export function calcReceiptViewerTargetRectInViewport(
  aspectRatio: number,
  size: ImageViewerSize = 'receipt',
  viewport = getOverlayViewport(),
): OverlayRect {
  return offsetRevealOverlayRectForViewport(
    calcReceiptViewerTargetRect(viewport.width, viewport.height, aspectRatio, size),
    viewport,
  );
}

export function calcRevealTargetRectInViewport(aspectRatio: number, viewport = getOverlayViewport()): OverlayRect {
  return offsetRevealOverlayRectForViewport(calcRevealTargetRect(viewport.width, viewport.height, aspectRatio), viewport);
}

export function getRenderedImagePreview(root: HTMLElement, fallback?: string): { src?: string; aspectRatio?: number; } {
  const image = getInventoryMediaImage(root);
  const src = String(image?.currentSrc || image?.src || '').trim();
  const naturalAspectRatio =
    image && image.naturalWidth > 0 && image.naturalHeight > 0
      ? image.naturalWidth / image.naturalHeight
      : undefined;
  return { src: src || fallback, aspectRatio: naturalAspectRatio };
}

export function revealGeometry(
  { renderer, content }: RevealPlan,
  origin?: OverlayRect | null,
  aspectRatio = content.box.aspectRatio,
  size?: ImageViewerSize,
) {
  const targetRect = renderer.target(getOverlayViewport(), aspectRatio, size);
  const originRect = origin ? (renderer.origin?.(origin, targetRect, aspectRatio) ?? origin) : targetRect;
  return { originRect, targetRect };
}

export function findInventoryElement(id: string) {
  if (typeof document === 'undefined') return null;
  const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
  return document.querySelector<HTMLElement>(`[data-inventory-id="${safeId}"]`);
}

export function overlayStyle({ renderer }: RevealPlan, overlay: RevealOverlayState, mode: RevealOverlayCloseMode):
  CSSProperties & Partial<Record<`--${string}`, string>> {
  const style = renderer.style?.(overlay) ?? revealOverlayStyleVars(overlay);
  return mode === 'fade' ? {
    ...style,
    '--reveal-close-transform': 'none',
    '--reveal-close-opacity': '0',
    '--reveal-close-transition': 'transform 220ms ease, opacity 220ms ease',
    '--receipt-return-outline-color': 'transparent',
  } : style;
}
