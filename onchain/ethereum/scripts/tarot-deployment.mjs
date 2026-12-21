import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { deploymentJson as json, freezeDeploymentInput, writeDeploymentFile } from './deployment-files.mjs';
import { withMetadataLock } from '../../../scripts/ethereum-metadata/lock.ts';
import { dmxMetadataBody, dmxMetadataManifestSha256, loadDmxMetadataManifest, validateDmxMetadataManifest,
  verifyDmxPublishedMetadata } from '../../../scripts/tarot/metadata.ts';
import {
  SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI, cast as run, deploymentAddressForNonce, deploymentRpc, hashHex, matchingRuntime,
  prepareDeploymentTransaction, readDeploymentInputs, recordVerifiedDeployment, runDeploymentTransaction, sha256, validateCreationTransaction,
} from './deployment-transaction.mjs';

export { deploymentGas, matchingRuntime, validateDeploymentBalance, validateDeploymentGasPrice } from './deployment-transaction.mjs';

export const TAROT_SEPOLIA = Object.freeze({
  chainId: 11155111,
  deployer: '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93',
  admin: '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93',
  maximumFeeWei: SEPOLIA_DEPLOYMENT_FEE_CEILING_WEI,
});

const project = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const repository = path.resolve(project, '../..');
const collectionImage = 'https://cdn.lil.org/nft/dmx/cards/1.png';
export const OFFCHAIN_COLLECTION_URI = 'https://cdn.mons.shop/dmx/collection.json';
const rendererNames = ['DMXWebpRenderer', 'DMXOffchainRenderer'];
const metadataPinNames = ['expectedCollectionUri', 'collectionMetadataSha256', 'metadataManifestSha256'];
const legacyCollectionImage = 'https://wip.lil.org/dmx/cards/1.webp';

export function castAbiValues(output) {
  const result = JSON.parse(output);
  if (Array.isArray(result)) return result;
  assert.ok(result?.schema_version === 1 && result.success === true && Array.isArray(result.errors) &&
    result.errors.length === 0 && Array.isArray(result.data), 'Invalid Cast ABI result');
  return result.data;
}

function deploymentAddress(value, option) {
  assert.ok(typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) && !/^0x0{40}$/i.test(value),
    'Preparation requires a nonzero --' + option + ' address');
  return value.toLowerCase();
}

function validatePinnedCollectionImage(image, offchain = false) {
  if (offchain) {
    assert.equal(typeof image, 'string', 'Invalid offchain collection image');
    const url = new URL(image);
    assert.ok(url.protocol === 'https:' && !url.username && !url.password, 'Invalid offchain collection image');
    return;
  }
  assert.ok(image === collectionImage || image === legacyCollectionImage, 'Unexpected deployment collection image');
}

export function deploymentConfiguration(network = 'sepolia', quoteSigner, renderer, contractName = 'TarotCards', roles = {}) {
  assert.ok(['sepolia', 'mainnet'].includes(network), 'Tarot deployment supports Sepolia or Ethereum mainnet only');
  assert.ok(['TarotCards', ...rendererNames].includes(contractName), 'Unsupported deployment contract');
  let configuration = TAROT_SEPOLIA;
  if (network === 'mainnet') {
    const deployer = deploymentAddress(roles.deployer, 'deployer');
    const admin = deploymentAddress(roles.admin, 'admin');
    assert.ok(typeof roles.feeCeilingWei === 'string' && /^[1-9][0-9]*$/.test(roles.feeCeilingWei)
      && BigInt(roles.feeCeilingWei) < 2n ** 256n, 'Mainnet preparation requires a positive --maximum-fee-wei ceiling');
    configuration = { chainId: 1, deployer, admin, maximumFeeWei: roles.feeCeilingWei, feeCeilingWei: roles.feeCeilingWei };
  } else {
    assert.equal(Object.keys(roles).length, 0, 'Explicit deployment roles and fee ceiling apply only to mainnet');
  }
  const common = { ...configuration, releaseVersion: 2, contractName };
  if (rendererNames.includes(contractName)) return common;
  const signer = deploymentAddress(quoteSigner, 'quote-signer');
  assert.ok(signer !== common.deployer && signer !== common.admin, 'Use a dedicated Tarot quote signer');
  assert.ok(typeof renderer === 'string' && /^0x[0-9a-f]{40}$/i.test(renderer) && !/^0x0{40}$/i.test(renderer),
    'Preparation requires a verified renderer release');
  return { ...common, quoteSigner: signer, renderer: deploymentAddress(renderer, 'renderer') };
}

export function validateDeploymentConfiguration(manifest, network = 'sepolia') {
  assert.equal(manifest.releaseVersion, 2, 'Legacy release is frozen; use a new private release directory for DMX');
  const roles = network === 'mainnet'
    ? { deployer: manifest.deployer, admin: manifest.admin, feeCeilingWei: manifest.feeCeilingWei } : {};
  const configuration = deploymentConfiguration(network, manifest.quoteSigner, manifest.renderer, manifest.contractName, roles);
  for (const key of Object.keys(configuration).filter(key => key !== 'maximumFeeWei')) {
    assert.equal(manifest[key], configuration[key], 'Unexpected deployment ' + key);
  }
  assert.equal(manifest.network, network, 'Deployment network changed');
  if (Object.hasOwn(manifest, 'expectedCollectionImage')) {
    validatePinnedCollectionImage(manifest.expectedCollectionImage, Boolean(metadataPins(manifest).expectedCollectionUri));
  }
  if (manifest.contractName === 'DMXOffchainRenderer' || metadataPinNames.some(name => Object.hasOwn(manifest, name))) {
    metadataPins(manifest);
  }
  return configuration;
}

export function deploymentConstructorArgs(configuration) {
  if (rendererNames.includes(configuration.contractName)) return '0x';
  return run(['abi-encode', 'constructor(address,address,address)', configuration.admin,
    configuration.quoteSigner, configuration.renderer]);
}

export function rendererInterfaceId() {
  const selector = signature => BigInt('0x' + Buffer.from(keccak_256(Buffer.from(signature))).subarray(0, 4).toString('hex'));
  return '0x' + (selector('tokenURI(address,uint256)') ^ selector('contractURI(address)')).toString(16).padStart(8, '0');
}

function deploymentCollectionImage(manifest, deployment) {
  if (Object.hasOwn(manifest, 'expectedCollectionImage')) {
    validatePinnedCollectionImage(manifest.expectedCollectionImage, Boolean(metadataPins(manifest).expectedCollectionUri));
    return manifest.expectedCollectionImage;
  }
  assert.ok(deployment, 'Historical release requires its original deployment metadata evidence');
  for (const key of ['releaseVersion', 'chainId', 'contractName', 'contractAddress', 'artifactSha256', 'standardInputSha256']) {
    assert.equal(deployment[key], manifest[key], 'Historical deployment differs from manifest: ' + key);
  }
  const image = deployment.collectionMetadata?.image;
  assert.ok(typeof image === 'string' && image.startsWith('https://'), 'Historical deployment has no collection image evidence');
  return image;
}

export function validateCollectionMetadata(uri, expectedImage = collectionImage) {
  assert.ok(typeof uri === 'string' && uri.startsWith('data:application/json;base64,'), 'Renderer must return inline JSON metadata');
  const encoded = uri.slice('data:application/json;base64,'.length);
  const bytes = Buffer.from(encoded, 'base64');
  assert.equal(bytes.toString('base64'), encoded, 'Malformed renderer metadata encoding');
  return validateMetadataObject(JSON.parse(bytes.toString('utf8')), expectedImage);
}

function validateMetadataObject(metadata, expectedImage, offchain = false) {
  if (offchain) assert.ok(['divination machina x', 'Divination Machina X'].includes(metadata.name),
    'Unexpected offchain collection name');
  else assert.equal(metadata.name, 'divination machina x');
  assert.equal(metadata.symbol, 'DMX');
  if (expectedImage !== undefined) assert.equal(metadata.image, expectedImage);
  if (offchain) {
    validatePinnedCollectionImage(metadata.image, true);
    assert.equal(typeof metadata.external_link, 'string');
  } else assert.equal(metadata.external_link, 'https://mons.shop');
  return metadata;
}

export function metadataPins(manifest) {
  if (manifest.contractName !== 'DMXOffchainRenderer' && !metadataPinNames.some(name => Object.hasOwn(manifest, name))) return {};
  assert.equal(manifest.expectedCollectionUri, OFFCHAIN_COLLECTION_URI, 'Unexpected offchain collection metadata URI');
  for (const name of metadataPinNames.slice(1)) assert.match(manifest[name] ?? '', /^[0-9a-f]{64}$/, 'Missing metadata pin: ' + name);
  return Object.fromEntries(metadataPinNames.map(name => [name, manifest[name]]));
}

export async function resolveCollectionMetadata(uri, manifest = {}, expectedImage = manifest.expectedCollectionImage, fetcher = fetch) {
  const pins = metadataPins(manifest);
  if (!pins.expectedCollectionUri) return validateCollectionMetadata(uri, expectedImage ?? collectionImage);
  return (await readPublishedCollection(uri, pins, expectedImage, fetcher)).metadata;
}

async function readPublishedCollection(uri, pins, expectedImage, fetcher = fetch) {
  assert.equal(uri, pins.expectedCollectionUri, 'Offchain collection metadata URI differs from release');
  const response = await fetcher(uri, { redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'cache-control': 'no-cache' } });
  assert.equal(response.status, 200, 'Offchain collection metadata HTTP failure');
  assert.ok(!response.redirected && (!response.url || response.url === uri), 'Offchain collection metadata redirect');
  assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:\s*;|$)/i, 'Offchain collection metadata content type');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(bytes.length > 0 && bytes.length <= 1_048_576, 'Invalid offchain collection metadata size');
  assert.equal(sha256(bytes), pins.collectionMetadataSha256, 'Offchain collection metadata content hash differs');
  return {bytes, metadata: validateMetadataObject(JSON.parse(bytes.toString('utf8')), expectedImage, true)};
}

export function verifyFrozenCollectionMetadata(uri, manifest, metadata, originalBytes) {
  const pins = metadataPins(manifest);
  if (!pins.expectedCollectionUri) return validateCollectionMetadata(uri, manifest.expectedCollectionImage ?? collectionImage);
  assert.equal(uri, pins.expectedCollectionUri, 'Offchain collection metadata URI differs from release');
  const bytes = originalBytes ?? (manifest.collectionMetadataBase64 !== undefined ?
    Buffer.from(manifest.collectionMetadataBase64, 'base64') : dmxMetadataBody(metadata));
  assert.ok(metadata && bytes.length > 0 && bytes.length <= 1_048_576 && sha256(bytes) === pins.collectionMetadataSha256,
    'Frozen collection metadata content hash differs; use the original collection.json bytes for historical verification');
  if (manifest.collectionMetadataBase64 !== undefined) assert.equal(bytes.toString('base64'), manifest.collectionMetadataBase64,
    'Collection metadata bytes differ from the frozen manifest');
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), metadata, 'Frozen collection metadata differs from its verified bytes');
  return validateMetadataObject(metadata, manifest.expectedCollectionImage, true);
}

export function validateMetadataPublication(publication, verification, manifest) {
  validateDmxMetadataManifest(publication);
  const pins = metadataPins(manifest);
  assert.equal(dmxMetadataManifestSha256(publication), pins.metadataManifestSha256, 'Frozen metadata publication manifest changed');
  const collection = publication.objects.find(object => object.file === 'collection.json');
  assert.equal(collection?.sha256, pins.collectionMetadataSha256, 'Collection metadata hash differs from publication');
  assert.equal(verification?.version, 1, 'Missing metadata publication verification');
  assert.equal(verification.complete, true, 'Metadata publication is incomplete');
  assert.equal(verification.publicVerified, true, 'Metadata public verification is missing');
  assert.equal(verification.baseURI, publication.baseURI, 'Metadata verification origin changed');
  assert.equal(verification.manifestSha256, pins.metadataManifestSha256, 'Metadata verification manifest changed');
  assert.equal(verification.objectsSha256, publication.objectsSha256, 'Metadata verification objects changed');
  assert.equal(verification.objectCount, publication.objectCount, 'Metadata verification count changed');
}

function readMetadataPublication(directory, manifest) {
  const publicationManifest = JSON.parse(fs.readFileSync(path.join(directory, 'publication-manifest.json'), 'utf8'));
  const publicationVerification = JSON.parse(fs.readFileSync(path.join(directory, 'publication-verification.json'), 'utf8'));
  validateMetadataPublication(publicationManifest, publicationVerification, manifest);
  assert.equal(publicationVerification.storageVerified, true, 'Metadata storage verification is missing');
  return { publicationManifest, publicationVerification };
}

export async function verifyRendererPublication(release, options = {}) {
  if (!metadataPins(release.manifest).expectedCollectionUri) return;
  validateMetadataPublication(release.publicationManifest, release.publicationVerification, release.manifest);
  const verification = await verifyDmxPublishedMetadata(release.publicationManifest, { fetcher: options.fetch });
  validateMetadataPublication(release.publicationManifest, verification, release.manifest);
  return verification;
}

function validateFrozenContract(manifest, artifact, input) {
  const contractName = manifest.contractName;
  assert.equal(sha256(json(artifact)), manifest.artifactSha256, 'Frozen ' + contractName + ' artifact changed');
  assert.equal(sha256(json(input)), manifest.standardInputSha256, 'Frozen ' + contractName + ' sources changed');
  assert.deepEqual(artifact.metadata.settings.compilationTarget, { ['src/' + contractName + '.sol']: contractName });
  assert.deepEqual(Object.keys(input.sources).sort(), Object.keys(artifact.metadata.sources).sort());
  for (const [source, metadata] of Object.entries(artifact.metadata.sources)) {
    assert.equal(hashHex('0x' + Buffer.from(input.sources[source].content).toString('hex')), metadata.keccak256,
      'Frozen source differs from artifact: ' + source);
  }
  const { compilationTarget, ...settings } = artifact.metadata.settings;
  const { outputSelection, ...inputSettings } = input.settings;
  assert.deepEqual(inputSettings, settings, 'Frozen compiler settings differ from artifact');
}

function validateDeploymentEvidence(manifest, deployment, keys) {
  for (const key of [...keys, ...Object.keys(metadataPins(manifest))]) {
    assert.equal(deployment[key], manifest[key], 'Deployment differs from manifest: ' + key);
  }
  assert.ok(deployment.confirmations >= 3, 'Deployment needs three confirmations');
  assert.match(deployment.transactionHash, /^0x[0-9a-f]{64}$/);
  assert.match(deployment.deploymentBlockHash, /^0x[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(deployment.deploymentBlock) && deployment.deploymentBlock > 0);
  assert.equal(deployment.collectionMetadata?.image, deploymentCollectionImage(manifest, deployment),
    'Deployment collection image differs from manifest');
}

export function readRendererRelease(directory, network = 'sepolia') {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  validateDeploymentConfiguration(manifest, network);
  assert.ok(rendererNames.includes(manifest.contractName), 'Prerequisite must be a supported DMX renderer release');
  const name = manifest.contractName;
  const names = ['manifest.json', 'deployment.json', name + '.artifact.json', name + '.standard-input.json'];
  const files = Object.fromEntries(names.map(name => [name, JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))]));
  const deployment = files['deployment.json'];
  const artifact = files[name + '.artifact.json'];
  const input = files[name + '.standard-input.json'];
  assert.equal(manifest.constructorArgs, '0x');
  assert.equal(manifest.creationCode, artifact.bytecode.object);
  validateFrozenContract(manifest, artifact, input);
  validateDeploymentEvidence(manifest, deployment,
    ['chainId', 'contractName', 'contractAddress', 'artifactSha256', 'standardInputSha256', 'expectedCollectionImage',
      ...(network === 'mainnet' ? ['releaseVersion', 'deployer', 'admin', 'constructorArgs'] : [])]);
  const publication = metadataPins(manifest).expectedCollectionUri ? readMetadataPublication(directory, manifest) : {};
  if (publication.publicationManifest) {
    files['publication-manifest.json'] = publication.publicationManifest;
    files['publication-verification.json'] = publication.publicationVerification;
  }
  return { files, manifest, deployment, artifact, input, ...publication };
}

export function readCollectionRelease(directory, network = 'sepolia') {
  const read = name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const manifest = read('manifest.json');
  const configuration = validateDeploymentConfiguration(manifest, network);
  assert.equal(manifest.contractName, 'TarotCards', 'Binding requires a TarotCards collection release');
  const deployment = read('deployment.json');
  const artifact = read('TarotCards.artifact.json');
  const input = read('TarotCards.standard-input.json');
  validateFrozenContract(manifest, artifact, input);
  assert.equal(manifest.constructorArgs, deploymentConstructorArgs(configuration), 'Constructor configuration changed');
  assert.equal(manifest.creationCode, artifact.bytecode.object + manifest.constructorArgs.slice(2), 'Creation bytecode changed');
  validateDeploymentFee(manifest, configuration.maximumFeeWei);
  const predicted = deploymentAddressForNonce(configuration.deployer, manifest.nonce);
  assert.equal(manifest.contractAddress, predicted, 'Predicted CREATE address changed');
  validateDeploymentEvidence(manifest, deployment, ['releaseVersion', 'chainId', 'contractName', 'contractAddress',
    'deployer', 'admin', 'quoteSigner', 'renderer', 'constructorArgs', 'artifactSha256', 'standardInputSha256', 'expectedCollectionImage']);
  const rendererRelease = readRendererRelease(path.join(directory, 'renderer'), network);
  assert.equal(rendererRelease.manifest.contractAddress, manifest.renderer, 'Renderer prerequisite address changed');
  assert.equal(manifest.rendererReleaseSha256, sha256(json(rendererRelease.files)), 'Frozen renderer release changed');
  return { manifest, deployment, artifact, input, rendererRelease };
}

export async function verifyRendererRelease(release, rpc, options = {}) {
  const { manifest, deployment, artifact } = release;
  assert.equal(BigInt(await rpc('eth_chainId', [])), BigInt(manifest.chainId), 'Renderer RPC chain differs from release');
  const block = '0x' + deployment.deploymentBlock.toString(16);
  const receipt = await rpc('eth_getTransactionReceipt', [deployment.transactionHash]);
  assert.equal(receipt?.status, '0x1', 'Renderer deployment receipt is missing or failed');
  assert.equal(receipt.contractAddress?.toLowerCase(), manifest.contractAddress);
  assert.equal(receipt.blockNumber, block);
  assert.equal(receipt.blockHash, deployment.deploymentBlockHash);
  assert.equal(receipt.from?.toLowerCase(), manifest.deployer);
  assert.equal(receipt.to, null);
  const canonical = await rpc('eth_getBlockByNumber', [block, false]);
  assert.equal(canonical?.hash, deployment.deploymentBlockHash, 'Renderer deployment is no longer canonical');
  const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
  assert.ok(BigInt(latest.number) >= BigInt(block) + 2n, 'Renderer deployment needs three confirmations');
  const transaction = await rpc('eth_getTransactionByHash', [deployment.transactionHash]);
  assert.equal(transaction?.input, manifest.creationCode, 'Renderer creation bytecode differs');
  assert.equal(transaction.from?.toLowerCase(), manifest.deployer);
  assert.equal(transaction.to, null);
  assert.equal(BigInt(transaction.chainId), BigInt(manifest.chainId));
  assert.equal(BigInt(transaction.value), 0n);
  for (const at of [block, 'latest']) {
    const code = await rpc('eth_getCode', [manifest.contractAddress, at]);
    assert.ok(matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences ?? {}), 'Renderer runtime mismatch');
  }
  const supports = await rpc('eth_call', [{ to: manifest.contractAddress,
    data: run(['calldata', 'supportsInterface(bytes4)', rendererInterfaceId()]) }, 'latest']);
  assert.equal(BigInt(supports), 1n, 'Renderer interface is unsupported');
  const metadata = await rpc('eth_call', [{ to: manifest.contractAddress,
    data: run(['calldata', 'contractURI(address)', manifest.admin]) }, 'latest']);
  const uri = castAbiValues(run(['abi-decode', 'value()(string)', metadata, '--json']))[0];
  const pins = metadataPins(manifest);
  if (pins.expectedCollectionUri) {
    if (options.frozenPublication) {
      verifyFrozenCollectionMetadata(uri, manifest, deployment.collectionMetadata, options.collectionMetadataBytes);
    } else {
      const {metadata, bytes} = await readPublishedCollection(uri, pins, deploymentCollectionImage(manifest, deployment), options.fetch);
      assert.deepEqual(metadata, deployment.collectionMetadata, 'Published collection metadata differs from the deployment');
      if (manifest.collectionMetadataBase64 !== undefined) assert.equal(bytes.toString('base64'), manifest.collectionMetadataBase64,
        'Published collection bytes differ from the frozen deployment');
      return bytes;
    }
  } else {
    validateCollectionMetadata(uri, deploymentCollectionImage(manifest, deployment));
  }
}

export async function verifyDeploymentState(manifest, rpc, block, deployment, options = {}) {
  const contractName = manifest.contractName;
  const expectedImage = deploymentCollectionImage(manifest, deployment);
  const call = async (signature, type, ...args) => {
    const data = run(['calldata', signature, ...args]);
    const result = await rpc('eth_call', [{ to: manifest.contractAddress, data }, block]);
    if (type === 'address') return '0x' + result.slice(-40);
    if (type === 'string') return castAbiValues(run(['abi-decode', 'value()(string)', result, '--json']))[0];
    return BigInt(result).toString();
  };
  let metadata;
  if (contractName === 'TarotCards') {
    assert.equal(await call('owner()', 'address'), manifest.admin);
    assert.equal(await call('quoteSigner()', 'address'), manifest.quoteSigner);
    assert.equal(await call('renderer()', 'address'), manifest.renderer);
    for (const [name, expected] of Object.entries({ INITIAL_CARDS: 777, MAX_CARDS: 999999, RECEIPT_OFFSET: 999999,
      REDEMPTION_RECEIPT_OFFSET: 1000776, MAX_TOKEN_ID: 2000775, MAX_AUTHORIZATION_LIFETIME: 600 })) {
      assert.equal(await call(name + '()', 'uint256'), String(expected));
    }
    assert.equal(await call('redemptionsPaused()', 'uint256'), '1');
    assert.equal(await call('mintingPaused()', 'uint256'), '0');
    assert.equal(await call('supportsInterface(bytes4)', 'uint256', '0x49064906'), '1');
    assert.equal(await call('receiptTokenId(uint256)', 'uint256', '1'), '1000000');
    assert.equal(await call('receiptTokenId(uint256)', 'uint256', '777'), '1000776');
    assert.equal(await call('redemptionReceiptTokenId(uint256)', 'uint256', '1'), '1000777');
    assert.equal(await call('redemptionReceiptTokenId(uint256)', 'uint256', '999999'), '2000775');
    assert.equal(await call('name()', 'string'), 'divination machina x');
    assert.equal(await call('symbol()', 'string'), 'DMX');
    const domainResult = await rpc('eth_call', [{ to: manifest.contractAddress, data: run(['calldata', 'eip712Domain()']) }, block]);
    const domain = castAbiValues(run(['abi-decode', 'domain()(bytes1,string,string,uint256,address,bytes32,uint256[])', domainResult, '--json']));
    assert.equal(domain[0], '0x0f');
    assert.equal(domain[1], 'divination machina x');
    assert.equal(domain[2], '1');
    assert.equal(String(domain[3]), String(manifest.chainId));
    assert.equal(domain[4].toLowerCase(), manifest.contractAddress);
    metadata = await resolveCollectionMetadata(await call('contractURI()', 'string'), manifest, expectedImage, options.fetch);
  } else {
    assert.equal(await call('supportsInterface(bytes4)', 'uint256', rendererInterfaceId()), '1');
    metadata = await resolveCollectionMetadata(await call('contractURI(address)', 'string', manifest.admin), manifest, expectedImage, options.fetch);
  }
  return metadata;
}

function validateDeploymentFee(manifest, maximumFeeWei) {
  assert.ok([manifest.gasPrice, manifest.gasLimit].every(value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)),
    'Invalid deployment gas allowance');
  const fee = BigInt(manifest.gasPrice) * BigInt(manifest.gasLimit);
  assert.ok(fee <= BigInt(maximumFeeWei), 'Deployment exceeds the network fee ceiling');
  if (manifest.network === 'mainnet') assert.equal(manifest.maximumFeeWei, fee.toString(), 'Frozen maximum deployment fee changed');
}

export function validateSignedDeployment(transaction, manifest, hash) {
  const configuration = validateDeploymentConfiguration(manifest, manifest.network);
  validateCreationTransaction(transaction, manifest, hash, configuration);
  validateDeploymentFee(manifest, configuration.maximumFeeWei);
}

function privateDirectory(directory) {
  const allowed = candidate => {
    const relative = path.relative(repository, candidate);
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      assert.ok(relative.startsWith(`.operations${path.sep}`) || relative.startsWith(`.cache${path.sep}`) ||
        relative.startsWith(`onchain${path.sep}ethereum${path.sep}.local${path.sep}`),
      'Release state must be in a private ignored directory or outside the repository');
    }
  };
  allowed(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert.ok(fs.lstatSync(directory).isDirectory() && (fs.statSync(directory).mode & 0o077) === 0,
    'Release directory must be private (mode 0700)');
  const canonical = fs.realpathSync(directory);
  allowed(canonical);
  return canonical;
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...arguments_] = argv;
  assert.ok(['prepare', 'sign', 'broadcast', 'verify'].includes(command),
    'Use prepare|sign|broadcast|verify --directory PATH [--network sepolia|mainnet] [--contract TarotCards|DMXWebpRenderer|DMXOffchainRenderer for prepare] [--metadata-directory PUBLISHED_METADATA for offchain renderer prepare] [--deployer ADDRESS --admin ADDRESS --maximum-fee-wei INTEGER for mainnet prepare] [--quote-signer ADDRESS --renderer-directory VERIFIED_RELEASE for collection prepare] [--keystore PATH --password-file PATH].');
  const options = {};
  for (let index = 0; index < arguments_.length; index += 2) {
    const key = arguments_[index];
    assert.ok(['--network', '--contract', '--renderer-directory', '--quote-signer', '--directory', '--keystore', '--password-file',
      '--deployer', '--admin', '--maximum-fee-wei', '--metadata-directory'].includes(key) && arguments_[index + 1] && !options[key], 'Invalid or repeated option');
    options[key] = arguments_[index + 1];
  }
  const network = options['--network'] || 'sepolia';
  assert.ok(['sepolia', 'mainnet'].includes(network), 'Tarot deployment supports Sepolia or Ethereum mainnet only');
  for (const option of ['--quote-signer', '--renderer-directory', '--contract', '--deployer', '--admin', '--maximum-fee-wei', '--metadata-directory']) {
    assert.ok(!options[option] || command === 'prepare', option + ' is only allowed for prepare');
  }
  assert.ok(command === 'sign' || !options['--keystore'] && !options['--password-file'], 'Signing credentials apply only to sign');
  assert.ok(options['--directory']?.trim(), 'An explicit --directory is required for every deployment command');
  const directory = path.resolve(options['--directory']);
  if (command === 'prepare') {
    assert.equal(Boolean(options['--metadata-directory']), options['--contract'] === 'DMXOffchainRenderer',
      '--metadata-directory is required only for DMXOffchainRenderer preparation');
    const roles = preparationRoles(options);
    if (network === 'mainnet') deploymentConfiguration(network, undefined, undefined, 'DMXWebpRenderer', roles);
    const renderer = options['--renderer-directory'] ? readRendererRelease(path.resolve(options['--renderer-directory']), network) : null;
    deploymentConfiguration(network, options['--quote-signer'], renderer?.manifest.contractAddress, options['--contract'], roles);
  }
  const canonical = privateDirectory(directory);
  return withMetadataLock(path.join(canonical, 'operation.lock'), () => runDeployment(command, options, network, canonical));
}

function preparationRoles(options) {
  const pairs = [['--deployer', 'deployer'], ['--admin', 'admin'], ['--maximum-fee-wei', 'feeCeilingWei']];
  return Object.fromEntries(pairs.filter(([option]) => options[option] !== undefined).map(([option, key]) => [key, options[option]]));
}

async function runDeployment(command, options, network, directory) {
  const manifestPath = path.join(directory, 'manifest.json');
  const journalPath = path.join(directory, 'transactions.private.json');
  if (command === 'prepare') assert.ok(!fs.existsSync(manifestPath) && !fs.existsSync(journalPath),
    'Deployment directory already contains a release; resume it instead');
  if (command === 'sign') assert.ok(!fs.existsSync(journalPath),
    'A transaction is already journaled; resume broadcast or verification');
  const manifest = command === 'prepare' ? null : JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const rendererRelease = manifest?.contractName === 'TarotCards' ? readRendererRelease(path.join(directory, 'renderer'), network)
    : command === 'prepare' && options['--renderer-directory'] ? readRendererRelease(path.resolve(options['--renderer-directory']), network) : null;
  const configuration = manifest ? validateDeploymentConfiguration(manifest, network)
    : deploymentConfiguration(network, options['--quote-signer'], rendererRelease?.manifest.contractAddress, options['--contract'], preparationRoles(options));
  const contractName = configuration.contractName;
  let publication;
  let collectionMetadataBase64;
  let expectedCollectionImage = manifest?.expectedCollectionImage ?? collectionImage;
  let pins = manifest ? metadataPins(manifest) : rendererRelease ? metadataPins(rendererRelease.manifest) : {};
  if (contractName === 'DMXOffchainRenderer') {
    if (command === 'prepare') {
      const publicationManifest = await loadDmxMetadataManifest(path.resolve(options['--metadata-directory']));
      const publicationVerification = JSON.parse(fs.readFileSync(path.join(path.resolve(options['--metadata-directory']), 'verification.json'), 'utf8'));
      pins = { expectedCollectionUri: OFFCHAIN_COLLECTION_URI,
        collectionMetadataSha256: publicationManifest.objects.find(object => object.file === 'collection.json')?.sha256,
        metadataManifestSha256: dmxMetadataManifestSha256(publicationManifest) };
      validateMetadataPublication(publicationManifest, publicationVerification, { contractName, ...pins });
      assert.equal(publicationVerification.storageVerified, true, 'Metadata storage verification is missing');
      publication = { publicationManifest, publicationVerification };
    } else publication = readMetadataPublication(directory, manifest);
    const {metadata, bytes} = await readPublishedCollection(OFFCHAIN_COLLECTION_URI, pins, manifest?.expectedCollectionImage);
    collectionMetadataBase64 = bytes.toString('base64');
    if (manifest?.collectionMetadataBase64 !== undefined) assert.equal(manifest.collectionMetadataBase64, collectionMetadataBase64,
      'Published collection bytes differ from the frozen deployment');
    expectedCollectionImage = metadata.image;
    await verifyRendererPublication({ manifest: { contractName, ...pins }, ...publication });
  }
  const deployer = configuration.deployer;
  const rpcUrl = (network === 'mainnet' ? process.env.ETHEREUM_TAROT_MAINNET_RPC_URL : process.env.ETHEREUM_TAROT_RPC_URL) ||
    (process.env.ALCHEMY_API_KEY ? 'https://eth-' + network + '.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY) : null);
  const rpc = await deploymentRpc(rpcUrl, network, configuration.chainId);
  if (rendererRelease) {
    assert.equal(rendererRelease.manifest.contractAddress, configuration.renderer, 'Renderer prerequisite address changed');
    if (manifest) assert.equal(manifest.rendererReleaseSha256, sha256(json(rendererRelease.files)), 'Frozen renderer release changed');
    if (command === 'prepare' && !metadataPins(rendererRelease.manifest).expectedCollectionUri) {
      assert.equal(deploymentCollectionImage(rendererRelease.manifest, rendererRelease.deployment), collectionImage,
        'New collection preparation requires the current DMX renderer media');
    }
    expectedCollectionImage = deploymentCollectionImage(rendererRelease.manifest, rendererRelease.deployment);
    await verifyRendererRelease(rendererRelease, rpc);
    await verifyRendererPublication(rendererRelease);
  }

  if (command === 'prepare') {
    const artifact = JSON.parse(fs.readFileSync(path.join(project, 'out', contractName + '.sol', contractName + '.json'), 'utf8'));
    assert.equal(artifact.metadata.compiler.version, '0.8.38+commit.1835d247');
    assert.equal(artifact.metadata.settings.optimizer.enabled, true);
    assert.equal(artifact.metadata.settings.optimizer.runs, 200);
    assert.equal(artifact.metadata.settings.evmVersion, 'prague');
    assert.ok(!artifact.metadata.settings.viaIR, 'Unexpected via-IR compiler setting');
    assert.equal(artifact.metadata.settings.metadata.bytecodeHash, 'none');
    const { standardInput, transaction } = await prepareDeploymentTransaction({
      rpc, configuration, contractName, artifact, deploymentConstructorArgs,
    });
    const manifest = { network, ...configuration, expectedCollectionImage, ...pins,
      ...(collectionMetadataBase64 === undefined ? {} : {collectionMetadataBase64}),
      preparedAt: new Date().toISOString(), ...transaction,
      ...(rendererRelease ? { rendererReleaseSha256: sha256(json(rendererRelease.files)) } : {}),
      artifactSha256: sha256(json(artifact)), standardInputSha256: sha256(json(standardInput)) };
    if (rendererRelease) {
      for (const [name, value] of Object.entries(rendererRelease.files)) freezeDeploymentInput(path.join(directory, 'renderer', name), value);
    }
    if (publication) {
      freezeDeploymentInput(path.join(directory, 'publication-manifest.json'), publication.publicationManifest);
      freezeDeploymentInput(path.join(directory, 'publication-verification.json'), publication.publicationVerification);
    }
    freezeDeploymentInput(path.join(directory, contractName + '.artifact.json'), artifact);
    freezeDeploymentInput(path.join(directory, contractName + '.standard-input.json'), standardInput);
    writeDeploymentFile(manifestPath, json(manifest), 'create');
    console.log(json({ prepared: true, contractAddress: manifest.contractAddress, nonce: manifest.nonce,
      gasEstimate: manifest.gasEstimate, gasLimit: manifest.gasLimit, maximumFeeWei: manifest.maximumFeeWei }));
    return;
  }

  assert.equal(manifest.constructorArgs, deploymentConstructorArgs(configuration), 'Constructor configuration changed');
  validateDeploymentFee(manifest, configuration.maximumFeeWei);
  const { artifact, standardInput } = readDeploymentInputs(directory, contractName, manifest, deployer);
  validateFrozenContract(manifest, artifact, standardInput);
  const verification = await runDeploymentTransaction(command, {
    rpc, configuration, manifest, artifact, standardInput, journalPath, options, validateSignedDeployment,
  });
  if (command !== 'verify') return;
  const { journal, receipt, latest, code } = verification;
  assert.ok(matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences ?? {}), 'Deployed runtime mismatch');
  const previousDeployment = Object.hasOwn(manifest, 'expectedCollectionImage') ? undefined
    : JSON.parse(fs.readFileSync(path.join(directory, 'deployment.json'), 'utf8'));
  const metadata = await verifyDeploymentState(manifest, rpc, receipt.blockNumber, previousDeployment);
  assert.equal(BigInt(await rpc('eth_getBalance', [manifest.contractAddress, receipt.blockNumber])), 0n);
  const report = { releaseVersion: 2, contractName, chainId: manifest.chainId, contractAddress: manifest.contractAddress,
    ...metadataPins(manifest),
    ...(Object.hasOwn(manifest, 'expectedCollectionImage') ? { expectedCollectionImage: manifest.expectedCollectionImage } : {}),
    deploymentBlock: Number(BigInt(receipt.blockNumber)), deploymentBlockHash: receipt.blockHash,
    transactionHash: journal.transactionHash, deployer, admin: manifest.admin,
    ...(contractName === 'TarotCards' ? { quoteSigner: manifest.quoteSigner, renderer: manifest.renderer,
      initialCards: 777, maxCards: 999999, receiptOffset: 999999, redemptionReceiptOffset: 1000776,
      rendererArtifactSha256: rendererRelease.manifest.artifactSha256 } : {}),
    collectionMetadata: metadata, runtimeBytes: (code.length - 2) / 2,
    runtimeKeccak256: hashHex(code), artifactSha256: manifest.artifactSha256, standardInputSha256: manifest.standardInputSha256,
    constructorArgs: manifest.constructorArgs, confirmations: Number(BigInt(latest.number) - BigInt(receipt.blockNumber) + 1n),
    verifiedAt: new Date().toISOString(), receipt };
  recordVerifiedDeployment(directory, journalPath, journal, report);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof assert.AssertionError || /^(Another metadata operation|Legacy or invalid metadata lock|Unrecognized metadata lock|Unreadable metadata lock)/.test(error?.message ?? '')
      ? error.message : 'TarotCards deployment operation failed; inspect the journal before retrying.');
    process.exitCode = 1;
  });
}
