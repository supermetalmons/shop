import type { DasAsset } from '../../../../shared/dasAsset.js';
import { HELIUS_COLLECTION_GROUPING_OPTIONS } from '../../../../shared/dasAssetCollections.js';
import { heliusSearchAssetsCursorPageInfo } from '../../../../shared/heliusDas.js';
import { isRecord } from './dataAccess.js';

export const RECEIPT_WORKFLOW_SEARCH_LIMITS = { limit: 1_000, maxPages: 64 } as const;

export async function* ownedAssetPages(options: {
  owner: string;
  grouping?: readonly [string, string];
  limit: number;
  maxPages: number;
  rpc: (method: string, params: unknown) => Promise<unknown>;
  invalidResponse: (reason: 'items' | 'pagination') => Error;
  tooManyPages: () => Error;
}): AsyncGenerator<DasAsset[]> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < options.maxPages; page += 1) {
    const result = await options.rpc('searchAssets', {
      ownerAddress: options.owner,
      limit: options.limit,
      sortBy: { sortBy: 'id', sortDirection: 'asc' },
      options: HELIUS_COLLECTION_GROUPING_OPTIONS,
      ...(options.grouping ? { grouping: options.grouping } : {}),
      ...(cursor ? { cursor } : {}),
    });
    if (!isRecord(result) || !Array.isArray(result.items) || result.items.length > options.limit ||
      !result.items.every(item => isRecord(item) && typeof item.id === 'string' && item.id.trim())) {
      throw options.invalidResponse('items');
    }
    let pageInfo;
    try {
      pageInfo = heliusSearchAssetsCursorPageInfo(result, result.items.length, options.limit, cursors);
    } catch {
      throw options.invalidResponse('pagination');
    }
    if (!pageInfo.hasMore) return;
    cursor = pageInfo.cursor;
    cursors.add(cursor);
    yield result.items;
  }
  throw options.tooManyPages();
}
