import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {getContractAddress, keccak256, parseAbi, stringToHex, toHex, zeroHash} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

const account = privateKeyToAccount(`0x${'ab'.repeat(32)}`);
const pins = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const fixturePins = JSON.parse(readFileSync(pins, 'utf8'));
fixturePins.collection.admin = account.address.toLowerCase();
const hooks = registerHooks({load(url, context, next) {
  return url === pins.href ? {format: 'json', source: JSON.stringify(fixturePins), shortCircuit: true} : next(url, context);
}});
const {frozenV3Source, verifyV3SourceDeployment, requireV3SourceVerification, runV3SourceVerification} = await import('./v3-source.mjs');
const {admin, collection, digest} = await import('./mainnet-state.mjs');
const {allocator, deploymentData, poolHash, price, v2} = await import('./v3-inventory.mjs');
hooks.deregister();

const name = 'DMXSaleControllerV3';
const file = 'src/' + name + '.sol';
const identifier = file + ':' + name;
const version = '0.8.38+commit.1835d247';
const hash = number => toHex(number, {size: 32});

function memoryStore() {
  const records = new Map();
  return {records, has: key => records.has(key), record: key => structuredClone(records.get(key)),
    save: (key, value) => records.set(key, structuredClone(value))};
}

async function fixture() {
  const journal = memoryStore();
  const content = readFileSync(new URL('../../onchain/ethereum/' + file, import.meta.url), 'utf8');
  const settings = {optimizer: {enabled: true, runs: 200}, metadata: {bytecodeHash: 'none'}, evmVersion: 'prague'};
  const input = {language: 'Solidity', settings, sources: {[file]: {content}}};
  const artifact = {abi: parseAbi(['constructor(address,address,bytes32,uint256,address)']),
    bytecode: {object: '0x6000'}, deployedBytecode: {object: '0x6001', immutableReferences: {}},
    metadata: {compiler: {version}, settings: {...settings, compilationTarget: {[file]: name}},
      sources: {[file]: {keccak256: keccak256(stringToHex(content))}}}};
  const address = getContractAddress({from: admin, nonce: 19n}).toLowerCase();
  journal.save('source', {admin, collection, address, chainId: 1, unitPriceWei: price.toString(), predecessor: v2, poolHash,
    allocator, nonce: 19, runtimeKeccak256: keccak256('0x6001'), creationHash: keccak256(deploymentData(artifact)),
    maximumFeeWei: '1000000000',
    compilerInputHash: digest(input), artifactHash: digest(artifact), privateNote: 'local-private-only'});
  journal.save('compiler-input', input);
  journal.save('controller-artifact', artifact);
  const bundle = frozenV3Source(journal);
  const raw = await account.signTransaction({chainId: 1, type: 'eip1559', nonce: 19, data: bundle.creationCode,
    value: 0n, gas: 1000000n, maxFeePerGas: 1000n, maxPriorityFeePerGas: 2n});
  const transactionHash = keccak256(raw);
  journal.save('deploy-signed', {admin, raw, hash: transactionHash, step: {nonce: 19, to: null, value: '0',
    dataHash: keccak256(bundle.creationCode), gasLimit: '1000000', maxFeePerGas: '1000',
    maxPriorityFeePerGas: '2', maximumFeeWei: '1000000000'}});
  const state = {collection, owner: admin, PRICE: price, allocationOperator: allocator, predecessor: v2, originalPoolHash: poolHash,
    remaining: 0n, saleOpen: false, initialCount: 0n, initialPoolHash: zeroHash, allocatedCount: 0n,
    pricingRevision: 1n, discountsPaused: true, discountAllowance: 1n, maxDiscountedMints: 0n, totalDiscountedMints: 0n};
  const proof = {hash: transactionHash, block: 100, blockHash: hash(100)};
  const client = {getChainId: async () => 1, getBlockNumber: async () => 103n,
    getBlock: async ({blockNumber = 103n}) => ({number: blockNumber, hash: hash(blockNumber)}),
    getCode: async () => '0x6001', multicall: async ({contracts}) => contracts.map(c => state[c.functionName]),
    request: async ({method, params}) => {
      assert.equal(params[0], transactionHash);
      const common = {from: admin, to: null, blockNumber: toHex(100), blockHash: hash(100)};
      if (method === 'eth_getTransactionReceipt') return {...common, transactionHash, status: '0x1',
        contractAddress: address, gasUsed: '0x5208', effectiveGasPrice: '0x64'};
      assert.equal(method, 'eth_getTransactionByHash');
      return {...common, hash: transactionHash, chainId: '0x1', type: '0x2', nonce: toHex(19), value: '0x0',
        input: bundle.creationCode, gas: toHex(1000000), maxFeePerGas: toHex(1000), maxPriorityFeePerGas: '0x2'};
    }};
  const sourcify = {chainId: '1', address, match: 'match', creationMatch: 'match', runtimeMatch: 'exact_match',
    sources: input.sources, deployment: {transactionHash, blockNumber: 100},
    compilation: {compilerVersion: version, fullyQualifiedName: identifier, compilerSettings: settings},
    creationBytecode: {onchainBytecode: bundle.creationCode, recompiledBytecode: artifact.bytecode.object,
      transformationValues: {constructorArguments: bundle.constructorArguments}},
    runtimeBytecode: {onchainBytecode: '0x6001', recompiledBytecode: '0x6001'}};
  const etherscan = {ContractName: name, ContractFileName: file, CompilerVersion: 'v' + version,
    OptimizationUsed: '1', Runs: '200', EVMVersion: 'prague', ConstructorArguments: bundle.constructorArguments.slice(2),
    SimilarMatch: '', Proxy: '0', SourceCode: JSON.stringify(input), ABI: JSON.stringify(artifact.abi)};
  return {journal, store: memoryStore(), client, state, bundle, proof, sourcify, etherscan, etherscanApiKey: 'local-test-key'};
}

test('V3 requires a matching immutable bundle, canonical deployment and an empty closed controller at deployment', async () => {
  const f = await fixture();
  assert.equal((await verifyV3SourceDeployment(f.client, f.journal, f.bundle)).contractName, name);
  for (const [key, changed] of Object.entries({remaining: 499n, pricingRevision: 2n, predecessor: collection,
    discountsPaused: false, originalPoolHash: zeroHash, allocationOperator: admin})) {
    const old = f.state[key];
    f.state[key] = changed;
    await assert.rejects(verifyV3SourceDeployment(f.client, f.journal, f.bundle), /state differs/);
    f.state[key] = old;
  }
  f.journal.records.get('deploy-signed').step.nonce++;
  await assert.rejects(verifyV3SourceDeployment(f.client, f.journal, f.bundle));
  f.journal.records.get('compiler-input').sources[file].content += ' ';
  assert.throws(() => frozenV3Source(f.journal), /compiler input/);
});

test('V3 source submissions bind the V3 identifier and never include the operation journal', async () => {
  for (const provider of ['sourcify', 'etherscan']) {
    const f = await fixture();
    const fetch = async (url, options) => {
      if (provider === 'sourcify' && !options.method) return Response.json({}, {status: 404});
      if (url.includes('action=getsourcecode')) return Response.json({status: '1', result: [{SourceCode: ''}]});
      assert.equal(options.method, 'POST');
      assert.ok(!options.body.toString().includes('local-private-only'));
      if (provider === 'sourcify') {
        assert.equal(JSON.parse(options.body).contractIdentifier, identifier);
        return Response.json({verificationId: 'v3-local-job'}, {status: 202});
      }
      assert.equal(options.body.get('contractname'), identifier);
      return Response.json({status: '1', result: 'v3-local-job'});
    };
    assert.ok((await runV3SourceVerification({...f, fetch, provider, mode: 'submit'})).pending);
    assert.ok(f.store.has(provider + '-job'));
    assert.ok(!f.journal.has(provider + '-verification'));
  }
});

test('V3 release gate requires both source reports for the same deployment, block, runtime and sources', async () => {
  const f = await fixture();
  const check = () => requireV3SourceVerification(f.journal, f.proof, keccak256('0x6001'));
  const fetch = async url => url.includes('etherscan') ? Response.json({status: '1', result: [f.etherscan]})
    : Response.json(f.sourcify);
  const run = provider => runV3SourceVerification({...f, fetch, provider, mode: 'verify'});
  f.sourcify.compilation.fullyQualifiedName = 'src/DMXSaleControllerV2.sol:DMXSaleControllerV2';
  await assert.rejects(run('sourcify'));
  f.sourcify.compilation.fullyQualifiedName = identifier;
  await run('sourcify');
  assert.throws(check, /Missing V3 verification from etherscan/);
  await run('etherscan');
  assert.equal(check().etherscan.match, 'exact_match');
  f.journal.records.get('sourcify-verification').runtimeKeccak256 = zeroHash;
  assert.throws(check, /runtimeKeccak256/);
});
