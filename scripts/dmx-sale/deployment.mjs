import assert from 'node:assert/strict';
import { encodeDeployData, getContractAddress, keccak256, maxUint256 } from 'viem';
import { deploymentGas } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, collection, ids, idsHash, provider, safeFailure } from './sepolia.mjs';
import { record } from './credentials.mjs';

import { buildInput, transactionGasCap } from './controller-build.mjs';
export { buildInput, transactionGasCap };
export const perTxCap = 5_000_000_000_000_000n;
export const totalCap = 10_000_000_000_000_000n;

export function boundedFees(estimate, price) {
  assert.ok(estimate <= transactionGasCap, 'Gas estimate exceeds transaction cap');
  const fees = deploymentGas(estimate, price, maxUint256);
  const padded = BigInt(fees.gasLimit);
  const gasLimit = padded < transactionGasCap ? padded : transactionGasCap;
  const maximumFee = gasLimit * BigInt(fees.gasPrice);
  assert.ok(maximumFee <= perTxCap, 'Deployment exceeds the Sepolia fee ceiling');
  return {...fees, gasLimit: gasLimit.toString(), maximumFeeWei: maximumFee.toString()};
}

async function estimateCreation(client, data) {
  for (const gas of [5_000_000n, transactionGasCap]) {
    try {
      const estimate = await client.estimateGas({account: admin, data, gas});
      if (estimate <= gas) return estimate;
    } catch (error) {
      if (gas === transactionGasCap) throw error;
    }
  }
  throw new Error('Creation exceeds the Sepolia transaction gas cap');
}

export function drainedInventory(drain = record('drain'), fence = record('fence')) {
  assert.equal(drain.collection, collection);
  assert.equal(drain.idsHash, idsHash);
  assert.equal(drain.requiredTimestamp, Math.ceil(fence.observedAt / 1000) + 630);
  assert.ok(drain.state.timestamp >= drain.requiredTimestamp);
  assert.deepEqual(drain.eligible, ids.filter(id => !drain.state.issuedIds.includes(id)));
  assert.ok(drain.eligible.length > 0);
  return drain.eligible;
}

export async function planDeployment(client, eligible = drainedInventory()) {
  assert.equal(await client.getChainId(), 11155111);
  const {artifact, standardInput} = buildInput();
  const data = encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args: [collection, admin, eligible.map(BigInt)]});
  const [nonce, pendingNonce, estimate, price] = await Promise.all([
    ...['latest','pending'].map(blockTag => client.getTransactionCount({address: admin, blockTag})),
    estimateCreation(client, data), client.getGasPrice(),
  ]);
  assert.equal(nonce, pendingNonce, 'Resolve pending deployer transactions first');
  const address = getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase();
  assert.ok(!(await client.getCode({address})), 'Predicted address occupied');
  const fees = boundedFees(estimate, price);
  const expectedLength = artifact.deployedBytecode.object.length;
  let simulationGas = BigInt(fees.gasLimit);
  if (simulationGas > 5_000_000n) {
    try {
      const limited = await client.call({account: admin, data, gas: 5_000_000n});
      if (limited.data?.length === expectedLength) simulationGas = 5_000_000n;
    } catch {}
  }
  const execution = await client.call({account: admin, data, gas: simulationGas});
  assert.equal(execution.data?.length, expectedLength, 'Creation simulation failed');
  const plan = {chainId: 11155111, admin, collection, address, nonce, idsHash,
    creationCodeHash: keccak256(data), simulatedGas: simulationGas.toString(), count: eligible.length, ...fees};
  return {plan, artifact, data, standardInput};
}

if (import.meta.main) {
  try { console.log(JSON.stringify((await planDeployment(provider())).plan, null, 2)); }
  catch (error) { console.error(safeFailure(error)); process.exitCode = 1; }
}
