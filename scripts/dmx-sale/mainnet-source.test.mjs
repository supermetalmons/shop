import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {keccak256, parseAbi, parseTransaction, stringToHex, toHex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

const account = privateKeyToAccount(`0x${'ab'.repeat(32)}`);
const deploymentUrl = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const original = JSON.parse(readFileSync(deploymentUrl, 'utf8'));
const fixturePins = {...original, collection: {...original.collection, admin: account.address.toLowerCase()}};
const hooks = registerHooks({load(url, context, next) {
  return url === deploymentUrl.href ? {format: 'json', source: JSON.stringify(fixturePins), shortCircuit: true}
    : next(url, context);
}});
const {frozenMainnetSource, verifyMainnetSourceDeployment, MainnetSourceVerification,
  verifySourcifyPublication, verifyEtherscanPublication} = await import('./mainnet-source.mjs');
const {acceptedV2SourceSha256, mainnetReleaseAddress, mainnetReleaseCall, mainnetReleaseSteps} = await import('./mainnet-release.mjs');
const {admin, collection, digest, reservedIds, unitPriceWei} = await import('./mainnet-state.mjs');
hooks.deregister();

const contractFile = 'src/DMXSaleControllerV2.sol';
const contractIdentifier = `${contractFile}:DMXSaleControllerV2`;
const compilerVersion = '0.8.38+commit.1835d247';
const blockHash = number => toHex(BigInt(number), {size: 32});

function memoryStore() {
  const records = new Map();
  return {records, has: name => records.has(name), record: name => structuredClone(records.get(name)),
    save: (name, value) => records.set(name, structuredClone(value)), files: () => [...records.keys()].map(name => `${name}.json`)};
}

async function fixture() {
  const journal = memoryStore();
  const settings = {optimizer: {enabled: true, runs: 200}, metadata: {bytecodeHash: 'none'},
    evmVersion: 'prague', libraries: {}, remappings: [], outputSelection: {'*': {'*': ['abi']}}};
  const content = readFileSync(new URL('../../onchain/ethereum/src/DMXSaleControllerV2.sol', import.meta.url), 'utf8');
  const input = {language: 'Solidity', settings, sources: {[contractFile]: {content}}};
  const artifact = {abi: parseAbi(['constructor(address collection,address admin,uint256[] cardIds,uint256 unitPriceWei)',
    'function acceptCollectionOwnership()', 'function setAllocationOperator(address)']),
    bytecode: {object: '0x6000'}, deployedBytecode: {object: '0x6001', immutableReferences: {}},
    metadata: {compiler: {version: compilerVersion}, settings: {...settings, compilationTarget: {[contractFile]: 'DMXSaleControllerV2'}},
      sources: {[contractFile]: {keccak256: keccak256(stringToHex(content))}}}};
  const source = {version: 1, chainId: 1, admin, collection, unitPriceWei, reserveHash: digest(reservedIds),
    acceptedSourceSha256: acceptedV2SourceSha256, startNonce: 12, allocator: `0x${'22'.repeat(20)}`,
    artifactHash: digest(artifact), compilerInputHash: digest(input), maximumFeeWei: '5000000000',
    quote: {maxFeePerGas: '1000', maxPriorityFeePerGas: '2'},
    privateOperatorNote: 'PRIVATE-OPERATOR-SENTINEL'};
  source.address = mainnetReleaseAddress(source);
  source.steps = Object.fromEntries(mainnetReleaseSteps.map((name, index) => {
    const call = mainnetReleaseCall(name, source, artifact);
    return [name, {nonce: source.startNonce + index, to: call.to, value: '0', dataHash: keccak256(call.data),
      gasLimit: '1000000', maxFeePerGas: '1000', maxPriorityFeePerGas: '2', maximumFeeWei: '1000000000'}];
  }));
  source.aggregateMaximumFeeWei = '4000000000';
  journal.save('source', source); journal.save('controller-artifact', artifact); journal.save('compiler-input', input);
  const bundle = frozenMainnetSource(journal);
  const raw = await account.signTransaction({chainId: 1, type: 'eip1559', nonce: source.startNonce,
    data: bundle.creationCode, value: 0n, gas: 1_000_000n, maxFeePerGas: 1000n, maxPriorityFeePerGas: 2n});
  const transactionHash = keccak256(raw);
  journal.save('deploy-signed', {admin, step: source.steps.deploy, raw, hash: transactionHash});
  const state = {chainId: 1, runtime: '0x6001', currentRuntime: '0x6001', createdAddress: source.address,
    reorg: false, head: 103n, values: [collection, admin, BigInt(unitPriceWei), 499n, false, 0n]};
  const client = {getChainId: async () => state.chainId, getBlockNumber: async () => state.head,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? 90n : state.head);
      return {number, hash: state.reorg && blockNumber !== undefined ? blockHash(999) : blockHash(number)};
    },
    getCode: async ({blockNumber}) => blockNumber === 100n ? state.runtime : state.currentRuntime,
    multicall: async () => state.values,
    request: async ({method, params}) => {
      assert.equal(params[0], transactionHash);
      if (method === 'eth_getTransactionReceipt') return {transactionHash, blockNumber: '0x64', blockHash: blockHash(100),
        status: '0x1', from: admin, to: null, contractAddress: state.createdAddress, gasUsed: '0x5208', effectiveGasPrice: '0x64'};
      assert.equal(method, 'eth_getTransactionByHash');
      const tx = parseTransaction(raw);
      return {hash: transactionHash, chainId: '0x1', type: '0x2', blockNumber: '0x64', blockHash: blockHash(100),
        from: admin, to: null, nonce: toHex(tx.nonce), value: '0x0', input: tx.data, gas: toHex(tx.gas),
        maxFeePerGas: toHex(tx.maxFeePerGas), maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas)};
    }};
  const deployment = await verifyMainnetSourceDeployment(client, journal, bundle);
  const published = {chainId: '1', address: source.address, match: 'exact_match', creationMatch: 'match', runtimeMatch: 'exact_match',
    sources: input.sources, deployment: {transactionHash, blockNumber: 100},
    compilation: {compilerVersion, fullyQualifiedName: contractIdentifier, compilerSettings: settings},
    creationBytecode: {onchainBytecode: bundle.creationCode, recompiledBytecode: artifact.bytecode.object,
      transformationValues: {constructorArguments: bundle.constructorArguments}},
    runtimeBytecode: {onchainBytecode: state.runtime, recompiledBytecode: artifact.deployedBytecode.object}};
  const etherscan = {ContractName: 'DMXSaleControllerV2', ContractFileName: contractFile, CompilerVersion: `v${compilerVersion}`,
    OptimizationUsed: '1', Runs: '200', EVMVersion: 'prague', ConstructorArguments: bundle.constructorArguments.slice(2),
    SimilarMatch: '', Proxy: '0', SourceCode: `{${JSON.stringify(input)}}`, ABI: JSON.stringify(artifact.abi)};
  const store = memoryStore();
  return {bundle, journal, deployment, published, etherscan, store, state, client, raw};
}

test('frozen source validation binds compiler settings, source hashes, artifact and accepted V2 source', async () => {
  const f = await fixture();
  assert.equal(f.bundle.compilerVersion, compilerVersion);
  assert.equal(f.bundle.sourceSha256[contractFile], acceptedV2SourceSha256);
  for (const [name, mutate] of [['compiler-input', input => {input.sources[contractFile].content += '\n';}],
    ['compiler-input', input => {input.settings.optimizer.runs = 201;}],
    ['controller-artifact', artifact => {artifact.metadata.compiler.version = '0.8.37';}]]) {
    const changed = memoryStore();
    for (const [key, value] of f.journal.records) changed.save(key, value);
    mutate(changed.records.get(name));
    await assert.rejects(async () => frozenMainnetSource(changed));
  }
});

test('source verification requires canonical chain1 creation, exact runtime and frozen constructor state', async () => {
  for (const change of [state => {state.chainId = 11155111;}, state => {state.createdAddress = collection;},
    state => {state.runtime = '0x6002';}, state => {state.currentRuntime = '0x6002';},
    state => {state.values[0] = admin;}, state => {state.values[2] = 1n;},
    state => {state.values[3] = 498n;}, state => {state.values[4] = true;},
    state => {state.reorg = true;}, state => {state.head = 102n;}]) {
    const f = await fixture(); change(f.state);
    await assert.rejects(verifyMainnetSourceDeployment(f.client, f.journal, f.bundle));
  }
  const absent = await fixture(); absent.journal.records.delete('deploy-signed');
  await assert.rejects(verifyMainnetSourceDeployment(absent.client, absent.journal, absent.bundle), /Deploy the frozen/);
});

test('Sourcify publication checks the exact sources, settings, constructor, deployment and runtime', async () => {
  const f = await fixture();
  const report = verifySourcifyPublication(f.published, f.bundle, f.deployment);
  assert.equal(report.verified, true);
  assert.equal(report.runtimeCode, undefined);
  for (const mutate of [p => {p.chainId = '11155111';}, p => {p.creationMatch = null;},
    p => {p.address = collection;}, p => {p.deployment.transactionHash = blockHash(1);},
    p => {p.compilation.compilerSettings.optimizer.runs = 201;},
    p => {p.sources[contractFile].content += '\n';}, p => {p.creationBytecode.transformationValues.constructorArguments = '0x';},
    p => {p.runtimeBytecode.onchainBytecode = '0x6002';}]) {
    const changed = structuredClone(f.published); mutate(changed);
    assert.throws(() => verifySourcifyPublication(changed, f.bundle, f.deployment));
  }
});

test('Sourcify submits only standard JSON and public deployment identity and resumes its pending job', async () => {
  const f = await fixture();
  const requests = [];
  const verifier = new MainnetSourceVerification({...f, fetch: async (url, options) => {
    requests.push({url, options});
    assert.equal(options.redirect, 'error');
    assert.match(options.headers['user-agent'], /mons-shop-dmx/);
    if (url.includes('/contract/')) return Response.json({}, {status: 404});
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.deepEqual(Object.keys(body).sort(), ['compilerVersion', 'contractIdentifier', 'creationTransactionHash', 'stdJsonInput']);
      assert.deepEqual(body.stdJsonInput, f.bundle.input);
      assert.ok(!options.body.includes(f.raw));
      assert.ok(!options.body.includes('PRIVATE-OPERATOR-SENTINEL'));
      assert.equal(body.creationTransactionHash, f.deployment.transactionHash);
      return Response.json({verificationId: 'source-job-123'}, {status: 202});
    }
    assert.ok(url.endsWith('/verify/source-job-123'));
    return Response.json({verificationId: 'source-job-123', isJobCompleted: false});
  }});
  assert.equal((await verifier.sourcify('submit')).pending, true);
  assert.equal((await verifier.sourcify('submit')).pending, true);
  assert.equal(requests.filter(entry => entry.options.method === 'POST').length, 1);
  assert.equal(f.store.record('sourcify-job').contractAddress, f.deployment.contractAddress);
});

test('Sourcify verifies existing publication without resubmitting and refuses foreign job records', async () => {
  const f = await fixture();
  const verifier = new MainnetSourceVerification({...f, fetch: async (_url, options) => {
    assert.notEqual(options.method, 'POST'); return Response.json(f.published);
  }});
  assert.equal((await verifier.sourcify('submit')).verified, true);
  assert.equal(f.store.record('sourcify-verification').frozenSourcesMatch, true);
  f.store.save('sourcify-job', {...f.deployment, contractAddress: collection, verificationId: 'foreign-job'});
  verifier.fetch = async () => Response.json({}, {status: 404});
  await assert.rejects(verifier.sourcify('status'), /another release/);
});

test('Etherscan publication rejects similar matches and altered source, settings, ABI or constructor', async () => {
  const f = await fixture();
  assert.equal(verifyEtherscanPublication(f.etherscan, f.bundle, f.deployment).match, 'exact_match');
  for (const changes of [{SimilarMatch: collection}, {Proxy: '1'}, {ConstructorArguments: ''},
    {Runs: '201'}, {CompilerVersion: 'v0.8.37'}, {EVMVersion: 'cancun'}, {ABI: '[]'}, {SourceCode: '{}'}]) {
    assert.throws(() => verifyEtherscanPublication({...f.etherscan, ...changes}, f.bundle, f.deployment));
  }
});

test('Etherscan keeps the API key in the POST body and persists no key or private journal fields', async () => {
  const f = await fixture();
  const apiKey = 'local-test-etherscan-key';
  let submissions = 0;
  const verifier = new MainnetSourceVerification({...f, etherscanApiKey: apiKey, fetch: async (url, options) => {
    assert.ok(!url.includes(apiKey));
    assert.equal(options.method, 'POST');
    const params = new URLSearchParams(options.body);
    assert.equal(params.get('apikey'), apiKey);
    assert.ok(!options.body.toString().includes('PRIVATE-OPERATOR-SENTINEL'));
    const action = new URL(url).searchParams.get('action');
    if (action === 'getsourcecode') return Response.json({status: '1', result: [{SourceCode: ''}]});
    if (action === 'checkverifystatus') return Response.json({status: '0', result: `Pending in queue ${apiKey}`});
    assert.equal(action, 'verifysourcecode'); submissions++;
    assert.equal(params.get('constructorArguments'), f.bundle.constructorArguments.slice(2));
    assert.equal(params.get('codeformat'), 'solidity-standard-json-input');
    assert.equal(params.get('compilerversion'), `v${compilerVersion}`);
    assert.deepEqual(JSON.parse(params.get('sourceCode')), f.bundle.input);
    return Response.json({status: '1', result: 'etherscan-job-123', note: apiKey});
  }});
  assert.equal((await verifier.etherscan('submit')).pending, true);
  assert.equal((await verifier.etherscan('status')).pending, true);
  assert.equal(submissions, 1);
  assert.ok(!JSON.stringify([...f.store.records]).includes(apiKey));
  assert.ok(!JSON.stringify([...f.store.records]).includes(f.raw));
});

test('Etherscan validates already-published source without submission and rejects a foreign saved job', async () => {
  const f = await fixture();
  const verifier = new MainnetSourceVerification({...f, etherscanApiKey: 'local-key', fetch: async url => {
    assert.equal(new URL(url).searchParams.get('action'), 'getsourcecode');
    return Response.json({status: '1', result: [f.etherscan]});
  }});
  assert.equal((await verifier.etherscan('submit')).verified, true);
  f.store.save('etherscan-job', {...f.deployment, transactionHash: blockHash(1), guid: 'foreign-job'});
  verifier.fetch = async () => Response.json({status: '1', result: [{SourceCode: ''}]});
  await assert.rejects(verifier.etherscan('status'), /another release/);
});

test('source validation rejects drift in public pins, artifact inputs, constructor, calls and aggregate budget', async () => {
  const {journal} = await fixture();
  const allocator = journal.record('source').allocator;
  const initial = structuredClone([...journal.records]);
  for (const mutate of [
    s => {s.chainId = 11155111;}, s => {s.admin = allocator;}, s => {s.collection = allocator;},
    s => {s.unitPriceWei = '1';}, s => {s.reserveHash = 'c'.repeat(64);},
    s => {s.acceptedSourceSha256 = 'c'.repeat(64);}, s => {s.address = allocator;},
    s => {s.allocator = s.address;}, s => {s.steps.deploy.nonce++;}, s => {s.steps.accept.to = collection;},
    s => {s.steps.allocator.value = '1';}, s => {s.steps.deploy.dataHash = blockHash(1);},
    s => {s.steps.nominate.maxFeePerGas = '1';}, s => {s.steps.accept.maximumFeeWei = '1';},
    s => {s.aggregateMaximumFeeWei = '1';}, s => {s.maximumFeeWei = '1';},
    s => {s.steps.open = {...s.steps.allocator};},
  ]) {
    journal.records.clear(); for (const [name, value] of structuredClone(initial)) journal.records.set(name, value);
    mutate(journal.records.get('source'));
    assert.throws(() => frozenMainnetSource(journal));
  }
  for (const name of ['controller-artifact', 'compiler-input']) {
    journal.records.clear(); for (const [key, value] of structuredClone(initial)) journal.records.set(key, value);
    journal.records.get(name).changed = true;
    assert.throws(() => frozenMainnetSource(journal));
  }
});
