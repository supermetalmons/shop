import { isDeepStrictEqual } from 'node:util';

type Asset = Record<string, unknown> & { id: string };
type CollectionMethod = 'searchAssets' | 'getAssetsByGroup';

const PAGE_SIZE = 1_000;
const EXPORT_MAX_PAGES = 1_000;
const CLAIM_AUDIT_MAX_PAGES = 19;

type PageOptions = {
  maxPages?: number;
  requireMatchingLimit?: boolean;
  onPage?: (page: number, count: number) => void;
};

export async function paginateDasAssets(
  fetchPage: (page: number) => Promise<unknown>,
  pageSize = PAGE_SIZE,
  { maxPages = 100, requireMatchingLimit = false, onPage }: PageOptions = {},
): Promise<{ assets: Asset[]; pages: number }> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Invalid DAS page size');
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error('Invalid DAS page cap');
  const assets = new Map<string, Asset>();
  let limit = pageSize;
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await fetchPage(page);
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        !('items' in result) || !Array.isArray(result.items) ||
        ('page' in result && result.page !== page)) {
      throw new Error(`Malformed DAS page ${page}`);
    }
    if ('limit' in result) {
      if (requireMatchingLimit && result.limit !== pageSize) {
        throw new Error(`Expected a limit of ${pageSize} on DAS page ${page}`);
      }
      if (typeof result.limit !== 'number' || !Number.isSafeInteger(result.limit) || result.limit < 1 ||
          result.limit > pageSize || (page > 1 && result.limit !== limit)) {
        throw new Error(`Malformed DAS page ${page}`);
      }
      limit = result.limit;
    }
    if (result.items.length > limit) {
      throw new Error(`Malformed DAS page ${page}`);
    }
    for (const asset of result.items) {
      const id = asset?.id;
      if (typeof id !== 'string' || !id || id !== id.trim()) throw new Error(`Missing asset ID on DAS page ${page}`);
      const existing = assets.get(id);
      if (existing && !isDeepStrictEqual(existing, asset)) throw new Error(`Conflicting duplicate DAS asset ${id}`);
      if (!existing) assets.set(id, asset);
    }
    onPage?.(page, result.items.length);
    if (result.items.length < limit) return { assets: [...assets.values()], pages: page };
  }
  throw new Error(`DAS pagination exceeded ${maxPages} pages`);
}

export async function fetchCollectionAssets(
  collection: string,
  rpc: (method: CollectionMethod, params: unknown) => Promise<unknown>,
  options: {
    mode?: 'export' | 'claim-audit';
    onPage?: (method: CollectionMethod, page: number, count: number) => void;
    onFallback?: () => void;
  } = {},
) {
  const audit = options.mode === 'claim-audit';
  async function scan(method: CollectionMethod) {
    const group = method === 'searchAssets'
      ? { grouping: ['collection', collection] }
      : { groupKey: 'collection', groupValue: collection };
    const { assets } = await paginateDasAssets(page => rpc(method, {
      ...group, page, limit: PAGE_SIZE,
      displayOptions: { showCollectionMetadata: true, showUnverifiedCollections: true },
    }), PAGE_SIZE, {
      maxPages: audit ? CLAIM_AUDIT_MAX_PAGES : EXPORT_MAX_PAGES,
      requireMatchingLimit: audit,
      onPage: (page, count) => options.onPage?.(method, page, count),
    });
    return { assets, method };
  }
  const result = await scan('searchAssets');
  if (audit || result.assets.length) return result;
  options.onFallback?.();
  return scan('getAssetsByGroup');
}

export async function* tokenAccountPages(
  mint: string,
  rpc: (method: 'getTokenAccounts', params: unknown) => Promise<unknown>,
) {
  const cursors = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    const result = await rpc('getTokenAccounts', { mint, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    if (!result || typeof result !== 'object' || !('token_accounts' in result) ||
      !Array.isArray(result.token_accounts) || result.token_accounts.length > PAGE_SIZE) {
      throw new Error(`Malformed token account page ${page}`);
    }
    const next = 'cursor' in result ? result.cursor : undefined;
    if (next != null && (typeof next !== 'string' || next !== next.trim() || cursors.has(next))) {
      throw new Error(`Invalid token account cursor on page ${page}`);
    }
    const addresses: string[] = [];
    for (const account of result.token_accounts) {
      const address = account?.address;
      if (typeof address !== 'string' || !address || address !== address.trim()) {
        throw new Error(`Missing token account address on page ${page}`);
      }
      if (!seen.has(address)) addresses.push(address);
      seen.add(address);
    }
    yield { page, addresses };
    if (!next) return;
    cursor = next;
    cursors.add(cursor);
  }
}
