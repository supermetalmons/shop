import type { Ethereum111kConfig, EthereumInventoryItem, EthereumInventoryResponse } from '../../shared/ethereum/api';
import { ETHEREUM_MAX_INVENTORY_EXPECTED_IDS } from '../../shared/ethereum/protocol';
import { ethereumApi } from './api';
import { assertEthereumCatalog, assertSameEthereumCatalog, retainEthereumMetadata } from './catalogRevision';

export async function fetchEthereumInventory(
  config: Ethereum111kConfig,
  owner: string,
  signal: AbortSignal,
  expectedTokenIds: string[] = [],
  onPreview?: (items: EthereumInventoryItem[]) => void,
): Promise<EthereumInventoryResponse> {
  const expected = [...new Set(expectedTokenIds)];
  let previousItems = new Map<string, EthereumInventoryItem>();
  for (let attempt = 0; ; attempt++) {
    const items = new Map<string, EthereumInventoryItem>();
    const cursors = new Set<string>();
    const revisions = new Set<number>();
    let visible = 0;
    let nextPreview = 1;
    let observedBlock = Infinity;
    let catalog: Pick<EthereumInventoryResponse, 'catalogRevision' | 'deploymentId'> | undefined;
    const readPage = async (cursor: string | null, hints: string[]) => {
      signal.throwIfAborted();
      if (onPreview && visible >= nextPreview) {
        onPreview([...items.values()]);
        nextPreview = visible * 2;
      }
      const page = await ethereumApi.inventory(config, owner, cursor, signal, hints);
      signal.throwIfAborted();
      assertEthereumCatalog(config, page);
      if (catalog) assertSameEthereumCatalog(catalog, page);
      revisions.add(page.catalogRevision ?? 0);
      catalog = { ...(page.catalogRevision !== undefined || catalog?.catalogRevision !== undefined
        ? { catalogRevision: Math.max(page.catalogRevision ?? 0, catalog?.catalogRevision ?? 0) } : {}),
        ...(page.deploymentId !== undefined && { deploymentId: page.deploymentId }) };
      for (const item of page.items) {
        const existing = items.get(item.id);
        if (!existing && !item.kind.endsWith('_receipt')) visible++;
        items.set(item.id, retainEthereumMetadata(existing ?? previousItems.get(item.id), item));
      }
      observedBlock = Math.min(observedBlock, page.observedBlock);
      if (revisions.size > 1 && nextPreview !== Infinity) {
        nextPreview = Infinity;
        onPreview?.([]);
      }
      return page.nextCursor;
    };
    let cursor = await readPage(null, expected.slice(0, ETHEREUM_MAX_INVENTORY_EXPECTED_IDS));
    while (cursor !== null) {
      if (!cursor || cursors.has(cursor)) throw new Error('Couldn’t load your collection. Please try again.');
      cursors.add(cursor);
      cursor = await readPage(cursor, []);
    }
    for (let offset = ETHEREUM_MAX_INVENTORY_EXPECTED_IDS; offset < expected.length; offset += ETHEREUM_MAX_INVENTORY_EXPECTED_IDS) {
      await readPage(null, expected.slice(offset, offset + ETHEREUM_MAX_INVENTORY_EXPECTED_IDS));
    }
    if (attempt === 0 && revisions.size > 1) { previousItems = items; continue; }
    return { ...catalog, items: [...items.values()], nextCursor: null, observedBlock };
  }
}
