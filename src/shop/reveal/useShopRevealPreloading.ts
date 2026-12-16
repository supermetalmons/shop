import { useEffect } from 'react';
import { isDropFamily } from '../../config/deployment';
import { preloadDrifCardVisualAssets } from '../../lib/drifCardVisualAssets';
import type { InventoryItem } from '../../types';
import { resolveItemViewer } from './itemViewer';
import type { ShopRevealController } from './useShopReveal';

export function useShopRevealPreloading(
  { routeDrop, assets, revealOverlay, suspended }: ShopRevealController,
  shouldPreloadBoxFramesInitial: boolean,
  selectedViewableItem?: InventoryItem | null,
) {
  const {
    dropRevealIsAnimated, preloadBoxFrames, preloadInteractiveCardPackRevealPackAssetsForDropId,
    revealClickMaxForDropId, revealAutoplayStartForDropId, revealFrameCountForDropId, revealRendererForDropId,
  } = assets;
  useEffect(() => {
    if (suspended || !selectedViewableItem) return;
    const viewer = resolveItemViewer(selectedViewableItem, revealRendererForDropId(selectedViewableItem.dropId));
    if (viewer?.mode === 'poncho-card') preloadDrifCardVisualAssets(viewer.card);
  }, [selectedViewableItem, suspended, revealRendererForDropId]);
  useEffect(() => {
    if (!routeDrop || !shouldPreloadBoxFramesInitial || typeof window === 'undefined') return;
    const { dropId } = routeDrop;
    if (!isDropFamily(routeDrop, 'card_nft_2')) {
      preloadInteractiveCardPackRevealPackAssetsForDropId(dropId);
    }
    if (!dropRevealIsAnimated(dropId)) return;
    preloadBoxFrames(1, revealClickMaxForDropId(dropId), dropId);
    const preloadAutoplay = () => preloadBoxFrames(revealAutoplayStartForDropId(dropId), revealFrameCountForDropId(dropId), dropId);
    if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
      const handle = window.requestIdleCallback(preloadAutoplay, { timeout: 1500 });
      return () => window.cancelIdleCallback(handle);
    }
    const timeout = window.setTimeout(preloadAutoplay, 750);
    return () => window.clearTimeout(timeout);
  }, [
    routeDrop,
    dropRevealIsAnimated,
    preloadBoxFrames,
    preloadInteractiveCardPackRevealPackAssetsForDropId,
    revealClickMaxForDropId,
    revealAutoplayStartForDropId,
    revealFrameCountForDropId,
    shouldPreloadBoxFramesInitial,
  ]);
  useEffect(() => {
    if (!revealOverlay) return;
    if (revealOverlay.viewerMode === 'receipt-image') return;
    preloadInteractiveCardPackRevealPackAssetsForDropId(revealOverlay.dropId, revealOverlay.packMediaId);
    if (!dropRevealIsAnimated(revealOverlay.dropId)) return;
    preloadBoxFrames(
      revealAutoplayStartForDropId(revealOverlay.dropId),
      revealFrameCountForDropId(revealOverlay.dropId),
      revealOverlay.dropId,
    );
  }, [
    dropRevealIsAnimated,
    preloadBoxFrames,
    preloadInteractiveCardPackRevealPackAssetsForDropId,
    revealAutoplayStartForDropId,
    revealFrameCountForDropId,
    revealOverlay,
  ]);
}
