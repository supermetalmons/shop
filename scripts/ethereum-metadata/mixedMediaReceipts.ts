import assert from 'node:assert/strict';
import type { mixedCatalogChanges } from './mixedCatalogChanges.ts';

type MediaChecks = { promotionMedia?: unknown; applyMedia?: unknown; recheckedMedia?: unknown };
type Changes = ReturnType<typeof mixedCatalogChanges>;

export function mediaReceipts(input: MediaChecks, changes: Changes, totalCount: number, definitionSha256: string) {
  const objects = Object.values(changes.mediaFilesAdded).reduce((sum, count) => sum + count, 0);
  assert.ok(Object.values(changes.addedByFamily).reduce((sum, count) => sum + count, 0) === totalCount,
    'Catalog changes differ from the mixed release counts.');
  function receipt(value: unknown) {
    if (value == null) return;
    assert.ok(typeof value === 'object' && !Array.isArray(value), 'Invalid mixed media receipt.');
    const row = value as Record<string, unknown>;
    const { checkedAt } = row;
    assert.ok(row.definitionSha256 === definitionSha256 && row.traitSources === totalCount && row.mediaObjects === objects &&
      typeof checkedAt === 'string' && Number.isFinite(Date.parse(checkedAt)) && new Date(checkedAt).toISOString() === checkedAt,
    'Invalid or mismatched mixed media receipt.');
    return { definitionSha256, checkedAt, traitSources: totalCount, mediaObjects: objects };
  }
  const promotionMedia = receipt(input.promotionMedia);
  const applyMedia = receipt(input.applyMedia);
  const recheckedMedia = receipt(input.recheckedMedia);
  assert.ok(promotionMedia && applyMedia || recheckedMedia, 'Missing mixed release media checks.');
  return { promotionMedia, applyMedia, recheckedMedia };
}

export function historicalMediaChecks(version: number, promotion: unknown, apply: unknown, definitionSha256: string): MediaChecks {
  function normalize(value: unknown) {
    if (version >= 17 || value == null) return value;
    assert.ok(typeof value === 'object' && !Array.isArray(value), 'Invalid historical media receipt.');
    const row = value as Record<string, unknown>;
    return {
      definitionSha256: Object.hasOwn(row, 'definitionSha256') ? row.definitionSha256 : definitionSha256,
      checkedAt: row.checkedUtc, traitSources: row.traitSources,
      mediaObjects: version < 15 ? row.originalImages : row.mediaObjects,
    };
  }
  return { promotionMedia: normalize(promotion), applyMedia: normalize(apply) };
}
