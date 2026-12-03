import { decodeReturn, encodeAbi, ETHEREUM_EVENT_TOPICS } from '../../../../shared/ethereum/abi.js';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.js';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.js';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import { EthereumApiError } from './ethereumError.js';
import type { EthereumReceipt } from './ethereumRead.js';
import { rpcInteger } from './ethereumRuntime.js';
import { dmxRedemptionTokenIds, type DmxRedemptionRow } from './dmxRedemptionStore.js';

const TRANSFER_TOPIC = ETHEREUM_EVENT_TOPICS.Transfer;
const ZERO = '0x' + '0'.repeat(40);
const HASH = /^0x[0-9a-f]{64}$/;

function topicAddress(topic: string): string {
  if (!/^0x0{24}[0-9a-f]{40}$/i.test(topic)) throw new EthereumApiError('permission-denied', 'Invalid redemption event.');
  return '0x' + topic.slice(-40).toLowerCase();
}

export function matchingDmxRedemptionProof(row: DmxRedemptionRow, receipt: EthereumReceipt): DmxRedemptionProof {
  const ids = dmxRedemptionTokenIds(row);
  const receipts = ids.map(id => String(dmxRedemptionReceiptTokenId(Number(id))));
  const deny = (): never => { throw new EthereumApiError('permission-denied', 'The transaction does not match this DMX redemption.'); };
  if (receipt.status !== '0x1' || !HASH.test(receipt.transactionHash) || !HASH.test(receipt.blockHash)) return deny();
  const collectionLogs = receipt.logs.filter(log => log.address.toLowerCase() === row.contract_address);
  const events = collectionLogs.filter(log => log.topics[0] === DMX_REDEEMED_TOPIC && log.topics[1] === encodeAbi(['uint256'], [row.order_id]));
  if (events.length !== 1) return deny();
  const event = events[0];
  if (event.removed || event.topics.length !== 4 || topicAddress(event.topics[2]) !== row.wallet ||
    topicAddress(event.topics[3]) !== row.wallet) return deny();
  let decoded: unknown[];
  try { decoded = decodeReturn(['uint256', 'uint256[]', 'uint256[]', 'uint256[]', 'uint256'], event.data); }
  catch { return deny(); }
  const [fee, inputs, outputs, receiptIds, config] = decoded;
  if (fee !== 0n || config !== 0n || !Array.isArray(inputs) || !Array.isArray(outputs) || !Array.isArray(receiptIds) ||
    JSON.stringify(inputs.map(String)) !== row.token_ids_json || outputs.length !== 0 ||
    JSON.stringify(receiptIds.map(String)) !== JSON.stringify(receipts)) return deny();
  const matchingTransfer = (tokenId: string, from: string, to: string) => collectionLogs.filter(log =>
    log.topics.length === 4 && log.topics[0] === TRANSFER_TOPIC &&
    log.topics[1] === encodeAbi(['address'], [from]) && log.topics[2] === encodeAbi(['address'], [to]) &&
    log.topics[3] === encodeAbi(['uint256'], [tokenId]));
  const requiredLogs = [event, ...ids.flatMap(id => matchingTransfer(id, row.wallet, ZERO)),
    ...receipts.flatMap(id => matchingTransfer(id, ZERO, row.wallet))];
  if (ids.some(id => matchingTransfer(id, row.wallet, ZERO).length !== 1) ||
    receipts.some(id => matchingTransfer(id, ZERO, row.wallet).length !== 1) || requiredLogs.some(log =>
      log.removed || log.transactionHash !== receipt.transactionHash || log.blockHash !== receipt.blockHash ||
      log.blockNumber !== receipt.blockNumber)) return deny();
  return { chainId: row.chain_id, collectionAddress: row.contract_address, orderId: row.order_id,
    cardIds: ids.map(Number), receiptTokenIds: receipts, transactionHash: receipt.transactionHash,
    blockNumber: rpcInteger(receipt.blockNumber), blockHash: receipt.blockHash };
}
