import type { DropRevealRenderer } from '../../config/dropsExtraContent';
import type { InventoryItem } from '../../types';
import { revealRenderers } from './renderers/registry';

export function resolveItemViewer(
  item: InventoryItem,
  renderer: DropRevealRenderer,
  source: 'selection' | 'inventory' | 'shipment' = 'selection',
) {
  return revealRenderers[renderer].itemViewer?.(item, source) ?? null;
}
