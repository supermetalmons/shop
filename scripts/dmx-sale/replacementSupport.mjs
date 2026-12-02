import assert from 'node:assert/strict';
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseAbi, parseTransaction,
  recoverTransactionAddress, zeroAddress } from 'viem';
import { perTxCap, totalCap, transactionGasCap } from './deployment.mjs';
import { replacementFees, readAttempts } from './releaseRecovery.mjs';
import { DMX_SEPOLIA_SALE_RELAYER } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';

export const replacementSteps = ['close', 'deploy', 'nominate', 'accept', 'allocator', 'open'];
export const oldControllerAbi = parseAbi([
  'function collection() view returns (address)', 'function owner() view returns (address)',
  'function pendingOwner() view returns (address)', 'function PRICE() view returns (uint256)',
  'function MAX_QUANTITY() view returns (uint256)', 'function remaining() view returns (uint256)',
  'function saleOpen() view returns (bool)', 'function setSaleOpen(bool)',
  'function transferCollectionOwnership(address)',
]);
export const custodyAbi = parseAbi(['function balanceOf(address) view returns(uint256)']);

export function replacementGasCap(name) {
  return name === 'deploy' ? 32_000_000n : transactionGasCap;
}

export function replacementAddress(source) {
  return getContractAddress({from: source.admin, nonce: BigInt(source.startNonce + 1)}).toLowerCase();
}

export function replacementCall(name, source, inventory, artifact) {
  const address = replacementAddress(source);
  if (name === 'close') return {to: source.oldController, data: encodeFunctionData({abi: oldControllerAbi,
    functionName: 'setSaleOpen', args: [false]})};
  if (name === 'deploy') return {to: null, data: encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object,
    args: [source.collection, source.admin, inventory.ids.map(BigInt), BigInt(inventory.priceWei)]})};
  if (name === 'nominate') return {to: source.oldController, data: encodeFunctionData({abi: oldControllerAbi,
    functionName: 'transferCollectionOwnership', args: [address]})};
  const functionName = {accept: 'acceptCollectionOwnership', allocator: 'setAllocationOperator', open: 'setSaleOpen'}[name];
  assert.ok(functionName, 'Unknown replacement step');
  return {to: address, data: encodeFunctionData({abi: artifact.abi, functionName,
    args: name === 'allocator' ? [source.allocator] : name === 'open' ? [true] : []})};
}

export function replacementSourceCheck(source, {collection, admin, oldController, runtimeHash, idsHash}) {
  assert.equal(source.version, 2);
  assert.equal(source.chainId, 11155111);
  assert.equal(source.collection, collection);
  assert.equal(source.admin, admin);
  assert.equal(source.oldController, oldController);
  assert.equal(source.oldRuntimeHash, runtimeHash);
  assert.equal(source.reservedIdsHash, idsHash);
  assert.ok(Number.isSafeInteger(source.startNonce) && source.startNonce >= 0 && source.startNonce < Number.MAX_SAFE_INTEGER - replacementSteps.length);
  assert.match(source.allocator, /^0x[0-9a-f]{40}$/);
  assert.ok(![zeroAddress, collection, oldController, admin, replacementAddress(source)].includes(source.allocator), 'Use a distinct allocation operator');
  assert.notEqual(source.allocator, DMX_SEPOLIA_SALE_RELAYER, 'The NFC claim relayer cannot be the allocation operator');
}

export function frozenInventoryCheck(inventory, source, reservedIds, digest) {
  assert.equal(inventory.chainId, source.chainId);
  assert.equal(inventory.collection, source.collection);
  assert.equal(inventory.oldController, source.oldController);
  assert.ok(Number.isSafeInteger(inventory.block) && inventory.block > 0);
  assert.match(inventory.blockHash, /^0x[0-9a-f]{64}$/);
  assert.match(inventory.closeHash, /^0x[0-9a-f]{64}$/);
  assert.ok(Array.isArray(inventory.issuedIds) && inventory.issuedIds.every(id => reservedIds.includes(id)) &&
    new Set(inventory.issuedIds).size === inventory.issuedIds.length);
  assert.deepEqual(inventory.ids, reservedIds.filter(id => !inventory.issuedIds.includes(id)), 'Frozen replacement inventory changed');
  assert.ok(inventory.ids.length > 0, 'No unissued public-sale inventory remains');
  assert.equal(inventory.idsHash, digest(inventory.ids));
  assert.match(inventory.priceWei, /^[1-9][0-9]*$/);
  assert.ok(BigInt(inventory.priceWei) <= ((1n << 256n) - 1n) / 15n);
  assert.match(inventory.oldBalanceWei, /^(0|[1-9][0-9]*)$/);
  assert.ok(Number.isSafeInteger(inventory.oldTokenBalance) && inventory.oldTokenBalance >= 0);
  assert.ok(Array.isArray(inventory.oldReceiptIds) && new Set(inventory.oldReceiptIds).size === inventory.oldReceiptIds.length &&
    inventory.oldReceiptIds.every(id => inventory.issuedIds.includes(id - 999_999)));
}

export async function validateReplacementRaw(raw, source, name, step, call) {
  const index = replacementSteps.indexOf(name);
  assert.ok(index >= 0);
  const tx = parseTransaction(raw);
  assert.equal((await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase(), source.admin);
  assert.equal(tx.chainId, 11155111);
  assert.equal(tx.type, 'legacy');
  assert.equal(tx.nonce, source.startNonce + index);
  assert.equal(step.nonce, tx.nonce);
  assert.equal(tx.to?.toLowerCase() ?? null, call.to);
  assert.equal(step.to, call.to);
  assert.equal(tx.data, call.data);
  assert.equal(step.dataHash, keccak256(call.data));
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(tx.gas.toString(), step.gasLimit);
  assert.equal(tx.gasPrice.toString(), step.gasPrice);
  assert.equal((tx.gas * tx.gasPrice).toString(), step.maximumFeeWei);
  assert.ok(tx.gas > 0n && tx.gas <= replacementGasCap(name) && tx.gasPrice > 0n && tx.gas * tx.gasPrice <= perTxCap);
}

export function replacementSignedSteps(files) {
  const names = [];
  for (const name of replacementSteps) {
    const matching = files.filter(file => new RegExp(`^${name}-signed(?:-[0-9]+)?\\.json$`).test(file));
    if (!matching.length) continue;
    assert.equal(name, replacementSteps[names.length], 'Missing preceding replacement transaction');
    for (let i = 0; i < matching.length; ++i) {
      assert.ok(matching.includes(`${name}-signed${i ? '-' + i : ''}.json`), 'Missing historical replacement attempt');
    }
    names.push(name);
  }
  return names;
}

export async function validateReplacementAttempts(names, journal, source, inventory, artifact) {
  let fees = 0n;
  for (const name of names) {
    const call = replacementCall(name, source, inventory, artifact);
    const attempts = readAttempts(name, journal);
    assert.ok(attempts.length);
    for (const [i, attempt] of attempts.entries()) {
      assert.equal(attempt.hash, keccak256(attempt.raw));
      await validateReplacementRaw(attempt.raw, source, name, attempt.step, call);
      if (i === 0) assert.ok(!Object.hasOwn(attempt, 'replaces'));
      else {
        assert.equal(attempt.replaces, attempts[i - 1].hash);
        assert.deepEqual(attempt.step, replacementFees(attempts[i - 1].step, BigInt(attempt.step.gasPrice), 0n));
      }
    }
    fees += BigInt(attempts.at(-1).step.maximumFeeWei);
  }
  assert.ok(fees <= totalCap, 'Replacement exceeds combined fee ceiling');
}

export function replacementSupply(inventory, issuedIds, orders, remaining, allocatedCount) {
  assert.equal(orders.length, inventory.ids.length);
  assert.ok(Number.isSafeInteger(remaining) && remaining >= 0);
  const allocations = new Map();
  const issued = new Set(issuedIds);
  let allocated = 0;
  let nativeIssued = 0;
  let allocatedUnissued = 0;
  for (const [i, id] of inventory.ids.entries()) {
    const order = orders[i];
    assert.match(order, /^0x[0-9a-f]{64}$/);
    if (order === '0x' + '0'.repeat(64)) {
      if (issued.has(id)) ++nativeIssued;
    } else {
      ++allocated;
      if (!issued.has(id)) ++allocatedUnissued;
      const group = allocations.get(order) ?? [];
      group.push(id);
      allocations.set(order, group);
    }
  }
  assert.equal(allocated, allocatedCount, 'Allocation count does not match per-card assignments');
  assert.equal(remaining + nativeIssued + allocated, inventory.ids.length, 'Native and paid sale supply does not reconcile');
  return {allocations, nativeIssued, allocated, allocatedUnissued};
}

export function replacementProofCheck(proof, attempts) {
  const attempt = attempts.find(value => value.hash === proof.hash);
  assert.ok(attempt, 'Proof has no matching signed transaction');
  assert.equal(proof.nonce, attempt.step.nonce);
  assert.ok(Number.isSafeInteger(proof.block) && proof.block > 0);
  assert.match(proof.blockHash, /^0x[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(proof.gasUsed) && proof.gasUsed > 0 && BigInt(proof.gasUsed) <= BigInt(attempt.step.gasLimit));
  assert.equal(proof.feeWei, (BigInt(proof.gasUsed) * BigInt(attempt.step.gasPrice)).toString());
}
