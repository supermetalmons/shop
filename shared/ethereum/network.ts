export type EthereumNetwork = {
  chainId: number;
  chainName: string;
  walletRpcUrl: string;
  explorerUrl: string;
};

export function ethereumNetwork(chainId: number): EthereumNetwork {
  switch (chainId) {
    case 1:
      return { chainId, chainName: 'Ethereum', walletRpcUrl: 'https://ethereum-rpc.publicnode.com',
        explorerUrl: 'https://etherscan.io' };
    case 11155111:
      return { chainId, chainName: 'Sepolia', walletRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        explorerUrl: 'https://sepolia.etherscan.io' };
    case 31337:
      return { chainId, chainName: 'Local Ethereum', walletRpcUrl: 'http://127.0.0.1:8545', explorerUrl: '' };
    default:
      throw new Error('Unsupported Ethereum network');
  }
}

export function ethereumExplorerTransaction(network: Pick<EthereumNetwork, 'explorerUrl'> | number, hash: string): string | null {
  const { explorerUrl } = typeof network === 'number' ? ethereumNetwork(network) : network;
  const match = /^0x([0-9a-f]{64})$/i.exec(hash);
  return explorerUrl && match ? `${explorerUrl}/tx/0x${match[1]}` : null;
}
