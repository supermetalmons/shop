import { useEffect } from 'react';
import type { InventoryItem } from '../../types';
import { resolveItemViewer } from './itemViewer';
import { planReveal } from './renderers/registry';
import type { ShopRevealController } from './useShopReveal';

type PreloadOptions = Pick<ShopRevealController,
  'routeDrop' | 'resources' | 'getDropContent' | 'plan' | 'revealOverlay' | 'suspended'>;

export function useShopRevealPreloading(
  { routeDrop, resources, getDropContent, plan, revealOverlay, suspended }: PreloadOptions,
  shouldPreloadBoxFramesInitial: boolean,
  selectedViewableItem?: InventoryItem | null,
) {
  useEffect(() => {
    if (suspended || !selectedViewableItem) return;
    const { renderer } = getDropContent(selectedViewableItem.dropId).reveal;
    resolveItemViewer(selectedViewableItem, renderer)?.preload?.();
  }, [selectedViewableItem, suspended, getDropContent]);

  useEffect(() => {
    if (!routeDrop || !shouldPreloadBoxFramesInitial || typeof window === 'undefined') return;
    const { dropId } = routeDrop;
    const { content, renderer } = planReveal(getDropContent(dropId));
    return renderer.preload?.({ resources, content, dropId, stage: 'initial' });
  }, [routeDrop, resources, getDropContent, shouldPreloadBoxFramesInitial]);

  const dropId = revealOverlay?.dropId;
  const packMediaId = revealOverlay?.packMediaId;
  const playback = plan?.renderer.playback ? revealOverlay : undefined;
  useEffect(() => {
    if (!plan || !dropId) return;
    return plan.renderer.preload?.({ resources, content: plan.content, dropId, packMediaId, stage: 'visible' });
  }, [plan, resources, dropId, packMediaId, playback]);
}
