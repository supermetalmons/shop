import { useCallback } from 'react';
import { isDmxStripeDropId } from '../../../shared/ethereum/dmxStripe';
import { DMX_CARD_ASPECT_RATIO } from '../../../shared/fulfillmentProducts';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import { toRevealOverlayRect } from '../../lib/revealOverlayLayout';
import type { InventoryItem } from '../../types';
import type { ShopRevealOptions } from './contracts';
import { resolveItemViewer } from './itemViewer';
import { findInventoryElement, getRenderedImagePreview, revealGeometry } from './layout';
import { planReveal } from './renderers/registry';
import type { ImageViewerSize, ReceiptViewerImage, ReceiptViewerSource } from './types';
import type { useRevealSession } from './useRevealSession';

export function useItemViewers(
  { getDropContent, clearSelection, showToast }: Pick<ShopRevealOptions, 'getDropContent' | 'clearSelection' | 'showToast'>,
  { getCurrentOverlay, isPresentationLoading, presentViewerOverlay }: Pick<ReturnType<typeof useRevealSession>,
    'getCurrentOverlay' | 'isPresentationLoading' | 'presentViewerOverlay'>,
) {
  const openImageViewer = useCallback((
    item: ReceiptViewerSource,
    originRect?: DOMRect | null,
    options?: {
      aspectRatio?: number;
      size?: ImageViewerSize;
      unavailableMessage?: string;
      inventorySnapshot?: InventoryItem[];
      overlayId?: string;
      overlayName?: string;
      receiptImages?: ReceiptViewerImage[];
      adminIrlRedeemReceipt?: InventoryItem;
      allowMissingImage?: boolean;
      sourceElement?: HTMLElement | null;
    },
  ) => {
    if (getCurrentOverlay() || isPresentationLoading()) return false;
    if (typeof window === 'undefined') return false;
    const missingImage = options?.receiptImages?.length
      ? options.receiptImages.some((receiptImage) => !receiptImage.image)
      : !item.image;
    if (!options?.allowMissingImage && missingImage) {
      showToast(options?.unavailableMessage || 'Image unavailable');
      return false;
    }

    const preview = options?.sourceElement ? getRenderedImagePreview(options.sourceElement, item.image) : undefined;
    const aspectRatio =
      options?.aspectRatio && Number.isFinite(options.aspectRatio) && options.aspectRatio > 0
        ? options.aspectRatio
        : preview?.aspectRatio ?? (originRect && originRect.height > 0 && Number.isFinite(originRect.width / originRect.height)
          ? originRect.width / originRect.height
          : 1);
    const plan = planReveal(getDropContent(item.dropId), 'receipt-image');
    return presentViewerOverlay({
      ...revealGeometry(plan, originRect, aspectRatio, options?.size),
      id: options?.overlayId || item.id,
      dropId: item.dropId,
      name: options?.overlayName || item.name,
      image: item.image,
      viewerMode: 'receipt-image',
      imageViewerSize: options?.size || 'receipt',
      receiptImages: options?.receiptImages,
      adminIrlRedeemReceipt: options?.adminIrlRedeemReceipt,
      sourceElement: options?.sourceElement,
    }, { plan, inventorySnapshot: options?.inventorySnapshot });
  }, [
    getCurrentOverlay,
    getDropContent,
    isPresentationLoading,
    presentViewerOverlay,
    showToast,
  ]);

  const openReceiptImageViewerGroup = useCallback((
    items: readonly ReceiptViewerSource[],
    originRect?: DOMRect | null,
    options?: {
      inventorySnapshot?: InventoryItem[];
      allowPlaceholders?: boolean;
      adminIrlRedeemReceipt?: InventoryItem;
      sourceElement?: HTMLElement | null;
    },
  ) => {
    const receiptImages = items.filter((item) => item.id && item.dropId);
    const firstReceipt = receiptImages[0];
    if (!firstReceipt) return false;

    const preview = options?.sourceElement ? getRenderedImagePreview(options.sourceElement, firstReceipt.image) : undefined;
    const singleAspectRatio = preview?.aspectRatio ?? (
      originRect && originRect.height > 0 && Number.isFinite(originRect.width / originRect.height)
        ? originRect.width / originRect.height
        : 1);
    return openImageViewer(firstReceipt, originRect, {
      aspectRatio: singleAspectRatio * receiptImages.length,
      size: 'receipt',
      unavailableMessage: 'Receipt image unavailable',
      inventorySnapshot: options?.inventorySnapshot,
      overlayId: receiptImages.length === 1
        ? firstReceipt.id
        : `claimed-receipts-${firstReceipt.dropId}-${receiptImages.map((item) => item.id).join('-')}`,
      overlayName: receiptImages.length === 1 ? firstReceipt.name : 'Claimed receipts',
      receiptImages: receiptImages.map((item) => ({ key: item.id, name: item.name, image: item.image })),
      adminIrlRedeemReceipt:
        receiptImages.length === 1 && options?.adminIrlRedeemReceipt?.id === firstReceipt.id
          ? options.adminIrlRedeemReceipt
          : undefined,
      allowMissingImage: options?.allowPlaceholders,
      sourceElement: options?.sourceElement,
    });
  }, [openImageViewer]);

  const openReceiptImageViewer = useCallback((
    item: InventoryItem,
    originRect?: DOMRect | null,
    options?: { inventorySnapshot?: InventoryItem[] },
  ) => {
    if (item.kind !== 'certificate') return false;
    return openReceiptImageViewerGroup([item], originRect, {
      inventorySnapshot: options?.inventorySnapshot,
      adminIrlRedeemReceipt: item,
      sourceElement: originRect ? findInventoryElement(item.id) : null,
    });
  }, [openReceiptImageViewerGroup]);

  const openItemViewer = useCallback((item: InventoryItem, {
    source, originRect, sourceElement,
  }: {
    source: 'inventory' | 'shipment';
    originRect?: DOMRect | null;
    sourceElement?: HTMLElement | null;
  }) => {
    if (getCurrentOverlay() || isPresentationLoading() || typeof window === 'undefined') return false;
    const content = getDropContent(item.dropId);
    const viewer = resolveItemViewer(item, content.reveal.renderer, source);
    if (!viewer && source === 'inventory') return false;
    const preview = sourceElement ? getRenderedImagePreview(sourceElement, item.image) : undefined;
    const image = source === 'shipment' ? preview?.src ?? item.image : item.image;
    if (!viewer) return openImageViewer({ ...item, image }, originRect, {
      aspectRatio: preview?.aspectRatio, size: 'shipment-figure', unavailableMessage: 'Shipment image unavailable', sourceElement,
    });
    const { mode, preload, image: viewerImage, ...payload } = viewer;
    preload?.();
    const ratio = preview?.aspectRatio ?? (item.kind === 'box' ? content.box.aspectRatio : 5 / 7);
    const plan = planReveal(content, mode);
    const opened = presentViewerOverlay({
      id: item.id, dropId: item.dropId, name: item.name, image: viewerImage ?? image,
      ...revealGeometry(plan, originRect && toRevealOverlayRect(originRect), ratio),
      ...payload, viewerMode: mode, sourceElement,
    }, { plan });
    if (opened && source === 'inventory') clearSelection();
    return opened;
  }, [clearSelection, getCurrentOverlay, getDropContent, isPresentationLoading, openImageViewer, presentViewerOverlay]);

  const viewItem = useCallback((item: InventoryItem) => {
    if (!item) return;
    const sourceElement = findInventoryElement(item.id);
    const originRect = sourceElement ? getInventoryRevealRect(sourceElement) : null;
    if (item.kind === 'dude' && isDmxStripeDropId(item.dropId)) {
      return openImageViewer(item, originRect, {
        aspectRatio: DMX_CARD_ASPECT_RATIO,
        size: 'shipment-figure',
        unavailableMessage: 'Card image unavailable',
        sourceElement,
      });
    }
    openItemViewer(item, { source: 'inventory', originRect, sourceElement });
  }, [openImageViewer, openItemViewer]);

  return { viewItem, openItemViewer, openImageViewer, openReceiptImageViewer, openReceiptImageViewerGroup };
}
