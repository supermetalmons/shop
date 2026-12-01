import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeDeployData, getContractAddress, keccak256, maxUint256, stringToHex } from 'viem';
import { deploymentGas } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, collection, ids, idsHash, provider, root, safeFailure } from './sepolia.mjs';

export const transactionGasCap = 16_777_216n;
export const perTxCap = 5_000_000_000_000_000n;
export const totalCap = 10_000_000_000_000_000n;
const artifactName = 'DMXSaleController';
const project = resolve(root, 'onchain/ethereum');

export function buildInput() {
  const artifact = JSON.parse(readFileSync(resolve(project, 'out/DMXSaleController.sol/DMXSaleController.json'), 'utf8'));
  const {settings, compiler, sources: metadataSources} = artifact.metadata;
  assert.deepEqual(settings.compilationTarget, {'src/DMXSaleController.sol': artifactName});
  assert.equal(compiler.version, '0.8.38+commit.1835d247');
  assert.equal(settings.evmVersion, 'prague');
  assert.equal(settings.optimizer.enabled, true);
  assert.equal(settings.optimizer.runs, 200);
  const sources = {};
  for (const [file, metadata] of Object.entries(metadataSources)) {
    const src = resolve(project, file);
    assert.ok(src.startsWith(project + '/'));
    const content = readFileSync(src, 'utf8');
    assert.equal(keccak256(stringToHex(content)), metadata.keccak256, 'Rebuild stale artifact for ' + file);
    sources[file] = {content};
  }
  const {compilationTarget, ...compileSettings} = settings;
  const standardInput = {language: 'Solidity', sources, settings: {...compileSettings, outputSelection: {'*': {'*':
    ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata']}}}};
  return {standardInput, artifact};
}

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

export async function planDeployment(client, eligible = ids) {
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
