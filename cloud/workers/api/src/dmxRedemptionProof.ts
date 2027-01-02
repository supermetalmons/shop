import { CardsRedeemed, Transfer } from '../../../../shared/ethereum/tarotCards.generated.js';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.js';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.js';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import { EthereumApiError } from './ethereumError.js';
import type { EthereumReceipt } from './ethereumRead.js';
import { rpcInteger } from './ethereumRuntime.js';
import { dmxRedemptionTokenIds, type DmxRedemptionRow } from './dmxRedemptionStore.js';

const ZERO = '0x' + '0'.repeat(40);
const HASH = /^0x[0-9a-f]{64}$/;

export function matchingDmxRedemptionProof(row: DmxRedemptionRow, receipt: EthereumReceipt): DmxRedemptionProof {
  const ids = dmxRedemptionTokenIds(row);
  const receipts = ids.map(id => String(dmxRedemptionReceiptTokenId(Number(id))));
  const deny = (): never => { throw new EthereumApiError('permission-denied', 'The transaction does not match this DMX redemption.'); };
  if (receipt.status !== '0x1' || !HASH.test(receipt.transactionHash) || !HASH.test(receipt.blockHash)) return deny();
  const collectionLogs = receipt.logs.filter(log => log.address.toLowerCase() === row.contract_address);
  const [, order, wallet, recipient] = CardsRedeemed.encodeTopics(row.order_id, row.wallet, row.wallet);
  const events = collectionLogs.filter(log => log.topics[0] === DMX_REDEEMED_TOPIC && log.topics[1] === order);
  if (events.length !== 1) return deny();
  const event = events[0];
  if (event.removed || event.topics.length !== 4 || event.topics[2].toLowerCase() !== wallet ||
    event.topics[3].toLowerCase() !== recipient) return deny();
  let decoded;
  try { decoded = CardsRedeemed.decodeData(event.data); }
  catch { return deny(); }
  const [fee, inputs, outputs, receiptIds, config] = decoded;
  if (fee !== 0n || config !== 0n ||
    JSON.stringify(inputs.map(String)) !== row.token_ids_json || outputs.length !== 0 ||
    JSON.stringify(receiptIds.map(String)) !== JSON.stringify(receipts)) return deny();
  const transfer = (from: string, to: string, tokenId: string) => {
    const topics = Transfer.encodeTopics(from, to, tokenId);
    const matches = collectionLogs.filter(log =>
      log.topics.length === topics.length && topics.every((topic, i) => log.topics[i] === topic));
    return matches.length === 1 ? matches[0] : deny();
  };
  const requiredLogs = [event, ...ids.map(id => transfer(row.wallet, ZERO, id)), ...receipts.map(id => transfer(ZERO, row.wallet, id))];
  if (requiredLogs.some(log => log.removed || log.transactionHash !== receipt.transactionHash ||
    log.blockHash !== receipt.blockHash || log.blockNumber !== receipt.blockNumber)) return deny();
  return { chainId: row.chain_id, collectionAddress: row.contract_address, orderId: row.order_id,
    cardIds: ids.map(Number), receiptTokenIds: receipts, transactionHash: receipt.transactionHash,
    blockNumber: rpcInteger(receipt.blockNumber), blockHash: receipt.blockHash };
}
