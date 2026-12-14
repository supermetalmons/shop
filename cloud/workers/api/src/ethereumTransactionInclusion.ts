import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { isRecord } from './dataAccess.js';
import { ethereumAddress, ethereumRpc, rpcInteger, type EthereumReadContext } from './ethereumRuntime.js';

type InclusionChecks = {
  deploymentBlock: number;
  unavailable: () => never;
  mismatch?: () => never;
  requireHexValue?: boolean;
};

type TransactionInclusion = {
  sender: string;
  recipient: string;
  blockNumber: number;
  blockHash: string;
  status: '0x0' | '0x1';
  logs: unknown[];
  input: unknown;
  value: unknown;
  countConfirmations: () => number;
};

export async function readEthereumTransactionInclusion(read: EthereumReadContext, transactionHash: string,
  { deploymentBlock, unavailable, mismatch = unavailable, requireHexValue }: InclusionChecks): Promise<TransactionInclusion | null> {
  const receipt = await ethereumRpc(read, 'eth_getTransactionReceipt', [transactionHash]);
  if (receipt === null) return null;
  if (!isRecord(receipt) || typeof receipt.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== transactionHash ||
    typeof receipt.blockHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) ||
    (receipt.status !== '0x0' && receipt.status !== '0x1') || !Array.isArray(receipt.logs)) return unavailable();
  const sender = ethereumAddress(receipt.from);
  const recipient = ethereumAddress(receipt.to);
  const blockNumber = rpcInteger(receipt.blockNumber);
  const blockHash = receipt.blockHash.toLowerCase();
  if (blockNumber < deploymentBlock) return unavailable();
  const [transaction, head, canonical] = await Promise.all([
    ethereumRpc(read, 'eth_getTransactionByHash', [transactionHash]), ethereumRpc(read, 'eth_blockNumber', []),
    ethereumRpc(read, 'eth_getBlockByNumber', [ethereumHexQuantity(blockNumber), false]),
  ]);
  if (!isRecord(canonical)) return unavailable();
  if (typeof canonical.hash !== 'string' || canonical.hash.toLowerCase() !== blockHash) return null;
  if (!isRecord(transaction)) return unavailable();
  if (ethereumAddress(transaction.from) !== sender || ethereumAddress(transaction.to) !== recipient ||
    typeof transaction.hash !== 'string' || transaction.hash.toLowerCase() !== transactionHash ||
    typeof transaction.blockHash !== 'string' || transaction.blockHash.toLowerCase() !== blockHash ||
    rpcInteger(transaction.blockNumber) !== blockNumber ||
    requireHexValue && (typeof transaction.value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(transaction.value)) ||
    transaction.chainId !== undefined && rpcInteger(transaction.chainId) !== read.config.chainId) return mismatch();
  return { sender, recipient, blockNumber, blockHash, status: receipt.status, logs: receipt.logs,
    input: transaction.input, value: transaction.value, countConfirmations: () => Math.max(0, rpcInteger(head) - blockNumber + 1) };
}
