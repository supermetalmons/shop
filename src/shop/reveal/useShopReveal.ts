import { useCallback, useEffect } from 'react';
import { normalizeBoxDisplayImage } from '../../lib/dropContent';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import { unresolvedSubmission } from '../../lib/solanaTransaction';
import { toRevealOverlayRect } from '../../lib/revealOverlayLayout';
import type { RevealOverlayPhase, RevealRequestStatus } from '../reveal';
import { requestBoxReveal, submitBoxOpening } from './transactions';
import { isUserRejectedError, openingFailureMessage } from '../commerce/transactionSupport';
import { persistCompletedReveal } from '../persistedState';
import type { InventoryItem } from '../../types';
import type { ShopRevealOptions } from './contracts';
import { findInventoryElement, overlayStyle, revealGeometry } from './layout';
import { planReveal } from './renderers/registry';
import { useItemViewers } from './useItemViewers';
import { useRevealAssets } from './useRevealAssets';
import { useRevealSession } from './useRevealSession';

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
  const { resources, preloadOpening, playSound, resetRevealAssets, releasePresentation } = useRevealAssets();
  const session = useRevealSession({ ...options, releasePresentation, resetRevealAssets });
  const viewers = useItemViewers(options, session);
  const {
    plan, startOpenLoading, revealLoading, revealOverlay, revealOverlayClosing, revealOverlayCloseMode,
    beginBoxOpening, beginRevealRequest, beginRevealAttempt, revealAfterOpeningConfirmation,
    getCurrentOverlay, getSessionGeneration, isCurrent, isCurrentPresentation, isPresentationLoading, openingBox,
    queueOverlayAction, resolvePackIdentity, resolveReveal,
    closeRevealOverlay, dismissRevealOverlay, presentRevealOverlay,
  } = session;
  const packId = revealOverlay?.id;
  const dropId = revealOverlay?.dropId;
  const watchPack = !revealOverlayClosing && !options.suspended && !revealOverlay?.packMediaId
    ? plan?.renderer.watchPack : undefined;
  const pack = watchPack && inventory.find(item => item.id === packId && item.dropId === dropId && item.kind === 'box');
  useEffect(() => {
    if (!watchPack || !packId || !dropId) return;
    return watchPack({
      id: packId, dropId, boxId: pack?.boxId, name: pack?.name,
      getDropConnection, requireKnownDropConfig, resolve: resolvePackIdentity,
    });
  }, [watchPack, packId, dropId, pack?.boxId, pack?.name, getDropConnection, requireKnownDropConfig, resolvePackIdentity]);

  const findInventoryRect = (id: string) => {
    const el = findInventoryElement(id);
    return el ? getInventoryRevealRect(el) : null;
  };

  function openRevealOverlay(item: InventoryItem, phase: RevealOverlayPhase, fallback?: DOMRect) {
    if (!publicKey || !session.canOpenFor(publicKey.toBase58(), options.owner)) return false;
    if (getCurrentOverlay() || isPresentationLoading() || typeof window === 'undefined') return false;
    const dropId = item.dropId || routeDrop?.dropId;
    if (!dropId || !canOpenBoxesForDropId(dropId)) return false;
    const openingPlan = planReveal(getDropContent(dropId));
    const packMediaId = openingPlan.renderer.packMediaId?.(options.getDropConfig(dropId) ?? dropId, item.boxId);
    preloadOpening(openingPlan, dropId, packMediaId);
    const rect = findInventoryRect(item.id) ?? fallback;
    return presentRevealOverlay({
      id: item.id, dropId, name: item.name, packMediaId,
      image: normalizeBoxDisplayImage({ dropId, imageRaw: item.image, boxId: item.boxId }),
      ...revealGeometry(openingPlan, rect && toRevealOverlayRect(rect)),
      phase, frame: 1, hasRevealAttempted: false, autoOpening: false,
    }, { plan: openingPlan });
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
    if (!plan || !connectedWallet || !publicKey) return 'retry';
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
      const revealedIds = resp.dudeIds;
      const prepared = plan.renderer.prepareResult?.({
        drop: revealDrop, revealedIds, plan, resources,
      });
      if (prepared && 'retryMessage' in prepared) {
        showToast(prepared.retryMessage);
        return 'retry';
      }
      resolveReveal(boxAssetId, { revealedIds, ...prepared });
      queueOverlayAction(() => {
        removeLocalPendingReveal(boxAssetId);
        rememberRecentReveal(boxAssetId);
        addLocalRevealedDudes(revealedIds, revealDrop.dropId);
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
    if (!plan || !revealOverlay || revealOverlay.viewerMode || !isCurrentPresentation()) return;
    if (!canOpenBoxesForDropId(revealOverlay.dropId)) return;
    if (!plan.renderer.playback?.canAdvance(revealOverlay, plan.content)) return;
    if (!ensureRevealOverlayAdvanceAllowed()) return;

    playSound(plan, revealOverlay.dropId, 'click');
    const shouldSendReveal = !revealOverlay.hasRevealAttempted && !revealOverlay.revealedIds?.length;
    const attempt = beginRevealAttempt(revealOverlay.id, revealOverlay.dropId);

    if (shouldSendReveal) return handleRevealDudes(revealOverlay.id, revealOverlay.dropId).then(attempt.finish);
  };

  const requestReveal = () => {
    const overlay = getCurrentOverlay();
    if (!overlay || overlay.viewerMode || !isCurrentPresentation()) return 'retry' as const;
    if (overlay.revealedIds?.length) return 'resolved' as const;
    return revealAfterOpeningConfirmation(() => handleRevealDudes(overlay.id, overlay.dropId));
  };
  const play = useCallback((sound: Parameters<typeof playSound>[2]) => {
    if (plan && dropId && isCurrentPresentation()) playSound(plan, dropId, sound);
  }, [plan, dropId, playSound, isCurrentPresentation]);
  const boxImageForDropId = useCallback((id?: string) => getDropContent(id).box.previewImageUrl, [getDropContent]);
  const revealRendererForDropId = useCallback((id: string) => getDropContent(id).reveal.renderer, [getDropContent]);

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
    presentationKey: session.presentationKey,
    isCurrentPresentation,
    isClosing: session.isClosing,
    queueOverlayAction,
    closeRevealOverlay,
    discardRevealOverlay: session.discardRevealOverlay,
    openSelectedBox,
    openPendingReveal,
    ...viewers,
    playback: session.playback,
    canAdvance: Boolean(plan && revealOverlay && !revealOverlayClosing &&
      plan.renderer.playback?.canAdvance(revealOverlay, plan.content)),
    plan,
    overlayStyle: plan && revealOverlay ? overlayStyle(plan, revealOverlay, revealOverlayCloseMode) : undefined,
    boxImageForDropId, revealRendererForDropId, getDropContent,
    resources, play,
    boxLabelForDropId, figureLabelForDropId, requireKnownDropConfig,
    figureMetadataByKey: options.figureMetadataByKey, figureReferenceForDropId: options.figureReferenceForDropId,
    routeDrop,
    suspended: options.suspended,
    handleRevealOverlayClick,
    handleRevealOverlayDismiss: session.dismissRevealWhenReady,
    handleRevealOverlayTransitionEnd: session.handleRevealOverlayTransitionEnd,
    requestReveal,
    ensureRevealOverlayAdvanceAllowed,
    updateRevealComplete: session.updateRevealComplete,
    updateDismissReady: session.updateDismissReady,
  };
}

export type ShopRevealController = ReturnType<typeof useShopReveal>;
