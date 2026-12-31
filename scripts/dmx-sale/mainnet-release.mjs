import assert from 'node:assert/strict';
import {encodeDeployData, encodeFunctionData, getContractAddress, keccak256, zeroAddress} from 'viem';
import {admin, collection, collectionAbi, digest, quoteSigner, reservedIds, unitPriceWei} from './mainnet-state.mjs';

export const mainnetReleaseSteps = Object.freeze(['deploy', 'nominate', 'accept', 'allocator']);
export const acceptedV2SourceSha256 = '5532fafc5cf60da4be8e0b59523fbcf1ab69232118845e547ae2be1329686a69';

export function mainnetReleaseAddress(source) {
  return getContractAddress({from: source.admin, nonce: BigInt(source.startNonce)}).toLowerCase();
}

export function mainnetReleaseCall(name, source, artifact) {
  assert.ok(mainnetReleaseSteps.includes(name), 'This release does not include a public opening');
  if (name === 'deploy') return {to: null, data: encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object,
    args: [source.collection, source.admin, reservedIds.map(BigInt), BigInt(source.unitPriceWei)]})};
  if (name === 'nominate') return {to: source.collection,
    data: encodeFunctionData({abi: collectionAbi, functionName: 'transferOwnership', args: [source.address]})};
  return {to: source.address, data: encodeFunctionData({abi: artifact.abi,
    functionName: name === 'accept' ? 'acceptCollectionOwnership' : 'setAllocationOperator',
    args: name === 'allocator' ? [source.allocator] : []})};
}

export function frozenMainnetRelease(journal) {
  const source = journal.record('source');
  assert.equal(source.version, 1); assert.equal(source.chainId, 1);
  assert.equal(source.admin, admin); assert.equal(source.collection, collection);
  assert.equal(source.unitPriceWei, unitPriceWei); assert.equal(source.reserveHash, digest(reservedIds));
  assert.equal(source.acceptedSourceSha256, acceptedV2SourceSha256);
  assert.equal(source.address, mainnetReleaseAddress(source));
  assert.match(source.allocator, /^0x[0-9a-f]{40}$/);
  assert.ok(![zeroAddress, admin, collection, quoteSigner, source.address].includes(source.allocator));
  assert.ok(Number.isSafeInteger(source.startNonce) && source.startNonce >= 0);
  const artifact = journal.record('controller-artifact');
  assert.equal(digest(artifact), source.artifactHash);
  assert.equal(digest(journal.record('compiler-input')), source.compilerInputHash);
  assert.deepEqual(Object.keys(source.steps), mainnetReleaseSteps);
  let total = 0n;
  for (const [i, name] of mainnetReleaseSteps.entries()) {
    const call = mainnetReleaseCall(name, source, artifact);
    const step = source.steps[name];
    assert.equal(step.nonce, source.startNonce + i);
    assert.equal(step.to, call.to); assert.equal(step.value, '0'); assert.equal(step.dataHash, keccak256(call.data));
    assert.equal(step.maxFeePerGas, source.quote.maxFeePerGas);
    assert.equal(step.maxPriorityFeePerGas, source.quote.maxPriorityFeePerGas);
    assert.equal(BigInt(step.gasLimit) * BigInt(step.maxFeePerGas), BigInt(step.maximumFeeWei));
    total += BigInt(step.maximumFeeWei);
  }
  assert.equal(total.toString(), source.aggregateMaximumFeeWei);
  assert.ok(total <= BigInt(source.maximumFeeWei));
  return {source, artifact};
}
