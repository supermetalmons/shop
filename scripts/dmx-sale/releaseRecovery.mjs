import assert from 'node:assert/strict';
import { perTxCap, totalCap } from './deployment.mjs';

const delay = ms => new Promise(done => setTimeout(done, ms));

export function replacementFees(step, priceWei, otherFeeWei) {
  const minimum = (BigInt(step.gasPrice) * 110n + 99n) / 100n;
  assert.ok(priceWei >= minimum && priceWei > BigInt(step.gasPrice), 'Explicit gas price must raise the previous offer by at least 10%');
  const maximumFee = BigInt(step.gasLimit) * priceWei;
  assert.ok(maximumFee <= perTxCap, 'Replacement exceeds the per-transaction fee ceiling');
  assert.ok(otherFeeWei + maximumFee <= totalCap, 'Replacement exceeds the combined release fee ceiling');
  return {...step, gasPrice: priceWei.toString(), maximumFeeWei: maximumFee.toString()};
}

export async function appendReplacement(name, attempts, replacement, otherFeeWei, journal, signPending) {
  const existing = attempts.find(attempt => attempt.replaces === replacement.hash);
  if (existing) {
    assert.equal(existing.step.gasPrice, replacement.price.toString(), 'This attempt already has a different journaled replacement');
    assert.equal(existing.hash, attempts.at(-1).hash, 'That replacement was superseded; inspect the latest signed attempt');
    return;
  }
  const last = attempts.at(-1);
  assert.equal(last.hash, replacement.hash, 'Supply the hash of the most recent signed attempt');
  const step = replacementFees(last.step, replacement.price, otherFeeWei);
  const candidate = await signPending(step);
  if (candidate) journal.save(name + '-signed-' + attempts.length, {...candidate, replaces: last.hash});
}

function series(base, journal) {
  const values = [];
  for (let version = 0; ; version++) {
    const file = version ? base + '-' + version : base;
    if (!journal.has(file)) return values;
    values.push(journal.record(file));
  }
}

export function readAttempts(name, journal) {
  return series(name + '-signed', journal);
}

function readRpc(client, method, hash) {
  return client.request({method, params: [hash]});
}

export async function canonicalAttempt(client, attempts, through) {
  assert.ok(attempts.length > 0, 'No journaled transaction to observe');
  const receipts = await Promise.all(attempts.map(a => readRpc(client, 'eth_getTransactionReceipt', a.hash)));
  const winners = [];
  for (const [i, receipt] of receipts.entries()) {
    if (!receipt) continue;
    const number = BigInt(receipt.blockNumber);
    if (number > through) continue;
    const block = await client.getBlock({blockNumber: number});
    if (block.hash === receipt.blockHash) {
      assert.equal(receipt.transactionHash, attempts[i].hash, 'Receipt does not match its requested transaction');
      winners.push({attempt: attempts[i], receipt});
    }
  }
  assert.ok(winners.length <= 1, 'Conflicting canonical receipts for one nonce; retry with a consistent RPC');
  return winners[0] ?? null;
}

export async function inspectAttempts(client, attempts, address) {
  const nonce = attempts[0].step.nonce;
  const head = await client.getBlockNumber({cacheTime: 0});
  const winner = await canonicalAttempt(client, attempts, head);
  const visible = new Set();
  if (winner) return {winner: {...winner, confirmed: head >= BigInt(winner.receipt.blockNumber) + 3n}, visible};
  const [transactions, latestNonce, pendingNonce] = await Promise.all([
    Promise.all(attempts.map(a => readRpc(client, 'eth_getTransactionByHash', a.hash))),
    client.getTransactionCount({address, blockTag: 'latest'}), client.getTransactionCount({address, blockTag: 'pending'}),
  ]);
  let indexing = false;
  for (const [i, tx] of transactions.entries()) {
    if (!tx) continue;
    assert.equal(tx.hash, attempts[i].hash, 'Mismatched transaction lookup');
    if (!tx.blockHash) visible.add(tx.hash);
    else if (tx.blockNumber != null && BigInt(tx.blockNumber) <= head) {
      const block = await client.getBlock({blockNumber: BigInt(tx.blockNumber)});
      if (block.hash === tx.blockHash) indexing = true;
    } else indexing = true;
  }
  if (!indexing) {
    assert.ok(latestNonce === nonce && pendingNonce >= nonce && (pendingNonce === nonce || visible.size > 0),
      'Release nonce is occupied by an unknown transaction or its predecessor is missing; reconcile before sending');
  }
  return {winner: null, visible, latestNonce, pendingNonce, indexing};
}

export async function waitForWinner(client, attempts, {address, timeoutMs = 180_000, pollMs = 5_000,
  now = Date.now, sleep = delay, allowBroadcast = true, allowReverted = false, beforeBroadcast, chainId = 11155111}) {
  assert.ok(chainId === 1 || chainId === 11155111, 'Unsupported release chain');
  const until = now() + timeoutMs;
  const newest = attempts.at(-1);
  const missing = status => !status.winner && !status.indexing && !status.visible.has(newest.hash);
  let nextSend = 0;
  for (;;) {
    const status = await inspectAttempts(client, attempts, address);
    if (status.winner?.confirmed) {
      if (!allowReverted) assert.equal(status.winner.receipt.status, '0x1', 'Canonical release transaction reverted; reconcile the consumed nonce');
      return status.winner;
    }
    if (now() >= until) {
      throw new Error('Confirmation wait expired. Resume the original release step to observe it again.' +
        (chainId === 11155111 ? ' To raise its fee explicitly use replace with the last journaled hash ' + newest.hash :
          ' The mainnet transaction keeps its frozen fee fields and signed bytes.'));
    }
    if (allowBroadcast && missing(status) && now() >= nextSend) {
      assert.equal(await client.getChainId(), chainId);
      if (beforeBroadcast) {
        await beforeBroadcast();
        const fresh = await inspectAttempts(client, attempts, address);
        if (!missing(fresh) || now() >= until) continue;
      }
      try {
        assert.equal(await client.sendRawTransaction({serializedTransaction: newest.raw}), newest.hash);
      } catch (error) {
        const observed = await inspectAttempts(client, attempts, address);
        if (missing(observed)) throw error;
      }
      nextSend = now() + 45_000;
    }
    await sleep(Math.min(pollMs, Math.max(0, until - now())));
  }
}
