import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { encodeCall } from '../../shared/ethereum/abi';
import { ethereumHexQuantity, normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { dmxEnvelopeHash, verifyDmxNoDelivery } from './dmxSale';
import { afterDmxSubmission, type DmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { ethereumTransactionMatchesIntent, readTransaction } from './recovery';
import type { EthereumTransaction } from './wallet';

const hashPattern = /^0x[0-9a-f]{64}$/i;

export async function dmxCancellation(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: DmxSubmissionAnchor & {quantity: number; transaction?: EthereumTransaction}, answer: string) {
  const [, cancel, original, ...extra] = answer.toLowerCase().split(/\s+/);
  if (!cancel || !hashPattern.test(cancel) || original !== undefined && (!hashPattern.test(original) || cancel === original) || extra.length) {
    throw new Error('Enter CANCELLED followed by the cancellation hash and, if available, the original purchase hash.');
  }
  const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [intent.quantity]),
    value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(intent.quantity)) };
  if (intent.transaction && (intent.transaction.chainId !== config.chainId || !ethereumTransactionMatchesIntent(intent.transaction, expected))) {
    throw new Error('The saved DMX purchase terms have changed.');
  }

  const tx = await readTransaction(provider, cancel, config.chainId);
  if (!tx || tx.from !== buyer || tx.to !== buyer || tx.data !== '0x' || BigInt(tx.value) !== 0n) {
    throw new Error('The cancellation must be a zero-value transaction from your wallet to itself with empty calldata.');
  }
  const receipt = await provider.request({method: 'eth_getTransactionReceipt', params: [cancel]});
  if (!receipt || typeof receipt !== 'object' || !('status' in receipt) || receipt.status !== '0x1' ||
    !('from' in receipt) || normalizeEthereumAddress(receipt.from) !== buyer ||
    !('to' in receipt) || normalizeEthereumAddress(receipt.to) !== buyer ||
    !('logs' in receipt) || !Array.isArray(receipt.logs) || receipt.logs.length !== 0 ||
    'type' in receipt && !['0x0', '0x1', '0x2', '0x3'].includes(String(receipt.type))) {
    throw new Error('Could not verify a successful wallet cancellation.');
  }
  const proof = await verifyDmxNoDelivery(provider, config, buyer, intent.quantity, cancel, receipt);
  if (!proof?.settled || proof.blockNumber === undefined || !proof.blockHash ||
    !await afterDmxSubmission(provider, intent, {blockNumber: proof.blockNumber, blockHash: proof.blockHash, settled: true,
      sender: buyer, buyer, nonce: tx.nonce})) {
    throw new Error('Could not verify a finalized cancellation after the saved purchase request.');
  }
  const tag = ethereumHexQuantity(proof.blockNumber);
  if (await provider.request({method: 'eth_getCode', params: [buyer, tag]}) !== '0x') {
    throw new Error('This self-transfer was sent from a contract wallet and cannot verify an EOA cancellation.');
  }
  const block = await provider.request({method: 'eth_getBlockByNumber', params: [tag, false]});
  if (!block || typeof block !== 'object' || !('hash' in block) || block.hash !== proof.blockHash) {
    throw new Error('The cancellation block changed. Check the transaction again.');
  }

  const purchase = original ? await readTransaction(provider, original, config.chainId) : null;
  if (purchase && (purchase.from !== buyer || purchase.nonce !== tx.nonce || !ethereumTransactionMatchesIntent(purchase, expected))) {
    throw new Error('The original purchase must match the saved card quantity, price, wallet and cancellation nonce.');
  }
  if (!purchase) {
    const [latest, pending] = await Promise.all(['latest', 'pending'].map(blockTag =>
      provider.request({method: 'eth_getTransactionCount', params: [buyer, blockTag]})));
    const count = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{1,16}$/i.test(value);
    if (!count(latest) || !count(pending) || BigInt(latest) <= BigInt(tx.nonce) || BigInt(latest) !== BigInt(pending)) {
      throw new Error('Your wallet still has pending or unverified transactions. Supply the original purchase hash or wait before acknowledging this cancellation.');
    }
  }
  return {hash: cancel, original, verifiedOriginal: purchase?.hash, match: {quantities: [intent.quantity], proof,
    identity: {sender: buyer, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value)}}};
}
