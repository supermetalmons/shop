import {
  fulfillmentFigureMediaId,
  LITTLE_SWAG_BOXES_DROP_ID,
  type FulfillmentDuplicateFigure,
} from '../../../../shared/fulfillmentDuplicates.js';
import { matchesFulfillmentVisibility } from '../../../../shared/fulfillmentOrderVisibility.js';
import { fulfillmentOrderContents } from '../../../../shared/fulfillmentReadModel.js';

type OrderProjection = { documentId: string; data: Record<string, unknown> };
type FigureGroup = { mediaId: number; figureId: number; total: number; unshipped: number };

export function createDuplicateFigureSummary() {
  const seen = new Set<number>();
  const groups = new Map<number, FigureGroup>();

  function count(figureId: number, unshipped: boolean) {
    const mediaId = fulfillmentFigureMediaId(figureId);
    let group = groups.get(mediaId);
    if (!group) {
      group = { mediaId, figureId, total: 0, unshipped: 0 };
      groups.set(mediaId, group);
    }
    group.figureId = Math.min(group.figureId, figureId);
    group.total++;
    if (unshipped) group.unshipped++;
  }

  function add({ documentId, data }: OrderProjection) {
    const order = fulfillmentOrderContents(documentId, data, LITTLE_SWAG_BOXES_DROP_ID);
    if (!order || !matchesFulfillmentVisibility(order, 'all') || seen.has(order.deliveryId)) return;
    seen.add(order.deliveryId);
    const unshipped = matchesFulfillmentVisibility(order, 'not_shipped');
    for (const { figureId } of order.looseItems) count(figureId, unshipped);
    for (const { boxId } of order.boxItems) {
      const claim = order.claimsByBox.get(boxId);
      if (claim) for (const figureId of claim.dudeIds) count(figureId, unshipped);
    }
  }

  function result(): FulfillmentDuplicateFigure[] {
    return [...groups.values()]
      .filter(group => group.total > 1 && group.unshipped > 0)
      .sort((a, b) => b.total - a.total || a.mediaId - b.mediaId)
      .map(({ figureId, mediaId, total, unshipped }) => ({
        figureId, mediaId, count: Math.min(unshipped, total - 1),
      }));
  }

  return { add, result };
}
