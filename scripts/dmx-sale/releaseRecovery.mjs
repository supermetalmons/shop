import assert from 'node:assert/strict';
import { zeroAddress } from 'viem';
import { perTxCap, totalCap } from './deployment.mjs';
import { confirmedBlock, sameBlock } from './sepolia.mjs';

const delay = ms => new Promise(done => setTimeout(done, ms));

export const releaseSteps = ['deploy', 'nominate', 'accept', 'open'];

export function journaledSteps(files) {
  const signed = [];
  const verified = [];
  for (const name of releaseSteps) {
    for (const [kind, prefix] of [['signed', signed], ['verified', verified]]) {
      const base = name + '-' + kind;
      const records = new Set(files.filter(file => file === base + '.json' || file.startsWith(base + '-') && file.endsWith('.json')));
      if (!records.size) continue;
      for (let i = 0; i < records.size; i++) {
        const filename = (i === 0 ? base : base + '-' + i) + '.json';
        assert.ok(records.has(filename), 'Missing release journal record: ' + filename);
      }
      assert.equal(name, releaseSteps[prefix.length], 'Missing earlier ' + kind + ' step before ' + name);
      prefix.push(name);
    }
    assert.ok(verified.length <= signed.length, 'Verified release step has no signed attempt: ' + name);
    assert.ok(signed.length <= verified.length + 1, 'Missing predecessor proof before signing ' + name);
  }
  return signed;
}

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

function requireSameProof(prior, proof) {
  assert.deepEqual(prior, proof, 'Inconsistent evidence for the same canonical transaction and block');
}

function endOfBlock(proof) {
  return {block: proof.block, remaining: proof.remaining, open: proof.open, runtimeHash: proof.runtimeHash,
    owner: proof.owner, pendingOwner: proof.pendingOwner};
}

export function validateProofHistory(name, journal, attempts, plan, signedNames, statesByBlock = new Map()) {
  const inclusions = new Map();
  const byHash = new Map(attempts.map(attempt => [attempt.hash, attempt.step]));
  const proofs = series(name + '-verified', journal);
  for (const proof of proofs) {
    assert.ok(proof && typeof proof === 'object' && !Array.isArray(proof), 'Invalid saved release proof');
    const step = byHash.get(proof.hash);
    assert.ok(step, name + ' proof has no matching signed transaction');
    assert.equal(proof.nonce, step.nonce, 'Proof nonce differs from signed transaction');
    assert.ok(Number.isSafeInteger(proof.gasUsed) && proof.gasUsed > 0 && BigInt(proof.gasUsed) <= BigInt(step.gasLimit),
      'Invalid release proof gas use');
    assert.equal(proof.feeWei, (BigInt(proof.gasUsed) * BigInt(step.gasPrice)).toString(), 'Proof fee differs from signed gas price');
    assert.ok(Number.isSafeInteger(proof.block) && proof.block > 0 &&
      typeof proof.blockHash === 'string' && /^0x[0-9a-f]{64}$/i.test(proof.blockHash) &&
      typeof proof.runtimeHash === 'string' && /^0x[0-9a-f]{64}$/i.test(proof.runtimeHash), 'Invalid release proof block or runtime');
    assert.ok(typeof proof.open === 'boolean' && Number.isSafeInteger(proof.remaining) && proof.remaining >= 0 &&
      proof.remaining <= plan.count && (proof.open || proof.remaining === plan.count), 'Invalid release proof sale state');
    let observed;
    if (proof.owner === plan.address) {
      assert.equal(proof.pendingOwner, zeroAddress, 'Unexpected pending collection owner in proof');
      observed = proof.open ? 'open' : 'accept';
    } else {
      assert.ok(proof.owner === plan.admin && !proof.open &&
        (proof.pendingOwner === zeroAddress || proof.pendingOwner === plan.address), 'Invalid collection ownership in proof');
      observed = proof.pendingOwner === zeroAddress ? 'deploy' : 'nominate';
    }
    assert.ok(releaseSteps.indexOf(observed) >= releaseSteps.indexOf(name), 'Release proof predates its own operation');
    assert.ok(signedNames.includes(observed), 'Release proof claims an unsigned later operation: ' + observed);
    const block = proof.blockHash.toLowerCase();
    const prior = inclusions.get(block);
    if (prior) requireSameProof(prior, proof);
    else inclusions.set(block, proof);
    const state = endOfBlock(proof);
    if (statesByBlock.has(block)) assert.deepEqual(statesByBlock.get(block), state, 'Contradictory release state at the same block');
    else statesByBlock.set(block, state);
  }
  return proofs.at(-1);
}

function checkInclusion(history, proof) {
  for (const prior of history) {
    if (prior.blockHash.toLowerCase() === proof.blockHash.toLowerCase()) requireSameProof(prior, proof);
  }
}

export function checkCanonicalProof(name, journal, proof) {
  checkInclusion(series(name + '-verified', journal), proof);
  for (const other of releaseSteps) {
    if (other === name) continue;
    for (const prior of series(other + '-verified', journal)) {
      if (prior.blockHash.toLowerCase() === proof.blockHash.toLowerCase()) {
        assert.deepEqual(endOfBlock(prior), endOfBlock(proof), 'Contradictory release state at the same block');
      }
    }
  }
}

export async function checkArchivedBlocks(client, name, journal, current, through) {
  const alternatives = new Map();
  for (const prior of series(name + '-verified', journal)) {
    if (prior.blockHash.toLowerCase() === current.blockHash.toLowerCase() || BigInt(prior.block) > through) continue;
    const hashes = alternatives.get(prior.block) ?? new Set();
    hashes.add(prior.blockHash.toLowerCase());
    alternatives.set(prior.block, hashes);
  }
  for (const [height, hashes] of alternatives) {
    const block = await client.getBlock({blockNumber: BigInt(height)});
    assert.ok(!hashes.has(block.hash.toLowerCase()), 'Saved proof names a different canonical inclusion for ' + name);
  }
}

export function saveProof(name, value, journal) {
  const base = name + '-verified';
  const proofs = series(base, journal);
  checkCanonicalProof(name, journal, value);
  if (proofs.at(-1)?.blockHash.toLowerCase() === value.blockHash.toLowerCase()) return;
  journal.save(proofs.length ? base + '-' + proofs.length : base, value);
}

function readRpc(client, method, hash) {
  return client.request({method, params: [hash]});
}

export async function lastStepInReceiptBlock(name, receipt, readTrackedReceipts) {
  let through = name;
  let index = BigInt(receipt.transactionIndex);
  for (const later of releaseSteps.slice(releaseSteps.indexOf(name) + 1)) {
    const receipts = await readTrackedReceipts(later);
    const same = receipts.filter(r => r && r.blockHash === receipt.blockHash);
    if (!same.length) continue;
    assert.equal(releaseSteps[releaseSteps.indexOf(through) + 1], later, 'Missing intervening signed receipt in release block');
    assert.equal(same.length, 1, 'Several transactions at one release nonce claim the same block');
    const [next] = same;
    assert.equal(BigInt(next.blockNumber), BigInt(receipt.blockNumber), 'Inconsistent release block height');
    assert.ok(next.status === '0x1' && BigInt(next.transactionIndex) > index, 'Release receipt reverted or is out of order');
    index = BigInt(next.transactionIndex);
    through = later;
  }
  return through;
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

export async function verifyReleaseSnapshot(client, names, readProof, readState) {
  assert.ok(names.length, 'Controller deployment has not been signed');
  const anchor = await confirmedBlock(client);
  const transactions = {};
  const receiptBlocks = new Map();
  for (const name of names) {
    const proof = await readProof(name, anchor);
    const number = BigInt(proof.block);
    assert.ok(number <= anchor.number, 'Release transaction follows the confirmed verification block');
    const prior = receiptBlocks.get(number);
    assert.ok(!prior || prior.hash === proof.blockHash, 'Conflicting release blocks at the same height');
    receiptBlocks.set(number, {number, hash: proof.blockHash});
    transactions[name] = proof;
  }
  const state = await readState(names.at(-1), anchor);
  await Promise.all([...receiptBlocks.values()].map(block => sameBlock(client, block)));
  assert.ok(await client.getBlockNumber({cacheTime: 0}) >= anchor.number + 3n, 'Verification block lost its required confirmations');
  await sameBlock(client, anchor);
  return {...state, transactions};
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
