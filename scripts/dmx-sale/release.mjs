import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseEther, parseTransaction,
  recoverTransactionAddress, zeroAddress } from 'viem';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { matchingRuntime } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, chainState, collection, collectionAbi, confirmedBlock, digest, ids, idsHash, provider,
  release, root, safeFailure, sameBlock } from './sepolia.mjs';
import { directory, has, readCredentialState, record, save, verifyFence } from './credentials.mjs';
import { boundedFees, buildInput, perTxCap, planDeployment, totalCap, transactionGasCap } from './deployment.mjs';

const steps = ['deploy', 'nominate', 'accept', 'open'];
const price = parseEther('0.001');
const pause = ms => new Promise(done => setTimeout(done, ms));

export async function validateRaw(raw, plan, step) {
  const tx = parseTransaction(raw);
  assert.equal((await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase(), plan.admin);
  assert.equal(tx.chainId, 11155111);
  assert.equal(tx.type, 'legacy');
  assert.equal(tx.nonce, step.nonce);
  assert.equal(tx.to?.toLowerCase() ?? null, step.to);
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(keccak256(tx.data), step.dataHash);
  assert.equal(tx.gas.toString(), step.gasLimit);
  assert.equal(tx.gasPrice.toString(), step.gasPrice);
  assert.equal(tx.gas * tx.gasPrice, BigInt(step.maximumFeeWei));
  assert.ok(tx.gas <= transactionGasCap && tx.gas * tx.gasPrice <= perTxCap);
  assert.equal(plan.address, getContractAddress({from: plan.admin, nonce: BigInt(plan.nonce)}).toLowerCase());
}

function sign(step, data) {
  const account = 'mons-shop-111k-sepolia-deployer';
  const keystore = resolve(homedir(), '.foundry/keystores', account);
  const password = spawnSync('security', ['find-generic-password', '-s', 'mons.shop.111k.sepolia.keystore', '-a', account, '-w'],
    {stdio: ['ignore','pipe','ignore']});
  assert.ok(password.status === 0 && password.stdout.length > 1, 'Could not unlock the existing Sepolia admin keystore');
  const wallet = ['--keystore', keystore, '--password-file', '/dev/fd/3'];
  const cast = args => {
    const path = resolve(directory, randomUUID() + '.tmp');
    const fd = openSync(path, 'wx+', 0o600);
    try {
      unlinkSync(path);
      writeSync(fd, password.stdout, 0, password.stdout.length, 0);
      const result = spawnSync('cast', args, {stdio: ['ignore','pipe','pipe',fd], encoding: 'utf8', maxBuffer: 2_000_000});
      assert.equal(result.status, 0, 'Cast could not use the Sepolia keystore');
      return result.stdout.trim();
    } finally { closeSync(fd); }
  };
  try {
    assert.equal(cast(['wallet','address',...wallet]).toLowerCase(), admin, 'Wrong Sepolia admin keystore');
    const raw = cast(['mktx', '--legacy', '--chain', '11155111', '--nonce', String(step.nonce), '--value', '0',
      '--gas-limit', step.gasLimit, '--gas-price', step.gasPrice, ...wallet, ...(step.to ? [step.to, data] : ['--create', data])]);
    assert.match(raw, /^0x(?:[a-f0-9]{2})+$/i, 'Cast could not sign the frozen transaction');
    return raw;
  } finally { password.stdout.fill(0); }
}

async function controls(client, plan, artifact, block) {
  const fields = ['collection','owner','pendingOwner','PRICE','MAX_QUANTITY','remaining','saleOpen'];
  const [values, code] = await Promise.all([
    client.multicall({allowFailure: false, blockNumber: block.number,
      contracts: fields.map(functionName => ({address: plan.address, abi: artifact.abi, functionName}))}),
    client.getCode({address: plan.address, blockNumber: block.number}),
  ]);
  assert.ok(code && matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences ?? {}), 'Wrong controller runtime');
  const [bound, owner, pending, unitPrice, limit, remaining, open] = values;
  assert.equal(bound.toLowerCase(), collection);
  assert.equal(owner.toLowerCase(), admin);
  assert.equal(pending, zeroAddress);
  assert.equal(unitPrice, price);
  assert.equal(limit, 15n);
  assert.ok(remaining <= BigInt(plan.count));
  return {remaining: Number(remaining), open, runtimeHash: keccak256(code)};
}

async function verifyAt(client, plan, artifact, eligible, through, block) {
  const state = await chainState(client, eligible, block);
  const sale = await controls(client, plan, artifact, block);
  assert.equal(state.owner, ['accept','open'].includes(through) ? plan.address : admin);
  assert.equal(state.pendingOwner, through === 'nominate' ? plan.address : zeroAddress);
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  assert.equal(state.redemptionsPaused, record('drain').state.redemptionsPaused);
  assert.equal(sale.open, through === 'open');
  assert.equal(sale.remaining + state.issuedIds.length, plan.count);
  if (!sale.open) assert.equal(sale.remaining, plan.count, 'Inventory changed before opening');
  await sameBlock(client, block);
  return {block: Number(block.number), blockHash: block.hash, ...sale, owner: state.owner, pendingOwner: state.pendingOwner};
}

async function initialState(client, eligible) {
  const block = await confirmedBlock(client);
  const state = await chainState(client, eligible, block);
  assert.equal(state.owner, admin);
  assert.equal(state.pendingOwner, zeroAddress);
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  assert.equal(state.issuedIds.length, 0, 'Frozen sale inventory changed');
}

function validateBasis() {
  const drain = record('drain');
  const fence = record('fence');
  assert.equal(drain.collection, collection);
  assert.equal(drain.idsHash, idsHash);
  assert.equal(drain.requiredTimestamp, Math.ceil(fence.observedAt / 1000) + 630);
  assert.ok(drain.state.timestamp >= drain.requiredTimestamp);
  assert.deepEqual(drain.eligible, ids.filter(id => !drain.state.issuedIds.includes(id)));
  assert.ok(drain.eligible.length > 0);
  return drain.eligible;
}

function verifyCredentials() {
  loadD1Credentials(root);
  verifyFence(readCredentialState(createD1MaintenanceRunner('ops')), record('before-fence'));
}

async function prepare(client, eligible) {
  if (has('release')) return;
  await initialState(client, eligible);
  const {plan, standardInput, artifact} = await planDeployment(client, eligible);
  save('controller-artifact', artifact);
  save('compiler-input', standardInput);
  save('release', {...plan, artifactHash: digest(artifact), compilerInputHash: digest(standardInput), eligibleHash: digest(eligible)});
}

function frozenRelease(eligible) {
  const plan = record('release');
  const artifact = record('controller-artifact');
  assert.equal(plan.chainId, 11155111);
  assert.equal(plan.admin, admin);
  assert.equal(plan.collection, collection);
  assert.equal(plan.idsHash, idsHash);
  assert.equal(plan.count, eligible.length);
  assert.equal(plan.eligibleHash, digest(eligible));
  assert.equal(digest(artifact), plan.artifactHash);
  assert.equal(digest(record('compiler-input')), plan.compilerInputHash);
  return {plan, artifact};
}

function callFor(name, plan, artifact, eligible) {
  if (name === 'deploy') {
    const data = encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args: [collection, admin, eligible.map(BigInt)]});
    assert.equal(keccak256(data), plan.creationCodeHash);
    return {to: null, data};
  }
  if (name === 'nominate') {
    return {to: collection, data: encodeFunctionData({abi: collectionAbi, functionName: 'transferOwnership', args: [plan.address]})};
  }
  if (name === 'accept') {
    return {to: plan.address, data: encodeFunctionData({abi: artifact.abi, functionName: 'acceptCollectionOwnership'})};
  }
  assert.equal(name, 'open');
  return {to: plan.address, data: encodeFunctionData({abi: artifact.abi, functionName: 'setSaleOpen', args: [true]})};
}

async function checkNonce(client, expected) {
  const values = await Promise.all(['latest','pending'].map(blockTag => client.getTransactionCount({address: admin, blockTag})));
  assert.deepEqual(values, [expected, expected], 'Unexpected or pending deployer nonce; reconcile the original journal');
}

async function confirmedReceipt(client, hash, raw, nonce) {
  let nextLookup = Date.now() + 45_000;
  for (;;) {
    const receipt = await client.request({method: 'eth_getTransactionReceipt', params: [hash]});
    if (receipt) {
      assert.equal(receipt.status, '0x1', 'Transaction reverted; inspect its receipt');
      const block = await confirmedBlock(client);
      if (block.number >= BigInt(receipt.blockNumber)) {
        assert.equal((await client.getBlock({blockNumber: BigInt(receipt.blockNumber)})).hash, receipt.blockHash, 'Receipt reorganized');
        return receipt;
      }
    } else if (Date.now() >= nextLookup) {
      const pending = await client.request({method: 'eth_getTransactionByHash', params: [hash]});
      if (!pending) {
        await checkNonce(client, nonce);
        assert.equal(await client.getChainId(), 11155111);
        assert.equal(await client.sendRawTransaction({serializedTransaction: raw}), hash);
      }
      nextLookup = Date.now() + 45_000;
    }
    await pause(5000);
  }
}

async function runStep(client, name, plan, artifact, eligible) {
  const index = steps.indexOf(name);
  const call = callFor(name, plan, artifact, eligible);
  const request = {account: admin, ...(call.to ? {to: call.to} : {}), data: call.data, value: 0n};
  const nonce = plan.nonce + index;
  if (!has(name + '-signed')) {
    if (index === 0) await initialState(client, eligible);
    else await verifyAt(client, plan, artifact, eligible, steps[index - 1], await confirmedBlock(client));
    assert.equal(digest(buildInput().artifact), plan.artifactHash, 'Current build differs from frozen artifact');
    await checkNonce(client, nonce);
    const gasPrice = await client.getGasPrice();
    const fees = name === 'deploy' ? boundedFees(BigInt(plan.gasEstimate), gasPrice) :
      boundedFees(await client.estimateGas({...request, gas: transactionGasCap}), gasPrice);
    assert.ok(BigInt(fees.gasPrice) >= gasPrice, 'Network gas price exceeds frozen offer; inspect the fee quote');
    const block = await client.getBlock();
    assert.ok(BigInt(fees.gasPrice) >= block.baseFeePerGas, 'Gas price below current base fee');
    assert.ok(await client.getBalance({address: admin, blockTag: 'pending'}) >= BigInt(fees.maximumFeeWei), 'Insufficient Sepolia ETH');
    const sum = steps.slice(0, index).reduce((acc, previous) => acc + BigInt(record(previous + '-signed').step.maximumFeeWei), 0n);
    assert.ok(sum + BigInt(fees.maximumFeeWei) <= totalCap, 'Combined Sepolia fee ceiling exceeded');
    await client.call({...request, gas: BigInt(fees.gasLimit)});
    const step = {...fees, nonce, to: call.to, dataHash: keccak256(call.data)};
    const raw = sign(step, call.data);
    await validateRaw(raw, plan, step);
    save(name + '-signed', {step, raw, hash: keccak256(raw)});
  }
  const {step, raw, hash} = record(name + '-signed');
  assert.equal(step.dataHash, keccak256(call.data));
  assert.equal(step.nonce, nonce);
  assert.equal(step.to, call.to);
  assert.equal(hash, keccak256(raw));
  await validateRaw(raw, plan, step);
  const existing = await client.request({method: 'eth_getTransactionByHash', params: [hash]});
  if (!existing) {
    await checkNonce(client, nonce);
    assert.equal(await client.getChainId(), 11155111);
    assert.equal(await client.sendRawTransaction({serializedTransaction: raw}), hash);
  }
  const receipt = await confirmedReceipt(client, hash, raw, nonce);
  assert.equal(receipt.from.toLowerCase(), admin);
  assert.equal(receipt.to?.toLowerCase() ?? null, call.to);
  if (name === 'deploy') assert.equal(receipt.contractAddress?.toLowerCase(), plan.address);
  const block = await client.getBlock({blockNumber: BigInt(receipt.blockNumber)});
  assert.equal(block.hash, receipt.blockHash, 'Receipt was reorganized before verification');
  const verified = await verifyAt(client, plan, artifact, eligible, name, block);
  const result = {hash, nonce, gasUsed: Number(BigInt(receipt.gasUsed)),
    feeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), ...verified};
  if (!has(name + '-verified')) save(name + '-verified', result);
  else assert.deepEqual(record(name + '-verified'), result, 'Canonical release evidence changed');
  return result;
}

async function run(action) {
  const eligible = validateBasis();
  const client = provider();
  assert.equal(await client.getChainId(), 11155111);
  verifyCredentials();
  if (action === 'prepare') await prepare(client, eligible);
  const {plan, artifact} = frozenRelease(eligible);
  if (action === 'prepare') return plan;
  if (action === 'verify') {
    const last = steps.filter(step => has(step + '-verified')).at(-1);
    assert.ok(last, 'Controller deployment has not been verified');
    const block = await confirmedBlock(client);
    const verified = await verifyAt(client, plan, artifact, eligible, last, block);
    const transactions = {};
    for (const name of steps.filter(name => has(name + '-verified'))) {
      const prior = record(name + '-verified');
      const receipt = await client.request({method: 'eth_getTransactionReceipt', params: [prior.hash]});
      assert.ok(receipt?.status === '0x1' && receipt.blockHash === prior.blockHash &&
        BigInt(receipt.blockNumber) === BigInt(prior.block), 'Release receipt changed; reconcile ' + name);
      assert.equal((await client.getBlock({blockNumber: BigInt(prior.block)})).hash, prior.blockHash);
      transactions[name] = prior;
    }
    return {chainId: 11155111, collection, controller: plan.address, admin, priceWei: price.toString(), initialCount: plan.count,
      minimumConfirmingSuccessors: 3, verifiedCompiledRuntime: true,
      reservedCount: ids.length, poolSha256: plan.eligibleHash, creationCodeHash: plan.creationCodeHash,
      compilerInputHash: plan.compilerInputHash, ...verified, transactions};
  }
  const end = {deploy: 0, handoff: 2, open: 3}[action];
  if (action !== 'deploy') assert.ok(has('deploy-verified'), 'Deploy and verify the paused controller first');
  if (action === 'open') assert.ok(has('accept-verified'), 'Complete and verify ownership handoff first');
  const previous = steps.slice(0, end + 1);
  for (const name of previous) {
    const result = await runStep(client, name, plan, artifact, eligible);
    console.log(JSON.stringify({step: name, ...result}));
  }
  return {chainId: 11155111, controller: plan.address, verifiedThrough: steps[end]};
}

if (import.meta.main) {
  try {
    const [action] = process.argv.slice(2);
    assert.ok(process.argv.length === 3 && ['prepare','deploy','handoff','open','verify'].includes(action),
      'Use prepare|deploy|handoff|open|verify');
    const result = await withMetadataLock(resolve(directory, 'operation.lock'), () => run(action));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
