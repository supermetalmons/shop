import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeAbi, encodeCall } from '../../shared/ethereum/abi.ts';
import { tarotCodeHashInput } from '../../shared/ethereum/tarot.ts';
import {
  bindMainnetCredentials, loadMainnetClaimLinks, stageMainnetCredentials, verifyMainnetCredentials,
  type MainnetBindingRelease,
} from '../../scripts/tarot/mainnetClaims.ts';
import { binding, bundle, csvName, database, manifestName } from '../helpers/dmxMainnetClaims.ts';

type RuntimeArtifact = { bytecode: { object: string };
  deployedBytecode: { object: string; immutableReferences: Record<string, { start: number; length: number }[]> } };
let runtimeArtifact: RuntimeArtifact;
let rendererArtifact: RuntimeArtifact;
let getterOnlyRuntime: string;
let build: string;

before(() => {
  build = mkdtempSync(join(tmpdir(), 'dmx-binding-build-test-'));
  execFileSync('forge', ['build', '--offline', 'src/TarotCards.sol', 'src/DMXWebpRenderer.sol', '--out', join(build, 'out'), '--cache-path', join(build, 'cache')],
    { cwd: fileURLToPath(new URL('../../onchain/ethereum/', import.meta.url)), stdio: 'pipe', timeout: 30_000 });
  runtimeArtifact = JSON.parse(readFileSync(join(build, 'out', 'TarotCards.sol', 'TarotCards.json'), 'utf8')) as RuntimeArtifact;
  rendererArtifact = JSON.parse(readFileSync(join(build, 'out', 'DMXWebpRenderer.sol', 'DMXWebpRenderer.json'), 'utf8')) as RuntimeArtifact;
  const getterOnly = join(build, 'getter-only');
  mkdirSync(join(getterOnly, 'src'), { recursive: true });
  writeFileSync(join(getterOnly, 'src', 'GetterOnly.sol'), `pragma solidity 0.8.38;
contract GetterOnly {
  string public constant name = "divination machina x";
  string public constant symbol = "DMX";
  uint256 public constant INITIAL_CARDS = 777;
  uint256 public constant MAX_CARDS = 999999;
  uint256 public constant RECEIPT_OFFSET = 999999;
  address public constant quoteSigner = 0x7878787878787878787878787878787878787878;
  address public constant renderer = 0x5656565656565656565656565656565656565656;
  function eip712Domain() external view returns (bytes1, string memory, string memory, uint256, address, bytes32, uint256[] memory) {
    return (0x0f, name, "1", block.chainid, address(this), bytes32(0), new uint256[](0));
  }
}
`);
  execFileSync('forge', ['build', '--offline', '--root', getterOnly, '--use', '0.8.38'], { stdio: 'pipe', timeout: 30_000 });
  const artifact = JSON.parse(readFileSync(join(getterOnly, 'out', 'GetterOnly.sol', 'GetterOnly.json'), 'utf8')) as
    RuntimeArtifact & { abi: { name?: string }[] };
  assert.ok(!artifact.abi.some(entry => entry.name === 'claim' || entry.name === 'claimTo'));
  getterOnlyRuntime = artifact.deployedBytecode.object;
});

after(() => {
  if (build) rmSync(build, { recursive: true, force: true });
});

const rendererAddress = '0x' + '56'.repeat(20);
const signerAddress = '0x' + '78'.repeat(20);
const deployerAddress = '0x' + '9a'.repeat(20);
const deploymentHash = '0x' + 'a'.repeat(64);
const currentHash = '0x' + 'b'.repeat(64);
const rendererTransactionHash = '0x' + 'd'.repeat(64);
const rendererBlockHash = '0x' + 'e'.repeat(64);

function approvedRelease(): MainnetBindingRelease {
  const constructorArgs = encodeAbi(['address', 'address', 'address'], [deployerAddress, signerAddress, rendererAddress]);
  return { ...binding, chainId: 1, deploymentBlockHash: deploymentHash, deployer: deployerAddress, nonce: '2',
    creationCode: runtimeArtifact.bytecode.object + constructorArgs.slice(2), constructorArgs,
    admin: deployerAddress, quoteSigner: signerAddress, renderer: rendererAddress,
    artifactSha256: '1'.repeat(64), standardInputSha256: '2'.repeat(64), manifestSha256: '3'.repeat(64),
    rendererReleaseSha256: '4'.repeat(64), rendererDeployment: {
      chainId: 1, contractAddress: rendererAddress, deploymentBlock: 90, transactionHash: rendererTransactionHash,
      deploymentBlockHash: rendererBlockHash, deployer: deployerAddress, nonce: '1',
      creationCode: rendererArtifact.bytecode.object, artifactSha256: '5'.repeat(64), standardInputSha256: '6'.repeat(64),
    } };
}

function bindingRpcFixture(overrides: {
  chainId?: unknown; currentBlock?: number; previousCode?: unknown; deployedCode?: unknown;
  currentCode?: unknown; rendererCode?: unknown; getters?: Record<string, unknown>;
  domain?: unknown[]; reorgAfterDeploymentRead?: number;
  transaction?: Record<string, unknown> | null; receipt?: Record<string, unknown> | null;
  rendererTransaction?: Record<string, unknown> | null; rendererReceipt?: Record<string, unknown> | null;
  rendererPreviousCode?: unknown; rendererDeploymentCode?: unknown; rendererDeploymentHash?: string;
} = {}) {
  const getters: Array<[string, string, unknown]> = [
    ['name()', 'string', 'divination machina x'], ['symbol()', 'string', 'DMX'],
    ['INITIAL_CARDS()', 'uint256', 777], ['MAX_CARDS()', 'uint256', 999999], ['RECEIPT_OFFSET()', 'uint256', 999999],
    ['quoteSigner()', 'address', signerAddress], ['renderer()', 'address', rendererAddress],
    ['owner()', 'address', deployerAddress], ['pendingOwner()', 'address', '0x' + '0'.repeat(40)],
  ];
  const responses = new Map(getters.map(([signature, type, value]) => [encodeCall(signature, [], []),
    encodeAbi([type], [overrides.getters?.[signature] ?? value])]));
  responses.set(encodeCall('eip712Domain()', [], []), encodeAbi(
    ['bytes1', 'string', 'string', 'uint256', 'address', 'bytes32', 'uint256[]'],
    overrides.domain ?? ['0x0f', 'divination machina x', '1', 1, binding.contractAddress, '0x' + '0'.repeat(64), []],
  ));
  const requests: { method: string; params: unknown[] }[] = [];
  let deploymentReads = 0;
  const currentBlock = overrides.currentBlock ?? 102;
  const rpc = async (method: string, params: unknown[] = []): Promise<unknown> => {
    requests.push({ method, params });
    if (method === 'eth_chainId') return overrides.chainId ?? '0x1';
    if (method === 'eth_getTransactionByHash') {
      if (params[0] === rendererTransactionHash) return overrides.rendererTransaction === null ? null : {
        hash: rendererTransactionHash, from: deployerAddress, to: null, blockNumber: '0x5a', blockHash: rendererBlockHash,
        chainId: '0x1', value: '0x0', nonce: '0x1', input: rendererArtifact.bytecode.object, ...overrides.rendererTransaction,
      };
      assert.deepEqual(params, [binding.transactionHash]);
      return overrides.transaction === null ? null : {
        hash: binding.transactionHash, from: deployerAddress, to: null, blockNumber: '0x64', blockHash: deploymentHash,
        chainId: '0x1', value: '0x0', nonce: '0x2', input: runtimeArtifact.bytecode.object +
          encodeAbi(['address', 'address', 'address'], [deployerAddress, signerAddress, rendererAddress]).slice(2),
        ...overrides.transaction,
      };
    }
    if (method === 'eth_getTransactionReceipt') {
      if (params[0] === rendererTransactionHash) return overrides.rendererReceipt === null ? null : {
        transactionHash: rendererTransactionHash, from: deployerAddress, to: null, status: '0x1',
        contractAddress: rendererAddress, blockNumber: '0x5a', blockHash: rendererBlockHash, ...overrides.rendererReceipt,
      };
      assert.deepEqual(params, [binding.transactionHash]);
      return overrides.receipt === null ? null : {
        transactionHash: binding.transactionHash, from: deployerAddress, to: null, status: '0x1',
        contractAddress: binding.contractAddress, blockNumber: '0x64', blockHash: deploymentHash, ...overrides.receipt,
      };
    }
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x5a') return { number: '0x5a', hash: overrides.rendererDeploymentHash ?? rendererBlockHash };
      if (params[0] === '0x64') {
        deploymentReads++;
        return { number: '0x64', hash: deploymentReads > (overrides.reorgAfterDeploymentRead ?? Infinity) ? currentHash : deploymentHash };
      }
      assert.ok(params[0] === 'latest' || params[0] === '0x' + currentBlock.toString(16));
      return { number: '0x' + currentBlock.toString(16), hash: currentHash };
    }
    if (method === 'eth_getCode') {
      if (params[0] === rendererAddress) {
        if (params[1] === '0x59') return overrides.rendererPreviousCode ?? '0x';
        if (params[1] === '0x5a') return overrides.rendererDeploymentCode ?? rendererArtifact.deployedBytecode.object;
        return overrides.rendererCode ?? rendererArtifact.deployedBytecode.object;
      }
      assert.equal(params[0], binding.contractAddress);
      if (params[1] === '0x63') return overrides.previousCode ?? '0x';
      if (params[1] === '0x64') return overrides.deployedCode ?? runtimeArtifact.deployedBytecode.object;
      assert.equal(params[1], '0x' + currentBlock.toString(16));
      return overrides.currentCode ?? runtimeArtifact.deployedBytecode.object;
    }
    if (method === 'eth_call') {
      const call = params[0] as { to: string; data: `0x${string}` };
      assert.equal(call.to, binding.contractAddress);
      assert.equal(params[1], '0x' + currentBlock.toString(16));
      assert.ok(responses.has(call.data));
      return responses.get(call.data);
    }
    throw new Error('Unexpected mock RPC method: ' + method);
  };
  return { rpc, requests };
}

test('binding verifies Ethereum deployment and all credentials before making the staged batch bound', async t => {
  const { root, directory, manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const before = { staged: fixture.credentials(), sepolia: fixture.sepolia(), verifiedAt: fixture.batches()[0].verified_at_ms,
    files: [manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8')) };
  const rpc = bindingRpcFixture();
  const result = await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), rpc.rpc);
  assert.equal(result.status, 'bound');
  assert.equal(result.contractAddress, binding.contractAddress);
  assert.equal(result.deploymentBlock, binding.deploymentBlock);
  assert.equal(result.deploymentBlockHash, deploymentHash);
  assert.equal(result.owner, deployerAddress);
  assert.equal(result.quoteSigner, signerAddress);
  assert.equal(result.renderer, rendererAddress);
  assert.equal(result.approvedManifestSha256, approvedRelease().manifestSha256);
  assert.equal(result.rendererReleaseSha256, approvedRelease().rendererReleaseSha256);
  assert.equal(fixture.batches()[0].status, 'bound');
  assert.equal(fixture.batches()[0].verified_at_ms, before.verifiedAt);
  assert.ok(Number(fixture.batches()[0].bound_at_ms) >= Number(before.verifiedAt));
  const rows = fixture.boundCredentials();
  assert.equal(rows.length, 777);
  for (const [index, link] of manifest.links.entries()) {
    assert.equal(rows[index].batch_id, manifest.batchId);
    assert.equal(rows[index].chain_id, 1);
    assert.equal(rows[index].contract_address, binding.contractAddress);
    assert.equal(rows[index].token_id, link.tokenId);
    assert.equal(rows[index].code_hash, createHash('sha256').update(tarotCodeHashInput({
      chainId: 1, contractAddress: binding.contractAddress, tokenId: link.tokenId, code: link.code,
    })).digest('hex'));
    assert.notEqual(rows[index].code_hash, before.staged[index].code_hash);
    assert.equal(rows[index].created_at_ms, manifest.createdAtMs);
    assert.equal(rows[index].revoked_at_ms, null);
  }
  const chunks = fixture.commands.filter(sql => sql.includes('INSERT INTO dmx_mainnet_bound_claim_codes'));
  assert.equal(chunks.length, 16);
  assert.ok(chunks.every(sql => Buffer.byteLength(sql) < 10_000));
  assert.deepEqual(fixture.credentials(), before.staged);
  assert.deepEqual(fixture.sepolia(), before.sepolia);
  assert.deepEqual(loadMainnetClaimLinks(directory, root), manifest);
  assert.deepEqual([manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8')), before.files);
  const emitted = [...fixture.queries, ...fixture.commands, JSON.stringify(result), JSON.stringify(rpc.requests)].join('\n');
  for (const link of manifest.links) assert.ok(!emitted.includes(link.code) && !emitted.includes(link.url));
  const writes = fixture.commands.length;
  const boundAt = fixture.batches()[0].bound_at_ms;
  assert.deepEqual(await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc), result);
  assert.equal(fixture.commands.length, writes);
  assert.equal(fixture.batches()[0].bound_at_ms, boundAt);
  assert.throws(() => verifyMainnetCredentials(manifest, fixture.adapter));
});

test('missing or inconsistent deployment transactions and receipts cannot bind or write final credentials', async t => {
  const { manifest } = bundle(t);
  const constructorArgs = encodeAbi(['address', 'address', 'address'], [deployerAddress, signerAddress, rendererAddress]);
  const creationCode = runtimeArtifact.bytecode.object;
  const zeroAddress = '0x' + '0'.repeat(40);
  const invalidArguments = [
    '0x', encodeAbi(['address', 'address'], [deployerAddress, signerAddress]), constructorArgs + '00',
    '0x01' + constructorArgs.slice(4),
    ...[0, 1, 2].map(index => encodeAbi(['address', 'address', 'address'],
      [deployerAddress, signerAddress, rendererAddress].map((address, position) => position === index ? zeroAddress : address))),
  ];
  const cases: Array<{ label: string; transaction?: Record<string, unknown> | null; receipt?: Record<string, unknown> | null }> = [
    { label: 'missing transaction', transaction: null },
    { label: 'missing receipt', receipt: null },
    { label: 'wrong transaction hash', transaction: { hash: currentHash } },
    { label: 'wrong receipt transaction hash', receipt: { transactionHash: currentHash } },
    { label: 'failed receipt', receipt: { status: '0x0' } },
    { label: 'factory transaction', transaction: { to: rendererAddress } },
    { label: 'factory receipt', receipt: { to: rendererAddress } },
    { label: 'missing creation destination', transaction: { to: undefined } },
    { label: 'wrong transaction block', transaction: { blockNumber: '0x65' } },
    { label: 'wrong receipt block', receipt: { blockNumber: '0x65' } },
    { label: 'wrong transaction block hash', transaction: { blockHash: currentHash } },
    { label: 'wrong receipt block hash', receipt: { blockHash: currentHash } },
    { label: 'wrong deployed address', receipt: { contractAddress: rendererAddress } },
    { label: 'inconsistent transaction sender', transaction: { from: rendererAddress } },
    { label: 'inconsistent receipt sender', receipt: { from: rendererAddress } },
    { label: 'missing sender', transaction: { from: undefined } },
    { label: 'wrong transaction chain', transaction: { chainId: '0xaa36a7' } },
    { label: 'nonzero creation value', transaction: { value: '0x1' } },
    { label: 'missing creation input', transaction: { input: undefined } },
    { label: 'different creation bytecode', transaction: { input: '0x00' + creationCode.slice(4) + constructorArgs.slice(2) } },
    ...invalidArguments.map((args, index) => ({ label: `invalid constructor arguments ${index}`,
      transaction: { input: creationCode + args.slice(2) } })),
  ];
  for (const { label, ...overrides } of cases) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const before = { batches: fixture.batches(), credentials: fixture.credentials(), sepolia: fixture.sepolia() };
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture(overrides).rpc), label);
    assert.equal(fixture.commands.length, writes, label);
    assert.deepEqual({ batches: fixture.batches(), credentials: fixture.credentials(), sepolia: fixture.sepolia() }, before, label);
    assert.equal(fixture.boundCredentials().length, 0, label);
  }
});

test('binding rejects role changes after the approved deployment before writing credentials', async t => {
  const { manifest } = bundle(t);
  for (const signature of ['owner()', 'pendingOwner()', 'quoteSigner()', 'renderer()']) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(),
      bindingRpcFixture({ getters: { [signature]: '0x' + 'ab'.repeat(20) } }).rpc), /differs from the approved release/);
    assert.equal(fixture.commands.length, writes);
    assert.equal(fixture.boundCredentials().length, 0);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('binding requires matching approved mainnet collection and renderer evidence before RPC or writes', async t => {
  const { manifest } = bundle(t);
  const changes: Array<(release: MainnetBindingRelease) => void> = [
    release => { Object.assign(release, { chainId: 11155111 }); },
    release => { release.contractAddress = '0x' + 'ab'.repeat(20); },
    release => { release.deploymentBlock++; },
    release => { release.transactionHash = currentHash; },
    release => { release.admin = signerAddress; },
    release => { release.quoteSigner = deployerAddress; },
    release => { release.renderer = deployerAddress; },
    release => { release.creationCode = '0x6001'; },
    release => { release.constructorArgs = '0x'; },
    release => { release.manifestSha256 = ''; },
    release => { release.rendererReleaseSha256 = ''; },
    release => { Object.assign(release.rendererDeployment, { chainId: 11155111 }); },
    release => { release.rendererDeployment.contractAddress = deployerAddress; },
    release => { release.rendererDeployment.creationCode = '0x6001'; },
    release => { release.rendererDeployment.deploymentBlock = 101; },
  ];
  const invalid = changes.map(change => { const release = approvedRelease(); change(release); return release; });
  invalid.push(undefined as unknown as MainnetBindingRelease);
  for (const release of invalid) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const writes = fixture.commands.length;
    const rpc = bindingRpcFixture();
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, release, rpc.rpc));
    assert.equal(rpc.requests.length, 0);
    assert.equal(fixture.commands.length, writes);
    assert.equal(fixture.boundCredentials().length, 0);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('a correct-code clone with different deployment roles or deployer cannot receive the staged credentials', async t => {
  const { manifest } = bundle(t);
  const other = '0x' + 'ab'.repeat(20);
  const cases: Parameters<typeof bindingRpcFixture>[0][] = [
    { transaction: { from: other }, receipt: { from: other } },
    { transaction: { nonce: '0x3' } },
    ...['owner()', 'quoteSigner()', 'renderer()'].map((signature, index) => ({
      transaction: { input: runtimeArtifact.bytecode.object + encodeAbi(['address', 'address', 'address'],
        [deployerAddress, signerAddress, rendererAddress].map((address, position) => position === index ? other : address)).slice(2) },
      getters: { [signature]: other },
    })),
  ];
  for (const overrides of cases) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture(overrides).rpc));
    assert.equal(fixture.commands.length, writes);
    assert.equal(fixture.boundCredentials().length, 0);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('renderer deployment, source bytecode, runtime, and canonical evidence must match before binding', async t => {
  const { manifest } = bundle(t);
  const cases: Parameters<typeof bindingRpcFixture>[0][] = [
    { rendererTransaction: null }, { rendererReceipt: null },
    { rendererTransaction: { from: signerAddress }, rendererReceipt: { from: signerAddress } },
    { rendererTransaction: { input: '0x6001' } }, { rendererTransaction: { nonce: '0x2' } },
    { rendererTransaction: { chainId: '0xaa36a7' } }, { rendererTransaction: { to: deployerAddress } },
    { rendererReceipt: { status: '0x0' } }, { rendererReceipt: { contractAddress: deployerAddress } },
    { rendererReceipt: { blockHash: currentHash } }, { rendererDeploymentHash: currentHash },
    { rendererPreviousCode: '0x6001' }, { rendererDeploymentCode: '0x6001' },
    { rendererCode: '0x6001' }, { rendererDeploymentCode: '0x6001', rendererCode: '0x6001' },
  ];
  for (const overrides of cases) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture(overrides).rpc));
    assert.equal(fixture.commands.length, writes);
    assert.equal(fixture.boundCredentials().length, 0);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('matching DMX getters cannot bind a getter-only contract without the approved runtime', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const before = { batches: fixture.batches(), credentials: fixture.credentials(), writes: fixture.commands.length };
  const rpc = bindingRpcFixture({ deployedCode: getterOnlyRuntime, currentCode: getterOnlyRuntime });
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), rpc.rpc));
  assert.equal(fixture.commands.length, before.writes);
  assert.deepEqual(fixture.batches(), before.batches);
  assert.deepEqual(fixture.credentials(), before.credentials);
  assert.equal(fixture.boundCredentials().length, 0);
  assert.equal(fixture.batches()[0].status, 'staged');
});

test('binding rejects a changed runtime byte outside compiler-declared immutable slots', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const bytes = Buffer.from(runtimeArtifact.deployedBytecode.object.slice(2), 'hex');
  const references = Object.values(runtimeArtifact.deployedBytecode.immutableReferences).flat();
  const offset = bytes.findIndex((_, index) => !references.some(reference => index >= reference.start && index < reference.start + reference.length));
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  const modifiedRuntime = '0x' + bytes.toString('hex');
  const writes = fixture.commands.length;
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(),
    bindingRpcFixture({ deployedCode: modifiedRuntime, currentCode: modifiedRuntime }).rpc));
  assert.equal(fixture.commands.length, writes);
  assert.equal(fixture.boundCredentials().length, 0);
  assert.equal(fixture.batches()[0].status, 'staged');
});

test('binding accepts matching runtime with compiler-declared immutable differences', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const bytes = Buffer.from(runtimeArtifact.deployedBytecode.object.slice(2), 'hex');
  const references = Object.values(runtimeArtifact.deployedBytecode.immutableReferences).flat();
  assert.ok(references.length > 0);
  for (const { start, length } of references) bytes.fill(0x5a, start, start + length);
  const deployedRuntime = '0x' + bytes.toString('hex');
  assert.notEqual(deployedRuntime, runtimeArtifact.deployedBytecode.object);
  const bound = await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(),
    bindingRpcFixture({ deployedCode: deployedRuntime, currentCode: deployedRuntime }).rpc);
  assert.equal(bound.status, 'bound');
  assert.equal(fixture.boundCredentials().length, 777);
});

test('interrupted binding leaves the batch staged and resumes the exact partial hashes', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  let inserts = 0;
  const interrupted = { ...fixture.adapter, executeCommand(sql: string) {
    if (sql.includes('INSERT INTO dmx_mainnet_bound_claim_codes') && ++inserts === 4) throw new Error('Synthetic interruption');
    return fixture.adapter.executeCommand(sql);
  } };
  await assert.rejects(bindMainnetCredentials(manifest, interrupted, binding, approvedRelease(), bindingRpcFixture().rpc), /Synthetic interruption/);
  const partial = fixture.boundCredentials();
  assert.equal(partial.length, 150);
  assert.equal(fixture.batches()[0].status, 'staged');
  assert.equal(fixture.batches()[0].contract_address, null);
  await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc);
  assert.deepEqual(fixture.boundCredentials().slice(0, 150), partial);
  assert.equal(fixture.boundCredentials().length, 777);
  assert.equal(fixture.batches()[0].status, 'bound');
});

test('a canonicality failure after all final inserts leaves binding inactive and can be retried', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(),
    bindingRpcFixture({ reorgAfterDeploymentRead: 3 }).rpc), /no longer canonical/);
  assert.equal(fixture.boundCredentials().length, 777);
  assert.equal(fixture.batches()[0].status, 'staged');
  assert.equal(fixture.batches()[0].contract_address, null);
  await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc);
  assert.equal(fixture.batches()[0].status, 'bound');
});

test('wrong chain, deployment code, getters, domain, signer, renderer, or confirmations cannot bind', async t => {
  const { manifest } = bundle(t);
  const domain = ['0x0f', 'divination machina x', '1', 1, binding.contractAddress, '0x' + '0'.repeat(64), []];
  for (const overrides of [
    { chainId: '0xaa36a7' }, { currentBlock: 101 }, { previousCode: '0x6002' }, { deployedCode: '0x' },
    { currentCode: '0x6003' }, { rendererCode: '0x' }, { reorgAfterDeploymentRead: 1 },
    { getters: { 'name()': 'Tarot Cards' } }, { getters: { 'symbol()': 'TAROT' } },
    { getters: { 'INITIAL_CARDS()': 778 } }, { getters: { 'MAX_CARDS()': 777 } },
    { getters: { 'RECEIPT_OFFSET()': 777 } }, { getters: { 'quoteSigner()': '0x' + '0'.repeat(40) } },
    { getters: { 'renderer()': binding.contractAddress } },
    ...[0, 1, 2, 3, 4].map(index => ({ domain: domain.map((value, position) => position === index
      ? ['0x00', 'Tarot Cards', '2', 11155111, rendererAddress][index] : value) })),
  ]) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture(overrides).rpc));
    assert.equal(fixture.commands.length, writes);
    assert.equal(fixture.boundCredentials().length, 0);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('binding refuses incomplete or revoked staged credentials before RPC and final writes', async t => {
  const { manifest } = bundle(t);
  for (const corruption of ['DELETE FROM dmx_mainnet_claim_codes WHERE token_id=777',
    'UPDATE dmx_mainnet_claim_codes SET revoked_at_ms=created_at_ms WHERE token_id=1']) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    fixture.db.exec(corruption);
    const rpc = bindingRpcFixture();
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), rpc.rpc));
    assert.equal(fixture.commands.length, writes);
    assert.equal(rpc.requests.length, 0);
    assert.equal(fixture.boundCredentials().length, 0);
  }
});

test('binding refuses conflicting partial rows and revoked final rows without overwriting them', async t => {
  const { manifest } = bundle(t);
  const codeHash = createHash('sha256').update(tarotCodeHashInput({
    chainId: 1, contractAddress: binding.contractAddress, tokenId: 1, code: manifest.links[0].code,
  })).digest('hex');
  for (const [address, value, revoked] of [[rendererAddress, codeHash, null],
    [binding.contractAddress, 'f'.repeat(64), null], [binding.contractAddress, codeHash, manifest.createdAtMs]] as const) {
    const fixture = database(t);
    stageMainnetCredentials(manifest, fixture.adapter);
    fixture.db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?, 1, ?, 1, ?, ?, ?)')
      .run(manifest.batchId, address, value, manifest.createdAtMs, revoked);
    const before = fixture.boundCredentials();
    const writes = fixture.commands.length;
    await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc));
    assert.equal(fixture.commands.length, writes);
    assert.deepEqual(fixture.boundCredentials(), before);
    assert.equal(fixture.batches()[0].status, 'staged');
  }
});

test('a completed binding cannot change contract or silently repair missing or revoked final credentials', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  await bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc);
  const writes = fixture.commands.length;
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter,
    { ...binding, contractAddress: rendererAddress }, approvedRelease(), bindingRpcFixture().rpc));
  fixture.db.exec('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=created_at_ms WHERE token_id=1');
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc));
  fixture.db.exec('DELETE FROM dmx_mainnet_bound_claim_codes WHERE token_id=1');
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), bindingRpcFixture().rpc));
  assert.equal(fixture.commands.length, writes);
});

test('revocation during final chain verification prevents marking the batch bound', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const mock = bindingRpcFixture();
  let chainReads = 0;
  const rpc = async (method: string, params?: unknown[]) => {
    if (method === 'eth_chainId' && ++chainReads === 2) {
      fixture.db.exec('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=created_at_ms WHERE token_id=1');
    }
    return mock.rpc(method, params);
  };
  await assert.rejects(bindMainnetCredentials(manifest, fixture.adapter, binding, approvedRelease(), rpc));
  assert.equal(fixture.batches()[0].status, 'staged');
  assert.equal(fixture.batches()[0].contract_address, null);
});
