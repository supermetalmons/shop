import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.js';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import type { DmxSaleChainId } from '../../../../shared/ethereum/dmxSale.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { EthereumApiError } from './ethereumError.js';
import { RpcProviderError } from './ethereumProvider.js';
import { matchingDmxRedemptionProof } from './dmxRedemptionProof.js';
import { ethereumReceipt, parseEthereumLog, type EthereumLog } from './ethereumRead.js';
import { ethereumBlockSnapshot, ethereumCallBatch, ethereumRpc, verifyEthereumBlockSnapshot,
  type EthereumTimedBlockSnapshot, type EthereumReadContext } from './ethereumRuntime.js';
import { type DmxRedemptionRow } from './dmxRedemptionStore.js';

export type DmxRedemptionContext = EthereumReadContext & {
  env: Env; nowMs: number;
  config: { chainId: DmxSaleChainId; contractAddress: string; enabled: true;
    dropId: 'divination_machina_x' | 'divination_machina_x_testnet'; metadataBaseUri: string; deploymentBlock: number };
};

function redemptionChanged(): never {
  throw new EthereumApiError('aborted', 'Ethereum changed during redemption verification.');
}

export function dmxFinalizedSnapshot(context: EthereumReadContext) {
  return ethereumBlockSnapshot(context, 'finalized', { timestamp: true, requireLowercaseHash: true,
    unavailable: () => { throw new EthereumApiError('unavailable', 'Ethereum finality is unavailable.'); } });
}

export function verifyDmxFinalizedSnapshot(context: EthereumReadContext, snapshot: EthereumTimedBlockSnapshot,
  proof?: DmxRedemptionProof) {
  if (proof?.blockNumber === snapshot.blockNumber && proof.blockHash !== snapshot.blockHash) return redemptionChanged();
  return verifyEthereumBlockSnapshot(context, snapshot, { requireLowercaseHash: true, changed: redemptionChanged });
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
        await verifyDmxFinalizedSnapshot(context, final, proof);
        return { proof, finalized: proof.blockNumber <= final.blockNumber };
      }
    }
  }
  const from = row.next_block;
  let through = Math.min(final.blockNumber, from + 1_999);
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
    await verifyDmxFinalizedSnapshot(context, final, proof);
    return { proof, finalized: true };
  }
  const [usedResult] = await ethereumCallBatch(context,
    [encodeCall('usedRedemptionOrders(uint256)', ['uint256'], [row.order_id])], final.blockHash);
  const [used] = decodeReturn(['bool'], usedResult);
  await verifyDmxFinalizedSnapshot(context, final);
  if (used && through === final.blockNumber) throw new EthereumApiError('unavailable', 'DMX redemption proof is still being recovered.');
  return { nextBlock: Math.max(from, through + 1), expired: !used && final.timestamp > row.deadline };
}
