import {
  ETHEREUM_OWNER_HATCHING_PATHS, type EthereumOwnerHatchingReadyResponse, type EthereumOwnerHatchRequest,
} from '../ethereum/ownerHatching.ts';
import {
  ethereumItemDisplayIdMaximum, isEthereumCrateTokenId, normalizeEthereumTokenId,
} from '../ethereum/protocol.ts';
import {
  ETHEREUM_REVEAL_MAX_TOKEN_IDS, ETHEREUM_REVEAL_PATHS, type EthereumRevealedArtwork, type EthereumRevealScope,
  type EthereumRevealTokensRequest, type EthereumRevealTokensResponse,
  type EthereumRevealTransactionRequest, type EthereumRevealTransactionResponse,
} from '../ethereum/reveal.ts';
import { ethereumCount, matchesEthereumAddress } from '../ethereum/validation.ts';
import { isEthereumMediaUrl, isEthereumMetadata, validEthereumCatalogScope } from './ethereumItems.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './validation.ts';

type Collection = Pick<EthereumRevealScope, 'chainId' | 'contractAddress'> &
  Partial<Pick<EthereumRevealScope, 'deploymentId' | 'dropId'>>;
const scopeKeys = ['deploymentId', 'dropId', 'chainId', 'contractAddress'];
const artworkKeys = [...scopeKeys, 'artworks', 'retryAfterMs'];

export function isArtworkTokenId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number(value) <= ethereumItemDisplayIdMaximum('artwork');
}

export function requestedArtworkIds(ids: readonly string[]): Set<string> | null {
  if (!Array.isArray(ids) || !ids.length) return null;
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length > 78) return null;
    const tokenId = normalizeEthereumTokenId(id);
    if (!isArtworkTokenId(tokenId)) return null;
    unique.add(tokenId);
    if (unique.size > ETHEREUM_REVEAL_MAX_TOKEN_IDS) return null;
  }
  return unique;
}

export function isRevealHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
}

function matchesCollection(value: unknown, request: Collection): value is EthereumRevealScope & Record<string, unknown> {
  return isRecord(value) && value.chainId === request.chainId && matchesEthereumAddress(value.contractAddress, request.contractAddress) &&
    typeof value.deploymentId === 'string' && typeof value.dropId === 'string' && value.dropId.length > 0 &&
    (request.deploymentId === undefined || value.deploymentId === request.deploymentId) &&
    (request.dropId === undefined || value.dropId === request.dropId) && validEthereumCatalogScope(value);
}

function isArtwork(value: unknown): value is EthereumRevealedArtwork {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value,
    ['tokenId', 'crateTokenId', 'category', 'name', 'image', 'aspectRatio', 'observation'],
    ['metadataRevision', 'readyToHatch', 'collectionBlock', 'description', 'animation_url', 'attributes'])) return false;
  const { observation, category, collectionBlock } = value;
  return isArtworkTokenId(value.tokenId) && isEthereumCrateTokenId(value.crateTokenId) &&
    isEthereumMetadata(value) && category !== undefined &&
    (collectionBlock == null || typeof collectionBlock === 'string' && collectionBlock.trim().length > 0) &&
    (value.readyToHatch === undefined || category === 'egg') &&
    isEthereumMediaUrl(value.image) && value.aspectRatio !== undefined && hasExactKeys(value.aspectRatio, ['width', 'height']) &&
    (category === 'video' || category === 'animated' || category === '3d' || category === 'html') === (value.animation_url !== undefined) &&
    isRecord(observation) && hasExactKeys(observation, ['transactionHash', 'blockHash', 'blockNumber']) &&
    isRevealHash(observation.transactionHash) && isRevealHash(observation.blockHash) && ethereumCount(observation.blockNumber);
}

function hasArtworks(value: unknown, request: Collection): value is EthereumRevealScope & Record<string, unknown> &
  { artworks: EthereumRevealedArtwork[]; retryAfterMs: number } {
  return matchesCollection(value, request) && ethereumCount(value.retryAfterMs) &&
    Array.isArray(value.artworks) && value.artworks.every(isArtwork);
}

function isTransaction(value: unknown, request: EthereumRevealTransactionRequest & Collection): value is EthereumRevealTransactionResponse {
  if (!hasArtworks(value, request) || !hasExactRequiredAndOptionalKeys(value, [...artworkKeys, 'status'], ['catalogRevision', 'observedBlock'])) return false;
  const { status, artworks, observedBlock } = value;
  if (status !== 'revealed' && status !== 'pending' && status !== 'reverted' && status !== 'not_unpack') return false;
  if ((status === 'revealed') !== Boolean(artworks.length) || new Set(artworks.map(item => item.tokenId)).size !== artworks.length) return false;
  if (observedBlock !== undefined && (!isRecord(observedBlock) || !hasExactKeys(observedBlock, ['number', 'hash']) ||
    !ethereumCount(observedBlock.number) || !isRevealHash(observedBlock.hash))) return false;
  return true;
}

function isTokens(value: unknown, request: EthereumRevealTokensRequest & Collection): value is EthereumRevealTokensResponse {
  if (!hasArtworks(value, request) || !hasExactRequiredAndOptionalKeys(value, [...artworkKeys, 'unresolved'], ['catalogRevision']) ||
    !Array.isArray(value.unresolved) || request.tokenIds?.length > ETHEREUM_REVEAL_MAX_TOKEN_IDS) return false;
  const remaining = requestedArtworkIds(request.tokenIds);
  if (!remaining) return false;
  for (const item of value.artworks) if (!remaining.delete(item.tokenId)) return false;
  for (const item of value.unresolved) {
    if (!isRecord(item) || !hasExactKeys(item, ['tokenId', 'status']) || !isArtworkTokenId(item.tokenId) ||
      !remaining.delete(item.tokenId) || (item.status !== 'recovering' && item.status !== 'unminted')) return false;
  }
  return remaining.size === 0;
}

function isReady(value: unknown, request: Collection): value is EthereumOwnerHatchingReadyResponse {
  if (!matchesCollection(value, request) || !hasExactRequiredAndOptionalKeys(value, [...scopeKeys, 'tokenIds'], ['catalogRevision']) ||
    !Array.isArray(value.tokenIds) || !value.tokenIds.every(isArtworkTokenId) || new Set(value.tokenIds).size !== value.tokenIds.length) return false;
  return true;
}

function hatch(value: unknown, request: EthereumOwnerHatchRequest & Collection) {
  return isTokens(value, { ...request, tokenIds: [request.tokenId] }) && !value.retryAfterMs &&
    !value.unresolved.length && value.artworks[0].category !== 'egg' ? value : null;
}

export const ethereumRevealRoutes = {
  ready: ethereumRoute('GET', ETHEREUM_OWNER_HATCHING_PATHS.ready,
    (value, request: Collection) => isReady(value, request) ? value : null),
  hatch: ethereumRoute('POST', ETHEREUM_OWNER_HATCHING_PATHS.hatch, hatch),
  transaction: ethereumRoute('POST', ETHEREUM_REVEAL_PATHS.transaction,
    (value, request: EthereumRevealTransactionRequest & Collection) => isTransaction(value, request) ? value : null),
  tokens: ethereumRoute('POST', ETHEREUM_REVEAL_PATHS.tokens,
    (value, request: EthereumRevealTokensRequest & Collection) => isTokens(value, request) ? value : null),
};
