import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { decodeReturn, encodeAbi, encodeCall } from '../../../shared/ethereum/abi.ts';
import sepoliaSale from '../../../releases/dmx-sale-sepolia-v1/deployment.json' with { type: 'json' };
import { withMetadataLock } from '../../../scripts/ethereum-metadata/lock.ts';
import { deploymentGas, matchingRuntime, readCollectionRelease, readRendererRelease, verifyRendererRelease,
  metadataPins, verifyFrozenCollectionMetadata, verifyRendererPublication,
  validateDeploymentBalance, validateDeploymentGasPrice } from './tarot-deployment.mjs';

const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
export const COLLECTION_IMAGE = 'https://cdn.lil.org/nft/dmx/cards/1.png';
const ZERO = '0x' + '0'.repeat(40);
const NETWORKS = { mainnet: 1, sepolia: 11155111 };
const json = value => JSON.stringify(value, null, 2) + '\n';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hashHex = value => '0x' + Buffer.from(keccak_256(Buffer.from(value.slice(2), 'hex'))).toString('hex');
const topic = signature => '0x' + Buffer.from(keccak_256(Buffer.from(signature))).toString('hex');
const quantity = value => { assert.match(value, /^0x(?:0|[1-9a-f][0-9a-f]*)$/i, 'Invalid RPC quantity'); return BigInt(value); };
const address = value => { assert.match(value, /^0x[0-9a-f]{40}$/i, 'Invalid address'); return value.toLowerCase(); };
const positive = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && BigInt(value) < 2n ** 256n;
const dataFor = renderer => encodeCall('setRenderer(address)', ['address'], [renderer]);
const targetFor = manifest => manifest.version === 2 ? manifest.controller : manifest.collection;
const requestFor = manifest => ({ from: manifest.owner, to: targetFor(manifest), data: manifest.data, value: '0x0' });
const cast = args => execFileSync('cast', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function parseArguments(argv) {
  const [command, ...args] = argv;
  assert.ok(['prepare', 'sign', 'broadcast', 'verify'].includes(command), 'Use prepare|sign|broadcast|verify');
  const options = {};
  for (let index = 0; index < args.length;) {
    const name = args[index++];
    if (name === '--historical') {
      assert.ok(command === 'verify' && !options[name], '--historical is only valid once with verify');
      options[name] = true;
      continue;
    }
    assert.ok(['--network', '--directory', '--collection-directory', '--renderer-directory', '--maximum-fee-wei', '--collection-metadata', '--controller-evidence',
      '--keystore', '--password-file'].includes(name) && args[index] && !options[name], 'Invalid or repeated option');
    options[name] = args[index++];
  }
  assert.ok(Object.hasOwn(NETWORKS, options['--network']), 'An explicit mainnet or sepolia network is required');
  assert.ok(options['--directory']?.trim(), 'An explicit private activation directory is required');
  if (options['--collection-metadata']) assert.ok(options['--historical'], '--collection-metadata requires verify --historical');
  if (options['--controller-evidence']) assert.ok(options['--network'] === 'mainnet' && ['prepare', 'verify'].includes(command),
    '--controller-evidence is valid only for mainnet prepare or verify');
  for (const name of ['--collection-directory', '--renderer-directory', '--maximum-fee-wei']) {
    assert.ok(command === 'prepare' ? options[name] : !options[name], name + ' is required only for prepare');
  }
  if (command === 'prepare') assert.ok(positive(options['--maximum-fee-wei']), 'A positive activation fee ceiling is required');
  for (const name of ['--keystore', '--password-file']) {
    assert.ok(command === 'sign' ? options[name] : !options[name], name + ' is required only for sign');
  }
  return { command, options, network: options['--network'] };
}

function privateDirectory(directory) {
  const allowed = candidate => {
    const relative = path.relative(repository, candidate);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      assert.ok(['.operations/', '.cache/', 'onchain/ethereum/.local/'].some(prefix => relative.startsWith(prefix)),
        'Activation evidence must be in a private ignored directory or outside the repository');
    }
  };
  allowed(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Activation directory must have mode 0700');
  const canonical = fs.realpathSync(directory);
  allowed(canonical);
  return canonical;
}

function privateFiles(directory) {
  const read = name => {
    const filename = path.join(directory, name), stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat) return null;
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Activation evidence must be a private regular file');
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  };
  const save = (name, value, exclusive = false) => {
    const previous = read(name);
    if (exclusive && previous) { assert.deepEqual(previous, value, 'Frozen activation evidence changed'); return; }
    const filename = path.join(directory, name), temporary = filename + '.' + randomUUID() + '.tmp';
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      try { fs.writeFileSync(descriptor, json(value)); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
      if (exclusive) fs.linkSync(temporary, filename); else fs.renameSync(temporary, filename);
    } finally { fs.rmSync(temporary, { force: true }); }
    const parent = fs.openSync(directory, 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  };
  return { read, save };
}

function releaseHash(release) {
  return sha256(json({ manifest: release.manifest, deployment: release.deployment, artifact: release.artifact, input: release.input,
    ...(release.publicationManifest ? { publicationManifest: release.publicationManifest,
      publicationVerification: release.publicationVerification } : {}),
    ...(release.rendererRelease ? { rendererRelease: releaseHash(release.rendererRelease) } : {}) }));
}

function freezeRelease(directory, release) {
  const target = privateDirectory(directory), files = privateFiles(target), name = release.manifest.contractName;
  files.save('manifest.json', release.manifest, true);
  files.save('deployment.json', release.deployment, true);
  files.save(name + '.artifact.json', release.artifact, true);
  files.save(name + '.standard-input.json', release.input, true);
  if (release.publicationManifest) {
    files.save('publication-manifest.json', release.publicationManifest, true);
    files.save('publication-verification.json', release.publicationVerification, true);
  }
  if (release.rendererRelease) freezeRelease(path.join(target, 'renderer'), release.rendererRelease);
}

async function collectionProof(release, rpc) {
  const { manifest, deployment, artifact } = release;
  const tag = '0x' + deployment.deploymentBlock.toString(16);
  const [receipt, transaction, block, head] = await Promise.all([
    rpc('eth_getTransactionReceipt', [deployment.transactionHash]), rpc('eth_getTransactionByHash', [deployment.transactionHash]),
    rpc('eth_getBlockByNumber', [tag, false]), rpc('eth_getBlockByNumber', ['latest', false]),
  ]);
  assert.ok(receipt?.status === '0x1' && receipt.contractAddress?.toLowerCase() === manifest.contractAddress &&
    receipt.blockHash === deployment.deploymentBlockHash && receipt.blockNumber === tag && receipt.to === null &&
    receipt.from?.toLowerCase() === manifest.deployer, 'Collection deployment receipt differs from frozen evidence');
  assert.ok(transaction?.input === manifest.creationCode && transaction.to === null &&
    transaction.from?.toLowerCase() === manifest.deployer && transaction.blockHash === deployment.deploymentBlockHash &&
    quantity(transaction.chainId) === BigInt(manifest.chainId) && quantity(transaction.value) === 0n,
  'Collection creation transaction differs from frozen evidence');
  assert.ok(block?.hash === deployment.deploymentBlockHash && quantity(head.number) >= BigInt(deployment.deploymentBlock) + 2n,
    'Collection deployment needs three canonical confirmations');
  for (const at of [tag, 'latest']) {
    assert.ok(matchingRuntime(artifact.deployedBytecode.object, await rpc('eth_getCode', [manifest.contractAddress, at]),
      artifact.deployedBytecode.immutableReferences ?? {}), 'Collection runtime differs from frozen evidence');
  }
}

function mainnetControllerPin(report, scope) {
  assert.equal(report?.verifiedCompiledRuntime, true, 'Verified controller deployment evidence is required');
  assert.equal(report.chainId, 1, 'Controller evidence is not for mainnet');
  assert.equal(address(report.collection), scope.collection, 'Controller evidence belongs to another collection');
  assert.equal(address(report.admin), scope.owner, 'Controller evidence names a different administrator');
  const controller = address(report.controller);
  assert.ok(controller !== ZERO && controller !== scope.collection && controller !== scope.owner, 'Invalid mainnet controller');
  assert.match(report.runtimeHash, /^0x[0-9a-f]{64}$/i, 'Invalid controller runtime hash');
  const step = name => {
    const tx = report.transactions?.[name];
    assert.ok(Number.isSafeInteger(tx?.block) && tx.block > 0, 'Missing controller ' + name + ' block');
    assert.match(tx.hash, /^0x[0-9a-f]{64}$/i, 'Missing controller ' + name + ' transaction hash');
    assert.match(tx.blockHash, /^0x[0-9a-f]{64}$/i, 'Missing controller ' + name + ' block hash');
    return {hash: tx.hash.toLowerCase(), block: tx.block, blockHash: tx.blockHash.toLowerCase()};
  };
  return {chainId: 1, collection: scope.collection, admin: scope.owner, controller, runtimeHash: report.runtimeHash.toLowerCase(),
    transactions: {deploy: step('deploy'), accept: step('accept')}};
}

const controllerEvidenceHash = ({chainId, collection, admin, controller, runtimeHash, transactions}) =>
  sha256(json({chainId, collection, admin, controller, runtimeHash, transactions}));

export async function verifyControllerHandoff(pin, rpc) {
  assert.equal(pin.chainId, 1);
  assert.equal(quantity(await rpc('eth_chainId', [])), 1n, 'Wrong mainnet handoff chain');
  const head = await rpc('eth_getBlockByNumber', ['latest', false]);
  const prove = async (name, target) => {
    const ref = pin.transactions[name];
    const tag = '0x' + ref.block.toString(16);
    const [receipt, tx, block] = await Promise.all([rpc('eth_getTransactionReceipt', [ref.hash]),
      rpc('eth_getTransactionByHash', [ref.hash]), rpc('eth_getBlockByNumber', [tag, false])]);
    assert.ok(receipt?.status === '0x1' && receipt.transactionHash === ref.hash && receipt.blockNumber === tag &&
      receipt.blockHash === ref.blockHash && receipt.from?.toLowerCase() === pin.admin &&
      (target ? receipt.to?.toLowerCase() === target : receipt.to === null), 'Invalid mainnet controller ' + name + ' receipt');
    assert.ok(tx?.hash === ref.hash && tx.blockHash === ref.blockHash && tx.blockNumber === tag && quantity(tx.chainId) === 1n &&
      tx.from?.toLowerCase() === pin.admin && quantity(tx.value) === 0n && (target ? tx.to?.toLowerCase() === target : tx.to === null),
    'Invalid mainnet controller ' + name + ' transaction');
    assert.ok(block?.hash === ref.blockHash && block.number === tag && quantity(head.number) >= BigInt(ref.block) + 2n,
      'Controller ' + name + ' needs three canonical confirmations');
    const index = quantity(receipt.transactionIndex);
    assert.ok(tx.transactionIndex === receipt.transactionIndex && Array.isArray(block.transactions) &&
      block.transactions[Number(index)] === ref.hash, 'Controller transaction index differs from the canonical block');
    if (target) {
      assert.equal(tx.input, encodeCall('acceptCollectionOwnership()', [], []), 'Unexpected controller handoff calldata');
      const topics = [topic('OwnershipTransferred(address,address)'), encodeAbi(['address'], [pin.admin]), encodeAbi(['address'], [pin.controller])];
      assert.ok(receipt.logs?.some(log => log.address?.toLowerCase() === pin.collection && !log.removed && log.data === '0x' &&
        log.transactionHash === ref.hash && log.blockHash === ref.blockHash && log.blockNumber === tag &&
        log.transactionIndex === receipt.transactionIndex && log.topics?.length === topics.length && topics.every((value, i) => log.topics[i]?.toLowerCase() === value)), 'Missing collection ownership handoff event');
    } else {
      assert.equal(receipt.contractAddress?.toLowerCase(), pin.controller, 'Controller CREATE address differs');
    }
    assert.equal(hashHex(await rpc('eth_getCode', [pin.controller, tag])), pin.runtimeHash, 'Controller runtime differs from verified evidence');
    return index;
  };
  const {deploy, accept} = pin.transactions;
  const [creationIndex, handoffIndex] = await Promise.all([prove('deploy', null), prove('accept', pin.controller)]);
  assert.ok(deploy.block < accept.block || deploy.block === accept.block && creationIndex < handoffIndex,
    'Controller handoff must follow deployment');
  const tag = '0x' + accept.block.toString(16);
  const read = async (to, signature) => address(decodeReturn(['address'], await rpc('eth_call', [{to, data: encodeCall(signature, [], [])}, tag]))[0]);
  const settled = await Promise.all([read(pin.collection, 'owner()'), read(pin.collection, 'pendingOwner()'),
    read(pin.controller, 'owner()'), read(pin.controller, 'pendingOwner()'), read(pin.controller, 'collection()')]);
  assert.deepEqual(settled, [pin.controller, ZERO, pin.admin, ZERO, pin.collection], 'Unexpected mainnet controller handoff state');
  await Promise.all([deploy, accept].map(async ref => {
    const block = await rpc('eth_getBlockByNumber', ['0x' + ref.block.toString(16), false]);
    assert.equal(block?.hash, ref.blockHash, 'Controller handoff evidence reorganized');
  }));
  return handoffIndex;
}

export async function readState(rpc, collection, block = 'latest', controllerPin) {
  const head = await rpc('eth_getBlockByNumber', [block, false]);
  assert.match(head?.hash, /^0x[0-9a-f]{64}$/i, 'Invalid state block');
  const call = async (signature, type, to = collection) => decodeReturn([type], await rpc('eth_call', [{ to,
    data: encodeCall(signature, [], []) }, head.number]))[0];
  const fields = { owner: 'address', pendingOwner: 'address', renderer: 'address', quoteSigner: 'address',
    mintingPaused: 'bool', redemptionsPaused: 'bool' };
  const values = await Promise.all(Object.entries(fields).map(([name, type]) => call(name + '()', type)));
  const state = Object.fromEntries(Object.keys(fields).map((name, index) => [name,
    fields[name] === 'address' ? address(values[index]) : values[index]]));
  const [name, symbol, maximum, uri] = await Promise.all([call('name()', 'string'), call('symbol()', 'string'),
    call('MAX_TOKEN_ID()', 'uint256'), call('contractURI()', 'string')]);
  assert.equal(name, 'divination machina x', 'Wrong collection name');
  assert.equal(symbol, 'DMX', 'Wrong collection symbol');
  assert.equal(BigInt(maximum), 2000775n, 'Wrong DMX token range');
  if (controllerPin && state.owner === controllerPin.controller) {
    const [admin, pending, bound, code] = await Promise.all([
      call('owner()', 'address', state.owner), call('pendingOwner()', 'address', state.owner),
      call('collection()', 'address', state.owner), rpc('eth_getCode', [state.owner, head.number]),
    ]);
    assert.equal(hashHex(code), controllerPin.runtimeHash, 'Sale controller runtime differs from its verified release');
    assert.equal(address(bound), collection, 'Sale controller belongs to another collection');
    assert.equal(address(pending), ZERO, 'Pending sale controller ownership transfer');
    assert.equal(address(admin), controllerPin.admin, 'Sale controller administrator changed');
    state.controllerAdmin = address(admin);
  }
  assert.equal((await rpc('eth_getBlockByNumber', [head.number, false]))?.hash, head.hash, 'State read encountered a reorg');
  return { ...state, uri, blockNumber: Number(quantity(head.number)), blockHash: head.hash };
}

function assertOwnership(state, manifest, controller) {
  assert.equal(state.owner, controller ?? manifest.owner, 'Collection state changed: owner');
  if (controller) assert.equal(state.controllerAdmin, manifest.owner, 'Sale controller administrator changed');
}

function assertState(state, manifest, renderer, controller = manifest.controller) {
  assertOwnership(state, manifest, controller);
  for (const field of ['pendingOwner', 'quoteSigner', 'mintingPaused', 'redemptionsPaused']) {
    assert.equal(state[field], manifest[field], 'Collection state changed: ' + field);
  }
  assert.equal(state.renderer, renderer, 'Active renderer changed; reconcile the activation journal');
}

function validateManifest(manifest, deps) {
  assert.ok(manifest?.version === 1 || manifest?.version === 2, 'Missing activation manifest');
  if (manifest.version === 2) {
    const pin = deps.controllerPin;
    assert.ok(pin && manifest.controller === pin.controller && manifest.collection === pin.collection && manifest.owner === pin.admin &&
      manifest.controllerRuntimeHash === pin.runtimeHash, 'Controller activation differs from the verified sale');
    if (manifest.network === 'mainnet') {
      assert.ok(manifest.chainId === 1 && pin.chainId === 1 && manifest.controllerEvidenceSha256 === controllerEvidenceHash(pin),
        'Controller activation differs from its verified mainnet handoff');
    } else assert.ok(manifest.network === 'sepolia' && manifest.chainId === 11155111, 'Wrong controller activation network');
  } else assert.ok(!['controller', 'controllerRuntimeHash', 'controllerEvidenceSha256'].some(key => Object.hasOwn(manifest, key)),
    'Unexpected legacy activation controller');
  for (const field of ['network', 'chainId', 'collection', 'owner', 'nextRenderer', 'collectionReleaseSha256', 'rendererReleaseSha256']) {
    assert.equal(manifest[field], deps.scope[field], 'Frozen activation identity changed: ' + field);
  }
  assert.equal(manifest.expectedCollectionImage, deps.scope.expectedCollectionImage ?? COLLECTION_IMAGE,
    'Unexpected activation collection image');
  assert.deepEqual(metadataPins(manifest), metadataPins(deps.scope), 'Frozen activation metadata pins changed');
  assert.equal(manifest.pendingOwner, ZERO, 'Pending collection ownership transfer');
  assert.notEqual(address(manifest.previousRenderer), manifest.nextRenderer, 'Renderer is already active');
  assert.equal(manifest.data, dataFor(manifest.nextRenderer), 'Frozen activation calldata changed');
  assert.ok(typeof manifest.nonce === 'string' && /^(0|[1-9][0-9]*)$/.test(manifest.nonce), 'Invalid activation nonce');
  assert.ok(['feeCeilingWei', 'gasLimit', 'gasPrice', 'maximumFeeWei'].every(field => positive(manifest[field])), 'Invalid activation fee allowance');
  assert.equal(BigInt(manifest.gasLimit) * BigInt(manifest.gasPrice), BigInt(manifest.maximumFeeWei), 'Frozen activation fee changed');
  assert.ok(BigInt(manifest.maximumFeeWei) <= BigInt(manifest.feeCeilingWei), 'Activation exceeds the fee ceiling');
}

export function validateTransaction(transaction, journal, manifest) {
  assert.equal(journal.manifestSha256, sha256(json(manifest)), 'Activation manifest changed after signing');
  assert.match(journal.raw, /^0x(?:[0-9a-f]{2})+$/i, 'Invalid signed transaction');
  assert.equal(hashHex(journal.raw), journal.transactionHash, 'Activation transaction hash changed');
  assert.equal(transaction.signer?.toLowerCase(), manifest.owner, 'Wrong activation signer');
  assert.equal(transaction.to?.toLowerCase(), targetFor(manifest), 'Wrong activation target');
  assert.equal(transaction.type, '0x0', 'Expected legacy activation transaction');
  assert.equal(BigInt(transaction.chainId), BigInt(manifest.chainId), 'Wrong activation chain');
  assert.equal(BigInt(transaction.value), 0n, 'Activation cannot transfer ETH');
  assert.equal(transaction.input, manifest.data, 'Wrong activation calldata');
  assert.equal(transaction.hash, journal.transactionHash, 'Wrong signed activation hash');
  for (const [key, expected] of [['nonce', 'nonce'], ['gasPrice', 'gasPrice'], ['gas', 'gasLimit']]) {
    assert.equal(BigInt(transaction[key]).toString(), manifest[expected], 'Signed activation allowance changed: ' + key);
  }
}

export function verifyEvents(logs, manifest) {
  const expected = [
    { topics: [topic('RendererUpdated(address,address)'), encodeAbi(['address'], [manifest.previousRenderer]),
      encodeAbi(['address'], [manifest.nextRenderer])], data: '0x' },
    { topics: [topic('BatchMetadataUpdate(uint256,uint256)')], data: encodeAbi(['uint256', 'uint256'], [1, 2000775]) },
    { topics: [topic('ContractURIUpdated()')], data: '0x' },
  ];
  for (const event of expected) {
    const matching = logs.filter(log => log.address?.toLowerCase() === manifest.collection && log.topics?.[0] === event.topics[0]);
    assert.equal(matching.length, 1, 'Missing or duplicate renderer refresh event');
    assert.deepEqual(matching[0].topics, event.topics, 'Renderer refresh event topics differ');
    assert.equal(matching[0].data, event.data, 'Renderer refresh event data differs');
    assert.ok(!matching[0].removed, 'Renderer refresh event was removed');
  }
}

async function readyToSend(deps, manifest) {
  assert.equal(quantity(await deps.rpc('eth_chainId', [])), BigInt(manifest.chainId), 'Wrong activation chain');
  assertState(await deps.state(), manifest, manifest.previousRenderer);
  for (const tag of ['latest', 'pending']) {
    assert.equal(quantity(await deps.rpc('eth_getTransactionCount', [manifest.owner, tag])).toString(), manifest.nonce,
      'Owner nonce changed; reconcile the frozen activation journal');
    validateDeploymentBalance(await deps.rpc('eth_getBalance', [manifest.owner, tag]), manifest.maximumFeeWei);
  }
  assert.equal(await deps.rpc('eth_call', [requestFor(manifest), 'latest']), '0x', 'Renderer activation simulation failed');
  assert.ok(quantity(await deps.rpc('eth_estimateGas', [requestFor(manifest)])) <= BigInt(manifest.gasLimit), 'Activation gas estimate increased');
  const [price, latest, pending] = await Promise.all([deps.rpc('eth_gasPrice', []),
    deps.rpc('eth_getBlockByNumber', ['latest', false]), deps.rpc('eth_getBlockByNumber', ['pending', false])]);
  validateDeploymentGasPrice(manifest.gasPrice, price, latest.baseFeePerGas, pending.baseFeePerGas);
}

export async function runActivation(command, options, deps) {
  assert.ok(['prepare', 'sign', 'broadcast', 'verify'].includes(command), 'Unknown activation command');
  let manifest = deps.read('manifest.json');
  const previous = command === 'verify' && deps.read('activation.json');
  if (previous) assert.ok(previous.verified === true && previous.transactionHash === deps.read('transactions.private.json')?.transactionHash,
    'Existing activation report belongs to another operation');
  const historical = command === 'verify' && (options.historical === true || Boolean(previous));
  const storedBody = manifest?.collectionMetadataBase64 ?? previous?.collectionMetadataBase64 ?? deps.rendererMetadataBase64;
  const frozenBytes = options.collectionMetadataBytes ?? (storedBody !== undefined ? Buffer.from(storedBody, 'base64') : undefined);
  const liveBytes = await deps.guard(historical, frozenBytes);
  if (deps.scope.expectedCollectionUri && frozenBytes) {
    verifyFrozenCollectionMetadata(deps.scope.expectedCollectionUri, manifest ?? deps.scope, deps.collectionMetadata, frozenBytes);
  }
  if (command === 'prepare' && !manifest) {
    assert.equal(deps.read('transactions.private.json'), null, 'Recover the original activation manifest');
    const state = await deps.state();
    const routed = deps.controllerPin && state.owner === deps.controllerPin.controller;
    assert.equal(routed ? state.controllerAdmin : state.owner, deps.scope.owner, 'Collection owner differs from approved release');
    assert.equal(state.pendingOwner, ZERO, 'Pending collection ownership transfer');
    assert.notEqual(state.renderer, deps.scope.nextRenderer, 'Renderer is already active; recover its activation evidence');
    assert.ok(positive(options.feeCeilingWei), 'A positive activation fee ceiling is required');
    const route = routed ? { version: 2, controller: state.owner, controllerRuntimeHash: deps.controllerPin.runtimeHash,
      ...(deps.scope.chainId === 1 ? {controllerEvidenceSha256: controllerEvidenceHash(deps.controllerPin)} : {}) } : { version: 1 };
    const request = requestFor({ ...deps.scope, ...route, data: dataFor(deps.scope.nextRenderer) });
    assert.equal(await deps.rpc('eth_call', [request, 'latest']), '0x', 'Renderer activation simulation failed');
    const allowance = deploymentGas(await deps.rpc('eth_estimateGas', [request]), await deps.rpc('eth_gasPrice', []), options.feeCeilingWei);
    manifest = { ...route, ...deps.scope, previousRenderer: state.renderer, pendingOwner: state.pendingOwner,
      quoteSigner: state.quoteSigner, mintingPaused: state.mintingPaused, redemptionsPaused: state.redemptionsPaused,
      expectedCollectionImage: deps.scope.expectedCollectionImage ?? COLLECTION_IMAGE,
      data: request.data, feeCeilingWei: options.feeCeilingWei,
      ...(liveBytes && !deps.rendererMetadataBase64 ? {collectionMetadataBase64: liveBytes.toString('base64')} : {}),
      nonce: quantity(await deps.rpc('eth_getTransactionCount', [deps.scope.owner, 'latest'])).toString(), ...allowance,
      observedBlock: state.blockNumber, observedBlockHash: state.blockHash, preparedAt: deps.now() };
    validateManifest(manifest, deps);
    await readyToSend(deps, manifest);
    deps.save('manifest.json', manifest, true);
  }
  validateManifest(manifest, deps);
  if (command === 'prepare') {
    assert.equal(manifest.feeCeilingWei, options.feeCeilingWei, 'Frozen activation fee ceiling changed');
    return { prepared: true, collection: manifest.collection, nextRenderer: manifest.nextRenderer,
      nonce: manifest.nonce, maximumFeeWei: manifest.maximumFeeWei, feeCeilingWei: manifest.feeCeilingWei };
  }
  let journal = deps.read('transactions.private.json');
  if (command === 'sign' && !journal) {
    await readyToSend(deps, manifest);
    const raw = await deps.sign(manifest);
    journal = { manifestSha256: sha256(json(manifest)), raw, transactionHash: hashHex(raw), signedAt: deps.now() };
    validateTransaction(await deps.decode(raw), journal, manifest);
    deps.save('transactions.private.json', journal, true);
  }
  assert.ok(journal, 'Sign and journal the activation before broadcasting');
  validateTransaction(await deps.decode(journal.raw), journal, manifest);
  if (command === 'sign') return { signedAndJournaled: true, transactionHash: journal.transactionHash, nonce: manifest.nonce };
  if (command === 'broadcast') {
    const known = await deps.rpc('eth_getTransactionByHash', [journal.transactionHash]);
    if (!known) {
      await readyToSend(deps, manifest);
      journal = { ...journal, broadcastAttemptedAt: deps.now() };
      deps.save('transactions.private.json', journal);
      assert.equal(await deps.rpc('eth_sendRawTransaction', [journal.raw]), journal.transactionHash, 'Unexpected activation broadcast hash');
      deps.save('transactions.private.json', { ...journal, broadcastAcceptedAt: deps.now() });
    }
    return { broadcast: true, transactionHash: journal.transactionHash, collection: manifest.collection };
  }
  const [receipt, transaction, head] = await Promise.all([deps.rpc('eth_getTransactionReceipt', [journal.transactionHash]),
    deps.rpc('eth_getTransactionByHash', [journal.transactionHash]), deps.rpc('eth_getBlockByNumber', ['latest', false])]);
  assert.ok(receipt?.status === '0x1', 'Renderer activation has not succeeded');
  assert.equal(receipt.transactionHash, journal.transactionHash, 'Wrong activation receipt');
  assert.equal(receipt.from?.toLowerCase(), manifest.owner, 'Wrong activation receipt sender');
  assert.equal(receipt.to?.toLowerCase(), targetFor(manifest), 'Wrong activation receipt target');
  assert.equal(transaction?.hash, journal.transactionHash, 'Wrong activation transaction');
  validateTransaction({ ...transaction, signer: transaction.from }, journal, manifest);
  assert.equal(transaction.blockHash, receipt.blockHash, 'Activation transaction block differs');
  assert.equal(transaction.blockNumber, receipt.blockNumber, 'Activation transaction height differs');
  const confirmations = quantity(head.number) - quantity(receipt.blockNumber) + 1n;
  assert.ok(confirmations >= 3n, 'Renderer activation needs three canonical confirmations');
  const activationBlock = await deps.rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  assert.equal(activationBlock?.hash, receipt.blockHash, 'Activation receipt is no longer canonical');
  verifyEvents(receipt.logs, manifest);
  const activated = await deps.state(receipt.blockNumber);
  assert.ok(activated.blockHash === receipt.blockHash && BigInt(activated.blockNumber) === quantity(receipt.blockNumber),
    'Activation state snapshot differs from the canonical receipt block');
  const pin = deps.controllerPin;
  const accepted = pin?.transactions?.accept;
  const directHandoff = manifest.version === 1 && accepted && pin.collection === manifest.collection && pin.admin === manifest.owner &&
    ((manifest.chainId === 1 && pin.chainId === 1) || manifest.chainId === 11155111);
  let inHandoffBlock = false;
  if (directHandoff && manifest.chainId === 1 && receipt.blockHash === accepted.blockHash) {
    const index = quantity(receipt.transactionIndex);
    assert.ok(transaction.transactionIndex === receipt.transactionIndex && Array.isArray(activationBlock.transactions) &&
      activationBlock.transactions[Number(index)] === receipt.transactionHash, 'Historical activation index differs from the canonical block');
    inHandoffBlock = index < pin.handoffIndex;
  }
  assertState(activated, manifest, manifest.nextRenderer, inHandoffBlock ? pin.controller : manifest.controller);
  verifyFrozenCollectionMetadata(activated.uri, manifest, deps.collectionMetadata, liveBytes ?? frozenBytes);
  const latest = await deps.state('latest');
  assert.ok(latest.blockNumber >= activated.blockNumber, 'Current collection observation predates the activation');
  const subsequentController = directHandoff && latest.owner === pin.controller &&
    (quantity(receipt.blockNumber) < BigInt(accepted.block) || inHandoffBlock) ? pin.controller : undefined;
  if (!historical) {
    assertState(latest, manifest, manifest.nextRenderer, subsequentController);
    verifyFrozenCollectionMetadata(latest.uri, manifest, deps.collectionMetadata, liveBytes ?? frozenBytes);
  } else {
    const currentController = latest.owner === manifest.owner ? undefined : subsequentController ?? manifest.controller;
    assertOwnership(latest, manifest, currentController);
  }
  const currentChanges = {};
  if (latest.owner !== (manifest.controller ?? manifest.owner)) currentChanges.owner = latest.owner;
  for (const field of ['pendingOwner', 'renderer', 'quoteSigner', 'mintingPaused', 'redemptionsPaused']) {
    if (latest[field] !== activated[field]) currentChanges[field] = latest[field];
  }
  if (latest.uri !== activated.uri) currentChanges.collectionUriChanged = true;
  const collectionStateUnchanged = Object.keys(currentChanges).length === 0;
  assert.equal((await deps.rpc('eth_getBlockByNumber', [receipt.blockNumber, false]))?.hash, receipt.blockHash, 'Activation verification encountered a reorg');
  const result = { verified: true, network: manifest.network, chainId: manifest.chainId, collection: manifest.collection,
    owner: manifest.owner, previousRenderer: manifest.previousRenderer, nextRenderer: manifest.nextRenderer,
    transactionHash: journal.transactionHash, blockNumber: Number(quantity(receipt.blockNumber)), blockHash: receipt.blockHash,
    confirmations: Number(confirmations), collectionImage: manifest.expectedCollectionImage, refreshEventsVerified: true,
    collectionStateUnchanged,
    ...(!collectionStateUnchanged ? {currentChanges, currentBlockNumber: latest.blockNumber, currentBlockHash: latest.blockHash} : {}),
    ...(currentChanges.owner ? {currentCollectionOwner: latest.owner} : {}),
    gasUsed: quantity(receipt.gasUsed).toString(),
    actualFeeWei: (quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice)).toString(),
    feeCeilingWei: manifest.feeCeilingWei, checkedAt: deps.now() };
  Object.assign(result, metadataPins(manifest));
  if (manifest.expectedCollectionUri) result.metadataEvidence = historical ? 'frozen-publication' : 'live-and-frozen-publication';
  if (manifest.expectedCollectionUri && !storedBody && liveBytes) result.collectionMetadataBase64 = liveBytes.toString('base64');
  if (manifest.version === 2) Object.assign(result, {controller: manifest.controller, controllerRuntimeHash: manifest.controllerRuntimeHash,
    ...(manifest.controllerEvidenceSha256 ? {controllerEvidenceSha256: manifest.controllerEvidenceSha256} : {})});
  assert.ok(BigInt(result.actualFeeWei) <= BigInt(manifest.maximumFeeWei), 'Actual activation fee exceeds frozen allowance');
  if (historical) deps.save('activation-recheck.json', result);
  else deps.save('activation.json', result, true);
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const { command, options, network } = parseArguments(argv);
  const directory = privateDirectory(path.resolve(options['--directory']));
  return withMetadataLock(path.join(directory, 'operation.lock'), async () => {
    if (command === 'prepare') {
      freezeRelease(path.join(directory, 'collection'), readCollectionRelease(path.resolve(options['--collection-directory']), network));
      freezeRelease(path.join(directory, 'renderer'), readRendererRelease(path.resolve(options['--renderer-directory']), network));
    }
    const collection = readCollectionRelease(path.join(directory, 'collection'), network);
    const renderer = readRendererRelease(path.join(directory, 'renderer'), network);
    const expectedCollectionImage = metadataPins(renderer.manifest).expectedCollectionUri
      ? renderer.manifest.expectedCollectionImage : COLLECTION_IMAGE;
    assert.equal(renderer.deployment.collectionMetadata.image, expectedCollectionImage, 'Activation collection image differs from its release');
    assert.equal(renderer.manifest.admin, collection.manifest.admin, 'Renderer administrator differs from collection');
    const scope = { network, chainId: NETWORKS[network], collection: collection.manifest.contractAddress,
      owner: collection.manifest.admin, nextRenderer: renderer.manifest.contractAddress,
      ...metadataPins(renderer.manifest), expectedCollectionImage,
      collectionReleaseSha256: releaseHash(collection), rendererReleaseSha256: releaseHash(renderer) };
    let controllerPin = scope.chainId === sepoliaSale.chainId && scope.collection === sepoliaSale.collection ? sepoliaSale : null;
    const endpoint = (network === 'mainnet' ? process.env.ETHEREUM_TAROT_MAINNET_RPC_URL : process.env.ETHEREUM_TAROT_RPC_URL) ||
      (process.env.ALCHEMY_API_KEY ? 'https://eth-' + network + '.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY) : null);
    assert.ok(endpoint && new URL(endpoint).protocol === 'https:', 'An HTTPS RPC is required for the activation network');
    const rpc = async (method, params = []) => {
      const response = await fetch(endpoint, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
      const body = await response.json();
      assert.ok(response.ok && !body.error && Object.hasOwn(body, 'result'), 'Activation RPC failed: ' + method);
      return body.result;
    };
    if (network === 'mainnet') {
      const files = privateFiles(directory);
      const frozen = files.read('controller-handoff.json');
      let selected = frozen;
      if (options['--controller-evidence']) {
        const file = options['--controller-evidence'];
        const stat = fs.lstatSync(file);
        assert.ok(stat.isFile() && stat.size > 0 && stat.size < 1_048_576, 'Invalid controller evidence file');
        selected = mainnetControllerPin(JSON.parse(fs.readFileSync(file, 'utf8')), scope);
        if (frozen) assert.deepEqual(selected, frozen, 'Controller handoff differs from frozen activation evidence');
      }
      if (selected) {
        assert.equal(selected.collection, scope.collection, 'Frozen controller belongs to another collection');
        assert.equal(selected.admin, scope.owner, 'Frozen controller administrator changed');
        const handoffIndex = await verifyControllerHandoff(selected, rpc);
        controllerPin = {...selected, handoffIndex};
        if (command === 'prepare') files.save('controller-handoff.json', selected, true);
      }
    }
    let collectionMetadataBytes;
    if (options['--collection-metadata']) {
      const stat = fs.lstatSync(options['--collection-metadata']);
      assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 1_048_576, 'Invalid archived collection metadata file');
      assert.ok(metadataPins(renderer.manifest).expectedCollectionUri, 'Archived collection metadata requires an offchain renderer');
      collectionMetadataBytes = fs.readFileSync(options['--collection-metadata']);
    }
    return runActivation(command, { feeCeilingWei: options['--maximum-fee-wei'], historical: options['--historical'], collectionMetadataBytes }, {
      ...privateFiles(directory), scope, rpc, controllerPin, collectionMetadata: renderer.deployment.collectionMetadata,
      rendererMetadataBase64: renderer.manifest.collectionMetadataBase64,
      now: () => new Date().toISOString(),
      state: tag => readState(rpc, scope.collection, tag, controllerPin),
      guard: async (historical, archivedBytes) => {
        assert.equal(quantity(await rpc('eth_chainId')), BigInt(scope.chainId), 'Wrong activation chain');
        await collectionProof(collection, rpc);
        const bytes = await verifyRendererRelease(renderer, rpc, {frozenPublication: historical, collectionMetadataBytes: archivedBytes});
        if (!historical) await verifyRendererPublication(renderer);
        return bytes;
      },
      decode: raw => { const result = JSON.parse(cast(['decode-transaction', raw])); return typeof result === 'string' ? JSON.parse(result) : result; },
      sign: manifest => {
        for (const name of ['--keystore', '--password-file']) {
          const stat = fs.lstatSync(options[name]);
          assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Signing requires private regular files');
        }
        const wallet = ['--keystore', options['--keystore'], '--password-file', options['--password-file']];
        assert.equal(cast(['wallet', 'address', ...wallet]).toLowerCase(), manifest.owner, 'Wrong owner keystore');
        return cast(['mktx', '--legacy', '--chain', String(manifest.chainId), '--nonce', manifest.nonce,
          '--gas-limit', manifest.gasLimit, '--gas-price', manifest.gasPrice, '--value', '0', ...wallet,
          targetFor(manifest), 'setRenderer(address)', manifest.nextRenderer]);
      },
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(result => console.log(json(result)), () => {
    console.error('Renderer activation failed; reconcile the private manifest and transaction journal before retrying.');
    process.exitCode = 1;
  });
}
