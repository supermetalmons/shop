import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploymentJson as json, freezeDeploymentInput, writeDeploymentFile } from './deployment-files.mjs';
import {
  SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI, cast as run, deploymentRpc, hashHex, matchingRuntime,
  prepareDeploymentTransaction, readDeploymentInputs, recordVerifiedDeployment, runDeploymentTransaction, sha256, validateCreationTransaction,
} from './deployment-transaction.mjs';

export { deploymentGas, matchingRuntime, validateDeploymentBalance, validateDeploymentGasPrice } from './deployment-transaction.mjs';

export const PRE111K_SEPOLIA = Object.freeze({
  chainId: 11155111,
  deployer: '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93',
  admin: '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93',
  treasury: '0x72d0c5623a05033f9ee4495d408bc6c05df8367d',
  quoteSigner: '0xcc4c8bfd93af9f36d46215a0206954bf6a14c3ca',
  maximumFeeWei: SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI,
});

export const PRE111K_MAINNET = Object.freeze({
  chainId: 1,
  deployer: PRE111K_SEPOLIA.deployer,
  admin: PRE111K_SEPOLIA.treasury,
  treasury: PRE111K_SEPOLIA.treasury,
  maximumFeeWei: '1000000000000000',
});

const project = fileURLToPath(new URL('../', import.meta.url));

export function deploymentConfiguration(network = 'sepolia', quoteSigner) {
  assert.ok(network === 'mainnet' || network === 'sepolia', 'Unsupported deployment network');
  if (network === 'sepolia') {
    assert.ok(quoteSigner === undefined || quoteSigner.toLowerCase() === PRE111K_SEPOLIA.quoteSigner, 'Unexpected Sepolia quote signer');
    return PRE111K_SEPOLIA;
  }
  assert.ok(typeof quoteSigner === 'string' && /^0x[0-9a-f]{40}$/i.test(quoteSigner) && !/^0x0{40}$/i.test(quoteSigner),
    'Mainnet preparation requires a nonzero --quote-signer address');
  assert.notEqual(quoteSigner.toLowerCase(), PRE111K_SEPOLIA.quoteSigner, 'Mainnet requires a separate quote signer');
  return { ...PRE111K_MAINNET, quoteSigner: quoteSigner.toLowerCase() };
}

export function validateDeploymentConfiguration(manifest, network) {
  const configuration = deploymentConfiguration(network, manifest.quoteSigner);
  for (const key of ['chainId', 'admin', 'treasury', 'quoteSigner']) {
    assert.equal(manifest[key], configuration[key], 'Unexpected deployment ' + key);
  }
  assert.equal(manifest.deployer ?? manifest.admin, configuration.deployer, 'Unexpected deployer');
  if (manifest.network !== undefined) assert.equal(manifest.network, network, 'Deployment network changed');
  return configuration;
}

export function deploymentConstructorArgs(configuration) {
  return run(['abi-encode', 'constructor(address,address,address)', configuration.admin,
    configuration.treasury, configuration.quoteSigner]);
}

function validateDeploymentFee(manifest, maximumFeeWei) {
  assert.ok(BigInt(manifest.gasPrice) > 0n && BigInt(manifest.gasLimit) > 0n, 'Invalid deployment gas allowance');
  assert.ok(BigInt(manifest.gasPrice) * BigInt(manifest.gasLimit) <= BigInt(maximumFeeWei), 'Deployment exceeds the network fee ceiling');
}

export function validateSignedDeployment(transaction, manifest, hash) {
  const configuration = validateDeploymentConfiguration(manifest, manifest.chainId === 1 ? 'mainnet' : 'sepolia');
  validateCreationTransaction(transaction, manifest, hash, configuration);
  validateDeploymentFee(manifest, configuration.maximumFeeWei);
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...arguments_] = argv;
  assert.ok(['prepare', 'sign', 'broadcast', 'verify'].includes(command),
    'Use prepare|sign|broadcast|verify --network mainnet|sepolia --directory PATH [--quote-signer ADDRESS for mainnet prepare] [--keystore PATH --password-file PATH]. RPC: ETHEREUM_PRE111K_RPC_URL or ALCHEMY_API_KEY.');
  const options = {};
  for (let index = 0; index < arguments_.length; index += 2) {
    const key = arguments_[index];
    assert.ok(['--network', '--quote-signer', '--directory', '--keystore', '--password-file'].includes(key) && arguments_[index + 1] && !options[key], 'Invalid or repeated option');
    options[key] = arguments_[index + 1];
  }
  const network = options['--network'] || 'sepolia';
  assert.ok(!options['--quote-signer'] || (command === 'prepare' && network === 'mainnet'), '--quote-signer is only allowed for mainnet prepare');
  const directory = path.resolve(options['--directory'] || path.join(project, '.local/pre111k-' + network));
  const manifestPath = path.join(directory, 'manifest.json');
  const journalPath = path.join(directory, 'transactions.private.json');
  const manifest = command === 'prepare' ? null : JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const configuration = manifest ? validateDeploymentConfiguration(manifest, network) : deploymentConfiguration(network, options['--quote-signer']);
  const deployer = configuration.deployer;
  const rpcUrl = process.env.ETHEREUM_PRE111K_RPC_URL ||
    (process.env.ALCHEMY_API_KEY ? 'https://eth-' + network + '.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY) : null);
  const rpc = await deploymentRpc(rpcUrl, network, configuration.chainId);

  if (command === 'prepare') {
    assert.ok(!fs.existsSync(manifestPath) && !fs.existsSync(journalPath), 'Deployment directory already contains a release; resume it instead');
    const artifact = JSON.parse(fs.readFileSync(path.join(project, 'out/Pre111K.sol/Pre111K.json'), 'utf8'));
    assert.equal(artifact.metadata.compiler.version, '0.8.38+commit.1835d247');
    assert.equal(artifact.metadata.settings.optimizer.runs, 200);
    assert.equal(artifact.metadata.settings.evmVersion, 'prague');
    const { standardInput, transaction } = await prepareDeploymentTransaction({
      rpc, configuration, contractName: 'Pre111K', artifact, deploymentConstructorArgs,
    });
    const manifest = { network, ...configuration, preparedAt: new Date().toISOString(), ...transaction,
      artifactSha256: sha256(json(artifact)), standardInputSha256: sha256(json(standardInput)) };
    freezeDeploymentInput(path.join(directory, 'Pre111K.artifact.json'), artifact);
    freezeDeploymentInput(path.join(directory, 'Pre111K.standard-input.json'), standardInput);
    writeDeploymentFile(manifestPath, json(manifest), 'create');
    console.log(json({ prepared: true, contractAddress: manifest.contractAddress, nonce: manifest.nonce,
      gasEstimate: manifest.gasEstimate, gasLimit: manifest.gasLimit, maximumFeeWei: manifest.maximumFeeWei }));
    return;
  }

  assert.equal(manifest.constructorArgs, deploymentConstructorArgs(configuration), 'Constructor configuration changed');
  validateDeploymentFee(manifest, configuration.maximumFeeWei);
  const { artifact, standardInput } = readDeploymentInputs(directory, 'Pre111K', manifest, deployer);
  const verification = await runDeploymentTransaction(command, {
    rpc, configuration, manifest, artifact, standardInput, journalPath, options, validateSignedDeployment,
  });
  if (command !== 'verify') return;
  const { journal, receipt, latest, code } = verification;
  assert.ok(matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences), 'Deployed runtime mismatch');
  const call = async (signature, type) => {
    const data = run(['calldata', signature]);
    const result = await rpc('eth_call', [{ to: manifest.contractAddress, data }, receipt.blockNumber]);
    return type === 'address' ? '0x' + result.slice(-40) : BigInt(result).toString();
  };
  for (const getter of ['admin', 'treasury', 'quoteSigner']) assert.equal(await call(getter + '()', 'address'), manifest[getter]);
  const maxRelics = Number(await call('MAX_RELICS()', 'uint256'));
  assert.equal(maxRelics, 17);
  assert.equal(await call('MAX_AUTHORIZATION_LIFETIME()', 'uint256'), '600');
  assert.equal(await call('totalReserved()', 'uint256'), '0');
  assert.equal(BigInt(await rpc('eth_getBalance', [manifest.contractAddress, receipt.blockNumber])), 0n);
  const report = { chainId: manifest.chainId, contractAddress: manifest.contractAddress, deploymentBlock: Number(BigInt(receipt.blockNumber)),
    deploymentBlockHash: receipt.blockHash, transactionHash: journal.transactionHash, deployer, admin: manifest.admin, treasury: manifest.treasury,
    quoteSigner: manifest.quoteSigner, maxRelics, runtimeBytes: (code.length - 2) / 2,
    runtimeKeccak256: hashHex(code), artifactSha256: manifest.artifactSha256, standardInputSha256: manifest.standardInputSha256,
    constructorArgs: manifest.constructorArgs, confirmations: Number(BigInt(latest.number) - BigInt(receipt.blockNumber) + 1n),
    verifiedAt: new Date().toISOString(), receipt };
  recordVerifiedDeployment(directory, journalPath, journal, report);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof assert.AssertionError ? error.message : 'Pre111K deployment operation failed; inspect the journal before retrying.');
    process.exitCode = 1;
  });
}
