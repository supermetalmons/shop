import { ethereumPublicRoutes as routes } from '../../shared/api/ethereumPublic';
import type {
  Ethereum111kConfig, EthereumInventoryItem, EthereumInventoryResponse, EthereumTransactionConfirmResponse,
} from '../../shared/ethereum/api';
import { fixedEthereumMetadata } from '../../shared/ethereum/fixedMetadata';
import {
  ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE, ETHEREUM_MAX_INVENTORY_EXPECTED_IDS, ETHEREUM_MAX_RELICS,
  normalizeEthereumAddress, type EthereumMetadata,
} from '../../shared/ethereum/protocol';
import { abortScope } from '../lib/abortScope';
import { assertEthereumCatalog, assertSameEthereumCatalog, retainEthereumMetadata } from './catalogRevision';
import { ethereumProfileApi } from './profileApi';
import { matchesEthereumOperationEvent } from './recovery';
import { decodeEthereumResponse, EthereumApiError, requestEthereumRoute } from './request';
import type { EthereumSubmission } from './state';

export { EthereumApiError };

function invalid(): never { throw new Error('The Ethereum service returned an invalid response.'); }

function requiredAddress(input: string | null): string {
  const address = normalizeEthereumAddress(input);
  if (!address || /^0x0{40}$/.test(address)) return invalid();
  return address;
}

function collection(config: Ethereum111kConfig) {
  const { chainId, contractAddress, dropId, deploymentId } = config;
  return { chainId, contractAddress, dropId, deploymentId };
}

export const ethereumApi = {
  ...ethereumProfileApi,
  config(signal?: AbortSignal) { return requestEthereumRoute(routes.config, undefined, { signal }); },
  async relics(config: Ethereum111kConfig, owner: string | null, signal?: AbortSignal) {
    const contractAddress = requiredAddress(config.contractAddress);
    const address = owner === null ? null : requiredAddress(owner);
    const query = new URLSearchParams({ chainId: String(config.chainId), contractAddress });
    if (address) query.set('owner', address);
    return requestEthereumRoute(routes.relics, { chainId: config.chainId, contractAddress, owner: address }, { query, signal });
  },
  async relicMetadata(config: Ethereum111kConfig, signal?: AbortSignal): Promise<EthereumMetadata[]> {
    const metadata = new Array<EthereumMetadata>(ETHEREUM_MAX_RELICS);
    const cancellation = new AbortController();
    const { signal: combined, dispose } = abortScope(signal ? [signal, cancellation.signal] : [cancellation.signal]);
    let next = 0;
    try {
      await Promise.all(Array.from({ length: 4 }, async () => {
        try {
          while (next < metadata.length) {
            combined.throwIfAborted();
            const index = next++;
            const displayId = index + 1;
            const request = { ...collection(config), kind: 'relic' as const, displayId };
            const fixed = fixedEthereumMetadata(config, request.kind, displayId);
            metadata[index] = fixed ? decodeEthereumResponse(routes.metadata, fixed, request)
              : await requestEthereumRoute(routes.metadata, request, {
                query: new URLSearchParams({ kind: request.kind, displayId: String(displayId) }), signal: combined, preserveTraitNumbers: true,
              });
          }
        } catch (error) { cancellation.abort(error); throw error; }
      }));
      combined.throwIfAborted();
      return metadata;
    } finally { dispose(); }
  },
  async stats(config: Ethereum111kConfig, owner: string | null, signal?: AbortSignal) {
    const address = owner === null ? null : requiredAddress(owner);
    const query = address ? new URLSearchParams({ owner: address }) : undefined;
    return requestEthereumRoute(routes.stats, { ...collection(config), owner: address }, { query, signal });
  },
  async inventory(config: Ethereum111kConfig, owner: string, cursor: string | null, signal?: AbortSignal, expectedTokenIds: string[] = []): Promise<EthereumInventoryResponse> {
    const expected = cursor ? [] : [...new Set(expectedTokenIds)];
    if (expected.length > ETHEREUM_MAX_INVENTORY_EXPECTED_IDS) throw new Error('Too many expected Ethereum token IDs.');
    const batches: string[][] = [];
    for (let offset = 0; offset < expected.length; offset += ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE) {
      batches.push(expected.slice(offset, offset + ETHEREUM_INVENTORY_EXPECTED_REQUEST_SIZE));
    }
    if (!batches.length) batches.push([]);
    for (let attempt = 0; ; attempt++) {
      const pages: EthereumInventoryResponse[] = [];
      for (let offset = 0; offset < batches.length; offset += 2) {
        signal?.throwIfAborted();
        pages.push(...await Promise.all(batches.slice(offset, offset + 2).map(async ids => {
          const params = new URLSearchParams({ owner });
          if (cursor) params.set('cursor', cursor);
          else if (ids.length) params.set('expectedTokenIds', ids.join(','));
          const page = await requestEthereumRoute(routes.inventory, {
            ...collection(config), owner, cursor,
          }, { query: params, signal, preserveTraitNumbers: true });
          assertEthereumCatalog(config, page);
          return page;
        })));
      }
      for (const page of pages) assertSameEthereumCatalog(pages[0], page);
      const catalogRevision = Math.max(...pages.map(page => page.catalogRevision ?? 0));
      if (attempt === 0 && pages.some(page => (page.catalogRevision ?? 0) !== catalogRevision)) continue;
      const items = new Map<string, EthereumInventoryItem>();
      for (const item of pages.flatMap(page => page.items)) items.set(item.id, retainEthereumMetadata(items.get(item.id), item));
      return {
        ...pages[0],
        ...(pages.some(page => page.catalogRevision !== undefined) && { catalogRevision }),
        items: [...items.values()],
        observedBlock: Math.min(...pages.map(page => page.observedBlock)),
      };
    }
  },
  async confirm(transactionHash: string, config: Ethereum111kConfig, owner: string, signal?: AbortSignal, operation?: EthereumSubmission): Promise<EthereumTransactionConfirmResponse> {
    const { logs, ...value } = await requestEthereumRoute(routes.transactionsConfirm, {
      ...collection(config), transactionHash,
    }, { body: { transactionHash }, signal, preserveTraitNumbers: true });
    if (value.status === 'confirmed' && operation && operation.action !== 'cancel') {
      if (!operation.intent) throw new Error('The saved transaction is missing its original request. Check your wallet before stopping tracking.');
      const { contractAddress } = config;
      if (!logs || !contractAddress) return invalid();
      const matches = logs.filter(log => matchesEthereumOperationEvent(operation, owner, contractAddress, log)).length;
      if (matches !== 1) {
        if (value.confirmations < config.confirmationBlocks) {
          return { ...value, status: 'pending', items: [], burnedTokenIds: [] };
        }
        if (matches > 1) throw new EthereumApiError(409, 'This transaction contains multiple matching operations. Check your wallet before stopping tracking.', 'operation-ambiguous');
        throw new EthereumApiError(409, 'The Ethereum operation did not succeed. Check your wallet before trying again.', 'operation-failed');
      }
    }
    return { ...value, items: value.items.filter(item => item.owner === owner) };
  },
};
