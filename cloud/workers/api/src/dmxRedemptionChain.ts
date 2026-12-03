import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.js';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import type { DmxSaleChainId } from '../../../../shared/ethereum/dmxSale.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { EthereumApiError } from './ethereumError.js';
import { RpcProviderError } from './ethereumProvider.js';
import { matchingDmxRedemptionProof } from './dmxRedemptionProof.js';
import { ethereumReceipt, parseEthereumLog, type EthereumLog } from './ethereumRead.js';
import { ethereumCallBatch, ethereumRpc, rpcInteger, type EthereumReadContext } from './ethereumRuntime.js';
import { type DmxRedemptionRow } from './dmxRedemptionStore.js';

export type DmxRedemptionContext = EthereumReadContext & {
  env: Env; nowMs: number;
  config: { chainId: DmxSaleChainId; contractAddress: string; enabled: true;
    dropId: 'divination_machina_x' | 'divination_machina_x_testnet'; metadataBaseUri: string; deploymentBlock: number };
};

const HASH = /^0x[0-9a-f]{64}$/;

type FinalizedSnapshot = { number: number; hash: string; timestamp: number };

export async function dmxFinalizedSnapshot(context: EthereumReadContext): Promise<FinalizedSnapshot> {
  const block = await ethereumRpc(context, 'eth_getBlockByNumber', ['finalized', false]);
  if (!block || typeof block !== 'object' || !('hash' in block) || typeof block.hash !== 'string' || !HASH.test(block.hash) ||
    !('number' in block) || !('timestamp' in block)) throw new EthereumApiError('unavailable', 'Ethereum finality is unavailable.');
  return { number: rpcInteger(block.number), hash: block.hash, timestamp: rpcInteger(block.timestamp) };
}

export async function verifyDmxFinalizedSnapshot(context: EthereumReadContext, snapshot: FinalizedSnapshot): Promise<void> {
  const block = await ethereumRpc(context, 'eth_getBlockByNumber', [ethereumHexQuantity(snapshot.number), false]);
  if (!block || typeof block !== 'object' || !('hash' in block) || block.hash !== snapshot.hash) {
    throw new EthereumApiError('aborted', 'Ethereum changed during redemption verification.');
  }
}

export async function inspectDmxRedemption(context: DmxRedemptionContext, row: DmxRedemptionRow,
  reportedHash?: string): Promise<{ proof: DmxRedemptionProof; finalized: boolean } | { nextBlock: number; expired: boolean }> {
  const final = await dmxFinalizedSnapshot(context);
  const hash = reportedHash ?? row.transaction_hash;
  if (hash) {
    const { receipt } = await ethereumReceipt(context, hash, true);
    if (receipt?.status === '0x1') {
      let proof: DmxRedemptionProof | undefined;
      try { proof = matchingDmxRedemptionProof(row, receipt); }
      catch (error) { if (reportedHash) throw error; }
      if (proof) {
        if (proof.blockNumber === final.number && proof.blockHash !== final.hash) {
          throw new EthereumApiError('aborted', 'Ethereum changed during redemption verification.');
        }
        await verifyDmxFinalizedSnapshot(context, final);
        return { proof, finalized: proof.blockNumber <= final.number };
      }
    }
  }
  const from = row.next_block;
  let through = Math.min(final.number, from + 1_999);
  let logs: EthereumLog[] = [];
  if (from <= through) {
    let raw: unknown;
    for (;;) {
      context.signal.throwIfAborted();
      try {
        raw = await ethereumRpc(context, 'eth_getLogs', [{ address: row.contract_address,
          fromBlock: ethereumHexQuantity(from), toBlock: ethereumHexQuantity(through),
          topics: [DMX_REDEEMED_TOPIC, encodeAbi(['uint256'], [row.order_id])] }]);
        break;
      } catch (error) {
        context.signal.throwIfAborted();
        if (!(error instanceof RpcProviderError) || error.kind !== 'range' || through === from) throw error;
        through = from + Math.floor((through - from) / 2);
      }
    }
    if (!Array.isArray(raw)) throw new EthereumApiError('unavailable', 'DMX redemption history is unavailable.');
    logs = raw.map(parseEthereumLog).filter(log => !log.removed);
  }
  if (logs.length > 1) throw new EthereumApiError('unavailable', 'Conflicting DMX redemption history.');
  if (logs.length === 1) {
    const { receipt } = await ethereumReceipt(context, logs[0].transactionHash);
    if (!receipt) throw new EthereumApiError('unavailable', 'DMX redemption confirmation is unavailable.');
    const proof = matchingDmxRedemptionProof(row, receipt);
    if (proof.blockNumber > through || proof.blockNumber < from) throw new EthereumApiError('unavailable', 'Invalid DMX redemption history.');
    if (proof.blockNumber === final.number && proof.blockHash !== final.hash) {
      throw new EthereumApiError('aborted', 'Ethereum changed during redemption verification.');
    }
    await verifyDmxFinalizedSnapshot(context, final);
    return { proof, finalized: true };
  }
  const [usedResult] = await ethereumCallBatch(context,
    [encodeCall('usedRedemptionOrders(uint256)', ['uint256'], [row.order_id])], final.hash);
  const [used] = decodeReturn(['bool'], usedResult);
  await verifyDmxFinalizedSnapshot(context, final);
  if (used && through === final.number) throw new EthereumApiError('unavailable', 'DMX redemption proof is still being recovered.');
  return { nextBlock: Math.max(from, through + 1), expired: !used && final.timestamp > row.deadline };
}
