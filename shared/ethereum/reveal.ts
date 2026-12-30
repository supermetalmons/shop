export const ETHEREUM_REVEAL_PATHS = {
  transaction: '/ethereum/111k/reveal/transaction',
  tokens: '/ethereum/111k/reveal/tokens',
} as const;

export const MAX_REVEAL_METADATA_BYTES = 512 * 1024;
export const ETHEREUM_REVEAL_MAX_TOKEN_IDS = 500;
export const ETHEREUM_REVEAL_RETRY_MS = 2_000;

export const REVEAL_ENRICHMENT_VERSION = 'v0';
export type EthereumArtworkCategory = 'egg' | 'painting' | 'video' | '3d' | 'animated' | 'html';
export type EthereumArtworkAttribute = { trait_type: string; value: string | number | boolean };
export type EthereumArtworkAspectRatio = { width: number; height: number };
export type EthereumRevealObservation = { transactionHash: string; blockNumber: number; blockHash: string };
export type EthereumRevealScope = {
  deploymentId: string;
  catalogRevision?: number;
  dropId: string;
  chainId: number;
  contractAddress: string;
};
export type EthereumRevealedArtwork = {
  metadataRevision?: number;
  readyToHatch?: true;
  collectionBlock?: string | null;
  tokenId: string;
  crateTokenId: string;
  category: EthereumArtworkCategory;
  name: string;
  description?: string;
  image: string;
  animation_url?: string;
  aspectRatio: EthereumArtworkAspectRatio;
  attributes?: EthereumArtworkAttribute[];
  observation: EthereumRevealObservation;
};
export type EthereumRevealTransactionRequest = {
  chainId: number;
  contractAddress: string;
  transactionHash: string;
};
export type EthereumRevealTokensRequest = {
  chainId: number;
  contractAddress: string;
  tokenIds: string[];
};
export type EthereumRevealTransactionResponse = EthereumRevealScope & {
  status: 'pending' | 'revealed' | 'reverted' | 'not_unpack';
  artworks: EthereumRevealedArtwork[];
  retryAfterMs: number;
  observedBlock?: { number: number; hash: string };
};
export type EthereumRevealTokensResponse = EthereumRevealScope & {
  artworks: EthereumRevealedArtwork[];
  unresolved: Array<{ tokenId: string; status: 'recovering' | 'unminted' }>;
  retryAfterMs: number;
};
export type EthereumRevealResult<T> =
  | { kind: 'ready'; value: T }
  | { kind: 'admission' }
  | { kind: 'capacity' };
