import { ethereumExplorerTransaction } from '../../shared/ethereum/network';
import type { PasskeyChainId } from '../../shared/passkeySafe';

export const passkeyNetworkName = (chainId: PasskeyChainId) => chainId === 1 ? 'Ethereum Mainnet' : 'Sepolia';
export const passkeyChainName = (chainId: PasskeyChainId) => chainId === 1 ? 'Ethereum Mainnet' : 'Ethereum Sepolia';
export const passkeyTransactionUrl = (chainId: PasskeyChainId, hash: string) =>
  ethereumExplorerTransaction(chainId, hash) ?? undefined;

export function passkeyWalletHref(chainId: PasskeyChainId, address?: string) {
  return `/wallet${chainId === 1 ? '?network=mainnet' : ''}${address ? '#wallet=' + address : ''}`;
}

export function passkeyRequestScope(chainId: PasskeyChainId) {
  return chainId === 1 ? { chainId } : {};
}
