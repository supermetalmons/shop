import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseTransaction,
  recoverTransactionAddress, zeroAddress } from 'viem';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { DMX_SALE_PRICE_WEI, validDmxUnitPrice } from '../../shared/ethereum/dmxSale.ts';
import { privateDirectory } from '../tarot/claimLinks.ts';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { matchingRuntime } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, chainState, checkDrainAnchor, collection, collectionAbi, confirmedBlock, digest, ids, idsHash, provider,
  release, root, safeFailure, sameBlock } from './sepolia.mjs';
import { directory, has, readCredentialState, record, save, verifyFence } from './credentials.mjs';
import { appendReplacement, canonicalAttempt, checkArchivedBlocks, checkCanonicalProof, inspectAttempts, journaledSteps, lastStepInReceiptBlock, readAttempts, releaseSteps as steps,
  replacementFees, saveProof, validateProofHistory, verifyReleaseSnapshot, waitForWinner } from './releaseRecovery.mjs';
import { boundedFees, buildInput, drainedInventory, perTxCap, planDeployment, totalCap, transactionGasCap } from './deployment.mjs';

const sepoliaLaunchPrice = BigInt(DMX_SALE_PRICE_WEI);
const journal = {has, record, save};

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
  assert.equal(limit, 15n);
  assert.ok(validDmxUnitPrice(unitPrice.toString(), true), 'Invalid controller price');
  assert.ok(remaining <= BigInt(plan.count));
  return {unitPrice, remaining: Number(remaining), open, runtimeHash: keccak256(code)};
}

async function verifyAt(client, plan, artifact, eligible, through, block, currentSnapshot = false) {
  const state = await chainState(client, ids, block);
  const {unitPrice, ...sale} = await controls(client, plan, artifact, block);
  if (!currentSnapshot || through !== 'open') assert.equal(unitPrice, sepoliaLaunchPrice, 'Sepolia launch price changed');
  assert.equal(state.owner, ['accept','open'].includes(through) ? plan.address : admin);
  assert.equal(state.pendingOwner, through === 'nominate' ? plan.address : zeroAddress);
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  assert.equal(state.redemptionsPaused, record('drain').state.redemptionsPaused);
  assert.equal(sale.open, through === 'open');
  const issued = new Set(state.issuedIds);
  const issuedFromPool = eligible.filter(id => issued.has(id)).length;
  assert.equal(issued.size - issuedFromPool, ids.length - eligible.length, 'An excluded card is no longer issued');
  assert.equal(sale.remaining + issuedFromPool, plan.count);
  if (!sale.open) assert.equal(sale.remaining, plan.count, 'Inventory changed before opening');
  await sameBlock(client, block);
  return {block: Number(block.number), blockHash: block.hash, ...sale, owner: state.owner, pendingOwner: state.pendingOwner,
    ...(currentSnapshot ? {priceWei: unitPrice.toString()} : {})};
}

export function checkUndeployedPool(eligible, issued) {
  const issuedIds = new Set(issued);
  assert.deepEqual(ids.filter(id => !issuedIds.has(id)), eligible, 'Reserved issuance no longer matches the frozen deployment pool');
}

async function initialState(client, eligible) {
  const block = await confirmedBlock(client);
  const state = await chainState(client, ids, block);
  await checkDrainAnchor(client, record('drain'), state.block);
  assert.equal(state.owner, admin);
  assert.equal(state.pendingOwner, zeroAddress);
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  checkUndeployedPool(eligible, state.issuedIds);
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
    const data = encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args: [plan.collection, plan.admin, eligible.map(BigInt)]});
    assert.equal(keccak256(data), plan.creationCodeHash);
    return {to: null, data};
  }
  if (name === 'nominate') {
    return {to: plan.collection, data: encodeFunctionData({abi: collectionAbi, functionName: 'transferOwnership', args: [plan.address]})};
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

function otherFees(name) {
  return steps.filter(other => other !== name).reduce((sum, other) => {
    const highest = readAttempts(other, journal).at(-1);
    return sum + BigInt(highest?.step.maximumFeeWei ?? 0);
  }, 0n);
}

async function validatedAttempts(name, plan, call, store = journal) {
  const attempts = readAttempts(name, store);
  const nonce = plan.nonce + steps.indexOf(name);
  for (const [i, attempt] of attempts.entries()) {
    const {step, raw, hash} = attempt;
    assert.equal(step.nonce, nonce);
    assert.equal(step.dataHash, keccak256(call.data));
    assert.equal(step.to, call.to);
    assert.equal(hash, keccak256(raw));
    await validateRaw(raw, plan, step);
    if (i === 0) {
      assert.ok(!Object.hasOwn(attempt, 'replaces'), 'Original signed transaction is missing from the restored journal');
    } else {
      const previous = attempts[i - 1];
      assert.equal(attempt.replaces, previous.hash);
      const expected = replacementFees(previous.step, BigInt(step.gasPrice), 0n);
      assert.deepEqual(step, expected, 'Replacement altered the frozen operation');
    }
  }
  return attempts;
}

export async function validateReleaseRecords(signed, store, plan, artifact, eligible) {
  const proofs = {};
  const statesByBlock = new Map();
  let fees = 0n;
  for (const name of signed) {
    const attempts = await validatedAttempts(name, plan, callFor(name, plan, artifact, eligible), store);
    assert.ok(attempts.length, 'Signed transaction disappeared during journal validation');
    fees += BigInt(attempts.at(-1).step.maximumFeeWei);
    const proof = validateProofHistory(name, store, attempts, plan, signed, statesByBlock);
    if (proof) proofs[name] = proof;
  }
  assert.ok(fees <= totalCap, 'Journal exceeds the combined release fee ceiling');
  return proofs;
}

export async function validatedReleaseJournal() {
  const signed = journaledSteps(readdirSync(directory));
  const eligible = drainedInventory();
  if (!has('release')) {
    assert.ok(!signed.length, 'Signed transactions require the original frozen release');
    return {eligible, signed, proofs: {}};
  }
  const frozen = frozenRelease(eligible);
  const proofs = await validateReleaseRecords(signed, journal, frozen.plan, frozen.artifact, eligible);
  return {eligible, signed, proofs, frozen};
}

async function verifyPredecessor(client, name, plan, artifact, eligible) {
  const index = steps.indexOf(name);
  if (index === 0) await initialState(client, eligible);
  else await verifyAt(client, plan, artifact, eligible, steps[index - 1], await confirmedBlock(client));
}

async function simulateStep(client, name, step, call, replacing) {
  const offered = BigInt(step.gasPrice);
  const [suggestion, block, balance] = await Promise.all([client.getGasPrice(), client.getBlock(),
    client.getBalance({address: admin, blockTag: replacing ? 'latest' : 'pending'})]);
  assert.ok(offered >= suggestion && offered >= block.baseFeePerGas, 'Gas price below current network quote');
  assert.ok(balance >= BigInt(step.maximumFeeWei), 'Insufficient Sepolia ETH');
  assert.ok(otherFees(name) + BigInt(step.maximumFeeWei) <= totalCap, 'Combined Sepolia fee ceiling exceeded');
  const account = {account: admin, ...(call.to ? {to: call.to} : {}), data: call.data, value: 0n};
  await client.call({...account, gas: BigInt(step.gasLimit), blockTag: 'latest'});
  assert.equal(await client.getChainId(), 11155111);
}

async function signedAttempt(plan, step, data) {
  const raw = sign(step, data);
  await validateRaw(raw, plan, step);
  return {step, raw, hash: keccak256(raw)};
}

async function signFirst(client, name, plan, artifact, eligible, call) {
  await verifyPredecessor(client, name, plan, artifact, eligible);
  assert.equal(digest(buildInput().artifact), plan.artifactHash, 'Current build differs from frozen artifact');
  const nonce = plan.nonce + steps.indexOf(name);
  await checkNonce(client, nonce);
  const estimate = name === 'deploy' ? BigInt(plan.gasEstimate) :
    await client.estimateGas({account: admin, to: call.to, data: call.data, gas: transactionGasCap});
  const fees = boundedFees(estimate, await client.getGasPrice());
  const step = {...fees, nonce, to: call.to, dataHash: keccak256(call.data)};
  await simulateStep(client, name, step, call, false);
  await checkNonce(client, nonce);
  save(name + '-signed', await signedAttempt(plan, step, call.data));
}

async function replacePending(client, name, plan, artifact, eligible, call, attempts, replacement) {
  await appendReplacement(name, attempts, replacement, otherFees(name), journal, async step => {
    const status = await inspectAttempts(client, attempts, admin);
    if (status.winner || status.indexing) return null;
    await verifyPredecessor(client, name, plan, artifact, eligible);
    await simulateStep(client, name, step, call, true);
    const checked = await inspectAttempts(client, attempts, admin);
    if (checked.winner || checked.indexing) return null;
    return signedAttempt(plan, step, call.data);
  });
}

async function proofAtReceipt(client, name, plan, artifact, eligible, winner) {
  const {attempt, receipt} = winner;
  assert.equal(receipt.from.toLowerCase(), admin);
  assert.equal(receipt.to?.toLowerCase() ?? null, attempt.step.to);
  if (name === 'deploy') assert.equal(receipt.contractAddress?.toLowerCase(), plan.address);
  const block = await client.getBlock({blockNumber: BigInt(receipt.blockNumber)});
  assert.equal(block.hash, receipt.blockHash, 'Receipt was reorganized before verification');
  const through = await lastStepInReceiptBlock(name, receipt, async later => {
    const laterCall = callFor(later, plan, artifact, eligible);
    const attempts = await validatedAttempts(later, plan, laterCall);
    return Promise.all(attempts.map(async attempt => {
      const result = await client.request({method: 'eth_getTransactionReceipt', params: [attempt.hash]});
      if (result) assert.equal(result.transactionHash, attempt.hash, 'Receipt hash mismatch');
      if (result?.blockHash === receipt.blockHash) {
        assert.equal(result.from.toLowerCase(), plan.admin, 'Unexpected sender of later release receipt');
        assert.equal(result.to?.toLowerCase(), laterCall.to, 'Unexpected target of later release receipt');
      }
      return result;
    }));
  });
  const verified = await verifyAt(client, plan, artifact, eligible, through, block);
  return {hash: attempt.hash, nonce: attempt.step.nonce, gasUsed: Number(BigInt(receipt.gasUsed)),
    feeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), ...verified};
}

async function runStep(client, name, plan, artifact, eligible, {anchor, replacement} = {}) {
  const call = callFor(name, plan, artifact, eligible);
  if (!has(name + '-signed')) {
    assert.ok(!anchor && !replacement, 'This step has no signed attempt');
    await signFirst(client, name, plan, artifact, eligible, call);
  }
  let attempts = await validatedAttempts(name, plan, call);
  if (replacement) {
    await replacePending(client, name, plan, artifact, eligible, call, attempts, replacement);
    attempts = await validatedAttempts(name, plan, call);
  }
  const winner = anchor ? await canonicalAttempt(client, attempts, anchor.number) : await waitForWinner(client, attempts, {
    address: admin, beforeBroadcast: () => verifyPredecessor(client, name, plan, artifact, eligible),
  });
  assert.ok(winner?.receipt.status === '0x1', 'No successful canonical ' + name + ' attempt at the confirmed verification block');
  const result = await proofAtReceipt(client, name, plan, artifact, eligible, winner);
  await checkArchivedBlocks(client, name, journal, result, anchor?.number ?? await client.getBlockNumber({cacheTime: 0}));
  if (anchor) checkCanonicalProof(name, journal, result);
  else saveProof(name, result, journal);
  return result;
}

async function run(action, replacement) {
  const {eligible, signed, proofs, frozen} = await validatedReleaseJournal();
  const client = provider();
  assert.equal(await client.getChainId(), 11155111);
  verifyCredentials();
  if (action === 'prepare') await prepare(client, eligible);
  const {plan, artifact} = frozen ?? frozenRelease(eligible);
  if (action === 'prepare') return plan;
  if (action === 'verify') {
    const verified = await verifyReleaseSnapshot(client, signed,
      (name, anchor) => runStep(client, name, plan, artifact, eligible, {anchor}),
      (name, anchor) => verifyAt(client, plan, artifact, eligible, name, anchor, true));
    return {chainId: 11155111, collection, controller: plan.address, admin, initialCount: plan.count,
      minimumConfirmingSuccessors: 3, verifiedCompiledRuntime: true,
      reservedCount: ids.length, poolSha256: plan.eligibleHash, creationCodeHash: plan.creationCodeHash,
      compilerInputHash: plan.compilerInputHash, ...verified};
  }
  if (action === 'replace') {
    const result = await runStep(client, replacement.name, plan, artifact, eligible, {replacement});
    return {step: replacement.name, ...result};
  }
  const end = {deploy: 0, handoff: 2, open: 3}[action];
  if (action !== 'deploy') assert.ok(proofs.deploy, 'Deploy and verify the paused controller first');
  if (action === 'open') assert.ok(proofs.accept, 'Complete and verify ownership handoff first');
  const previous = steps.slice(0, end + 1);
  for (const name of previous) {
    const result = await runStep(client, name, plan, artifact, eligible);
    console.log(JSON.stringify({step: name, ...result}));
  }
  return {chainId: 11155111, controller: plan.address, verifiedThrough: steps[end]};
}

export function withReleaseJournal(path, projectRoot, run) {
  assert.ok(existsSync(path), 'Missing private release journal. Prepare the credential fence and drain first.');
  privateDirectory(path, projectRoot, 'existing');
  return withMetadataLock(resolve(path, 'operation.lock'), run);
}

if (import.meta.main) {
  try {
    const [action, name, hash, gasPrice, ...extra] = process.argv.slice(2);
    let replacement;
    if (action === 'replace') {
      assert.ok(steps.includes(name) && /^0x[0-9a-f]{64}$/.test(hash) && /^[1-9][0-9]{0,30}$/.test(gasPrice) && !extra.length,
        'Use replace STEP PREVIOUS_TRANSACTION_HASH EXACT_GAS_PRICE_WEI');
      replacement = {name, hash, price: BigInt(gasPrice)};
    } else {
      assert.ok(process.argv.length === 3 && ['prepare','deploy','handoff','open','verify'].includes(action),
        'Use prepare|deploy|handoff|open|verify, or replace STEP HASH GAS_PRICE_WEI');
    }
    const result = await withReleaseJournal(directory, root, () => run(action, replacement));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
