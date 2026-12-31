import assert from 'node:assert/strict';
import test, {mock} from 'node:test';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {signMainnetAdmin, signSepoliaAdmin} from './signing.mjs';
import {keccak256, toHex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {mainnetFeeQuote, mainnetTransactionFees, rpcTransaction, validateMainnetRaw,
  verifyMainnetAttempt, runMainnetTransaction, checkMainnetOffer} from './mainnet-transactions.mjs';
import {safeMainnetFailure} from './mainnet-state.mjs';
import {waitForWinner} from './releaseRecovery.mjs';

const account = privateKeyToAccount(`0x${'ab'.repeat(32)}`);
const admin = account.address.toLowerCase();
const destination = `0x${'cd'.repeat(20)}`;
const data = '0x12345678';
const hashAt = n => toHex(n, {size: 32});
const fields = {chainId: 1, type: 'eip1559', nonce: 3, to: destination, value: 19n, data,
  gas: 50_000n, maxFeePerGas: 200n, maxPriorityFeePerGas: 2n};
const step = {to: destination, nonce: 3, value: '19', dataHash: keccak256(data), gasLimit: '50000',
  maxFeePerGas: '200', maxPriorityFeePerGas: '2', maximumFeeWei: '10000000'};
const signed = async (changes = {}, wallet = account) => wallet.signTransaction({...fields, ...changes});
const originalRaw = await signed();
const attempt = {admin, step, raw: originalRaw, hash: keccak256(originalRaw)};

function journalFixture(records = []) {
  const recordsMap = new Map(records);
  return {records: recordsMap, has: name => recordsMap.has(name), record: name => recordsMap.get(name),
    save(name, value) { assert.ok(!recordsMap.has(name), 'Journal writes must not overwrite'); recordsMap.set(name, value); }};
}

function clientFixture() {
  const state = {chainId: 1, head: 103n, finalized: 100n, latestNonce: 3, pendingNonce: 3,
    receipt: null, transaction: null, broadcasts: [], beforeCalls: 0, afterReceipt: null};
  const include = () => {
    state.receipt = {transactionHash: attempt.hash, blockNumber: '0x64', blockHash: hashAt(100n),
      from: admin, to: destination, status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x64'};
    state.transaction = {hash: attempt.hash, blockHash: hashAt(100n), blockNumber: '0x64',
      from: admin, to: destination, nonce: '0x3', value: '0x13', input: data, chainId: '0x1', type: '0x2',
      gas: toHex(fields.gas), maxFeePerGas: toHex(fields.maxFeePerGas), maxPriorityFeePerGas: toHex(fields.maxPriorityFeePerGas), accessList: []};
    state.latestNonce = state.pendingNonce = 4;
  };
  const client = {
    getChainId: async () => state.chainId,
    getBlockNumber: async () => state.head,
    getBlock: async ({blockNumber, blockTag}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? state.finalized : state.head);
      return {number, hash: hashAt(number), baseFeePerGas: 90n};
    },
    getTransactionCount: async ({blockTag}) => blockTag === 'pending' ? state.pendingNonce : state.latestNonce,
    request: async ({method}) => {
      if (method === 'eth_getTransactionReceipt') { const result = state.receipt; state.afterReceipt?.(); return result; }
      if (method === 'eth_getTransactionByHash') return state.transaction;
      throw new Error('Unexpected request ' + method);
    },
    sendRawTransaction: async ({serializedTransaction}) => {
      assert.equal(serializedTransaction, originalRaw);
      state.broadcasts.push(serializedTransaction);
      include();
      return attempt.hash;
    },
  };
  return {client, state, include};
}

test('mainnet raw validation binds every signed EIP-1559 field and signer', async () => {
  assert.equal((await validateMainnetRaw(originalRaw, admin, step, data, step.maximumFeeWei)).nonce, 3);
  for (const change of [{chainId: 11155111}, {nonce: 4}, {to: admin}, {value: 20n}, {data: '0x1234'},
    {gas: 50_001n}, {maxFeePerGas: 201n}, {maxPriorityFeePerGas: 3n},
    {accessList: [{address: destination, storageKeys: [hashAt(0n)]}]}]) {
    await assert.rejects(validateMainnetRaw(await signed(change), admin, step, data, step.maximumFeeWei));
  }
  const other = privateKeyToAccount(`0x${'ef'.repeat(32)}`);
  await assert.rejects(validateMainnetRaw(await signed({}, other), admin, step, data, step.maximumFeeWei));
  const legacy = await account.signTransaction({type: 'legacy', chainId: 1, nonce: 3, to: destination,
    value: 19n, data, gas: 50_000n, gasPrice: 200n});
  await assert.rejects(validateMainnetRaw(legacy, admin, step, data, step.maximumFeeWei));
});

test('mainnet validation applies independent fee, gas and payload-hash ceilings', async () => {
  await assert.rejects(validateMainnetRaw(originalRaw, admin, step, data, '9999999'));
  await assert.rejects(validateMainnetRaw(originalRaw, admin, step, data, step.maximumFeeWei, 49_999n));
  await assert.rejects(validateMainnetRaw(originalRaw, admin, {...step, dataHash: hashAt(1n)}, data, step.maximumFeeWei));
  await assert.rejects(validateMainnetRaw(originalRaw, admin, {...step, maximumFeeWei: '10000001'}, data, '10000001'));
  const raw = await signed({to: undefined});
  assert.equal((await validateMainnetRaw(raw, admin, {...step, to: null}, data, step.maximumFeeWei)).to, undefined);
  assert.deepEqual(rpcTransaction(admin, step, data), {from: admin, to: destination, data,
    value: '0x13', type: '0x2', nonce: '0x3', gas: '0xc350', maxFeePerGas: '0xc8', maxPriorityFeePerGas: '0x2'});
});

test('mainnet fees use the higher block base fee and bounded rounded headroom', async () => {
  const client = {getChainId: async () => 1,
    getBlock: async ({blockTag}) => ({number: 103n, hash: hashAt(103n), baseFeePerGas: blockTag === 'pending' ? 100n : 90n}),
    estimateMaxPriorityFeePerGas: async () => 2n, getGasPrice: async () => 180n};
  const quote = await mainnetFeeQuote(client);
  assert.equal(quote.maxFeePerGas, '202');
  assert.equal(mainnetTransactionFees(1001n, quote, '300000').gasLimit, '1202');
  assert.equal(mainnetTransactionFees(1001n, quote, '300000', 1100n).gasLimit, '1100');
  assert.throws(() => mainnetTransactionFees(0n, quote, '300000'));
  assert.throws(() => mainnetTransactionFees(1101n, quote, '300000', 1100n));
  assert.throws(() => mainnetTransactionFees(1001n, quote, '1'));
  await assert.rejects(mainnetFeeQuote({...client, getChainId: async () => 11155111}));
});

test('unknown or pending administrator nonces stop before signing or broadcasting', async () => {
  for (const [latestNonce, pendingNonce] of [[4,4], [3,4], [2,3]]) {
    const f = clientFixture(); Object.assign(f.state, {latestNonce, pendingNonce});
    let signedCalls = 0;
    await assert.rejects(runMainnetTransaction({client: f.client, journal: journalFixture(), name: 'deploy', admin, step, data,
      maximumFeeWei: step.maximumFeeWei, sign: async () => {signedCalls++; return originalRaw;},
      beforeSign: async () => {}, beforeBroadcast: async () => {}, timeoutMs: 0}), /nonce/);
    assert.equal(signedCalls, 0); assert.deepEqual(f.state.broadcasts, []);
  }
});

test('a resumed confirmed mainnet transaction is verified without signing or rebroadcasting', async () => {
  const f = clientFixture(); f.include();
  const journal = journalFixture([['deploy-signed', attempt]]);
  const unexpected = async () => assert.fail('Confirmed attempts do not sign or broadcast again');
  const args = {client: f.client, journal, name: 'deploy', admin, step, data, maximumFeeWei: step.maximumFeeWei,
    sign: unexpected, beforeSign: unexpected, beforeBroadcast: unexpected};
  const proof = await runMainnetTransaction(args);
  assert.equal(proof.hash, attempt.hash); assert.equal(proof.feeWei, '2100000');
  assert.deepEqual(await runMainnetTransaction(args), proof);
  assert.equal(journal.records.size, 2); assert.deepEqual(f.state.broadcasts, []);
});

test('invalid saved mainnet bytes or step data fail before network dispatch', async () => {
  for (const bad of [{...attempt, hash: hashAt(1n)}, {...attempt, step: {...step, nonce: 4}}, {...attempt, admin: destination}]) {
    const f = clientFixture();
    await assert.rejects(runMainnetTransaction({client: f.client, journal: journalFixture([['deploy-signed', bad]]),
      name: 'deploy', admin, step, data, maximumFeeWei: step.maximumFeeWei,
      sign: async () => assert.fail(), beforeSign: async () => assert.fail(), beforeBroadcast: async () => assert.fail(), timeoutMs: 0}));
    assert.deepEqual(f.state.broadcasts, []);
  }
});

test('mainnet retries only identical saved bytes and rechecks nonce after preflight', async () => {
  const f = clientFixture(); let clock = 0;
  const winner = await waitForWinner(f.client, [attempt], {address: admin, chainId: 1,
    now: () => clock, sleep: async ms => {clock += ms;}, pollMs: 1, timeoutMs: 100,
    beforeBroadcast: async () => {f.state.beforeCalls++;}});
  assert.equal(winner.attempt.hash, attempt.hash); assert.deepEqual(f.state.broadcasts, [originalRaw]);
  assert.equal(f.state.beforeCalls, 1);
  const raced = clientFixture();
  await assert.rejects(waitForWinner(raced.client, [attempt], {address: admin, chainId: 1,
    beforeBroadcast: async () => {raced.state.pendingNonce = 4;}}), /unknown transaction/);
  assert.deepEqual(raced.state.broadcasts, []);
  const wrong = clientFixture(); wrong.state.chainId = 11155111;
  await assert.rejects(waitForWinner(wrong.client, [attempt], {address: admin, chainId: 1}));
  assert.deepEqual(wrong.state.broadcasts, []);
});

test('mainnet receipt validation rejects a reverted transaction, excessive fees, and noncanonical inclusion', async () => {
  for (const change of [{status:'0x0'}, {gasUsed: toHex(50_001n)}, {effectiveGasPrice: toHex(201n)}]) {
    const f = clientFixture(); f.include(); Object.assign(f.state.receipt, change);
    await assert.rejects(verifyMainnetAttempt(f.client, [attempt]));
  }
  const f = clientFixture(); f.include(); f.state.receipt.blockHash = hashAt(999n);
  assert.equal(await verifyMainnetAttempt(f.client, [attempt]), null);
  f.state.receipt.blockHash = hashAt(100n); f.state.finalized = 99n;
  assert.equal(await verifyMainnetAttempt(f.client, [attempt], true), null);
});

test('mainnet live offer checks fee movement, balance and estimated gas before simulation', async () => {
  const f = clientFixture(); let simulations = 0;
  const client = {...f.client, estimateMaxPriorityFeePerGas: async () => 2n,
    getBalance: async () => 10_000_019n, estimateGas: async () => 40_000n,
    call: async tx => {simulations++; assert.equal(tx.to, destination); assert.equal(tx.value, 19n); return {data: '0x'};}};
  assert.deepEqual(await checkMainnetOffer(client, admin, step, data), {data:'0x'});
  assert.equal(simulations, 1);
  for (const overrides of [{getBalance: async () => 10_000_018n}, {estimateGas: async () => 50_001n},
    {estimateMaxPriorityFeePerGas: async () => 111n}, {getChainId: async () => 11155111}]) {
    await assert.rejects(checkMainnetOffer({...client,...overrides}, admin, step, data));
  }
  assert.equal(simulations, 1);
});


test('mainnet mined proof rejects contradictory transaction RPC fields', async () => {
  for (const change of [{hash:hashAt(1n)}, {chainId:'0xaa36a7'}, {type:'0x0'}, {input:'0x'}, {value:'0x14'},
    {gas:toHex(50_001n)}, {maxFeePerGas:'0xc9'}, {maxPriorityFeePerGas:'0x3'},
    {accessList:[{address:destination,storageKeys:[hashAt(0n)]}]}]) {
    const f=clientFixture(); f.include(); Object.assign(f.state.transaction,change);
    await assert.rejects(verifyMainnetAttempt(f.client,[attempt]), JSON.stringify(change));
  }
  const wrong=clientFixture(); wrong.include(); wrong.state.chainId=11155111;
  await assert.rejects(verifyMainnetAttempt(wrong.client,[attempt]));
});


test('administrator signing keeps key references external and separates EIP-1559 mainnet from legacy Sepolia', t => {
  const directory=mkdtempSync(join(tmpdir(),'dmx-signing-test-'));
  const calls=[];
  const passwords=[];
  const stub=mock.method(childProcess,'spawnSync',(command,args,options)=>{
    calls.push({command,args,options});
    if (command==='security') {
      const stdout=Buffer.from('local-test-password\n'); passwords.push(stdout); return {status:0,stdout};
    }
    assert.equal(command,'cast');
    assert.ok(args.includes('--keystore')); assert.ok(args.includes('--password-file'));
    assert.equal(args[args.indexOf('--password-file')+1],'/dev/fd/3');
    assert.equal(typeof options.stdio[3],'number');
    assert.ok(!args.some(arg=>String(arg).includes('local-test-password')));
    if (args[0]==='wallet') return {status:0,stdout:admin};
    assert.equal(args[0],'mktx'); return {status:0,stdout:originalRaw};
  });
  syncBuiltinESMExports();
  t.after(()=>{stub.mock.restore(); syncBuiltinESMExports(); rmSync(directory,{recursive:true,force:true});});
  assert.equal(signMainnetAdmin(step,data,{directory,admin}),originalRaw);
  const mainnet=calls.find(row=>row.args[0]==='mktx').args;
  assert.equal(mainnet[mainnet.indexOf('--chain')+1],'1');
  assert.equal(mainnet[mainnet.indexOf('--value')+1],'19');
  assert.equal(mainnet[mainnet.indexOf('--gas-price')+1],'200');
  assert.equal(mainnet[mainnet.indexOf('--priority-gas-price')+1],'2');
  assert.ok(!mainnet.includes('--legacy'));
  calls.length=0;
  signSepoliaAdmin({nonce:3,to:destination,gasLimit:'50000',gasPrice:'200'},data,{directory,admin});
  const sepolia=calls.find(row=>row.args[0]==='mktx').args;
  assert.equal(sepolia[sepolia.indexOf('--chain')+1],'11155111');
  assert.equal(sepolia[sepolia.indexOf('--value')+1],'0');
  assert.ok(sepolia.includes('--legacy')); assert.ok(!sepolia.includes('--priority-gas-price'));
  assert.ok(passwords.every(buffer=>buffer.every(byte=>byte===0)));
  assert.deepEqual(readdirSync(directory),[]);
});


test('mainnet mined proof rechecks canonical inclusion after transaction observation', async () => {
  const f=clientFixture(); f.include();
  let changed=false;
  const client={...f.client,
    request:async args=>{const value=await f.client.request(args); if(args.method==='eth_getTransactionByHash') changed=true; return value;},
    getBlock:async args=>{const block=await f.client.getBlock(args); return changed?{...block,hash:hashAt(999n)}:block;}};
  await assert.rejects(verifyMainnetAttempt(client,[attempt]));
});


test('mainnet signing results are validated before journaling or broadcast', async () => {
  const f=clientFixture(); const journal=journalFixture(); let before=0;
  const incorrect=await signed({value:20n});
  await assert.rejects(runMainnetTransaction({client:f.client,journal,name:'deploy',admin,step,data,
    maximumFeeWei:step.maximumFeeWei,sign:async()=>incorrect,beforeSign:async()=>{before++;},
    beforeBroadcast:async()=>assert.fail('Invalid signed bytes cannot reach prebroadcast'),timeoutMs:0}));
  assert.equal(before,1); assert.equal(journal.records.size,0); assert.deepEqual(f.state.broadcasts,[]);
});

test('mainnet failure messages redact provider endpoints and omit multiline details', () => {
  assert.equal(safeMainnetFailure(new Error('Provider https://example.com/private-key failed\nsecret detail')), 'Provider [endpoint] failed');
});
