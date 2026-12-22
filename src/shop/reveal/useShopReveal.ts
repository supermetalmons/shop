import { useCallback, useEffect } from 'react';
import { isDmxStripeDropId } from '../../../shared/ethereum/dmxStripe';
import { DMX_CARD_ASPECT_RATIO } from '../../../shared/fulfillmentProducts';
import { usesClearCard3dRevealFlow } from '../../config/dropsExtraContent';
import { normalizeBoxDisplayImage } from '../../lib/dropContent';
import { fetchMiNotePackId } from '../../lib/miNotePackIdentity';
import { preloadDrifCardVisualAssets } from '../../lib/drifCardVisualAssets';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import { unresolvedSubmission } from '../../lib/solanaTransaction';
import {
  calcAspectLockedRevealOriginRect,
  calcContainedMediaRevealOriginRect,
  calcClearCardRevealTargetRect,
  getRevealOverlayViewport as getOverlayViewport,
  offsetRevealOverlayRectForViewport,
  toRevealOverlayRect,
} from '../../lib/revealOverlayLayout';
import type { RevealOverlayPhase, RevealRequestStatus } from '../reveal';
import { requestBoxReveal, submitBoxOpening } from './transactions';
import { isUserRejectedError, openingFailureMessage } from '../commerce/transactionSupport';
import { persistCompletedReveal } from '../persistedState';
import type { InventoryItem } from '../../types';
import { calcInteractiveCardViewerTargetRectInViewport, calcReceiptViewerTargetRectInViewport, calcRevealTargetRectForRendererInViewport, getRenderedImagePreview } from './layout';
import type { ImageViewerSize, OverlayRect, ReceiptViewerImage, ReceiptViewerSource } from './types';
import type { ShopRevealOptions } from './contracts';
import { resolveItemViewer, type CardViewer } from './itemViewer';
import { useRevealAssets } from './useRevealAssets';
import { useRevealSession } from './useRevealSession';
import { useRevealPresentation } from './useRevealPresentation';

export function useShopReveal(options: ShopRevealOptions) {
  const {
    connectedWallet, publicKey, inventory, routeDrop,
    getDropContent, getDropConnection, requireKnownDropConfig,
    boxLabelForDropId, figureLabelForDropId, openGerundForDropId,
    canOpenBoxesForDropId, showToast, blockViewerModeAction,
    ensureSignedIn,
    addLocalPendingReveal, removeLocalPendingReveal, rememberRecentReveal,
    addLocalRevealedDudes, markAssetsHidden, refetchInventory, refetchPendingOpenBoxes,
    clearSelection: clearInventorySelection, openWalletModal,
  } = options;
  const assets = useRevealAssets(options);
  const {
    revealFrameCountForDropId, revealRendererForDropId, boxAspectRatioForDropId,
    resolveInteractiveCardPackMediaIdForBox, usesMiNotePack3dRevealForDropId,
    preloadRevealAssetsForPackMedia, prepareRevealResult,
    playClickSoundForDropId, playRevealSoundForDropId, playCardMotionSoundForDropId,
  } = assets;
  const session = useRevealSession({ ...options, assets });
  const {
    startOpenLoading, revealLoading, revealOverlay, revealOverlayClosing, revealOverlayCloseMode,
    beginBoxOpening, beginRevealRequest, beginRevealAttempt, revealAfterOpeningConfirmation,
    getCurrentOverlay, getSessionGeneration, isCurrent, isPresentationLoading, openingBox,
    queueOverlayAction, resolvePackIdentity, lockRevealDismissal, resolveReveal,
    closeRevealOverlay, dismissRevealOverlay, presentRevealOverlay, presentViewerOverlay,
  } = session;
  useEffect(() => {
    if (!revealOverlay || revealOverlayClosing || options.suspended || revealOverlay.packMediaId ||
      (revealOverlay.viewerMode && revealOverlay.viewerMode !== 'mi-note-pack') ||
      !usesMiNotePack3dRevealForDropId(revealOverlay.dropId)) return;
    const { id, dropId } = revealOverlay;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const resolveIdentity = async () => {
      try {
        const item = inventory.find(item => item.id === id && item.dropId === dropId && item.kind === 'box');
        const boxId = resolveInteractiveCardPackMediaIdForBox(dropId, item?.boxId)
          ? item?.boxId
          : await fetchMiNotePackId(getDropConnection(dropId), requireKnownDropConfig(dropId, 'pack identity'), id);
        if (cancelled) return;
        const packMediaId = resolveInteractiveCardPackMediaIdForBox(dropId, boxId);
        if (packMediaId) {
          resolvePackIdentity({ id, dropId, packMediaId, name: item?.name, image: normalizeBoxDisplayImage({ dropId, boxId }) });
          return;
        }
      } catch {}
      if (!cancelled) retry = setTimeout(() => { void resolveIdentity(); }, 3000);
    };
    void resolveIdentity();
    return () => { cancelled = true; clearTimeout(retry); };
  }, [inventory, revealOverlay, revealOverlayClosing, options.suspended, getDropConnection, requireKnownDropConfig,
    resolveInteractiveCardPackMediaIdForBox, resolvePackIdentity, usesMiNotePack3dRevealForDropId]);

  const findInventoryElement = (id: string) => {
    if (typeof document === 'undefined') return null;
    const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
    return document.querySelector<HTMLElement>(`[data-inventory-id="${safeId}"]`);
  };

  const findInventoryRect = (id: string) => {
    const el = findInventoryElement(id);
    return el ? getInventoryRevealRect(el) : null;
  };

  function openRevealOverlay(item: InventoryItem, phase: RevealOverlayPhase, fallback?: DOMRect) {
    if (!publicKey || !session.canOpenFor(publicKey.toBase58(), options.owner)) return false;
    if (getCurrentOverlay() || isPresentationLoading() || typeof window === 'undefined') return false;
    const dropId = item.dropId || routeDrop?.dropId;
    if (!dropId || !canOpenBoxesForDropId(dropId)) return false;
    const packMediaId = resolveInteractiveCardPackMediaIdForBox(dropId, item.boxId);
    preloadRevealAssetsForPackMedia(dropId, packMediaId);
    const renderer = revealRendererForDropId(dropId);
    const ratio = boxAspectRatioForDropId(dropId);
    const targetRect = calcRevealTargetRectForRendererInViewport(renderer, ratio);
    const rect = findInventoryRect(item.id) ?? fallback;
    const origin = rect ? toRevealOverlayRect(rect) : targetRect;
    return presentRevealOverlay({
      id: item.id, dropId, name: item.name, packMediaId,
      image: normalizeBoxDisplayImage({ dropId, imageRaw: item.image, boxId: item.boxId }),
      originRect: usesClearCard3dRevealFlow(renderer) ? calcContainedMediaRevealOriginRect(origin, targetRect, ratio) : origin,
      targetRect, phase, frame: 1, advanceClicks: 0, hasRevealAttempted: false, autoOpening: false,
    });
  }

  const refreshInventory = () => { void Promise.all([refetchInventory(), refetchPendingOpenBoxes()]); };

  async function openSelectedBox(item: InventoryItem) {
    if (blockViewerModeAction() || !item || !canOpenBoxesForDropId(item.dropId)) return;
    if (!connectedWallet || !publicKey) return openWalletModal();
    const pending = openingBox();
    if (pending) {
      if (pending !== item.id) showToast(`Check your wallet to finish the current ${openGerundForDropId(item.dropId)}`);
      return;
    }
    if (!openRevealOverlay(item, 'preparing')) return;
    const opening = beginBoxOpening(item.id);
    try {
      const signedIn = await ensureSignedIn();
      if (!opening.isCurrent()) return;
      if (!signedIn) return closeRevealOverlay();
      clearInventorySelection();
      await submitBoxOpening(options, item, opening);
      opening.confirm(() => {
        addLocalPendingReveal(item);
        markAssetsHidden([item.id]);
        refreshInventory();
      });
    } catch (error) {
      opening.reportError(error, () => {
        const submission = unresolvedSubmission(error);
        if (submission) return options.showSubmissionWarning(submission.message);
        const message = openingFailureMessage(error, `Failed to open ${boxLabelForDropId(item.dropId)}`);
        if (message) showToast(message);
      });
      if (opening.isCurrent()) dismissRevealOverlay();
    } finally {
      opening.finish();
    }
  }

  async function openPendingReveal(item: InventoryItem, rect: DOMRect) {
    if (blockViewerModeAction()) return;
    if (!connectedWallet || !publicKey) return openWalletModal();
    if (!openRevealOverlay(item, 'ready', rect)) return;
    const generation = getSessionGeneration();
    if (!await ensureSignedIn() && isCurrent(generation)) closeRevealOverlay();
  }

  const handleRevealDudes = async (boxAssetId: string, dropId: string): Promise<RevealRequestStatus> => {
    if (blockViewerModeAction()) return 'retry';
    if (!canOpenBoxesForDropId(dropId)) return 'resolved';
    if (!connectedWallet || !publicKey) return 'retry';
    const walletAddress = publicKey.toBase58();
    const request = beginRevealRequest(boxAssetId, walletAddress);
    if (!request) return 'resolved';
    try {
      const signedIn = await ensureSignedIn();
      if (!signedIn) return 'retry';
      if (!request.isCurrent()) return 'resolved';
      const revealDrop = requireKnownDropConfig(dropId, `reveal request for ${boxAssetId}`);
      const resp = await requestBoxReveal(options, boxAssetId, revealDrop.dropId, request);
      if (!resp || !request.isCurrent()) return 'resolved';
      persistCompletedReveal(walletAddress, boxAssetId);
      const result = prepareRevealResult(revealDrop, resp.dudeIds);
      if (!result) {
        showToast('The revealed Clear Card is unavailable. Tap the pack to retry.');
        return 'retry';
      }
      if (result.revealedIds.length) lockRevealDismissal();
      resolveReveal(boxAssetId, result);
      queueOverlayAction(() => {
        removeLocalPendingReveal(boxAssetId);
        rememberRecentReveal(boxAssetId);
        addLocalRevealedDudes(result.revealedIds, revealDrop.dropId);
        refreshInventory();
      });
      return 'resolved';
    } catch (err) {
      if (!request.isCurrent()) return 'resolved';
      console.error(err);
      const code = (err as { code?: string })?.code;
      if (code !== 'not-found' && !isUserRejectedError(err)) {
        showToast(err instanceof Error ? err.message : `Failed to reveal ${figureLabelForDropId(dropId, 2)}`);
      }
      return 'retry';
    } finally {
      request.finish();
    }
  };

  const ensureRevealOverlayAdvanceAllowed = useCallback(() => {
    if (blockViewerModeAction()) return false;
    if (!connectedWallet || !publicKey) {
      showToast('Sign in to continue.');
      return false;
    }
    return true;
  }, [blockViewerModeAction, connectedWallet, publicKey, showToast]);

  const handleRevealOverlayClick = () => {
    const revealOverlay = getCurrentOverlay();
    if (!revealOverlay || revealOverlay.viewerMode || !session.isCurrentPresentation()) return;
    if (!canOpenBoxesForDropId(revealOverlay.dropId)) return;
    if (revealOverlay.phase !== 'ready') return;
    if (revealOverlay.autoOpening) return;
    const revealContent = getDropContent(revealOverlay.dropId);
    if (revealContent.reveal.mode === 'animated' && revealOverlay.frame >= revealFrameCountForDropId(revealOverlay.dropId)) {
      return;
    }
    if (!ensureRevealOverlayAdvanceAllowed()) return;

    playClickSoundForDropId(revealOverlay.dropId);
    const shouldSendReveal = !revealOverlay.hasRevealAttempted && !revealOverlay.revealedIds?.length;
    const attempt = beginRevealAttempt(revealOverlay.id, revealOverlay.dropId, revealContent.reveal.mode);

    if (shouldSendReveal) return handleRevealDudes(revealOverlay.id, revealOverlay.dropId).then(attempt.finish);
  };

  const openCardViewer = useCallback(({
    viewer, overlayId, name, image, originRect, sourceElement,
  }: {
    viewer: CardViewer;
    overlayId: string;
    name: string;
    image?: string;
    originRect?: DOMRect | null;
    sourceElement?: HTMLElement | null;
  }) => {
    if (getCurrentOverlay() || isPresentationLoading() || typeof window === 'undefined') return false;
    let targetRect: OverlayRect;
    let origin: OverlayRect;
    if (viewer.mode === 'poncho-card') {
      preloadDrifCardVisualAssets(viewer.card);
      targetRect = calcInteractiveCardViewerTargetRectInViewport();
      origin = originRect ? calcAspectLockedRevealOriginRect(originRect, targetRect) : targetRect;
    } else {
      const viewport = getOverlayViewport();
      targetRect = offsetRevealOverlayRectForViewport(
        calcClearCardRevealTargetRect(viewport.width, viewport.height), viewport,
      );
      const preview = sourceElement ? getRenderedImagePreview(sourceElement, image) : undefined;
      const aspectRatio = preview?.aspectRatio ?? (viewer.mode === 'clear-pack' ? boxAspectRatioForDropId(viewer.dropId) : 5 / 7);
      origin = originRect ? calcContainedMediaRevealOriginRect(originRect, targetRect, aspectRatio) : targetRect;
    }
    return presentViewerOverlay({
      id: overlayId,
      dropId: viewer.dropId,
      name,
      image,
      originRect: toRevealOverlayRect(origin),
      targetRect,
      viewerMode: viewer.mode,
      viewerFigureId: viewer.mode === 'clear-pack' ? undefined : viewer.figureId,
      revealedIds: viewer.mode === 'clear-card' ? [viewer.figureId] : undefined,
      sourceElement,
    });
  }, [boxAspectRatioForDropId, getCurrentOverlay, presentViewerOverlay, isPresentationLoading]);

  const openMiNotePackViewer = useCallback((item: InventoryItem, originRect?: DOMRect | null, sourceElement?: HTMLElement | null) => {
    if (getCurrentOverlay() || isPresentationLoading() || typeof window === 'undefined') return false;
    const targetRect = calcRevealTargetRectForRendererInViewport(
      revealRendererForDropId(item.dropId), boxAspectRatioForDropId(item.dropId),
    );
    const opened = presentViewerOverlay({
      id: item.id,
      dropId: item.dropId,
      name: item.name,
      image: normalizeBoxDisplayImage({ dropId: item.dropId, boxId: item.boxId, imageRaw: item.image }),
      originRect: originRect ? toRevealOverlayRect(originRect) : targetRect,
      targetRect,
      viewerMode: 'mi-note-pack',
      packMediaId: resolveInteractiveCardPackMediaIdForBox(item.dropId, item.boxId),
      sourceElement,
    });
    if (opened) clearInventorySelection();
    return opened;
  }, [boxAspectRatioForDropId, clearInventorySelection, getCurrentOverlay, presentViewerOverlay, isPresentationLoading,
    revealRendererForDropId, resolveInteractiveCardPackMediaIdForBox]);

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
    const targetRect = calcReceiptViewerTargetRectInViewport(aspectRatio, options?.size);
    const resolvedOriginRect = originRect
      ? calcContainedMediaRevealOriginRect(originRect, targetRect, aspectRatio)
      : new DOMRect(targetRect.left, targetRect.top, targetRect.width, targetRect.height);

    return presentViewerOverlay({
      id: options?.overlayId || item.id,
      dropId: item.dropId,
      name: options?.overlayName || item.name,
      image: item.image,
      originRect: toRevealOverlayRect(resolvedOriginRect),
      targetRect,
      viewerMode: 'receipt-image',
      imageViewerSize: options?.size || 'receipt',
      receiptImages: options?.receiptImages,
      adminIrlRedeemReceipt: options?.adminIrlRedeemReceipt,
      sourceElement: options?.sourceElement,
    }, { inventorySnapshot: options?.inventorySnapshot });
  }, [
    getCurrentOverlay,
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
  }, [findInventoryElement, openReceiptImageViewerGroup]);

  const openItemViewer = useCallback((item: InventoryItem, {
    source, originRect, sourceElement,
  }: {
    source: 'inventory' | 'shipment';
    originRect?: DOMRect | null;
    sourceElement?: HTMLElement | null;
  }) => {
    const viewer = resolveItemViewer(item, revealRendererForDropId(item.dropId));
    if (!viewer && source === 'inventory') return false;
    const preview = sourceElement && (source === 'shipment' || viewer?.mode === 'preorder')
      ? getRenderedImagePreview(sourceElement, item.image)
      : { src: item.image };
    const opened = viewer && viewer.mode !== 'preorder'
      ? openCardViewer({ viewer, overlayId: item.id, name: item.name, image: preview.src, originRect, sourceElement })
      : openImageViewer({ ...item, image: preview.src }, originRect, {
          aspectRatio: preview.aspectRatio,
          size: source === 'shipment' ? 'shipment-figure' : 'preorder',
          unavailableMessage: source === 'shipment' ? 'Shipment image unavailable' : 'Preorder image unavailable',
          sourceElement,
        });
    if (opened && source === 'inventory') clearInventorySelection();
    return opened;
  }, [clearInventorySelection, openCardViewer, openImageViewer, revealRendererForDropId]);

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
    if (item.kind === 'box' && usesMiNotePack3dRevealForDropId(item.dropId)) {
      openMiNotePackViewer(item, originRect, sourceElement);
      return;
    }
    openItemViewer(item, { source: 'inventory', originRect, sourceElement });
  }, [findInventoryElement, openImageViewer, openItemViewer, openMiNotePackViewer, usesMiNotePack3dRevealForDropId]);

  const handlePonchoOverlayRequestReveal = () => {
    const overlay = getCurrentOverlay();
    if (!overlay || overlay.viewerMode || !session.isCurrentPresentation()) return 'retry' as const;
    if (overlay.revealedIds?.length) return 'resolved' as const;
    return revealAfterOpeningConfirmation(() => handleRevealDudes(overlay.id, overlay.dropId));
  };
  const handlePonchoOverlayPlayClick = useCallback(() => {
    if (!revealOverlay) return;
    playClickSoundForDropId(revealOverlay.dropId);
  }, [playClickSoundForDropId, revealOverlay?.dropId]);
  const handlePonchoOverlayPlayReveal = useCallback(() => {
    if (!revealOverlay) return;
    playRevealSoundForDropId(revealOverlay.dropId);
  }, [playRevealSoundForDropId, revealOverlay?.dropId]);
  const handlePonchoOverlayPlayCardSwipe = useCallback(() => {
    if (!revealOverlay) return;
    playCardMotionSoundForDropId(revealOverlay.dropId, 'cardSwipe');
  }, [playCardMotionSoundForDropId, revealOverlay?.dropId]);
  const handlePonchoOverlayPlayCardSpread = useCallback(() => {
    if (!revealOverlay) return;
    playCardMotionSoundForDropId(revealOverlay.dropId, 'cardSpread');
  }, [playCardMotionSoundForDropId, revealOverlay?.dropId]);

  const presentation = useRevealPresentation({ options, assets, revealOverlay, revealOverlayCloseMode });

  return {
    revealOverlay,
    revealOverlayOpen: session.revealOverlayOpen,
    revealOverlayActive: session.revealOverlayActive,
    revealOverlayClosing,
    revealOverlayCloseMode,
    startOpenLoading,
    revealLoading,
    inventoryView: session.inventoryView,
    pendingOpenBoxesView: session.pendingOpenBoxesView,
    getCurrentOverlay: session.getCurrentOverlay,
    getSessionGeneration: session.getSessionGeneration,
    isCurrentPresentation: session.isCurrentPresentation,
    isClosing: session.isClosing,
    queueOverlayAction,
    closeRevealOverlay,
    discardRevealOverlay: session.discardRevealOverlay,
    openSelectedBox,
    openPendingReveal,
    viewItem,
    openImageViewer,
    openReceiptImageViewerGroup,
    openReceiptImageViewer,
    openItemViewer,
    presentation,
    boxImageForDropId: assets.boxImageForDropId,
    assets,
    routeDrop,
    suspended: options.suspended,
    handleRevealOverlayClick,
    handleRevealOverlayDismiss: session.dismissRevealWhenReady,
    handleRevealOverlayTransitionEnd: session.handleRevealOverlayTransitionEnd,
    handlePonchoOverlayRequestReveal,
    handlePonchoOverlayPlayClick,
    handlePonchoOverlayPlayReveal,
    handlePonchoOverlayPlayCardSwipe,
    handlePonchoOverlayPlayCardSpread,
    ensureRevealOverlayAdvanceAllowed,
    updateAssetGatedRevealComplete: session.updateAssetGatedRevealComplete,
    updateClearCardDismissReady: session.updateClearCardDismissReady,
    updatePonchoDismissReady: session.updatePonchoDismissReady,
  };
}

export type ShopRevealController = ReturnType<typeof useShopReveal>;
