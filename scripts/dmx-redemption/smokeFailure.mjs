import assert from 'node:assert/strict';
import {parseAbi} from 'viem';
import {canonicalAttempt} from '../dmx-sale/releaseRecovery.mjs';

const abi = parseAbi(['function ownerOf(uint256) view returns(address)', 'function usedRedemptionOrders(uint256) view returns(bool)']);

export async function inspectSmokeTransaction(client, input, prepared, attempt, fees, status, cancellations = []) {
  assert.equal(await client.getChainId(), input.chainId, 'Wrong smoke verification chain');
  assert.equal(status.chainId, input.chainId);
  assert.equal(status.orderId, prepared.orderId);
  assert.equal(status.requestId, input.requestId);
  assert.deepEqual(status.tokenIds, [String(input.cardId)]);
  assert.equal(status.expiresAtMs, prepared.expiresAtMs);
  assert.ok(status.transactionHash === null || status.transactionHash === attempt.hash);
  const finalized = await client.getBlock({blockTag: 'finalized'});
  const winner = await canonicalAttempt(client, [attempt, ...cancellations], finalized.number);
  const stable = async () => assert.equal((await client.getBlock({blockNumber: finalized.number})).hash,
    finalized.hash, 'Smoke finality snapshot changed');
  if (winner && BigInt(winner.receipt.blockNumber) === finalized.number) {
    assert.equal(winner.receipt.blockHash, finalized.hash, 'Smoke receipt contradicts finality');
  }
  const cancelled = !!winner && winner.attempt.hash !== attempt.hash;
  const reverted = winner?.receipt.status === '0x0';
  if (!reverted && !cancelled && status.state !== 'failed') {
    await stable();
    return {finalized, winner, failure: null};
  }
  if (winner && !cancelled) assert.equal(winner.receipt.status, '0x0', 'Successful smoke transaction has conflicting API failure');
  const failure = {complete: false, terminal: true, state: 'failed', chainId: input.chainId,
    transactionHash: attempt.hash, finalized: !!winner, orderPublished: false,
    reason: cancelled ? 'nonce-cancelled' : reverted ? 'transaction-reverted' : 'authorization-expired', retryEligible: false,
    retryReason: 'The signed transaction has no canonical finalized failed receipt.'};
  if (reverted || cancelled) {
    const receipt = winner.receipt;
    if (cancelled) {
      assert.ok(receipt.status === '0x0' || receipt.status === '0x1');
      assert.ok(!status.orderPublished && status.state !== 'confirmed', 'Cancellation conflicts with a completed redemption');
      failure.cancellationHash = winner.attempt.hash;
      fees = winner.attempt.step;
    }
    assert.equal(receipt.from.toLowerCase(), input.holder);
    assert.equal(receipt.to.toLowerCase(), cancelled ? input.holder : input.collection);
    assert.ok(BigInt(receipt.gasUsed) > 0n && BigInt(receipt.gasUsed) <= BigInt(fees.gasLimit));
    assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(fees.gasPrice));
    const gasFee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    assert.ok(gasFee <= BigInt(fees.maximumFeeWei));
    Object.assign(failure, {gasFeeWei: gasFee.toString(), block: Number(BigInt(receipt.blockNumber)), blockHash: receipt.blockHash});
    if (status.state !== 'failed' || !status.finalized || status.orderPublished ||
      BigInt(prepared.quote.deadline) >= finalized.timestamp) {
      failure.retryReason = 'Wait until the original authorization is finalized as expired and unused.';
    } else {
      const [used, owner] = await Promise.all([
        client.readContract({address: input.collection, abi, functionName: 'usedRedemptionOrders', args: [BigInt(prepared.orderId)], blockNumber: finalized.number}),
        client.readContract({address: input.collection, abi, functionName: 'ownerOf', args: [BigInt(input.cardId)], blockNumber: finalized.number}),
      ]);
      if (used || owner.toLowerCase() !== input.holder) {
        failure.retryReason = 'The original order is used or its card is no longer held by the frozen holder.';
      } else if (gasFee >= BigInt(input.maximumFeeWei)) {
        failure.retryReason = 'The original gas budget is exhausted.';
      } else {
        failure.retryEligible = true;
        failure.retryReason = 'The nonce is final, its quote is unusable, and the holder retains the card.';
        failure.remainingBudgetWei = (BigInt(input.maximumFeeWei) - gasFee).toString();
      }
    }
  }
  await stable();
  return {finalized, winner, failure};
}
