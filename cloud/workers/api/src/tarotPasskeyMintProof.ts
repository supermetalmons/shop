import { keccak256, toHex, type Hex } from 'viem';
import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { isTarotClaimToInput, tarotReceiptTokenId } from '../../../../shared/ethereum/tarot.js';
import { TAROT_CLAIMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.js';
import { ethereumAddress, ethereumRpc, rpcInteger, verifyEthereumBlockSnapshot } from './ethereumRuntime.js';
import { requireClaimLogs, type TarotContext } from './tarotClaimSupport.js';
import type { MintObservation, MintSearch, TarotClaimAttempt } from './tarotClaimRelayer.js';

const batchMintTopic = keccak256(toHex('CardsMinted(address,bytes32,uint256[])'));
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid mint observation');
  return value as Record<string, unknown>;
}

export async function observePasskeyMint(context: TarotContext, attempt: TarotClaimAttempt, cursor: MintSearch): Promise<MintObservation> {
  const {contractAddress, tokenId, recipient} = attempt;
  const rpc = (method:string, params:unknown[]) => ethereumRpc(context,method,params);
  const block = async (tag:string) => {
    const value = record(await rpc('eth_getBlockByNumber',[tag,false]));
    if (!hash(value.hash)) throw new Error('Invalid mint observation block');
    return {blockNumber:rpcInteger(value.number), blockHash:value.hash.toLowerCase(), timestamp:rpcInteger(value.timestamp)};
  };
  const data = encodeCall('claimed(uint256)',['uint256'],[tokenId]);
  const claimedAt = async (tag:unknown) => {
    const value = await rpc('eth_call',[{to:contractAddress,data},tag]);
    if (value === '0x' && await rpc('eth_getCode',[contractAddress,tag]) === '0x') return false;
    if (!hash(value) || BigInt(value) > 1n) throw new Error('Invalid historical claim state');
    return BigInt(value) === 1n;
  };
  const finalized = await block('finalized');
  const finalizedRef = {blockHash:finalized.blockHash, requireCanonical:true};
  if (!await claimedAt(finalizedRef)) {
    await verifyEthereumBlockSnapshot(context,finalized);
    return {kind:'unclaimed', from:finalized.blockNumber+1, timestamp:finalized.timestamp};
  }
  let low = cursor.low;
  let high = cursor.high ?? finalized.blockNumber;
  if (low > high || high > finalized.blockNumber) throw new Error('Finalized mint observation head is behind the saved cursor');
  for (let step = 0; step < 6 && low < high; step++) {
    const mid = Math.floor((low+high)/2);
    if (await claimedAt(ethereumHexQuantity(mid))) high = mid;
    else low = mid+1;
  }
  if (low < high) {
    await verifyEthereumBlockSnapshot(context,finalized);
    return {kind:'search',cursor:{low,high}};
  }
  const minted = await block(ethereumHexQuantity(low));
  if (minted.blockNumber !== low) throw new Error('Invalid mint block');
  if (!await claimedAt({blockHash:minted.blockHash,requireCanonical:true})) return {kind:'search',cursor:{low:0,high:finalized.blockNumber}};
  if (low > 0 && await claimedAt(ethereumHexQuantity(low-1))) return {kind:'search',cursor:{low:0,high:low-1}};
  const logs = await rpc('eth_getLogs',[{address:contractAddress,blockHash:minted.blockHash,
    topics:[TAROT_CLAIMED_TOPIC,null,encodeAbi(['uint256'],[tokenId]),encodeAbi(['uint256'],[tarotReceiptTokenId(tokenId)])]}]);
  if (!Array.isArray(logs) || logs.length !== 1) throw new Error('Cannot identify finalized NFC mint');
  const log = record(logs[0]);
  if (log.removed === true || !hash(log.transactionHash) || log.blockHash !== minted.blockHash ||
    rpcInteger(log.blockNumber) !== low || ethereumAddress(log.address) !== contractAddress ||
    !Array.isArray(log.topics) || log.topics.length !== 4 || !hash(log.topics[1])) throw new Error('Invalid NFC mint log');
  const holder = ethereumAddress('0x'+log.topics[1].slice(-40));
  const transactionHash = log.transactionHash.toLowerCase();
  const [receipt,tx] = await Promise.all([rpc('eth_getTransactionReceipt',[transactionHash]),rpc('eth_getTransactionByHash',[transactionHash])]).then(
    values => values.map(record));
  if (receipt.status !== '0x1' || !Array.isArray(receipt.logs) || receipt.transactionHash !== transactionHash || tx.hash !== transactionHash ||
    receipt.blockHash !== minted.blockHash || tx.blockHash !== minted.blockHash || rpcInteger(tx.blockNumber) !== low || rpcInteger(receipt.blockNumber) !== low ||
    ethereumAddress(receipt.from) !== ethereumAddress(tx.from) ||
    (receipt.to === null || tx.to === null ? receipt.to !== tx.to : ethereumAddress(receipt.to) !== ethereumAddress(tx.to)) ||
    tx.chainId !== undefined && rpcInteger(tx.chainId) !== attempt.chainId) throw new Error('Invalid NFC mint receipt');
  requireClaimLogs(context,receipt.logs,holder,tokenId,transactionHash,low,minted.blockHash);
  await verifyEthereumBlockSnapshot(context,minted);
  await verifyEthereumBlockSnapshot(context,finalized);
  if (holder !== recipient) return {kind:'different'};
  for (const value of receipt.logs) {
    const event = record(value);
    if (typeof event.address !== 'string' || event.address.toLowerCase() !== contractAddress || !Array.isArray(event.topics) || typeof event.topics[0] !== 'string' || event.topics[0].toLowerCase() !== batchMintTopic) continue;
    if (event.removed === true || event.transactionHash !== transactionHash || event.blockHash !== minted.blockHash || rpcInteger(event.blockNumber) !== low ||
      event.topics.length !== 3 || !event.topics.every(hash) || typeof event.data !== 'string') throw new Error('Invalid batch mint event');
    const [cards] = decodeReturn(['uint256[]'],event.data);
    if (!Array.isArray(cards) || encodeAbi(['uint256[]'],[cards]).toLowerCase() !== event.data.toLowerCase()) throw new Error('Invalid batch mint card list');
    if (cards.includes(BigInt(tokenId))) return {kind:'different'};
  }
  const mint = {transactionHash,blockNumber:low,blockHash:minted.blockHash};
  if (tx.to === null || ethereumAddress(tx.to) !== contractAddress) return {kind:'holder',mint};
  if (rpcInteger(tx.value) !== 0) return {kind:'different'};
  if (!isTarotClaimToInput(tx.input,recipient,tokenId)) {
    if (typeof tx.input === 'string' && [encodeCall('claim(uint256,uint256,bytes)',[],[]),
      encodeCall('claimTo(address,uint256,uint256,bytes)',[],[])].includes(tx.input.slice(0,10).toLowerCase() as Hex)) return {kind:'holder',mint};
    return {kind:'different'};
  }
  return {kind:'executed',execution:{...mint,calldataHash:keccak256(tx.input as Hex)}};
}
