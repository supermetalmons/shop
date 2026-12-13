import assert from 'node:assert/strict';
import {keccak256, parseTransaction, recoverTransactionAddress, toHex} from 'viem';
import {canonicalAttempt, readAttempts, waitForWinner} from './releaseRecovery.mjs';
import {withMainnetNonce} from './adminNonce.mjs';

export const mainnetGasCap = 16_777_216n;
export const mainnetCreationGasCap = 32_000_000n;

export async function mainnetFeeQuote(client) {
  assert.equal(await client.getChainId(), 1);
  const [latest, pending, priority, suggested] = await Promise.all([
    client.getBlock({blockTag: 'latest'}), client.getBlock({blockTag: 'pending'}),
    client.estimateMaxPriorityFeePerGas(), client.getGasPrice(),
  ]);
  assert.ok(typeof latest.baseFeePerGas === 'bigint' && typeof pending.baseFeePerGas === 'bigint');
  assert.ok(priority >= 0n && suggested > 0n);
  const baseFee = latest.baseFeePerGas > pending.baseFeePerGas ? latest.baseFeePerGas : pending.baseFeePerGas;
  const doubled = baseFee * 2n + priority;
  return {block: Number(latest.number), blockHash: latest.hash, baseFeePerGas: baseFee.toString(),
    maxPriorityFeePerGas: priority.toString(), maxFeePerGas: (doubled > suggested ? doubled : suggested).toString()};
}

export function mainnetTransactionFees(estimate, quote, maximumFeeWei, gasCap = mainnetGasCap) {
  assert.ok(estimate > 0n && estimate <= gasCap, 'Mainnet gas estimate exceeds the operation limit');
  const padded = (estimate * 120n + 99n) / 100n;
  const gas = padded > gasCap ? gasCap : padded;
  const maximum = gas * BigInt(quote.maxFeePerGas);
  assert.ok(maximum > 0n && maximum <= BigInt(maximumFeeWei), 'Mainnet transaction exceeds the frozen fee ceiling');
  return {gasEstimate: estimate.toString(), gasLimit: gas.toString(), maxFeePerGas: quote.maxFeePerGas,
    maxPriorityFeePerGas: quote.maxPriorityFeePerGas, maximumFeeWei: maximum.toString()};
}

export function mainnetFeesWithinBudget(estimate, quote, maximumFeeWei, availableBalanceWei, gasCap = mainnetGasCap) {
  assert.ok(estimate > 0n && estimate <= gasCap, 'Mainnet gas estimate exceeds the operation limit');
  const padded = (estimate * 120n + 99n) / 100n;
  const gas = padded > gasCap ? gasCap : padded;
  const budget = BigInt(maximumFeeWei) < availableBalanceWei ? BigInt(maximumFeeWei) : availableBalanceWei;
  const perGas = budget / gas;
  const minimum = BigInt(quote.baseFeePerGas) + BigInt(quote.maxPriorityFeePerGas);
  assert.ok(perGas >= minimum && perGas > 0n, 'Current base fee and priority exceed the administrator balance or approved fee ceiling');
  const offered = perGas < BigInt(quote.maxFeePerGas) ? perGas : BigInt(quote.maxFeePerGas);
  return mainnetTransactionFees(estimate, {...quote, maxFeePerGas: offered.toString()}, maximumFeeWei, gasCap);
}

export function rpcTransaction(admin, step, data) {
  return {from: admin, ...(step.to ? {to: step.to} : {}), data, value: toHex(BigInt(step.value ?? '0')),
    type: '0x2', nonce: toHex(step.nonce), gas: toHex(BigInt(step.gasLimit)),
    maxFeePerGas: toHex(BigInt(step.maxFeePerGas)), maxPriorityFeePerGas: toHex(BigInt(step.maxPriorityFeePerGas))};
}

export async function validateMainnetRaw(raw, expectedAdmin, step, data, maximumFeeWei, gasCap = mainnetGasCap) {
  const tx = parseTransaction(raw);
  assert.equal(tx.chainId, 1);
  assert.equal(tx.type, 'eip1559');
  assert.equal((await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase(), expectedAdmin);
  assert.equal(tx.nonce, step.nonce);
  assert.equal(tx.to?.toLowerCase() ?? null, step.to);
  assert.equal(tx.value ?? 0n, BigInt(step.value ?? '0'));
  assert.equal(tx.data ?? '0x', data);
  assert.equal(keccak256(data), step.dataHash);
  assert.deepEqual(tx.accessList ?? [], []);
  assert.equal(tx.gas?.toString(), step.gasLimit);
  assert.equal(tx.maxFeePerGas?.toString(), step.maxFeePerGas);
  assert.equal(tx.maxPriorityFeePerGas?.toString(), step.maxPriorityFeePerGas);
  assert.ok(tx.gas > 0n && tx.gas <= gasCap && tx.maxFeePerGas > 0n && tx.maxPriorityFeePerGas >= 0n &&
    tx.maxPriorityFeePerGas <= tx.maxFeePerGas);
  assert.equal((tx.gas * tx.maxFeePerGas).toString(), step.maximumFeeWei);
  assert.ok(tx.gas * tx.maxFeePerGas <= BigInt(maximumFeeWei), 'Signed mainnet fee exceeds its ceiling');
  return tx;
}

export async function verifyMainnetAttempt(client, attempts, finalizedOnly = false, {allowFinalizedRevert = false} = {}) {
  assert.equal(await client.getChainId(), 1);
  for (const attempt of attempts) {
    assert.equal(keccak256(attempt.raw), attempt.hash);
    await validateMainnetRaw(attempt.raw, attempt.admin, attempt.step, parseTransaction(attempt.raw).data ?? '0x',
      attempt.step.maximumFeeWei, attempt.step.to === null ? mainnetCreationGasCap : mainnetGasCap);
  }
  const anchor = await client.getBlock({blockTag: finalizedOnly ? 'finalized' : 'latest'});
  const through = finalizedOnly ? anchor.number : anchor.number - 3n;
  const winner = await canonicalAttempt(client, attempts, through);
  if (!winner) return null;
  const {attempt, receipt} = winner;
  const reverted = allowFinalizedRevert && finalizedOnly && receipt.status === '0x0';
  if (!reverted) assert.equal(receipt.status, '0x1', 'Mainnet transaction reverted; reconcile its consumed nonce');
  const tx = await client.request({method: 'eth_getTransactionByHash', params: [attempt.hash]});
  assert.equal(tx?.hash, attempt.hash);
  assert.equal(tx?.type, '0x2');
  assert.equal(BigInt(tx.chainId), 1n);
  assert.equal(tx?.blockHash, receipt.blockHash);
  assert.equal(BigInt(tx.blockNumber), BigInt(receipt.blockNumber));
  assert.equal(tx?.from?.toLowerCase(), attempt.admin);
  assert.equal(Number(BigInt(tx.nonce)), attempt.step.nonce);
  assert.equal(tx.to?.toLowerCase() ?? null, attempt.step.to);
  assert.equal(BigInt(tx.value), BigInt(attempt.step.value ?? '0'));
  assert.equal(tx.input ?? tx.data ?? '0x', parseTransaction(attempt.raw).data ?? '0x');
  assert.equal(BigInt(tx.gas), BigInt(attempt.step.gasLimit));
  assert.equal(BigInt(tx.maxFeePerGas), BigInt(attempt.step.maxFeePerGas));
  assert.equal(BigInt(tx.maxPriorityFeePerGas), BigInt(attempt.step.maxPriorityFeePerGas));
  assert.deepEqual(tx.accessList ?? [], []);
  assert.equal(receipt.from?.toLowerCase(), attempt.admin);
  assert.equal(receipt.to?.toLowerCase() ?? null, attempt.step.to);
  assert.ok(BigInt(receipt.gasUsed) <= BigInt(attempt.step.gasLimit));
  assert.ok(BigInt(receipt.effectiveGasPrice) <= BigInt(attempt.step.maxFeePerGas));
  const [included, stableAnchor, currentHead] = await Promise.all([
    client.getBlock({blockNumber: BigInt(receipt.blockNumber)}), client.getBlock({blockNumber: anchor.number}),
    client.getBlock({blockTag: finalizedOnly ? 'finalized' : 'latest'}),
  ]);
  assert.equal(included.hash, receipt.blockHash, 'Mainnet receipt reorganized during verification');
  assert.equal(stableAnchor.hash, anchor.hash, 'Mainnet verification anchor reorganized');
  assert.ok(currentHead.number >= BigInt(receipt.blockNumber) + (finalizedOnly ? 0n : 3n),
    'Mainnet transaction lost its required confirmations');
  return {hash: attempt.hash, nonce: attempt.step.nonce, block: Number(BigInt(receipt.blockNumber)),
    blockHash: receipt.blockHash, gasUsed: receipt.gasUsed,
    effectiveGasPriceWei: BigInt(receipt.effectiveGasPrice).toString(),
    feeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), finalized: finalizedOnly,
    ...(reverted && {reverted: true})};
}

export async function runMainnetTransaction(options) {
  return withMainnetNonce(options, () => runReservedTransaction(options));
}

async function runReservedTransaction({client, journal, name, admin, step, data, maximumFeeWei,
  gasCap = mainnetGasCap, sign, beforeSign, beforeBroadcast, timeoutMs = 180_000}) {
  assert.equal(await client.getChainId(), 1);
  let attempts = readAttempts(name, journal);
  for (const attempt of attempts) {
    assert.equal(attempt.admin, admin);
    assert.deepEqual(attempt.step, step);
    assert.equal(attempt.hash, keccak256(attempt.raw));
    await validateMainnetRaw(attempt.raw, admin, step, data, maximumFeeWei, gasCap);
  }
  if (!attempts.length) {
    const nonces = await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: admin, blockTag})));
    assert.deepEqual(nonces, [step.nonce, step.nonce], 'Unexpected or pending mainnet nonce; reconcile before signing');
    await beforeSign();
    const raw = await sign(step, data);
    await validateMainnetRaw(raw, admin, step, data, maximumFeeWei, gasCap);
    journal.save(name + '-signed', {admin, step, raw, hash: keccak256(raw)});
    attempts = readAttempts(name, journal);
  }
  await waitForWinner(client, attempts, {address: admin, chainId: 1, timeoutMs, beforeBroadcast});
  const proof = await verifyMainnetAttempt(client, attempts);
  assert.ok(proof, 'Mainnet transaction lost its required confirmations');
  if (!journal.has(name + '-verified')) journal.save(name + '-verified', proof);
  return proof;
}

export async function checkMainnetOffer(client, admin, step, data) {
  assert.equal(await client.getChainId(), 1);
  const [latest, pending, priority, balance, estimate] = await Promise.all([
    client.getBlock({blockTag: 'latest'}), client.getBlock({blockTag: 'pending'}), client.estimateMaxPriorityFeePerGas(),
    client.getBalance({address: admin}), client.estimateGas({account: admin, ...(step.to ? {to: step.to} : {}), data,
      value: BigInt(step.value ?? '0'), nonce: step.nonce, maxFeePerGas: BigInt(step.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas)}),
  ]);
  assert.ok(BigInt(step.maxFeePerGas) >= latest.baseFeePerGas + priority &&
    BigInt(step.maxFeePerGas) >= pending.baseFeePerGas + priority, 'Mainnet quote exceeds the frozen maximum fee');
  assert.ok(balance >= BigInt(step.maximumFeeWei) + BigInt(step.value ?? '0'), 'Mainnet administrator needs funding for the frozen transaction');
  assert.ok(estimate <= BigInt(step.gasLimit), 'Mainnet gas estimate increased beyond the frozen limit');
  const simulation = await client.call({account: admin, ...(step.to ? {to: step.to} : {}), data,
    value: BigInt(step.value ?? '0'), gas: BigInt(step.gasLimit)});
  return simulation;
}

export {readAttempts};
