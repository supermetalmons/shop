import type { Ethereum111kConfig, EthereumInventoryItem, EthereumInventoryResponse } from '../../shared/ethereum/api';
import { ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE } from '../../shared/ethereum/protocol';
import { abortScope } from '../lib/abortScope';
import { ethereumApi } from './api';
import { assertEthereumCatalog, assertSameEthereumCatalog, retainEthereumMetadata } from './catalogRevision';

function takeExpectedIds(remaining: Set<string>): string[] {
  const ids: string[] = [];
  for (const id of remaining) {
    remaining.delete(id);
    ids.push(id);
    if (ids.length === ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE) break;
  }
  return ids;
}

export async function fetchEthereumInventory(
  config: Ethereum111kConfig,
  owner: string,
  callerSignal: AbortSignal,
  expectedTokenIds: string[] = [],
  onPreview?: (items: EthereumInventoryItem[]) => void,
): Promise<EthereumInventoryResponse> {
  let previousItems: Map<string, EthereumInventoryItem> | undefined;
  let deployment: Pick<EthereumInventoryResponse, 'deploymentId'> | undefined;
  for (;;) {
    const remaining = new Set(expectedTokenIds);
    const items = new Map<string, EthereumInventoryItem>();
    const cursors = new Set<string>();
    const revisions = new Set<number>();
    let visible = 0;
    let nextPreview = 1;
    let observedBlock = Infinity;
    let catalogRevision: number | undefined;
    const cancellation = new AbortController();
    const { signal, dispose } = abortScope([callerSignal, cancellation.signal]);
    const readPage = async (cursor: string | null, expectedOnly = false) => {
      const ids = cursor ? [] : takeExpectedIds(remaining);
      const target = deployment?.deploymentId && !config.deploymentId ? { ...config, ...deployment } : config;
      const page = await ethereumApi.inventory(target, owner, cursor, signal, ids, { expectedOnly });
      signal.throwIfAborted();
      if (deployment) assertSameEthereumCatalog(deployment, page);
      else {
        assertEthereumCatalog(config, page);
        deployment = page.deploymentId === undefined ? {} : { deploymentId: page.deploymentId };
      }
      return page;
    };
    const merge = (page: EthereumInventoryResponse) => {
      revisions.add(page.catalogRevision ?? 0);
      if (page.catalogRevision !== undefined) catalogRevision = Math.max(catalogRevision ?? 0, page.catalogRevision);
      for (const item of page.items) {
        remaining.delete(item.tokenId);
        const existing = items.get(item.id);
        if (!existing && !item.kind.endsWith('_receipt')) visible++;
        items.set(item.id, retainEthereumMetadata(existing ?? previousItems?.get(item.id), item));
      }
      observedBlock = Math.min(observedBlock, page.observedBlock);
    };
    try {
      let cursor: string | null = null;
      let readOwners = true;
      do {
        signal.throwIfAborted();
        const requests: Promise<EthereumInventoryResponse>[] = [];
        if (readOwners) requests.push(readPage(cursor));
        while (remaining.size && requests.length < 2) requests.push(readPage(null, true));
        const pages = await Promise.all(requests);
        signal.throwIfAborted();
        for (const page of pages) merge(page);
        cursor = pages[0].nextCursor;
        readOwners = cursor !== null;
        if (cursor !== null) {
          if (!cursor || cursors.has(cursor)) throw new Error('Couldn’t load your collection. Please try again.');
          cursors.add(cursor);
        }
        if (revisions.size > 1 && nextPreview !== Infinity) {
          nextPreview = Infinity;
          onPreview?.([]);
          if (!previousItems) break;
        } else if (onPreview && visible >= nextPreview && (readOwners || remaining.size)) {
          onPreview([...items.values()]);
          nextPreview = visible * 2;
        }
      } while (readOwners || remaining.size);
    } catch (error) {
      cancellation.abort(error);
      throw error;
    } finally { dispose(); }
    if (!previousItems && revisions.size > 1) { previousItems = items; continue; }
    return {
      ...deployment,
      ...(catalogRevision !== undefined && { catalogRevision }),
      items: [...items.values()], nextCursor: null, observedBlock,
    };
  }
}
