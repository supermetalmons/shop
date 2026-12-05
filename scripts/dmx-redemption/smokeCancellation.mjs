import assert from 'node:assert/strict';
import {keccak256, parseTransaction, recoverTransactionAddress} from 'viem';
import {canonicalAttempt, inspectAttempts, readAttempts, replacementFees, waitForWinner} from '../dmx-sale/releaseRecovery.mjs';
import {sameBlock} from '../dmx-sale/sepolia.mjs';

function cancellationStep(input, previous, price) {
  const step = replacementFees({
    nonce:previous.step.nonce, to:input.holder, value:'0', dataHash:keccak256('0x'),
    gasLimit:'21000', gasPrice:previous.step.gasPrice,
  }, price, 0n);
  assert.ok(BigInt(step.maximumFeeWei) <= BigInt(input.maximumFeeWei), 'Cancellation exceeds the remaining smoke gas budget');
  return step;
}

async function validateCancellation(input, previous, candidate) {
  assert.equal(candidate.replaces, previous.hash);
  assert.equal(candidate.hash, keccak256(candidate.raw));
  assert.deepEqual(candidate.step, cancellationStep(input, previous, BigInt(candidate.step.gasPrice)));
  const tx = parseTransaction(candidate.raw);
  assert.ok(tx.chainId === 11155111 && tx.type === 'legacy' && tx.to?.toLowerCase() === input.holder &&
    tx.nonce === previous.step.nonce && (tx.value ?? 0n) === 0n && (tx.data ?? '0x') === '0x' &&
    tx.gas === 21_000n && tx.gasPrice === BigInt(candidate.step.gasPrice), 'Invalid smoke cancellation transaction');
  assert.equal((await recoverTransactionAddress({serializedTransaction:candidate.raw})).toLowerCase(), input.holder);
}

export async function smokeCancellations(input, original, journal) {
  const attempts = readAttempts('cancel', journal);
  let previous = original;
  for (const candidate of attempts) {
    await validateCancellation(input, previous, candidate);
    previous = candidate;
  }
  return attempts;
}

export async function cancelSmokeNonce({client, input, prepared, original, journal, offer, sign, wait = waitForWinner}) {
  assert.equal(input.chainId, 11155111);
  assert.equal(await client.getChainId(), input.chainId);
  const attempts = [original, ...await smokeCancellations(input, original, journal)];
  const check = async () => {
    const block = await client.getBlock({blockTag:'finalized'});
    assert.ok(block.timestamp > BigInt(prepared.quote.deadline), 'Wait until the redemption quote has expired at finality');
    const code = await client.getCode({address:input.holder, blockTag:'latest'});
    assert.ok(!code || code === '0x', 'Cancellation requires an administrator account without code');
    await sameBlock(client, block);
  };
  const status = await inspectAttempts(client, attempts, input.holder);
  if (!status.winner && !status.indexing && offer) {
    const previous = attempts.at(-1);
    const replay = attempts.find(candidate => candidate.replaces === offer.hash);
    if (replay) {
      assert.ok(replay === previous && replay.step.gasPrice === offer.price.toString(), 'A different cancellation was already signed');
    } else {
      assert.equal(offer.hash, previous.hash, 'Supply the hash of the most recent signed transaction');
      await check();
      const step = cancellationStep(input, previous, offer.price);
      assert.ok(offer.price >= await client.getGasPrice(), 'Cancellation price is below the current gas quote');
      assert.ok(await client.getBalance({address:input.holder}) >= BigInt(step.maximumFeeWei), 'Insufficient cancellation balance');
      const raw = await sign(step);
      const candidate = {raw, hash:keccak256(raw), step, replaces:previous.hash};
      await validateCancellation(input, previous, candidate);
      journal.save(attempts.length === 1 ? 'cancel-signed' : 'cancel-signed-' + (attempts.length - 1), candidate);
      attempts.push(candidate);
    }
  }
  assert.ok(status.winner || status.indexing || attempts.length > 1, 'Supply --replace-hash and --gas-price-wei to authorize cancellation');
  await wait(client, attempts, {address:input.holder, timeoutMs:55_000, beforeBroadcast:check,
    allowBroadcast:attempts.length > 1, allowReverted:true});
  const finalized = await client.getBlock({blockTag:'finalized'});
  const winner = await canonicalAttempt(client, attempts, finalized.number);
  if (!winner) return {finalized:false, transactionHash:attempts.at(-1).hash};
  const {receipt, attempt} = winner;
  if (BigInt(receipt.blockNumber) === finalized.number) assert.equal(receipt.blockHash, finalized.hash);
  assert.ok(receipt.status === '0x0' || receipt.status === '0x1');
  assert.equal(receipt.from.toLowerCase(), input.holder);
  assert.equal(receipt.to.toLowerCase(), attempt.step.to);
  assert.ok(BigInt(receipt.gasUsed) > 0n && BigInt(receipt.gasUsed) <= BigInt(attempt.step.gasLimit));
  assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(attempt.step.gasPrice));
  await sameBlock(client, finalized);
  const result = {finalized:true, originalHash:original.hash, transactionHash:attempt.hash, nonce:attempt.step.nonce,
    outcome:attempt.hash !== original.hash ? 'cancelled' : receipt.status === '0x1' ? 'redeemed' : 'reverted',
    block:Number(BigInt(receipt.blockNumber)), blockHash:receipt.blockHash,
    gasFeeWei:(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString()};
  journal.save('cancel-complete', result);
  return result;
}
