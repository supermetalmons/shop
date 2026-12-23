import { ethereumNetwork, type EthereumNetwork } from './network.ts';
import { ETHEREUM_111K_DROP_ID, ETHEREUM_MAX_DELIVERY_ITEMS, ETHEREUM_MAX_MINT_QUANTITY, ETHEREUM_MAX_UNBOX_QUANTITY, normalizeEthereumAddress } from './protocol.ts';

export type Ethereum111kConfig = EthereumNetwork & {
  dropId: typeof ETHEREUM_111K_DROP_ID;
  contractAddress: string | null;
  metadataBaseUri: string;
  deploymentBlock: number;
  deploymentId?: string | null;
  catalogRevision?: number;
  enabled: boolean;
  testnet: true;
  cratePriceWei: string;
  warehousePriceWei: string;
  deliveryFeeWei: string;
  confirmationBlocks: number;
  maxMintQuantity: number;
  maxUnboxQuantity: number;
  maxDeliveryItems: number;
};

export function resolveEthereum111kConfig(input: {
  chainId?: number | string;
  contractAddress?: string | null;
  metadataBaseUri?: string;
  deploymentBlock?: number | string;
  walletRpcUrl?: string;
} = {}): Ethereum111kConfig {
  const chainId = Number(input.chainId || 11155111);
  if (chainId !== 11155111 && chainId !== 31337) throw new Error('111K development supports Sepolia or a local chain only');
  const deploymentBlock = Number(input.deploymentBlock || 0);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0) throw new Error('Invalid Ethereum deployment block');
  const contractAddress = normalizeEthereumAddress(input.contractAddress);
  const metadataBaseUri = ethereumMetadataBaseUri(input.metadataBaseUri || 'https://cdn.mons.shop/111k-sepolia/v17/', chainId);
  const network = ethereumNetwork(chainId);
  return {
    dropId: ETHEREUM_111K_DROP_ID, ...network,
    contractAddress, metadataBaseUri, deploymentBlock,
    walletRpcUrl: input.walletRpcUrl || network.walletRpcUrl,
    enabled: contractAddress !== null, testnet: true,
    cratePriceWei: '100000000000000', warehousePriceWei: '1100000000000000',
    deliveryFeeWei: '100000000000000', confirmationBlocks: 3,
    maxMintQuantity: ETHEREUM_MAX_MINT_QUANTITY, maxUnboxQuantity: ETHEREUM_MAX_UNBOX_QUANTITY,
    maxDeliveryItems: ETHEREUM_MAX_DELIVERY_ITEMS,
  };
}

export function ethereumMetadataBaseUri(value: string, chainId: number): string {
  const url = new URL(value);
  const hostedPaths = chainId === 31337 ? ['/111k-sepolia/', '/111k/'] :
    chainId === 11155111 ? ['/111k-sepolia/'] : chainId === 1 ? ['/111k/'] : [];
  const hosted = url.origin === 'https://cdn.mons.shop' && hostedPaths.some(prefix =>
    url.pathname === prefix || new RegExp(`^${prefix}[a-z0-9][a-z0-9-]{0,63}/$`).test(url.pathname));
  if (!hosted || url.username || url.password || url.search || url.hash ||
    !url.pathname.endsWith('/') || url.href !== value) throw new Error('Invalid Ethereum metadata base URI');
  return url.href;
}

export const DEFAULT_ETHEREUM_111K_CONFIG = Object.freeze(resolveEthereum111kConfig());
