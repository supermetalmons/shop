import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeAbi, encodeCall } from '../../../shared/ethereum/abi.ts';
import { withMetadataLock } from '../../../scripts/ethereum-metadata/lock.ts';
import { COLLECTION_IMAGE, main, parseArguments, readState, runActivation, validateTransaction, verifyControllerHandoff, verifyEvents } from './tarot-renderer.mjs';
import { OFFCHAIN_COLLECTION_URI } from './tarot-deployment.mjs';
import { dmxMetadataBody, generateDmxMetadata, loadDmxMetadataManifest, dmxMetadataManifestSha256 } from '../../../scripts/tarot/metadata.ts';

const owner = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
const collection = '0x2222222222222222222222222222222222222222';
const previous = '0x3333333333333333333333333333333333333333';
const next = '0x4444444444444444444444444444444444444444';
const signer = '0x5555555555555555555555555555555555555555';
const ZERO = '0x' + '0'.repeat(40);
const blockHash = '0x' + 'ab'.repeat(32);
const cap = '200000000000000';
const topic = value => '0x' + Buffer.from(keccak_256(Buffer.from(value))).toString('hex');
const uri = image => 'data:application/json;base64,' + Buffer.from(JSON.stringify({
  name: 'divination machina x', symbol: 'DMX', image, external_link: 'https://mons.shop',
})).toString('base64');
const cast = args => execFileSync('cast', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function events(manifest) {
  return [
    { address: collection, topics: [topic('RendererUpdated(address,address)'), encodeAbi(['address'], [manifest.previousRenderer]),
      encodeAbi(['address'], [manifest.nextRenderer])], data: '0x' },
    { address: collection, topics: [topic('BatchMetadataUpdate(uint256,uint256)')], data: encodeAbi(['uint256', 'uint256'], [1, 2000775]) },
    { address: collection, topics: [topic('ContractURIUpdated()')], data: '0x' },
  ];
}

function fixture(controller) {
  const files = new Map(), writes = [], calls = [];
  let active = false, sent = false, failAfterBroadcast = false, signed = 0;
  const overrides = new Map();
  const state = { owner: controller || owner, ...(controller ? {controllerAdmin: owner} : {}), pendingOwner: ZERO, renderer: previous, quoteSigner: signer,
    mintingPaused: false, redemptionsPaused: true, blockNumber: 90, blockHash };
  const scope = { network: controller ? 'sepolia' : 'mainnet', chainId: controller ? 11155111 : 1, collection, owner, nextRenderer: next,
    collectionReleaseSha256: 'a'.repeat(64), rendererReleaseSha256: 'b'.repeat(64) };
  const decoded = () => {
    const journal = files.get('transactions.private.json');
    let result = JSON.parse(cast(['decode-transaction', journal.raw]));
    if (typeof result === 'string') result = JSON.parse(result);
    return { ...result, from: result.signer, blockHash, blockNumber: '0x64', transactionIndex: '0x0' };
  };
  const deps = {
    scope, ...(controller ? {controllerPin: {controller, collection, admin: owner, runtimeHash: blockHash}} : {}),
    now: () => '2026-11-26T11:00:00.000Z',
    read: name => files.has(name) ? structuredClone(files.get(name)) : null,
    save: (name, value, exclusive = false) => {
      if (exclusive && files.has(name)) assert.deepEqual(files.get(name), value);
      files.set(name, structuredClone(value)); writes.push(name);
    },
    guard: async () => {},
    state: async () => ({ ...state, blockNumber: sent ? 100 : state.blockNumber, renderer: active ? next : state.renderer,
      uri: uri(active ? COLLECTION_IMAGE : 'https://historical.example/card.webp') }),
    sign: manifest => {
      signed++;
      return cast(['mktx', '--legacy', '--chain', String(scope.chainId), '--nonce', manifest.nonce,
        '--gas-limit', manifest.gasLimit, '--gas-price', manifest.gasPrice, '--value', '0',
        '--private-key', '0x' + '0'.repeat(63) + '1', controller || collection, 'setRenderer(address)', next]);
    },
    decode: raw => { let result = JSON.parse(cast(['decode-transaction', raw])); return typeof result === 'string' ? JSON.parse(result) : result; },
    rpc: async (method, params = []) => {
      calls.push(method);
      if (overrides.has(method)) return overrides.get(method)(params);
      if (method === 'eth_chainId') return '0x' + scope.chainId.toString(16);
      if (method === 'eth_call') return '0x';
      if (method === 'eth_estimateGas') return '0xea60';
      if (method === 'eth_gasPrice') return '0x3e8';
      if (method === 'eth_getTransactionCount') return '0x7';
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
      if (method === 'eth_getBlockByNumber') return { number: params[0] === '0x64' ? '0x64' : '0x66', hash: blockHash, baseFeePerGas: '0x3e8' };
      if (method === 'eth_getTransactionByHash') return sent ? decoded() : null;
      if (method === 'eth_sendRawTransaction') {
        assert.ok(files.has('transactions.private.json'), 'The signed journal must precede broadcast');
        assert.ok(files.get('transactions.private.json').broadcastAttemptedAt);
        sent = true; active = true;
        if (failAfterBroadcast) throw new Error('Response lost after RPC accepted the transaction');
        return files.get('transactions.private.json').transactionHash;
      }
      if (method === 'eth_getTransactionReceipt') return sent ? {
        status: '0x1', transactionHash: files.get('transactions.private.json').transactionHash,
        from: owner, to: controller || collection, blockHash, blockNumber: '0x64', transactionIndex: '0x0', logs: events(files.get('manifest.json')),
        gasUsed: '0xea60', effectiveGasPrice: '0x5dc',
      } : null;
      throw new Error('Unexpected RPC: ' + method);
    },
  };
  return { deps, state, files, calls, writes, overrides, decoded,
    prepare: () => runActivation('prepare', { feeCeilingWei: cap }, deps),
    sign: () => runActivation('sign', {}, deps), broadcast: () => runActivation('broadcast', {}, deps),
    verify: () => runActivation('verify', {}, deps), get signCount() { return signed; },
    set active(value) { active = value; }, set failAfterBroadcast(value) { failAfterBroadcast = value; } };
}

test('CLI requires explicit network, release paths and positive cap; later stages cannot override frozen options', () => {
  const args = ['prepare', '--network', 'mainnet', '--directory', '/tmp/activate', '--collection-directory', '/tmp/collection',
    '--renderer-directory', '/tmp/renderer', '--maximum-fee-wei', cap];
  assert.equal(parseArguments(args).network, 'mainnet');
  for (const name of ['--network', '--directory', '--collection-directory', '--renderer-directory', '--maximum-fee-wei']) {
    const index = args.indexOf(name), missing = [...args]; missing.splice(index, 2);
    assert.throws(() => parseArguments(missing));
  }
  for (const bad of ['0', '-1', '01', '1.5', (2n ** 256n).toString()]) assert.throws(() => parseArguments([...args.slice(0, -1), bad]));
  assert.throws(() => parseArguments(['broadcast', '--network', 'mainnet', '--directory', '/tmp/activate', '--maximum-fee-wei', cap]));
  assert.throws(() => parseArguments(['sign', '--network', 'mainnet', '--directory', '/tmp/activate']));
  assert.throws(() => parseArguments([...args, '--network', 'mainnet']));
  assert.throws(() => parseArguments([...args, '--historical']));
  assert.equal(parseArguments(['verify', '--historical', '--network', 'sepolia', '--directory', '/tmp/activate']).options['--historical'], true);
  const archive = ['verify', '--network', 'sepolia', '--directory', '/tmp/activate', '--collection-metadata', '/tmp/original-collection.json'];
  assert.throws(() => parseArguments(archive), /requires verify --historical/);
  assert.equal(parseArguments([...archive, '--historical']).options['--collection-metadata'], '/tmp/original-collection.json');
});

function mainnetPin() {
  const hash = n => '0x' + n.toString(16).padStart(64, '0');
  return {chainId: 1, collection, admin: owner, controller: '0x' + '63'.repeat(20),
    runtimeHash: '0x' + Buffer.from(keccak_256(Buffer.from('6000', 'hex'))).toString('hex'),
    transactions: {deploy: {hash: hash(90), block: 95, blockHash: hash(95)},
      accept: {hash: hash(1000), block: 105, blockHash: hash(105)}}};
}

function handoffFixture() {
  const pin = mainnetPin(), {deploy, accept} = pin.transactions;
  const receipts = new Map(), transactions = new Map(), blocks = new Map();
  const data = new Map();
  for (const [proof, to, input] of [[deploy, null, '0x6000'], [accept, pin.controller, encodeCall('acceptCollectionOwnership()', [], [])]]) {
    const number = '0x' + proof.block.toString(16);
    const common = {from: owner, to, blockNumber: number, blockHash: proof.blockHash, transactionIndex: to ? '0x1' : '0x0'};
    transactions.set(proof.hash, {...common, hash: proof.hash, chainId: '0x1', value: '0x0', input});
    receipts.set(proof.hash, {...common, transactionHash: proof.hash, status: '0x1',
      contractAddress: to ? null : pin.controller, logs: []});
    blocks.set(number, {number, hash: proof.blockHash, transactions: to ? [blockHash, proof.hash] : [proof.hash]});
  }
  blocks.set('latest', {number: '0x70', hash: '0x' + 'cc'.repeat(32)});
  const log = {address: collection, removed: false, data: '0x', topics: [topic('OwnershipTransferred(address,address)'),
    encodeAbi(['address'], [owner]), encodeAbi(['address'], [pin.controller])], blockHash: accept.blockHash,
    blockNumber: '0x69', transactionHash: accept.hash, transactionIndex: '0x1', logIndex: '0x0'};
  receipts.get(accept.hash).logs = [log];
  for (const [to, signature, value] of [[pin.controller, 'owner()', owner], [pin.controller, 'collection()', collection],
    [collection, 'owner()', pin.controller], [pin.controller, 'pendingOwner()', ZERO], [collection, 'pendingOwner()', ZERO]]) {
    data.set(to + encodeCall(signature, [], []), encodeAbi(['address'], [value]));
  }
  const chain = {id: '0x1', runtime: '0x6000'};
  const rpc = async (method, [arg] = []) => {
    switch (method) {
      case 'eth_chainId': return chain.id;
      case 'eth_getBlockByNumber': return blocks.get(arg) ?? null;
      case 'eth_getTransactionByHash': return transactions.get(arg) ?? null;
      case 'eth_getTransactionReceipt': return receipts.get(arg) ?? null;
      case 'eth_getCode': assert.equal(arg, pin.controller); return chain.runtime;
      case 'eth_call': assert.ok(data.has(arg.to + arg.data)); return data.get(arg.to + arg.data);
      default: assert.fail('Unexpected handoff RPC ' + method);
    }
  };
  return {pin, rpc, chain, log, blocks, receipts, transactions, data};
}

test('controller handoff proof requires canonical deployment, acceptance and the collection ownership event', async () => {
  const valid = handoffFixture();
  assert.equal(await verifyControllerHandoff(valid.pin, valid.rpc), 1n);
  const cases = [
    ['wrong chain', f => { f.chain.id = '0xaa36a7'; }],
    ['different runtime', f => { f.chain.runtime = '0x6001'; }],
    ['missing deployment', f => f.receipts.delete(f.pin.transactions.deploy.hash)],
    ['missing deployment transaction', f => f.transactions.delete(f.pin.transactions.deploy.hash)],
    ['wrong deployment sender', f => { f.transactions.get(f.pin.transactions.deploy.hash).from = signer; }],
    ['missing acceptance', f => f.receipts.delete(f.pin.transactions.accept.hash)],
    ['orphan deployment', f => { f.blocks.get('0x5f').hash = blockHash; }],
    ['orphan acceptance', f => { f.blocks.get('0x69').hash = blockHash; }],
    ['unconfirmed acceptance', f => { f.blocks.get('latest').number = '0x69'; }],
    ['CREATE transaction index differs from receipt', f => { f.transactions.get(f.pin.transactions.deploy.hash).transactionIndex = '0x1'; }],
    ['CREATE absent from canonical slot', f => { f.blocks.get('0x5f').transactions[0] = blockHash; }],
    ['acceptance receipt index differs from transaction', f => { f.receipts.get(f.pin.transactions.accept.hash).transactionIndex = '0x0'; }],
    ['acceptance in a different canonical slot', f => { f.blocks.get('0x69').transactions.reverse(); }],
    ['acceptance index beyond canonical transaction list', f => { f.blocks.get('0x69').transactions.pop(); }],
    ['reverted acceptance', f => { f.receipts.get(f.pin.transactions.accept.hash).status = '0x0'; }],
    ['different deployed controller', f => { f.receipts.get(f.pin.transactions.deploy.hash).contractAddress = signer; }],
    ['missing acceptance transaction', f => f.transactions.delete(f.pin.transactions.accept.hash)],
    ['wrong acceptance target', f => { f.transactions.get(f.pin.transactions.accept.hash).to = collection; }],
    ['wrong caller', f => { f.transactions.get(f.pin.transactions.accept.hash).from = signer; }],
    ['wrong acceptance calldata', f => { f.transactions.get(f.pin.transactions.accept.hash).input = '0x'; }],
    ['nonzero acceptance value', f => { f.transactions.get(f.pin.transactions.accept.hash).value = '0x1'; }],
    ['no ownership event', f => { f.receipts.get(f.pin.transactions.accept.hash).logs = []; }],
    ['wrong emitter', f => { f.log.address = f.pin.controller; }],
    ['ownership event from a different transaction', f => { f.log.transactionHash = f.pin.transactions.deploy.hash; }],
    ['ownership event from a different block', f => { f.log.blockHash = blockHash; }],
    ['ownership event from another transaction index', f => { f.log.transactionIndex = '0x0'; }],
    ['wrong previous owner', f => { f.log.topics[1] = encodeAbi(['address'], [signer]); }],
    ['wrong new owner', f => { f.log.topics[2] = encodeAbi(['address'], [signer]); }],
    ...[[collection, 'owner()'], [collection, 'pendingOwner()'], [valid.pin.controller, 'owner()'],
      [valid.pin.controller, 'pendingOwner()'], [valid.pin.controller, 'collection()']].map(([target, signature]) =>
      [target + ' ' + signature, f => f.data.set(target + encodeCall(signature, [], []), encodeAbi(['address'], [signer]))]),
  ];
  for (const [label, change] of cases) {
    const f = handoffFixture();
    change(f);
    await assert.rejects(verifyControllerHandoff(f.pin, f.rpc), label);
  }
});

test('mainnet controller evidence can only be supplied on prepare or verify', () => {
  const directory = ['--directory', '/tmp/activation'];
  const flag = ['--controller-evidence', '/tmp/sale/deployment.json'];
  const prepare = ['--collection-directory', '/tmp/collection', '--renderer-directory', '/tmp/renderer', '--maximum-fee-wei', cap];
  assert.equal(parseArguments(['prepare', '--network', 'mainnet', ...directory, ...prepare, ...flag]).options[flag[0]], flag[1]);
  assert.equal(parseArguments(['verify', '--network', 'mainnet', ...directory, ...flag]).options[flag[0]], flag[1]);
  assert.equal(parseArguments(['verify', '--network', 'mainnet', ...directory]).options[flag[0]], undefined);
  for (const args of [
    ['prepare', '--network', 'sepolia', ...directory, ...prepare], ['verify', '--network', 'sepolia', ...directory],
    ['broadcast', '--network', 'mainnet', ...directory],
    ['sign', '--network', 'mainnet', ...directory, '--keystore', '/tmp/key', '--password-file', '/tmp/password'],
  ]) assert.throws(() => parseArguments([...args, ...flag]), /controller.evidence|mainnet/i);
});

test('mainnet activation requires matching controller evidence and retains the forwarded target through verification', async () => {
  const pin = {...mainnetPin(), handoffIndex: 1n};
  const f = fixture(pin.controller);
  Object.assign(f.deps.scope, {network: 'mainnet', chainId: 1});
  f.deps.controllerPin = null;
  await assert.rejects(f.prepare());
  f.deps.controllerPin = pin.controller;
  await assert.rejects(f.prepare());
  for (const changed of [{controller: signer}, {admin: signer}, {collection: signer}]) {
    f.deps.controllerPin = {...pin, ...changed};
    await assert.rejects(f.prepare());
  }
  assert.equal(f.files.size, 0);
  f.deps.controllerPin = pin;
  await f.prepare();
  const manifest = f.files.get('manifest.json');
  assert.equal(manifest.owner, owner);
  assert.equal(manifest.controller, pin.controller);
  assert.equal(manifest.controllerRuntimeHash, pin.runtimeHash);
  assert.equal(manifest.chainId, 1);
  assert.equal(manifest.version, 2);
  f.state.controllerAdmin = signer;
  await assert.rejects(f.sign());
  f.state.controllerAdmin = owner;
  await f.sign();
  assert.equal(f.decoded().to.toLowerCase(), pin.controller);
  await f.broadcast();
  assert.equal((await f.verify()).controller, pin.controller);
});

test('a historical mainnet direct activation keeps its collection target after a verified controller handoff', async () => {
  const f = fixture(), pin = {...mainnetPin(), handoffIndex: 1n};
  await f.prepare(); await f.sign(); await f.broadcast();
  const original = await f.verify();
  const direct = await f.deps.state();
  const current = {...direct, owner: pin.controller, controllerAdmin: owner, blockNumber: 110, blockHash: pin.transactions.accept.blockHash};
  f.deps.state = async tag => tag === 'latest' ? current : direct;
  await assert.rejects(f.verify(), /state changed: owner/);
  f.deps.controllerPin = pin;
  const historical = await runActivation('verify', {historical: true}, f.deps);
  assert.equal(f.files.get('manifest.json').version, 1);
  assert.equal(f.decoded().to.toLowerCase(), collection);
  assert.equal(historical.currentCollectionOwner, pin.controller);
  assert.equal(historical.currentBlockNumber, current.blockNumber);
  assert.equal(historical.currentBlockHash, current.blockHash);
  current.owner = signer;
  await assert.rejects(f.verify(), /state changed: owner/);
  current.owner = owner;
  assert.equal((await f.verify()).collectionStateUnchanged, true);
  assert.deepEqual(f.files.get('activation.json'), original);
});

test('mainnet distinguishes direct activation before and after acceptance in the same canonical block', async () => {
  const f = fixture(), pin = {...mainnetPin(), handoffIndex: 1n};
  pin.transactions.accept = {...pin.transactions.accept, block: 100, blockHash};
  await f.prepare(); await f.sign(); await f.broadcast();
  f.deps.controllerPin = pin;
  const activated = await f.deps.state();
  f.deps.state = async tag => ({...activated, owner: pin.controller, controllerAdmin: owner, blockNumber: tag === 'latest' ? 102 : 100});
  const verify = () => runActivation('verify', {historical: true}, f.deps);
  const hash = f.files.get('transactions.private.json').transactionHash;
  const receipt = await f.deps.rpc('eth_getTransactionReceipt', [hash]), tx = f.decoded();
  const handoff = pin.transactions.accept.hash;
  const block = {number: '0x64', hash: blockHash, transactions: [hash, handoff]};
  const latest = {number: '0x66', hash: '0x' + 'ea'.repeat(32)};
  f.overrides.set('eth_getBlockByNumber', ([tag]) => tag === 'latest' ? latest : block);
  f.overrides.set('eth_getTransactionReceipt', () => receipt);
  f.overrides.set('eth_getTransactionByHash', () => tx);
  const report = await verify();
  assert.equal(report.verified, true);
  assert.equal(report.collectionStateUnchanged, false);
  assert.deepEqual(report.currentChanges, {owner: pin.controller});
  assert.equal(report.currentCollectionOwner, pin.controller);
  tx.transactionIndex = '0x1';
  await assert.rejects(verify(), 'The receipt and transaction must agree on the activation index');
  tx.transactionIndex = '0x0';
  block.transactions = [blockHash, handoff, hash];
  await assert.rejects(verify(), 'The reported activation index must contain the activation transaction');
  receipt.transactionIndex = tx.transactionIndex = '0x2';
  await assert.rejects(verify(), 'A direct activation cannot follow collection ownership acceptance');
});

test('Sepolia controller activation freezes the external admin, forwarded target, and original collection event emitter', async () => {
  const controller = '0x' + '63'.repeat(20), f = fixture(controller);
  const simulated = [];
  f.overrides.set('eth_call', ([request]) => { simulated.push(request); return '0x'; });
  f.overrides.set('eth_getTransactionCount', ([account]) => { assert.equal(account, owner); return '0x7'; });
  await f.prepare();
  const manifest = f.files.get('manifest.json');
  assert.equal(manifest.version, 2);
  assert.equal(manifest.collection, collection);
  assert.equal(manifest.controller, controller);
  assert.equal(manifest.owner, owner);
  assert.equal(manifest.controllerRuntimeHash, blockHash);
  assert.ok(simulated.every(tx => tx.from === owner && tx.to === controller && tx.data === manifest.data));
  f.state.controllerAdmin = previous;
  await assert.rejects(f.sign(), /administrator changed/);
  f.state.controllerAdmin = owner;
  await f.sign();
  const journal = f.files.get('transactions.private.json');
  const tx = await f.deps.decode(journal.raw);
  assert.equal(tx.to.toLowerCase(), controller);
  assert.throws(() => validateTransaction({...tx, to: collection}, journal, manifest), /target/);
  await f.broadcast();
  assert.equal((await f.verify()).controller, controller);
  const receipt = await f.deps.rpc('eth_getTransactionReceipt', [journal.transactionHash]);
  f.overrides.set('eth_getTransactionReceipt', () => ({...receipt, to: collection}));
  await assert.rejects(f.verify(), /receipt target/);
  f.overrides.set('eth_getTransactionReceipt', () => ({...receipt, logs: receipt.logs.map(log => ({...log, address: controller}))}));
  await assert.rejects(f.verify(), /refresh event/);
});

test('an earlier direct Sepolia activation remains verifiable after the verified sale handoff', async () => {
  const f = fixture(), controller = '0x' + '63'.repeat(20);
  Object.assign(f.deps.scope, {network: 'sepolia', chainId: 11155111});
  f.deps.controllerPin = {controller, collection, admin: owner, runtimeHash: blockHash, transactions: {accept: {block: 101}}};
  await f.prepare(); await f.sign(); await f.broadcast();
  assert.equal(f.files.get('manifest.json').version, 1);
  const direct = f.deps.state;
  f.deps.state = async tag => tag === '0x64' ? direct() : {...await direct(), owner: controller, controllerAdmin: owner};
  const verified = await f.verify();
  assert.equal(verified.currentCollectionOwner, controller);
  assert.equal(verified.collectionStateUnchanged, false);
  f.deps.state = async () => ({...await direct(), owner: controller, controllerAdmin: owner});
  await assert.rejects(f.verify(), /state changed: owner/);
  f.deps.state = async tag => tag === '0x64' ? direct() : {...await direct(), owner: controller, controllerAdmin: next};
  await assert.rejects(f.verify(), /administrator changed/);
});

test('historical controller activations recognize ownership returned to the pinned administrator', async () => {
  const f = fixture('0x' + '63'.repeat(20));
  await f.prepare(); await f.sign(); await f.broadcast();
  const activated = await f.deps.state();
  const current = {...activated, owner, controllerAdmin: undefined};
  f.deps.state = async tag => tag === 'latest' ? current : activated;
  await assert.rejects(f.verify(), /state changed: owner/);
  const archive = () => runActivation('verify', {historical: true}, f.deps);
  const report = await archive();
  assert.deepEqual(report.currentChanges, {owner});
  assert.equal(report.currentCollectionOwner, owner);
  current.owner = signer;
  await assert.rejects(archive(), /state changed: owner/);
  current.owner = owner;
  f.deps.state = async () => current;
  await assert.rejects(archive(), /state changed: owner/);
});

test('prepare freezes the exact collection, old/new renderer, state, calldata, nonce and cap without signing', async () => {
  const f = fixture(), result = await f.prepare(), m = f.files.get('manifest.json');
  assert.equal(result.prepared, true);
  assert.equal(m.previousRenderer, previous);
  assert.equal(m.nextRenderer, next);
  assert.equal(m.data, encodeCall('setRenderer(address)', ['address'], [next]));
  assert.equal(m.nonce, '7');
  assert.equal(m.feeCeilingWei, cap);
  assert.equal(m.quoteSigner, signer);
  assert.equal(m.mintingPaused, false);
  assert.equal(m.redemptionsPaused, true);
  assert.equal(f.signCount, 0);
  assert.equal(f.calls.includes('eth_sendRawTransaction'), false);
  assert.deepEqual(await f.prepare(), result);
  await assert.rejects(runActivation('prepare', { feeCeilingWei: '1' }, f.deps), /fee ceiling changed/);
});

test('prepare rejects unauthorized owners, pending ownership, already active renderer and insufficient fee cap', async () => {
  for (const [field, value] of [['owner', signer], ['pendingOwner', signer], ['renderer', next]]) {
    const f = fixture(); f.state[field] = value;
    await assert.rejects(f.prepare());
    assert.equal(f.files.has('manifest.json'), false);
  }
  const f = fixture();
  await assert.rejects(runActivation('prepare', { feeCeilingWei: '1' }, f.deps), /fee ceiling/);
});

test('every stage verifies the collection and renderer releases before proceeding', async () => {
  for (const command of ['prepare', 'sign', 'broadcast', 'verify']) {
    const f = fixture(); f.deps.guard = async () => { throw new Error('Renderer runtime mismatch'); };
    await assert.rejects(runActivation(command, { feeCeilingWei: cap }, f.deps), /runtime mismatch/);
    assert.equal(f.writes.length, 0);
    assert.equal(f.calls.length, 0);
  }
});

test('sign rejects every protected state change and a different network', async () => {
  for (const [field, value] of [['owner', signer], ['pendingOwner', signer], ['renderer', signer], ['quoteSigner', owner],
    ['mintingPaused', true], ['redemptionsPaused', false]]) {
    const f = fixture(); await f.prepare(); f.state[field] = value;
    await assert.rejects(f.sign(), /state changed|renderer changed/);
    assert.equal(f.signCount, 0);
  }
  const f = fixture(); await f.prepare(); f.overrides.set('eth_chainId', () => '0xaa36a7');
  await assert.rejects(f.sign(), /Wrong activation chain/);
});

test('sign rejects consumed/pending nonce, increased gas, insufficient funds and failed simulation', async () => {
  for (const [method, value, message] of [
    ['eth_getTransactionCount', '0x8', /nonce changed/], ['eth_estimateGas', '0xfffff', /estimate increased/],
    ['eth_getBalance', '0x1', /Insufficient/], ['eth_call', '0x01', /simulation failed/],
    ['eth_gasPrice', '0xffff', /Gas price increased/],
  ]) {
    const f = fixture(); await f.prepare(); f.overrides.set(method, () => value);
    await assert.rejects(f.sign(), message);
    assert.equal(f.files.has('transactions.private.json'), false);
  }
  const f = fixture(); await f.prepare(); f.overrides.set('eth_getTransactionCount', params => params[1] === 'pending' ? '0x8' : '0x7');
  await assert.rejects(f.sign(), /nonce changed/);
});

test('a real offline signature is journaled, repeat signing is idempotent, and wrong signed intent is rejected', async () => {
  const f = fixture(); await f.prepare(); const result = await f.sign();
  assert.equal(result.signedAndJournaled, true);
  assert.deepEqual(await f.sign(), result);
  assert.equal(f.signCount, 1);
  assert.equal(f.calls.includes('eth_sendRawTransaction'), false);
  const manifest = f.files.get('manifest.json'), journal = f.files.get('transactions.private.json'), tx = f.decoded();
  validateTransaction(tx, journal, manifest);
  for (const patch of [{ signer }, { to: signer }, { chainId: '0xaa36a7' }, { value: '0x1' }, { input: '0x' },
    { nonce: '0x8' }, { gasPrice: '0x1' }, { gas: '0x1' }, { type: '0x2' }]) {
    assert.throws(() => validateTransaction({ ...tx, ...patch }, journal, manifest));
  }
});

test('manifest, frozen release hashes and journal tampering are rejected', async () => {
  const f = fixture(); await f.prepare(); await f.sign();
  f.files.get('manifest.json').quoteSigner = owner;
  await assert.rejects(f.broadcast(), /manifest changed after signing/);
  const g = fixture(); await g.prepare(); g.deps.scope.rendererReleaseSha256 = 'c'.repeat(64);
  await assert.rejects(g.sign(), /identity changed/);
  const h = fixture(); await h.prepare(); await h.sign(); h.files.get('transactions.private.json').raw = '0x1234';
  await assert.rejects(h.broadcast());
});

test('broadcast requires a journal and rechecks identity/state/nonce after signing', async () => {
  const f = fixture(); await f.prepare(); await assert.rejects(f.broadcast(), /Sign and journal/);
  await f.sign(); f.state.quoteSigner = owner;
  await assert.rejects(f.broadcast(), /state changed/);
  assert.equal(f.calls.includes('eth_sendRawTransaction'), false);
});

test('lost broadcast response resumes the identical journal without another signature or broadcast', async () => {
  const f = fixture(); await f.prepare(); await f.sign();
  const raw = f.files.get('transactions.private.json').raw;
  f.failAfterBroadcast = true;
  await assert.rejects(f.broadcast(), /Response lost/);
  assert.ok(f.files.get('transactions.private.json').broadcastAttemptedAt);
  assert.equal((await f.broadcast()).broadcast, true);
  assert.equal(f.files.get('transactions.private.json').raw, raw);
  assert.equal(f.calls.filter(method => method === 'eth_sendRawTransaction').length, 1);
  assert.equal(f.signCount, 1);
  assert.equal((await f.verify()).verified, true);
});

test('confirmed activation verifies collection PNG metadata, preserved state and all refresh events', async () => {
  const f = fixture(); await f.prepare(); await f.sign(); await f.broadcast();
  const result = await f.verify();
  assert.equal(result.confirmations, 3);
  assert.equal(result.collectionImage, COLLECTION_IMAGE);
  assert.equal(result.collectionStateUnchanged, true);
  assert.equal(result.refreshEventsVerified, true);
  assert.equal(result.actualFeeWei, '90000000');
  assert.deepEqual(await f.verify(), result);
});

test('archived metadata and controls must come from the receipt block and the current read cannot predate it', async () => {
  const f = fixture();
  await f.prepare(); await f.sign(); await f.broadcast(); await f.verify();
  const snapshot = await f.deps.state();
  for (const mismatch of [{blockHash: '0x' + '9c'.repeat(32)}, {blockNumber: 99}]) {
    f.deps.state = async tag => tag === 'latest' ? snapshot : {...snapshot, ...mismatch};
    await assert.rejects(f.verify(), /Activation state snapshot differs/);
  }
  f.deps.state = async tag => tag === 'latest' ? {...snapshot, blockNumber: 99} : snapshot;
  await assert.rejects(f.verify(), /predates the activation/);
  assert.equal(f.files.has('activation-recheck.json'), false);
});

for (const network of ['mainnet', 'sepolia']) {
  test(`historical ${network} verification reports later renderer and control changes`, async () => {
    const f = fixture(network === 'sepolia' ? '0x' + '63'.repeat(20) : undefined);
    await f.prepare(); await f.sign(); await f.broadcast();
    const snapshot = await f.deps.state();
    const successor = {...snapshot, renderer: signer, quoteSigner: previous, mintingPaused: true, uri: OFFCHAIN_COLLECTION_URI};
    f.deps.state = async tag => tag === 'latest' ? successor : snapshot;
    await assert.rejects(f.verify(), /Collection state changed/);
    const verifyArchive = () => runActivation('verify', {historical: true}, f.deps);
    const report = await verifyArchive();
    assert.equal(report.collectionStateUnchanged, false);
    assert.deepEqual(report.currentChanges, {renderer: signer, quoteSigner: previous, mintingPaused: true, collectionUriChanged: true});
    f.deps.state = async () => successor;
    await assert.rejects(verifyArchive(), /Collection state changed/);
  });
}

for (const image of [COLLECTION_IMAGE, 'https://cdn.lil.org/nft/dmx/receipts/7.png']) {
test(`confirmed offchain activation uses frozen publication evidence for ${image}`, async t => {
  const f = fixture();
  const metadata = { name: 'divination machina x', symbol: 'DMX', description: '', image, external_link: '' };
  f.deps.collectionMetadata = metadata;
  const compact = image !== COLLECTION_IMAGE;
  const body = compact ? Buffer.from(JSON.stringify(metadata)) : dmxMetadataBody(metadata);
  const pins = { expectedCollectionUri: OFFCHAIN_COLLECTION_URI,
    collectionMetadataSha256: createHash('sha256').update(body).digest('hex'), metadataManifestSha256: 'c'.repeat(64) };
  Object.assign(f.deps.scope, pins, { expectedCollectionImage: image });
  const state = f.deps.state;
  f.deps.state = async () => {
    const result = await state();
    return { ...result, uri: result.renderer === next ? OFFCHAIN_COLLECTION_URI : result.uri };
  };
  await f.prepare(); await f.sign(); await f.broadcast();
  f.deps.guard = async historical => { assert.equal(historical, false, 'First verification must check the current publication'); return body; };
  const result = await f.verify();
  assert.equal(result.metadataEvidence, 'live-and-frozen-publication');
  const firstReport = structuredClone(f.files.get('activation.json'));
  assert.equal(firstReport.collectionMetadataBase64, body.toString('base64'));
  f.deps.guard = async historical => assert.equal(historical, true, 'Rechecking a completed activation must use frozen evidence');
  t.mock.method(globalThis, 'fetch', () => assert.fail('Historical verification must use frozen metadata'));
  assert.equal((await f.verify()).metadataEvidence, 'frozen-publication');
  assert.deepEqual(f.files.get('activation.json'), firstReport);
  assert.equal(f.files.get('activation-recheck.json').metadataEvidence, 'frozen-publication');
  f.files.delete('activation.json');
  const archive = () => runActivation('verify', {historical: true, ...(compact ? {collectionMetadataBytes: body} : {})}, f.deps);
  if (compact) await assert.rejects(runActivation('verify', {historical: true}, f.deps), /original collection.json bytes/);
  assert.equal((await archive()).metadataEvidence, 'frozen-publication');
  assert.equal(f.files.has('activation.json'), false);
  assert.equal(result.collectionImage, image);
  assert.equal(f.files.get('manifest.json').expectedCollectionImage, image);
  for (const [name, value] of Object.entries(pins)) assert.equal(result[name], value);
  f.deps.scope.metadataManifestSha256 = 'd'.repeat(64);
  await assert.rejects(archive(), /metadata pins changed/);
  f.deps.scope.metadataManifestSha256 = pins.metadataManifestSha256;
  f.deps.collectionMetadata = { ...metadata, description: 'later publication' };
  await assert.rejects(archive(), /content hash differs|differs from its verified bytes/);
  f.deps.collectionMetadata = metadata;
  f.deps.state = async () => ({...await state(), uri: 'https://other.example/collection.json'});
  await assert.rejects(archive(), /URI differs/);
});
}

test('verify rejects pending, failed, insufficiently confirmed and noncanonical activations', async () => {
  const f = fixture(); await f.prepare(); await f.sign(); await assert.rejects(f.verify(), /has not succeeded/);
  await f.broadcast();
  f.overrides.set('eth_getTransactionReceipt', () => ({ status: '0x0' }));
  await assert.rejects(f.verify(), /has not succeeded/);
  f.overrides.delete('eth_getTransactionReceipt');
  f.overrides.set('eth_getBlockByNumber', () => ({ number: '0x65', hash: blockHash }));
  await assert.rejects(f.verify(), /three canonical/);
  f.overrides.set('eth_getBlockByNumber', params => ({ number: params[0] === 'latest' ? '0x66' : '0x64', hash: '0x' + 'cd'.repeat(32) }));
  await assert.rejects(f.verify(), /no longer canonical/);
});

test('refresh verification rejects missing/duplicate events, wrong source, wrong renderer, and wrong NFT range', async () => {
  const f = fixture(); await f.prepare(); const manifest = f.files.get('manifest.json');
  verifyEvents(events(manifest), manifest);
  for (const mutate of [logs => logs.pop(), logs => logs.push(logs[0]), logs => { logs[0].address = signer; },
    logs => { logs[0].topics[2] = encodeAbi(['address'], [signer]); }, logs => { logs[1].data = encodeAbi(['uint256', 'uint256'], [1, 777]); },
    logs => { logs[2].removed = true; }]) {
    const logs = events(manifest); mutate(logs);
    assert.throws(() => verifyEvents(logs, manifest));
  }
});

test('verify rejects renderer rollback, signer changes, and incorrect collection image', async () => {
  const f = fixture(); await f.prepare(); await f.sign(); await f.broadcast();
  f.active = false; await assert.rejects(f.verify(), /renderer changed/);
  f.active = true; f.state.quoteSigner = owner; await assert.rejects(f.verify(), /state changed/);
  f.state.quoteSigner = signer;
  const original = f.deps.state;
  f.deps.state = async () => ({ ...await original(), uri: uri('https://example.com/wrong.png') });
  await assert.rejects(f.verify());
});

test('readState pins one canonical block, validates collection identity, and decodes real ABI returns', async () => {
  const values = { 'owner()': ['address', owner], 'pendingOwner()': ['address', ZERO], 'renderer()': ['address', previous],
    'quoteSigner()': ['address', signer], 'mintingPaused()': ['bool', false], 'redemptionsPaused()': ['bool', true],
    'name()': ['string', 'divination machina x'], 'symbol()': ['string', 'DMX'], 'MAX_TOKEN_ID()': ['uint256', 2000775],
    'contractURI()': ['string', uri(COLLECTION_IMAGE)] };
  const encoded = Object.fromEntries(Object.entries(values).map(([sig, [type, value]]) => [encodeCall(sig, [], []), encodeAbi([type], [value])]));
  let blockReads = 0, reorg = false;
  const rpc = async (method, params) => {
    if (method === 'eth_getBlockByNumber') { blockReads++; return { number: '0x64', hash: reorg && blockReads > 1 ? '0x' + 'cd'.repeat(32) : blockHash }; }
    assert.equal(method, 'eth_call'); assert.equal(params[1], '0x64'); assert.equal(params[0].to, collection);
    return encoded[params[0].data];
  };
  const state = await readState(rpc, collection);
  assert.equal(state.renderer, previous); assert.equal(state.blockNumber, 100); assert.equal(state.mintingPaused, false);
  const controller = '0x' + '63'.repeat(20);
  const bytecode = '0x6000', pin = {controller, admin: owner, runtimeHash: '0x' + Buffer.from(keccak_256(Buffer.from('6000', 'hex'))).toString('hex')};
  encoded[encodeCall('owner()', [], [])] = encodeAbi(['address'], [controller]);
  const forwarded = new Map([['owner()', owner], ['pendingOwner()', ZERO], ['collection()', collection]]);
  const routedRpc = (method, params) => {
    if (method === 'eth_getCode') { assert.deepEqual(params, [controller, '0x64']); return bytecode; }
    if (method === 'eth_call' && params[0].to === controller) {
      assert.equal(params[1], '0x64');
      const value = [...forwarded].find(([signature]) => encodeCall(signature, [], []) === params[0].data)[1];
      return encodeAbi(['address'], [value]);
    }
    return rpc(method, params);
  };
  assert.equal((await readState(routedRpc, collection, 'latest', pin)).controllerAdmin, owner);
  await assert.rejects(readState(routedRpc, collection, 'latest', {...pin, runtimeHash: blockHash}), /runtime/);
  for (const [signature, wrong, error] of [['owner()', next, /administrator/], ['pendingOwner()', next, /Pending/], ['collection()', next, /another collection/]]) {
    const before = forwarded.get(signature);
    forwarded.set(signature, wrong);
    await assert.rejects(readState(routedRpc, collection, 'latest', pin), error);
    forwarded.set(signature, before);
  }
  encoded[encodeCall('name()', [], [])] = encodeAbi(['string'], ['Wrong collection']);
  await assert.rejects(readState(rpc, collection), /Wrong collection name/);
  encoded[encodeCall('name()', [], [])] = encodeAbi(['string'], ['divination machina x']);
  reorg = true; blockReads = 0;
  await assert.rejects(readState(rpc, collection), /reorg/);
});

for (const rendererName of ['DMXWebpRenderer', 'DMXOffchainRenderer']) {
test(`main freezes ${rendererName} evidence and refuses concurrent operations or network changes`, async t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmx-renderer-activation-test-')));
  const project = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
  const originalFetch = globalThis.fetch, originalRpc = process.env.ETHEREUM_TAROT_MAINNET_RPC_URL;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalRpc === undefined) delete process.env.ETHEREUM_TAROT_MAINNET_RPC_URL;
    else process.env.ETHEREUM_TAROT_MAINNET_RPC_URL = originalRpc;
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  execFileSync('forge', ['build', '--offline', 'src/TarotCards.sol', 'src/DMXWebpRenderer.sol', 'src/DMXOffchainRenderer.sol',
    '--out', path.join(temporary, 'out'), '--cache-path', path.join(temporary, 'cache')], { cwd: project, stdio: 'pipe', timeout: 30_000 });
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const metadataDirectory = path.join(temporary, '.cache/dmx-metadata/test');
  let publication, verification, pins;
  if (rendererName === 'DMXOffchainRenderer') {
    await generateDmxMetadata(metadataDirectory, { root: temporary });
    publication = await loadDmxMetadataManifest(metadataDirectory);
    pins = { expectedCollectionUri: OFFCHAIN_COLLECTION_URI,
      collectionMetadataSha256: publication.objects.find(object => object.file === 'collection.json').sha256,
      metadataManifestSha256: dmxMetadataManifestSha256(publication) };
    verification = { version: 1, baseURI: publication.baseURI, manifestSha256: pins.metadataManifestSha256,
      objectsSha256: publication.objectsSha256, objectCount: publication.objectCount, complete: true,
      publicVerified: true, storageVerified: true, checkedAt: '2026-11-26T11:00:00.000Z' };
  }
  const predicted = cast(['compute-address', owner, '--nonce', '7']).match(/0x[0-9a-fA-F]{40}/)[0].toLowerCase();
  const buildRelease = (name, directory, contractAddress, block, image, rendererRelease) => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const artifact = JSON.parse(fs.readFileSync(path.join(temporary, 'out', name + '.sol', name + '.json'), 'utf8'));
    const sources = Object.fromEntries(Object.keys(artifact.metadata.sources).map(source => [source,
      { content: fs.readFileSync(path.join(project, source), 'utf8') }]));
    const { compilationTarget, ...settings } = artifact.metadata.settings;
    const input = { language: 'Solidity', sources, settings: { ...settings,
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata'] } } } };
    const constructorArgs = name === 'TarotCards' ? encodeAbi(['address', 'address', 'address'], [owner, signer, previous]) : '0x';
    const manifest = { releaseVersion: 2, network: 'mainnet', chainId: 1, contractName: name, deployer: owner, admin: owner,
      ...(name === 'DMXOffchainRenderer' ? pins : {}),
      contractAddress, expectedCollectionImage: image, constructorArgs, creationCode: artifact.bytecode.object + constructorArgs.slice(2),
      artifactSha256: hash(json(artifact)), standardInputSha256: hash(json(input)), feeCeilingWei: '300000000000000',
      maximumFeeWei: '6000000000', gasPrice: '1000', gasLimit: '6000000', nonce: '7',
      ...(rendererRelease ? { quoteSigner: signer, renderer: previous, rendererReleaseSha256: hash(json(rendererRelease.files)) } : {}) };
    const deployment = { ...manifest, deploymentBlock: block, deploymentBlockHash: '0x' + block.toString(16).padStart(64, '0'),
      transactionHash: '0x' + (block + 100).toString(16).padStart(64, '0'), confirmations: 3,
      collectionMetadata: name === 'DMXOffchainRenderer'
        ? JSON.parse(fs.readFileSync(path.join(metadataDirectory, 'collection.json'), 'utf8'))
        : JSON.parse(Buffer.from(uri(image).split(',')[1], 'base64').toString()) };
    const files = { 'manifest.json': manifest, 'deployment.json': deployment,
      [name + '.artifact.json']: artifact, [name + '.standard-input.json']: input,
      ...(name === 'DMXOffchainRenderer' ? { 'publication-manifest.json': publication,
        'publication-verification.json': verification } : {}) };
    for (const [filename, value] of Object.entries(files)) fs.writeFileSync(path.join(directory, filename), json(value), { mode: 0o600 });
    return { manifest, deployment, artifact, files };
  };
  const originalCollection = path.join(temporary, 'original-collection');
  const old = buildRelease('DMXWebpRenderer', path.join(originalCollection, 'renderer'), previous, 10, 'https://wip.lil.org/dmx/cards/1.webp');
  const original = buildRelease('TarotCards', originalCollection, predicted, 11, 'https://wip.lil.org/dmx/cards/1.webp', old);
  const rendererDirectory = path.join(temporary, 'new-renderer');
  const replacementImage = publication
    ? JSON.parse(fs.readFileSync(path.join(metadataDirectory, 'collection.json'), 'utf8')).image : COLLECTION_IMAGE;
  const replacement = buildRelease(rendererName, rendererDirectory, next, 20, replacementImage);
  const releases = [original, replacement];
  const methods = [];
  const publicReads = new Set();
  process.env.ETHEREUM_TAROT_MAINNET_RPC_URL = 'https://rpc.example.invalid';
  const getters = Object.fromEntries(Object.entries({ 'owner()': ['address', owner], 'pendingOwner()': ['address', ZERO],
    'renderer()': ['address', previous], 'quoteSigner()': ['address', signer], 'mintingPaused()': ['bool', false],
    'redemptionsPaused()': ['bool', true], 'name()': ['string', 'divination machina x'], 'symbol()': ['string', 'DMX'],
    'MAX_TOKEN_ID()': ['uint256', 2000775], 'contractURI()': ['string', uri('https://wip.lil.org/dmx/cards/1.webp')],
  }).map(([signature, [type, value]]) => [encodeCall(signature, [], []), encodeAbi([type], [value])]));
  globalThis.fetch = async (_url, init) => {
    if (String(_url).startsWith('https://cdn.mons.shop/dmx/')) {
      publicReads.add(_url);
      return new Response(fs.readFileSync(path.join(metadataDirectory, new URL(_url).pathname.split('/').pop())),
        { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
          'access-control-allow-origin': '*' } });
    }
    const { method, params } = JSON.parse(init.body); methods.push(method);
    let result;
    if (method === 'eth_chainId') result = '0x1';
    else if (method === 'eth_getTransactionCount') result = '0x7';
    else if (method === 'eth_getBalance') result = '0xde0b6b3a7640000';
    else if (method === 'eth_gasPrice') result = '0x3e8';
    else if (method === 'eth_estimateGas') result = '0xea60';
    else if (method === 'eth_getCode') result = (params[0] === predicted ? original : replacement).artifact.deployedBytecode.object;
    else if (method === 'eth_getBlockByNumber') {
      const release = releases.find(value => '0x' + value.deployment.deploymentBlock.toString(16) === params[0]);
      result = { number: release ? params[0] : '0x64', hash: release?.deployment.deploymentBlockHash ?? blockHash, baseFeePerGas: '0x3e8' };
    } else if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
      const release = releases.find(value => value.deployment.transactionHash === params[0]);
      result = { status: '0x1', from: owner, to: null, blockHash: release.deployment.deploymentBlockHash,
        blockNumber: '0x' + release.deployment.deploymentBlock.toString(16), chainId: '0x1', value: '0x0',
        contractAddress: release.manifest.contractAddress, input: release.manifest.creationCode };
    } else if (method === 'eth_call') {
      const request = params[0];
      if (request.to === next) result = request.data.startsWith('0x01ffc9a7') ? encodeAbi(['bool'], [true])
        : encodeAbi(['string'], [rendererName === 'DMXOffchainRenderer' ? OFFCHAIN_COLLECTION_URI : uri(COLLECTION_IMAGE)]);
      else result = request.data === encodeCall('setRenderer(address)', ['address'], [next]) ? '0x' : getters[request.data];
    } else throw new Error('Unexpected integration RPC: ' + method);
    assert.notEqual(result, undefined, 'A mocked RPC result must exist');
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  };
  const directory = path.join(temporary, 'activation');
  const args = ['prepare', '--network', 'mainnet', '--directory', directory, '--collection-directory', originalCollection,
    '--renderer-directory', rendererDirectory, '--maximum-fee-wei', cap];
  if (!publication) {
    const predictedAddress = mainnetPin().controller;
    const candidate = path.join(temporary, 'predicted-address.json');
    fs.writeFileSync(candidate, JSON.stringify({chainId: 1, controller: predictedAddress}));
    for (const [index, evidence] of [predictedAddress, candidate].entries()) {
      const attempt = [...args];
      const target = path.join(temporary, 'unverified-controller-' + index);
      attempt[attempt.indexOf('--directory') + 1] = target;
      await assert.rejects(main([...attempt, '--controller-evidence', evidence]));
      assert.equal(fs.existsSync(path.join(target, 'manifest.json')), false);
    }
  }
  const result = await main(args);
  assert.equal(result.collection, predicted);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.nextRenderer, next);
  assert.equal(manifest.previousRenderer, previous);
  assert.equal(manifest.expectedCollectionImage, replacementImage);
  assert.equal(fs.statSync(path.join(directory, 'manifest.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'collection/manifest.json'), 'utf8')), original.manifest);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'renderer/manifest.json'), 'utf8')), replacement.manifest);
  if (publication) {
    assert.equal(publicReads.size, publication.objectCount);
    assert.equal(manifest.collectionMetadataBase64, fs.readFileSync(path.join(metadataDirectory, 'collection.json')).toString('base64'));
    assert.equal(manifest.metadataManifestSha256, pins.metadataManifestSha256);
    assert.equal(manifest.collectionMetadataSha256, pins.collectionMetadataSha256);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'renderer/publication-manifest.json'), 'utf8')), publication);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'renderer/publication-verification.json'), 'utf8')), verification);
  }
  assert.deepEqual(await main(args), result);
  if (publication) {
    const workingFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => String(url).endsWith('/1.json')
      ? new Response('missing', { status: 404 }) : workingFetch(url, init);
    await assert.rejects(main(args), /metadata headers failed/);
    globalThis.fetch = workingFetch;
    publicReads.clear();
    const archived = ['verify', '--historical', '--network', 'mainnet', '--directory', directory, '--collection-metadata'];
    await assert.rejects(main([...archived, path.join(metadataDirectory, '1.json')]), /content hash differs/);
    await assert.rejects(main([...archived, path.join(metadataDirectory, 'collection.json')]), /Sign and journal/);
    assert.equal(publicReads.size, 0);
  }
  assert.equal(methods.includes('eth_sendRawTransaction'), false);
  await withMetadataLock(path.join(directory, 'operation.lock'), () => assert.rejects(main(args), /Another metadata operation/));
  await assert.rejects(main(['verify', '--network', 'sepolia', '--directory', directory]));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(originalCollection, 'manifest.json'), 'utf8')), original.manifest);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(rendererDirectory, 'manifest.json'), 'utf8')), replacement.manifest);
});
}
