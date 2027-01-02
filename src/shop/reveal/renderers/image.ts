import { calcContainedMediaRevealOriginRect } from '../../../lib/revealOverlayLayout';
import { calcReceiptViewerTargetRectInViewport } from '../layout';
import type { RevealRenderer } from './types';

export const imageRenderer: RevealRenderer = {
  view: 'image',
  target: (viewport, ratio, size) => calcReceiptViewerTargetRectInViewport(ratio, size, viewport),
  origin: calcContainedMediaRevealOriginRect,
  dismissal: () => 'close',
  returnComplete(overlay, event) {
    const outline = overlay.imageViewerSize === 'receipt'
      ? event.currentTarget.querySelector<HTMLImageElement>('img.receipt-viewer-overlay__image:not([hidden])')
      : null;
    return outline ? event.propertyName === 'box-shadow' && event.target === outline
      : event.target === event.currentTarget && event.propertyName === 'transform';
  },
};
