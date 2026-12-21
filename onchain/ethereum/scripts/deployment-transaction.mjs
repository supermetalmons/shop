import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { deploymentJson as json, writeDeploymentFile } from './deployment-files.mjs';

export const SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI = '5000000000000000';

const project = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const hashHex = value => '0x' + Buffer.from(keccak_256(Buffer.from(value.slice(2), 'hex'))).toString('hex');
export const cast = args => execFileSync('cast', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function validateDeploymentBalance(balance, maximumFeeWei) {
  assert.ok(typeof balance === 'string' && /^0x[0-9a-f]+$/i.test(balance), 'Invalid deployer balance');
  assert.ok(BigInt(balance) >= BigInt(maximumFeeWei), 'Insufficient deployer funds');
}

export function deploymentGas(estimate, gasPrice, maximumFeeWei = SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI) {
  assert.ok(BigInt(estimate) > 0n && BigInt(gasPrice) > 0n, 'Invalid gas estimate or gas price');
  const gasLimit = (BigInt(estimate) * 13n + 9n) / 10n + 50_000n;
  const bufferedGasPrice = (BigInt(gasPrice) * 3n + 1n) / 2n;
  const offeredGasPrice = bufferedGasPrice > 1000n ? bufferedGasPrice : 1000n;
  const maximumFee = gasLimit * offeredGasPrice;
  assert.ok(maximumFee <= BigInt(maximumFeeWei), 'Deployment exceeds the network fee ceiling');
  return { gasEstimate: BigInt(estimate).toString(), gasLimit: gasLimit.toString(),
    gasPrice: offeredGasPrice.toString(), maximumFeeWei: maximumFee.toString() };
}

export function validateDeploymentGasPrice(offered, suggested, latestBaseFee, pendingBaseFee) {
  const values = [offered, suggested, latestBaseFee, pendingBaseFee];
  assert.ok(values.every(value => typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)),
    'Missing or invalid deployment fee data');
  const [offer, suggestion, latest, pending] = values.map(BigInt);
  assert.ok(offer > 0n && suggestion > 0n, 'Invalid deployment gas price');
  assert.ok(offer >= suggestion && offer >= latest && offer >= pending,
    'Gas price increased beyond the frozen offer; prepare a new release before signing');
}

export function matchingRuntime(expected, actual, immutableReferences) {
  if (!/^0x(?:[a-fA-F0-9]{2})+$/.test(actual) || expected.length !== actual.length) return false;
  const left = Buffer.from(expected.slice(2), 'hex');
  const right = Buffer.from(actual.slice(2), 'hex');
  for (const references of Object.values(immutableReferences)) {
    for (const { start, length } of references) {
      assert.ok(Number.isInteger(start) && start >= 0 && Number.isInteger(length) && length > 0 && start + length <= left.length);
      left.fill(0, start, start + length);
      right.fill(0, start, start + length);
    }
  }
  return left.equals(right);
}

export function validateCreationTransaction(transaction, manifest, hash, configuration) {
  assert.equal(transaction.signer.toLowerCase(), configuration.deployer, 'Unexpected transaction signer');
  assert.equal(transaction.type, '0x0', 'Expected legacy transaction');
  assert.equal(BigInt(transaction.chainId), BigInt(configuration.chainId), 'Unexpected transaction chain');
  assert.equal(BigInt(transaction.nonce).toString(), manifest.nonce);
  assert.equal(BigInt(transaction.gasPrice).toString(), manifest.gasPrice);
  assert.equal(BigInt(transaction.gas).toString(), manifest.gasLimit);
  assert.equal(transaction.to, null, 'Expected contract creation');
  assert.equal(BigInt(transaction.value), 0n, 'Deployment cannot transfer ETH');
  assert.equal(transaction.input, manifest.creationCode);
  assert.equal(transaction.hash, hash);
}

async function requireChain(rpc, expectedChainId) {
  const chainId = await rpc('eth_chainId');
  assert.ok(typeof chainId === 'string' && /^0x[0-9a-f]+$/i.test(chainId), 'Invalid RPC chain ID');
  assert.equal(BigInt(chainId), BigInt(expectedChainId), 'RPC does not match the selected deployment network');
}

export async function deploymentRpc(rpcUrl, network, chainId) {
  assert.ok(rpcUrl, 'Missing ' + network + ' RPC configuration');
  const parsedRpcUrl = new URL(rpcUrl);
  assert.ok(parsedRpcUrl.protocol === 'https:', 'Public deployment requires an HTTPS RPC');
  const rpc = async (method, params = []) => {
    const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
    assert.ok(response.ok, network + ' RPC HTTP ' + response.status);
    const body = await response.json();
    assert.ok(!body.error && Object.hasOwn(body, 'result'), network + ' RPC failed for ' + method);
    return body.result;
  };
  await requireChain(rpc, chainId);
  return rpc;
}

export function deploymentAddressForNonce(deployer, nonce) {
  return cast(['compute-address', deployer, '--nonce', nonce]).match(/0x[0-9a-fA-F]{40}/)?.[0]?.toLowerCase();
}

function sourcePath(source) {
  const filename = path.resolve(project, source);
  assert.ok(filename.startsWith(project + path.sep), 'Source escapes contract project');
  return filename;
}

export async function prepareDeploymentTransaction({ rpc, configuration, contractName, artifact, deploymentConstructorArgs }) {
  const { deployer } = configuration;
  const nonce = BigInt(await rpc('eth_getTransactionCount', [deployer, 'latest']));
  assert.equal(BigInt(await rpc('eth_getTransactionCount', [deployer, 'pending'])), nonce, 'Resolve pending deployer transactions first');
  const predicted = deploymentAddressForNonce(deployer, nonce.toString());
  assert.ok(predicted);
  assert.equal(await rpc('eth_getCode', [predicted, 'latest']), '0x', 'Predicted deployment address already has code');
  const constructorArgs = deploymentConstructorArgs(configuration);
  const creationCode = artifact.bytecode.object + constructorArgs.slice(2);
  const estimate = await rpc('eth_estimateGas', [{ from: deployer, data: creationCode, value: '0x0' }]);
  const gas = deploymentGas(estimate, await rpc('eth_gasPrice'), configuration.maximumFeeWei);
  validateDeploymentBalance(await rpc('eth_getBalance', [deployer, 'latest']), gas.maximumFeeWei);
  const sources = {};
  for (const [source, metadata] of Object.entries(artifact.metadata.sources)) {
    const content = fs.readFileSync(sourcePath(source), 'utf8');
    assert.equal(hashHex('0x' + Buffer.from(content).toString('hex')), metadata.keccak256, 'Build artifact is stale: ' + source);
    sources[source] = { content };
  }
  const { compilationTarget, ...settings } = artifact.metadata.settings;
  assert.deepEqual(compilationTarget, { ['src/' + contractName + '.sol']: contractName });
  const standardInput = { language: 'Solidity', sources,
    settings: { ...settings, outputSelection: { '*': { '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata'] } } } };
  return { standardInput, transaction: { contractAddress: predicted, nonce: nonce.toString(), constructorArgs, creationCode, ...gas } };
}

export function readDeploymentInputs(directory, contractName, manifest, deployer) {
  const predicted = deploymentAddressForNonce(deployer, manifest.nonce);
  assert.equal(manifest.contractAddress, predicted, 'Predicted CREATE address changed');
  const artifact = JSON.parse(fs.readFileSync(path.join(directory, contractName + '.artifact.json'), 'utf8'));
  const standardInput = JSON.parse(fs.readFileSync(path.join(directory, contractName + '.standard-input.json'), 'utf8'));
  assert.equal(sha256(json(artifact)), manifest.artifactSha256, 'Frozen artifact changed');
  assert.equal(sha256(json(standardInput)), manifest.standardInputSha256, 'Frozen compiler input changed');
  return { artifact, standardInput };
}

function validateRaw(raw, manifest, validateSignedDeployment) {
  let decoded = JSON.parse(cast(['decode-transaction', raw]));
  if (typeof decoded === 'string') decoded = JSON.parse(decoded);
  const hash = hashHex(raw);
  validateSignedDeployment(decoded, manifest, hash);
  return hash;
}

async function requireNonce(rpc, deployer, nonce, message) {
  for (const block of ['latest', 'pending']) {
    assert.equal(BigInt(await rpc('eth_getTransactionCount', [deployer, block])).toString(), nonce, message);
  }
}

async function signDeployment({ options, journalPath, rpc, configuration, manifest, standardInput, validateSignedDeployment }, manifestSha256) {
  const { deployer } = configuration;
  assert.ok(options['--keystore'] && options['--password-file'], 'Signing requires --keystore and --password-file');
  assert.ok(!fs.existsSync(journalPath), 'A transaction is already journaled; resume broadcast or verification');
  for (const [source, frozen] of Object.entries(standardInput.sources)) {
    assert.equal(fs.readFileSync(sourcePath(source), 'utf8'), frozen.content, 'Source changed after preparation: ' + source);
  }
  const walletArgs = ['--keystore', options['--keystore'], '--password-file', options['--password-file']];
  assert.equal(cast(['wallet', 'address', ...walletArgs]).toLowerCase(), deployer, 'Wrong deployer keystore');
  await requireNonce(rpc, deployer, manifest.nonce, 'Deployer nonce changed; prepare a new release');
  const estimate = BigInt(await rpc('eth_estimateGas', [{ from: deployer, data: manifest.creationCode, value: '0x0' }]));
  assert.ok(estimate <= BigInt(manifest.gasLimit), 'Deployment gas estimate increased; prepare a new release');
  const [suggestedGasPrice, latestBlock, pendingBlock, latestBalance, pendingBalance] = await Promise.all([
    rpc('eth_gasPrice'), rpc('eth_getBlockByNumber', ['latest', false]), rpc('eth_getBlockByNumber', ['pending', false]),
    rpc('eth_getBalance', [deployer, 'latest']), rpc('eth_getBalance', [deployer, 'pending']),
  ]);
  validateDeploymentGasPrice(manifest.gasPrice, suggestedGasPrice, latestBlock?.baseFeePerGas, pendingBlock?.baseFeePerGas);
  for (const balance of [latestBalance, pendingBalance]) {
    validateDeploymentBalance(balance, BigInt(manifest.gasPrice) * BigInt(manifest.gasLimit));
  }
  const raw = cast(['mktx', '--legacy', '--chain', String(configuration.chainId), '--nonce', manifest.nonce, '--gas-limit', manifest.gasLimit,
    '--gas-price', manifest.gasPrice, '--value', '0', ...walletArgs, '--create', manifest.creationCode]);
  assert.match(raw, /^0x(?:[0-9a-f]{2})+$/i);
  const transactionHash = validateRaw(raw, manifest, validateSignedDeployment);
  const journal = { manifestSha256, transactionHash, raw, signedAt: new Date().toISOString() };
  writeDeploymentFile(journalPath, json(journal), 'create');
  console.log(json({ signedAndJournaled: true, transactionHash: journal.transactionHash, nonce: manifest.nonce }));
}

async function broadcastDeployment({ rpc, configuration, manifest, journalPath }, journal) {
  const existing = await rpc('eth_getTransactionByHash', [journal.transactionHash]);
  if (!existing) {
    await requireNonce(rpc, configuration.deployer, manifest.nonce, 'Nonce occupied; reconcile before retrying');
    journal.broadcastAttemptedAt = new Date().toISOString();
    writeDeploymentFile(journalPath, json(journal), 'replace');
    await requireChain(rpc, configuration.chainId);
    assert.equal(await rpc('eth_sendRawTransaction', [journal.raw]), journal.transactionHash);
    journal.broadcastAcceptedAt = new Date().toISOString();
    writeDeploymentFile(journalPath, json(journal), 'replace');
  }
  console.log(json({ broadcast: true, transactionHash: journal.transactionHash, contractAddress: manifest.contractAddress }));
}

export async function runDeploymentTransaction(command, context) {
  const { manifest, journalPath, configuration, rpc, validateSignedDeployment, artifact } = context;
  const { deployer } = configuration;
  assert.equal(manifest.creationCode, artifact.bytecode.object + manifest.constructorArgs.slice(2), 'Creation bytecode changed');
  const manifestSha256 = sha256(json(manifest));
  if (command === 'sign') return signDeployment(context, manifestSha256);

  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.manifestSha256, manifestSha256, 'Manifest changed after signing');
  assert.equal(hashHex(journal.raw), journal.transactionHash, 'Journaled transaction changed');
  validateRaw(journal.raw, manifest, validateSignedDeployment);
  if (command === 'broadcast') return broadcastDeployment(context, journal);
  assert.equal(command, 'verify');

  const receipt = await rpc('eth_getTransactionReceipt', [journal.transactionHash]);
  assert.ok(receipt, 'Transaction is not confirmed yet');
  assert.equal(receipt.status, '0x1', 'Deployment reverted');
  assert.equal(receipt.contractAddress?.toLowerCase(), manifest.contractAddress, 'Unexpected deployed address');
  assert.equal(receipt.from?.toLowerCase(), deployer);
  assert.equal(receipt.to, null);
  const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
  assert.ok(BigInt(latest.number) >= BigInt(receipt.blockNumber) + 2n, 'Wait for three confirmations');
  const canonical = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  assert.equal(canonical.hash, receipt.blockHash, 'Deployment receipt is no longer canonical');
  const transaction = await rpc('eth_getTransactionByHash', [journal.transactionHash]);
  assert.equal(transaction.input, manifest.creationCode);
  assert.equal(transaction.from.toLowerCase(), deployer);
  assert.equal(transaction.to, null);
  assert.equal(BigInt(transaction.value), 0n);
  assert.equal(BigInt(transaction.nonce).toString(), manifest.nonce);
  assert.equal(BigInt(transaction.chainId), BigInt(configuration.chainId));
  const code = await rpc('eth_getCode', [manifest.contractAddress, receipt.blockNumber]);
  return { journal, receipt, latest, code };
}

export function recordVerifiedDeployment(directory, journalPath, journal, report) {
  writeDeploymentFile(path.join(directory, 'deployment.json'), json(report), 'replace');
  journal.verifiedAt = report.verifiedAt;
  writeDeploymentFile(journalPath, json(journal), 'replace');
  console.log(json(report));
}
