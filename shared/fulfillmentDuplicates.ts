import { hasExactKeys, isRecord } from './api/validation.ts';
import { normalizeDropId } from './deploymentCore.ts';
import { getDeploymentDrop } from './deploymentRegistry.ts';
import { LITTLE_SWAG_BOXES_FIGURE_MEDIA } from './dropMediaDefaults.ts';
import { getMediaIdForTokenId, normalizeMediaMapConfig } from './mediaMap.ts';
import { isPositiveSafeInteger } from './positiveInteger.ts';

export const LITTLE_SWAG_BOXES_DROP_ID = 'little_swag_boxes';

const figureMedia = normalizeMediaMapConfig(getDeploymentDrop(LITTLE_SWAG_BOXES_DROP_ID)?.figureMedia)
  ?? LITTLE_SWAG_BOXES_FIGURE_MEDIA;

export type FulfillmentDuplicateFigure = { figureId: number; mediaId: number; count: number };

export function fulfillmentFigureMediaId(figureId: number): number {
  return getMediaIdForTokenId(figureId, figureMedia) ?? figureId;
}

export function parseFulfillmentDuplicateFigures(value: unknown, request: { dropId: string }) {
  if (!isRecord(value) || !hasExactKeys(value, ['dropId', 'figures']) ||
    normalizeDropId(request.dropId) !== LITTLE_SWAG_BOXES_DROP_ID || value.dropId !== LITTLE_SWAG_BOXES_DROP_ID ||
    !Array.isArray(value.figures)) return null;
  const seen = new Set<number>();
  const figures: FulfillmentDuplicateFigure[] = [];
  for (const entry of value.figures) {
    if (!isRecord(entry) || !hasExactKeys(entry, ['figureId', 'mediaId', 'count'])) return null;
    const { figureId, mediaId, count } = entry;
    if (!isPositiveSafeInteger(figureId) || !isPositiveSafeInteger(mediaId) || !isPositiveSafeInteger(count) ||
      mediaId !== fulfillmentFigureMediaId(figureId) || seen.has(mediaId)) return null;
    seen.add(mediaId);
    figures.push({ figureId, mediaId, count });
  }
  return { dropId: value.dropId, figures };
}
