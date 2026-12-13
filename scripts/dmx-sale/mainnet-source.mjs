import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {keccak256, stringToHex} from 'viem';
import {matchingRuntime} from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {MainnetClosedRelease, acceptedV2SourceSha256, mainnetReleaseCall} from './mainnet-release.mjs';
import {mainnetDirectory, mainnetProvider, root, sameBlock} from './mainnet-state.mjs';
import {mainnetCreationGasCap, readAttempts, validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {replacementJournal} from './replacement.mjs';

const sourcifyBase = 'https://sourcify.dev/server/v2';
const etherscanBase = 'https://api.etherscan.io/v2/api';
const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

function settings(value) {
  const {outputSelection: _outputSelection, compilationTarget: _compilationTarget, ...rest} = value;
  return canonical({...rest, libraries: rest.libraries ?? {}, remappings: rest.remappings ?? [], viaIR: rest.viaIR ?? false});
}

export function frozenMainnetSource(journal) {
  const {source, artifact} = new MainnetClosedRelease({journal}).source();
  return frozenControllerSource({source, artifact, input: journal.record('compiler-input'),
    contractName: 'DMXSaleControllerV2', acceptedSourceSha256: acceptedV2SourceSha256,
    creationCode: mainnetReleaseCall('deploy', source, artifact).data});
}

export function frozenControllerSource({source, artifact, input, contractName, acceptedSourceSha256, creationCode}) {
  const contractFile = `src/${contractName}.sol`;
  const contractIdentifier = `${contractFile}:${contractName}`;
  assert.deepEqual(Object.keys(input).sort(), ['language', 'settings', 'sources']);
  assert.equal(input.language, 'Solidity');
  assert.deepEqual(artifact.metadata.settings.compilationTarget, {[contractFile]: contractName});
  assert.equal(artifact.metadata.compiler.version, '0.8.38+commit.1835d247');
  assert.equal(hash(input.sources[contractFile].content), acceptedSourceSha256);
  assert.deepEqual(Object.keys(input.sources).sort(), Object.keys(artifact.metadata.sources).sort());
  const sourceSha256 = {};
  for (const [name, item] of Object.entries(input.sources)) {
    assert.deepEqual(Object.keys(item), ['content']);
    assert.equal(typeof item.content, 'string');
    assert.equal(keccak256(stringToHex(item.content)), artifact.metadata.sources[name].keccak256);
    sourceSha256[name] = hash(item.content);
  }
  assert.deepEqual(settings(input.settings), settings(artifact.metadata.settings));
  assert.equal(input.settings.optimizer.enabled, true);
  assert.equal(input.settings.optimizer.runs, 200);
  assert.equal(input.settings.evmVersion, 'prague');
  assert.equal(input.settings.metadata.bytecodeHash, 'none');
  assert.equal(input.settings.viaIR ?? false, false);
  assert.ok(creationCode.startsWith(artifact.bytecode.object));
  const constructorArguments = `0x${creationCode.slice(artifact.bytecode.object.length)}`;
  return {contractName, contractFile, contractIdentifier, source, artifact, input, creationCode, constructorArguments, sourceSha256,
    compilerVersion: artifact.metadata.compiler.version};
}

export async function verifyMainnetSourceDeployment(client, journal, bundle, verifyAttempt = verifyMainnetAttempt) {
  assert.equal(await client.getChainId(), 1);
  const {source, creationCode} = bundle;
  const attempts = readAttempts('deploy', journal);
  assert.ok(attempts.length, 'Deploy the frozen mainnet controller before source verification');
  for (const attempt of attempts) {
    assert.equal(attempt.admin, source.admin);
    assert.deepEqual(attempt.step, source.steps.deploy);
    await validateMainnetRaw(attempt.raw, source.admin, attempt.step, creationCode, source.maximumFeeWei, mainnetCreationGasCap);
  }
  const proof = await verifyAttempt(client, attempts);
  assert.ok(proof, 'Wait for three canonical mainnet deployment confirmations');
  return verifyControllerCreation(client, bundle, proof, {
    collection: source.collection, owner: source.admin, PRICE: BigInt(source.unitPriceWei),
    remaining: 499n, saleOpen: false, allocatedCount: 0n,
  });
}

export async function verifyControllerCreation(client, bundle, proof, expectedState) {
  const {source, artifact, contractName} = bundle;
  const block = {number: BigInt(proof.block), hash: proof.blockHash};
  const latest = await client.getBlock({blockTag: 'latest'});
  const [receipt, runtime, currentRuntime, values] = await Promise.all([
    client.request({method: 'eth_getTransactionReceipt', params: [proof.hash]}),
    client.getCode({address: source.address, blockNumber: block.number}),
    client.getCode({address: source.address, blockNumber: latest.number}),
    client.multicall({allowFailure: false, blockNumber: block.number, contracts:
      Object.keys(expectedState).map(functionName => ({address: source.address, abi: artifact.abi, functionName}))}),
  ]);
  assert.equal(receipt?.transactionHash, proof.hash);
  assert.equal(receipt?.contractAddress?.toLowerCase(), source.address);
  assert.equal(receipt?.blockHash, proof.blockHash);
  assert.equal(BigInt(receipt.blockNumber), block.number);
  assert.ok(runtime && matchingRuntime(artifact.deployedBytecode.object, runtime, artifact.deployedBytecode.immutableReferences ?? {}));
  assert.equal(currentRuntime, runtime, 'Mainnet controller runtime changed since deployment');
  assert.deepEqual(values.map(value => typeof value === 'string' ? value.toLowerCase() : value),
    Object.values(expectedState), 'Controller state differs from the frozen deployment');
  await Promise.all([sameBlock(client, block), sameBlock(client, latest)]);
  assert.ok(await client.getBlockNumber({cacheTime: 0}) >= block.number + 3n);
  return {chainId: 1, contractName, contractAddress: source.address, transactionHash: proof.hash,
    deploymentBlock: proof.block, deploymentBlockHash: proof.blockHash, artifactSha256: source.artifactHash,
    standardInputSha256: source.compilerInputHash, runtimeKeccak256: keccak256(runtime), runtimeCode: runtime};
}

function publicIdentity(deployment) {
  const {chainId, contractName, contractAddress, transactionHash, deploymentBlock, deploymentBlockHash,
    artifactSha256, standardInputSha256, runtimeKeccak256} = deployment;
  return {chainId, contractName, contractAddress, transactionHash, deploymentBlock, deploymentBlockHash,
    artifactSha256, standardInputSha256, runtimeKeccak256};
}

function sameIdentity(value, identity) {
  for (const [key, expected] of Object.entries(identity)) assert.equal(value[key], expected, 'Source verification identifies another release');
}

export function verifySourcifyPublication(published, bundle, deployment) {
  assert.equal(published.chainId, '1');
  assert.equal(published.address.toLowerCase(), deployment.contractAddress);
  for (const field of ['match', 'creationMatch', 'runtimeMatch']) {
    assert.ok(['match', 'exact_match'].includes(published[field]), `Incomplete Sourcify ${field}`);
  }
  assert.equal(published.deployment.transactionHash.toLowerCase(), deployment.transactionHash);
  assert.equal(Number(published.deployment.blockNumber), deployment.deploymentBlock);
  assert.equal(published.compilation.compilerVersion.replace(/^v/, ''), bundle.compilerVersion);
  assert.equal(published.compilation.fullyQualifiedName, bundle.contractIdentifier);
  assert.deepEqual(settings(published.compilation.compilerSettings), settings(bundle.input.settings));
  assert.deepEqual(Object.keys(published.sources).sort(), Object.keys(bundle.input.sources).sort());
  for (const [name, item] of Object.entries(published.sources)) assert.equal(item.content, bundle.input.sources[name].content, `Published source differs: ${name}`);
  assert.equal(published.creationBytecode.onchainBytecode, bundle.creationCode);
  assert.equal(published.creationBytecode.recompiledBytecode, bundle.artifact.bytecode.object);
  assert.equal(published.creationBytecode.transformationValues?.constructorArguments, bundle.constructorArguments);
  assert.equal(published.runtimeBytecode.onchainBytecode, deployment.runtimeCode);
  assert.ok(matchingRuntime(bundle.artifact.deployedBytecode.object, published.runtimeBytecode.recompiledBytecode,
    bundle.artifact.deployedBytecode.immutableReferences ?? {}));
  return {...publicIdentity(deployment), verified: true, compilerVersion: bundle.compilerVersion,
    match: published.match, creationMatch: published.creationMatch, runtimeMatch: published.runtimeMatch,
    frozenSourcesMatch: true, compilerSettingsMatch: true, constructorArgsMatch: true,
    creationBytecodeMatch: true, runtimeBytecodeMatch: true, sourceSha256: bundle.sourceSha256,
    url: `https://repo.sourcify.dev/1/${deployment.contractAddress}`};
}

export function verifyEtherscanPublication(row, bundle, deployment) {
  assert.equal(row.ContractName, bundle.contractName);
  assert.equal(row.ContractFileName, bundle.contractFile);
  assert.equal(row.CompilerVersion.replace(/^v/, ''), bundle.compilerVersion);
  assert.equal(row.OptimizationUsed, '1');
  assert.equal(Number(row.Runs), 200);
  assert.equal(row.EVMVersion.toLowerCase(), 'prague');
  assert.equal(row.ConstructorArguments.toLowerCase(), bundle.constructorArguments.slice(2));
  assert.ok(!row.SimilarMatch, 'Require an exact Etherscan match for this controller');
  assert.ok(!row.Proxy || row.Proxy === '0');
  const source = JSON.parse(row.SourceCode.startsWith('{{') ? row.SourceCode.slice(1, -1) : row.SourceCode);
  assert.equal(source.language, bundle.input.language);
  assert.deepEqual(source.sources, bundle.input.sources);
  assert.deepEqual(settings(source.settings), settings(bundle.input.settings));
  const abi = value => value.map(entry => JSON.stringify(canonical(entry))).sort();
  assert.deepEqual(abi(JSON.parse(row.ABI)), abi(bundle.artifact.abi));
  return {...publicIdentity(deployment), verified: true, match: 'exact_match', compilerVersion: bundle.compilerVersion,
    optimizationRuns: 200, evmVersion: 'prague', metadataBytecodeHash: 'none', constructorArgsMatch: true,
    frozenSourcesMatch: true, compilerSettingsMatch: true, abiMatches: true, sourceSha256: bundle.sourceSha256,
    url: `https://etherscan.io/address/${deployment.contractAddress}#code`};
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  assert.ok(reader, 'Source verification response is empty');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      assert.ok(length <= 8 * 1024 * 1024, 'Source verification response is too large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {await reader.cancel().catch(() => undefined);}
}

export class MainnetSourceVerification {
  constructor({bundle, deployment, store, fetch: fetchRequest = fetch, etherscanApiKey}) {
    assert.equal(deployment.contractName, bundle.contractName);
    this.bundle = bundle;
    this.deployment = deployment;
    this.store = store;
    this.fetch = fetchRequest;
    this.apiKey = etherscanApiKey;
    this.identity = publicIdentity(deployment);
  }

  save(name, value) {
    const encoded = json(value);
    const sanitized = this.apiKey ? encoded.replaceAll(this.apiKey, '[redacted]').replaceAll(encodeURIComponent(this.apiKey), '[redacted]') : encoded;
    this.store.save(name, JSON.parse(sanitized));
  }

  async request(url, init = {}) {
    const response = await this.fetch(url, {...init, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {'user-agent': 'mons-shop-dmx-mainnet/1 (+https://mons.shop)', ...init.headers}});
    const value = await boundedJson(response);
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Invalid source verification response');
    return {status: response.status, value};
  }

  async sourcify(mode) {
    assert.ok(['submit', 'status', 'verify'].includes(mode));
    const contractUrl = `${sourcifyBase}/contract/1/${this.identity.contractAddress}`;
    const fields = ['sources', 'compilation', 'deployment', 'creationBytecode.onchainBytecode',
      'creationBytecode.recompiledBytecode', 'creationBytecode.transformationValues',
      'runtimeBytecode.onchainBytecode', 'runtimeBytecode.recompiledBytecode'].join(',');
    const publish = async () => {
      const response = await this.request(`${contractUrl}?fields=${encodeURIComponent(fields)}`);
      assert.equal(response.status, 200, 'Sourcify sources are not yet published');
      const report = verifySourcifyPublication(response.value, this.bundle, this.deployment);
      this.save('sourcify-published', response.value);
      this.save('sourcify-verification', report);
      return report;
    };
    if (mode === 'verify') return publish();
    const lookup = await this.request(contractUrl);
    assert.ok([200, 404].includes(lookup.status), 'Unexpected Sourcify lookup status');
    if (lookup.status === 200 && ['creationMatch', 'runtimeMatch'].every(field => ['match', 'exact_match'].includes(lookup.value[field]))) return publish();
    if (this.store.has('sourcify-job')) {
      const saved = this.store.record('sourcify-job');
      sameIdentity(saved, this.identity);
      assert.match(saved.verificationId, /^[a-zA-Z0-9_-]{1,200}$/);
      const job = await this.request(`${sourcifyBase}/verify/${encodeURIComponent(saved.verificationId)}`);
      assert.equal(job.status, 200);
      this.save('sourcify-status', job.value);
      assert.ok(!job.value.error, 'Sourcify verification failed; inspect the saved status');
      if (job.value.isJobCompleted === true) return publish();
      assert.equal(job.value.isJobCompleted, false);
      return {...this.identity, pending: true, verificationId: saved.verificationId};
    }
    if (mode === 'status') return {...this.identity, pending: true, submitted: false};
    const body = {stdJsonInput: this.bundle.input, compilerVersion: this.bundle.compilerVersion,
      contractIdentifier: this.bundle.contractIdentifier, creationTransactionHash: this.identity.transactionHash};
    this.save('sourcify-request', body);
    const response = await this.request(`${sourcifyBase}/verify/1/${this.identity.contractAddress}`, {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    });
    this.save('sourcify-submission-response', response);
    assert.ok([200, 202].includes(response.status), 'Sourcify rejected the source submission');
    if (typeof response.value.verificationId !== 'string') return publish();
    assert.match(response.value.verificationId, /^[a-zA-Z0-9_-]{1,200}$/);
    this.save('sourcify-job', {...this.identity, verificationId: response.value.verificationId});
    return {...this.identity, pending: true, verificationId: response.value.verificationId};
  }

  async etherscan(mode) {
    assert.ok(['submit', 'status', 'verify'].includes(mode));
    assert.ok(typeof this.apiKey === 'string' && this.apiKey.trim(), 'Configure the existing Etherscan API key reference');
    const call = async (action, parameters = {}) => {
      const url = `${etherscanBase}?${new URLSearchParams({chainid: '1', module: 'contract', action})}`;
      const response = await this.request(url, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({...parameters, apikey: this.apiKey})});
      assert.equal(response.status, 200, 'Etherscan API request failed');
      return response.value;
    };
    const lookup = async () => {
      const result = await call('getsourcecode', {address: this.identity.contractAddress});
      assert.equal(result.status, '1', 'Etherscan source lookup failed');
      assert.ok(Array.isArray(result.result) && result.result.length === 1);
      return result.result[0];
    };
    const publish = row => {
      const report = verifyEtherscanPublication(row, this.bundle, this.deployment);
      this.save('etherscan-published', row);
      this.save('etherscan-verification', report);
      return report;
    };
    const row = await lookup();
    if (row.SourceCode && !row.SimilarMatch) return publish(row);
    assert.notEqual(mode, 'verify', 'Etherscan exact sources are not yet published');
    if (this.store.has('etherscan-job')) {
      const job = this.store.record('etherscan-job');
      sameIdentity(job, this.identity);
      assert.match(job.guid, /^[a-zA-Z0-9_-]{8,200}$/);
      const status = await call('checkverifystatus', {guid: job.guid});
      this.save('etherscan-status', {...this.identity, ...status});
      if (status.status === '1') return publish(await lookup());
      assert.ok(typeof status.result === 'string' && /pending|in queue/i.test(status.result), 'Etherscan verification failed; inspect the saved status');
      return {...this.identity, pending: true, guid: job.guid};
    }
    if (mode === 'status') return {...this.identity, pending: true, submitted: false};
    const body = {contractaddress: this.identity.contractAddress, sourceCode: JSON.stringify(this.bundle.input),
      codeformat: 'solidity-standard-json-input', contractname: this.bundle.contractIdentifier,
      compilerversion: `v${this.bundle.compilerVersion}`, optimizationUsed: '1', runs: '200', evmVersion: 'prague',
      constructorArguments: this.bundle.constructorArguments.slice(2), licenseType: '1'};
    this.save('etherscan-request', body);
    const response = await call('verifysourcecode', body);
    this.save('etherscan-submission-response', {...this.identity, ...response});
    if (response.status !== '1') {
      assert.ok(typeof response.result === 'string' && /already verified/i.test(response.result), 'Etherscan rejected the source submission');
      return publish(await lookup());
    }
    assert.match(response.result, /^[a-zA-Z0-9_-]{8,200}$/);
    this.save('etherscan-job', {...this.identity, guid: response.result});
    return {...this.identity, pending: true, guid: response.result};
  }
}

export function mainnetSourceStore(directory) {
  privateDirectory(directory, root);
  const path = name => {
    assert.match(name, /^[a-z][a-z0-9-]+$/);
    return resolve(directory, `${name}.json`);
  };
  const checked = name => {
    const file = path(name);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe source verification artifact');
    return file;
  };
  return {has: name => existsSync(path(name)), record: name => JSON.parse(readFileSync(checked(name), 'utf8')),
    save(name, value) {
      const file = path(name);
      if (existsSync(file)) checked(name);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {writeFileSync(temporary, json(value), {flag: 'wx', mode: 0o600}); renameSync(temporary, file);}
      finally {rmSync(temporary, {force: true});}
    }};
}

export function etherscanKey() {
  if (process.env.ETHERSCAN_API_KEY?.trim()) return process.env.ETHERSCAN_API_KEY.trim();
  for (const filename of ['.env.local', '.env']) {
    const file = resolve(root, filename);
    if (existsSync(file)) {
      const key = parseEnv(readFileSync(file, 'utf8')).ETHERSCAN_API_KEY?.trim();
      if (key) return key;
    }
  }
  throw new Error('Configure the existing ETHERSCAN_API_KEY credential reference');
}

if (import.meta.main) {
  try {
    const [provider, mode, ...extra] = process.argv.slice(2);
    assert.ok(['sourcify', 'etherscan'].includes(provider) && ['submit', 'status', 'verify'].includes(mode) && !extra.length,
      'Use mainnet-source.mjs sourcify|etherscan submit|status|verify');
    const client = mainnetProvider();
    const journal = replacementJournal(mainnetDirectory);
    const bundle = frozenMainnetSource(journal);
    const deployment = await verifyMainnetSourceDeployment(client, journal, bundle);
    const directory = resolve(mainnetDirectory, 'source-verification');
    const store = mainnetSourceStore(directory);
    const result = await withMetadataLock(resolve(directory, '.source.lock'), async () => {
      const verifier = new MainnetSourceVerification({bundle, deployment, store,
        ...(provider === 'etherscan' ? {etherscanApiKey: etherscanKey()} : {})});
      return verifier[provider](mode);
    });
    console.log(json(result));
    if (result.pending) process.exitCode = 2;
  } catch {console.error('DMX mainnet source verification failed; inspect the private verification records and retry the same operation.'); process.exitCode = 1;}
}
