import { ethereumRevealRoutes, isRevealHash, requestedArtworkIds } from '../../shared/api/ethereumReveal';
import type { EthereumRoute } from '../../shared/api/ethereumRoute';
import type { Ethereum111kConfig } from '../../shared/ethereum/config';
import type { EthereumRevealScope } from '../../shared/ethereum/reveal';
import { assertEthereumCatalog } from './catalogRevision';
import { EthereumApiError, requestEthereumRoute } from './request';
import { ethereumRetryAfterMs } from './retryAfter';

type RevealConfig = Pick<Ethereum111kConfig, 'chainId' | 'contractAddress' | 'catalogRevision' | 'deploymentId'>;

export class EthereumRevealApiError extends EthereumApiError {
  constructor(status: number, message: string, retryAfterMs: number | null) { super(status, message, null, null, retryAfterMs); }
}

function collection(config: RevealConfig) {
  if (!config.contractAddress) throw new Error('This Ethereum collection is not configured.');
  return { chainId: config.chainId, contractAddress: config.contractAddress };
}

async function request<Request, Result extends EthereumRevealScope>(route: EthereumRoute<Request, Result>,
  config: RevealConfig, body: NoInfer<Request>, signal?: AbortSignal): Promise<Result> {
  const result = await requestEthereumRoute(route, body, {
    body, signal, preserveTraitNumbers: true,
    invalidResponse: 'The artwork service returned an invalid response.',
    failure(response, detail) {
      const retryAfterMs = ethereumRetryAfterMs(response.headers.get('Retry-After'));
      return new EthereumRevealApiError(response.status, typeof detail.message === 'string' ? detail.message :
        'Artworks are temporarily unavailable. We will keep checking.', retryAfterMs !== null && retryAfterMs > 0 ? retryAfterMs : null);
    },
  });
  assertEthereumCatalog(config, result);
  return result;
}

export const ethereumRevealApi = {
  async transaction(config: RevealConfig, transactionHash: string, signal?: AbortSignal) {
    const hash = transactionHash.toLowerCase();
    if (!isRevealHash(hash)) throw new Error('Invalid Ethereum transaction hash.');
    return request(ethereumRevealRoutes.transaction, config, { ...collection(config), transactionHash: hash }, signal);
  },
  async tokens(config: RevealConfig, tokenIds: readonly string[], signal?: AbortSignal) {
    const ids = requestedArtworkIds(tokenIds);
    if (!ids) throw new Error('Invalid artwork token IDs.');
    return request(ethereumRevealRoutes.tokens, config, { ...collection(config), tokenIds: [...ids] }, signal);
  },
};
