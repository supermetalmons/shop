import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decryptAllocatorKey, encryptAllocatorKey, fundAllocator, provisionAllocatorSecret,
  validateFundingAttempt, verifyAllocatorWithCast, withPasswordDescriptor } from './allocator.mjs';
import { abandonNativePurchase, replacementJournal, requireSettledFunding, requireSettledRedemptions } from './adminNonce.mjs';
import { releaseReservesNonce, withRedemptionNonce } from './releaseNonce.mjs';
import { admin, root } from './sepolia.mjs';

const privateKey = '0x' + '11'.repeat(32);
const account = privateKeyToAccount(privateKey);
const address = account.address.toLowerCase();
const recipient = '0x' + '22'.repeat(20);
const target = '20000000000000000';

function testDirectory(t) {
  mkdirSync(resolve(root, '.cache'), {recursive: true});
  const directory = mkdtempSync(resolve(root, '.cache/dmx-allocator-test-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

test('encrypted V3 keystore interoperates with Cast using an unlinked password descriptor', t => {
  const directory = testDirectory(t);
  const password = Buffer.from('known-throwaway-keystore-password');
  const key = Buffer.from(privateKey.slice(2), 'hex');
  const encrypted = encryptAllocatorKey(key, password);
  const keystore = resolve(directory, 'throwaway-keystore');
  writeFileSync(keystore, JSON.stringify(encrypted), {mode: 0o600});
  assert.equal(JSON.stringify(encrypted).includes(privateKey.slice(2)), false);
  const decrypted = decryptAllocatorKey(encrypted, password);
  assert.deepEqual(decrypted, key);
  decrypted.fill(0);
  withPasswordDescriptor(directory, password, fd => {
    assert.deepEqual(readdirSync(directory), ['throwaway-keystore']);
    verifyAllocatorWithCast(keystore, fd, address);
  });
  assert.deepEqual(readdirSync(directory), ['throwaway-keystore']);
  key.fill(0);
  password.fill(0);
});

test('keystore rejects wrong password, address substitution, and excessive KDF parameters', () => {
  const password = Buffer.from('known-throwaway-keystore-password');
  const key = Buffer.from(privateKey.slice(2), 'hex');
  const encrypted = encryptAllocatorKey(key, password);
  assert.throws(() => decryptAllocatorKey(encrypted, Buffer.from('incorrect')), /unlock/);
  assert.throws(() => decryptAllocatorKey({...encrypted, address: recipient.slice(2)}, password), /address mismatch/);
  const excessive = structuredClone(encrypted);
  excessive.crypto.kdfparams.n = 2 ** 30;
  assert.throws(() => decryptAllocatorKey(excessive, password), /KDF/);
  key.fill(0);
  password.fill(0);
});

test('secret provisioning sends exactly one secret through stdin and never through arguments', async t => {
  const directory = testDirectory(t);
  const password = Buffer.from('known-throwaway-keystore-password');
  const key = Buffer.from(privateKey.slice(2), 'hex');
  const keystore = resolve(directory, 'throwaway-keystore');
  writeFileSync(keystore, JSON.stringify(encryptAllocatorKey(key, password)), {mode: 0o600});
  let sent = 0;
  let payload;
  const result = await withPasswordDescriptor(directory, password, fd =>
    provisionAllocatorSecret({keystore, address}, fd, (_command, args, {env, stdio}) => {
      ++sent;
      assert.equal(args[0], resolve(root, 'node_modules/cf/bin/cf'));
      assert.deepEqual(args.slice(1), ['workers', 'secrets', 'update', 'ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET', '--worker', 'mons-shop-api', '--type', 'secret_text']);
      assert.ok(!args.some(value => value.includes(privateKey) || value.includes(password.toString())));
      assert.equal(env.CI, 'true');
      assert.deepEqual(stdio, ['pipe', 'ignore', 'ignore']);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdin.on('data', input => {assert.equal(input.toString(), privateKey); payload = input;});
      child.stdin.on('end', () => child.emit('close', 0, null));
      return child;
    }));
  assert.equal(result.provisioned, true);
  assert.equal(result.address, address);
  assert.ok(payload.every(byte => byte === 0));
  assert.equal(sent, 1);
  assert.deepEqual(readdirSync(directory), ['throwaway-keystore']);
  key.fill(0);
  password.fill(0);
});

test('cancelling allocator provisioning drains the silent child and cleans its workspace and lock', {skip: process.platform === 'win32'}, async t => {
  const directory = testDirectory(t);
  const keystore = resolve(directory, 'keystore.json');
  writeFileSync(keystore, JSON.stringify(encryptAllocatorKey(Buffer.from(privateKey.slice(2), 'hex'), Buffer.from('fixture'))), {mode: 0o600});
  writeFileSync(resolve(directory, 'mock-cf.mjs'), `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let length = 0;
for await (const chunk of process.stdin) length += chunk.length;
if (length !== 66) throw new Error('Expected a hex key on stdin');
process.on('SIGTERM', () => {writeFileSync(join(process.env.FIXTURE, 'stopped'), 'yes'); process.exit(0);});
console.log('private child stdout'); console.error('private child stderr');
writeFileSync(join(process.env.FIXTURE, 'ready'), JSON.stringify({cwd:process.cwd(), pid:process.pid}));
setInterval(() => {}, 60000);`);
  writeFileSync(resolve(directory, 'provision.mjs'), `
import { provisionAllocatorSecret, withPasswordDescriptor } from ${JSON.stringify(new URL('./allocator.mjs', import.meta.url).href)};
import { withMetadataLock } from ${JSON.stringify(new URL('../ethereum-metadata/lock.ts', import.meta.url).href)};
import { spawn } from 'node:child_process';
const start = (file, _args, options) => spawn(file, [${JSON.stringify(resolve(directory, 'mock-cf.mjs'))}], options);
try {
  await withMetadataLock('operation.lock', async () => withPasswordDescriptor('.', Buffer.from('fixture'),
    fd => provisionAllocatorSecret({address:${JSON.stringify(address)}, keystore:'keystore.json'}, fd, start)));
} catch (error) {console.error(error.message); process.exitCode = error.exitCode ?? 1;}`);
  const operator = spawn(process.execPath, ['provision.mjs'], {cwd: directory,
    env: {PATH: process.env.PATH, HOME: directory, FIXTURE: directory}});
  let output = '';
  operator.stdout.on('data', data => {output += data;});
  operator.stderr.on('data', data => {output += data;});
  const closed = once(operator, 'close');
  const ready = resolve(directory, 'ready');
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(ready) && operator.exitCode === null && Date.now() < deadline) await delay(25);
    assert.ok(existsSync(ready), output);
    operator.kill('SIGTERM');
    assert.deepEqual(await Promise.race([closed, delay(10000, 'timeout', {ref:false})]), [143, null], output);
    assert.equal(existsSync(JSON.parse(readFileSync(ready)).cwd), false);
    assert.equal(existsSync(resolve(directory, 'operation.lock')), false);
    assert.ok(existsSync(resolve(directory, 'stopped')));
    assert.doesNotMatch(output, /private child std/);
  } finally {
    if (operator.exitCode === null && operator.signalCode === null) operator.kill('SIGKILL');
    if (existsSync(ready) && !existsSync(resolve(directory, 'stopped'))) {
      try {process.kill(JSON.parse(readFileSync(ready)).pid, 'SIGKILL');}
      catch (error) {if (error.code !== 'ESRCH') throw error;}
    }
  }
});

function memoryJournal() {
  const records = new Map();
  return {records, has: name => records.has(name), record: name => structuredClone(records.get(name)), save: (name, value) => {
    if (records.has(name)) assert.deepEqual(records.get(name), value);
    else records.set(name, structuredClone(value));
  }};
}

test('custom redemption journals reserve the signed Sepolia administrator nonce through finality', async t => {
  const directory = testDirectory(t);
  let finalized = 4;
  const client = {getTransactionCount: async params => {
    assert.deepEqual(params, {address, blockTag:'finalized'});
    return finalized;
  }};
  const check = (throughNonce, ownHash) => requireSettledRedemptions(client, throughNonce, {directory, sender:address, ownHash});
  async function signed(path, name, nonce, chainId = 11155111, signer = account) {
    mkdirSync(path, {recursive:true, mode:0o700});
    const journal = replacementJournal(path);
    if (name === 'signed') journal.save('fees', {nonce});
    const raw = await signer.signTransaction({type:'legacy', chainId, nonce, gas:21000n, gasPrice:1n, to:recipient, value:0n});
    const hash = keccak256(raw);
    journal.save(name, {raw, hash, step:{nonce}});
    return hash;
  }
  const smoke = resolve(directory, 'custom-operation', '.retry');
  const activation = resolve(directory, 'independent-activation');
  const outside = testDirectory(t);
  await signed(outside, 'activate-signed', 15);
  symlinkSync(outside, resolve(directory, 'external-journals'), 'dir');
  await signed(resolve(directory, 'mainnet'), 'activate-signed', 12, 1);
  await signed(resolve(directory, 'other-account'), 'activate-signed', 13, 11155111, privateKeyToAccount('0x'+'33'.repeat(32)));
  mkdirSync(smoke, {recursive:true});
  replacementJournal(smoke).save('fees', {nonce:4});
  await check(Infinity);
  const first = await signed(smoke, 'signed', 4);
  const later = await signed(activation, 'activate-signed', 5);
  await assert.rejects(check(Infinity), /signed Sepolia redemption/);
  await assert.rejects(check(5, later), /signed Sepolia redemption/);
  await check(3);
  await check(4, first);
  finalized = 5;
  await assert.rejects(check(Infinity), /signed Sepolia redemption/);
  await check(5, later);
  finalized = 6;
  await check(Infinity);
});

test('redemption refuses a reserved sale or funding nonce and can resume a signed predecessor', async t => {
  const directory = testDirectory(t);
  const journal = replacementJournal(directory);
  const funding = memoryJournal();
  let finalized = 4;
  const client = {getTransactionCount: async ({blockTag}) => blockTag === 'finalized' ? finalized : 4};
  let saleNonce = 4;
  let runs = 0;
  let signedHash;
  const fence = {
    lock: async (run, rpc, through, ownHash) => {
      assert.equal(through, signedHash ? 4 : Infinity);
      assert.equal(ownHash, signedHash);
      await requireSettledFunding(rpc, [funding], admin, through);
      return run();
    },
    reserved: async (_rpc, nonce, {resumingSigned}) => {
      assert.equal(nonce, 4);
      assert.equal(resumingSigned, !!signedHash);
      return nonce >= saleNonce || !resumingSigned;
    }
  };
  const run = () => withRedemptionNonce(client, directory, 'activate-signed', () => ++runs, fence);
  await assert.rejects(run(), /replacement or native purchase/);
  funding.save('funding', {chainId:11155111, admin, nonce:5});
  funding.save('funding-signed', {});
  await assert.rejects(run(), /signed operator funding/);
  const raw = await account.signTransaction({type:'legacy', chainId:11155111, nonce:4, gas:21000n, gasPrice:1n, to:recipient, value:0n});
  signedHash = keccak256(raw);
  journal.save('activate-signed', {raw, hash:signedHash, step:{nonce:4}});
  await assert.rejects(run(), /replacement or native purchase/);
  assert.equal(runs, 0);
  saleNonce = 5;
  assert.equal(await run(), 1);
  saleNonce = 4;
  finalized = 5;
  assert.equal(await run(), 2);
});

test('other admin writers wait for signed funding and funding waits for finalized release and purchase nonces', async () => {
  const release = memoryJournal(), purchase = memoryJournal(), funding = memoryJournal();
  const tx = '0x' + 'ab'.repeat(32), blockHash = '0x' + 'cd'.repeat(32);
  let height = 39n, count = 6, canonical = blockHash;
  const client = {
    getBlock: async ({blockTag, blockNumber}) => ({number:blockTag ? height : blockNumber, hash:canonical}),
    getTransactionCount: async () => count,
    request: async () => ({transactionHash:tx, blockNumber:'0x28', blockHash, status:'0x1', from:admin, to:recipient,
      effectiveGasPrice:'0x1', gasUsed:'0x5208'}),
  };
  release.save('source', {chainId:11155111, admin, startNonce:1});
  release.save('open-verified', {hash:tx, nonce:6, block:40, blockHash, gasUsed:21000, feeWei:'21000'});
  release.save('open-signed', {hash:tx, step:{nonce:6, to:recipient, gasPrice:'1', gasLimit:'21000'}});
  const reserved = (nonce, resumingSigned = false) => releaseReservesNonce(client, nonce, {release, purchase, resumingSigned});
  assert.equal(await reserved(7), true);
  assert.equal(await reserved(0), true);
  assert.equal(await reserved(0, true), false);
  assert.equal(await reserved(1, true), true);
  height = 42n;
  canonical = '0x' + 'ee'.repeat(32);
  assert.equal(await reserved(7), true);
  canonical = blockHash;
  count = 7;
  assert.equal(await reserved(6), true);
  assert.equal(await reserved(7), false);
  count = 6;
  assert.equal(await reserved(7), true);
  count = 7;
  purchase.save('purchase', {chainId:11155111, admin, nonce:7, block:42, blockHash});
  assert.equal(await reserved(7), true);
  assert.equal(await reserved(8), true);
  count = 8;
  assert.equal(await reserved(8), false);
  purchase.records.get('purchase').blockHash = '0x' + '99'.repeat(32);
  count = 7;
  assert.equal(await reserved(7), false);
  assert.ok(purchase.has('purchase-superseded'));
  purchase.save('purchase-2', {chainId:11155111, admin, nonce:7, block:42, blockHash});
  assert.equal(await reserved(7), true);
  await abandonNativePurchase(purchase);
  assert.equal(await reserved(7), false);
  count = 8;
  funding.save('funding', {chainId:11155111, admin, nonce:8});
  await requireSettledFunding(client, [funding]);
  funding.save('funding-signed', {hash:tx});
  await assert.rejects(requireSettledFunding(client, [funding]), /signed operator funding/);
  count = 9;
  await requireSettledFunding(client, [funding]);
});

test('a signed predecessor can resume after a reorg without unlocking a later reservation', async () => {
  const release = memoryJournal(), purchase = memoryJournal(), funding = memoryJournal();
  const client = {
    getBlock: async () => ({number:14n, hash:'0x'+'ab'.repeat(32)}),
    getTransactionCount: async () => 4,
  };
  purchase.save('purchase', {chainId:11155111,admin,nonce:5,block:14,blockHash:'0x'+'ab'.repeat(32)});
  const reserved = (nonce,resumingSigned) => releaseReservesNonce(client,nonce,{release,purchase,resumingSigned});
  assert.equal(await reserved(4,true),false);
  assert.equal(await reserved(4,false),true);
  assert.equal(await reserved(5,true),true);
  assert.equal(await reserved(6,true),true);
  funding.save('funding',{chainId:11155111,admin,nonce:5});
  funding.save('funding-signed',{hash:'0x'+'ef'.repeat(32)});
  await requireSettledFunding(client,[funding],admin,4);
  await assert.rejects(requireSettledFunding(client,[funding],admin,5),/signed operator funding/);
  await assert.rejects(requireSettledFunding(client,[funding],admin,6),/signed operator funding/);
});

function fundingFixture(journal = memoryJournal(), nonce = 20) {
  let mined = false;
  let finalizedHeight = 80n;
  let alreadyFunded = false;
  let signCount = 0;
  let broadcastCount = 0;
  let sent;
  const blockHash = number => '0x' + number.toString(16).padStart(64, '0');
  const client = {
    getChainId: async () => 11155111,
    getCode: async () => undefined,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? finalizedHeight : 103n);
      return {number, hash: blockHash(number), baseFeePerGas: 1n};
    },
    getBalance: async ({address: targetAddress, blockNumber, blockTag}) => targetAddress === address ? 10n ** 18n :
      alreadyFunded || mined && (blockTag === 'latest' || blockNumber >= 100n) ? BigInt(target) : 0n,
    getTransactionCount: async ({blockNumber}) => mined && (blockNumber === undefined || blockNumber >= 100n) ? nonce + 1 : nonce,
    estimateGas: async () => 21_000n,
    getGasPrice: async () => 1000n,
    call: async () => ({data: '0x'}),
    request: async ({params}) => mined && params[0] === sent.hash ? {transactionHash: sent.hash, blockNumber: '0x64', blockHash: blockHash(100n),
      status: '0x1', from: address, to: recipient, gasUsed: '0x5208', effectiveGasPrice: '0x' + BigInt(sent.step.gasPrice).toString(16)} : null,
  };
  const options = {client, journal, profile: {address: recipient}, fundingAdmin: address,
    replacementPrepared: () => false,
    sign: async step => {
      ++signCount;
      return account.signTransaction({type: 'legacy', chainId: 11155111, nonce: step.nonce, to: step.to,
        value: BigInt(step.value), data: '0x', gas: BigInt(step.gasLimit), gasPrice: BigInt(step.gasPrice)});
    },
    wait: async (_client, [attempt], {beforeBroadcast}) => {
      if (!mined) {
        await beforeBroadcast();
        ++broadcastCount;
        sent = attempt;
        assert.ok([...journal.records].some(([name, value]) => name.endsWith('-signed') && value.raw === attempt.raw),
          'signed bytes must be durable before broadcast');
        mined = true;
      }
    },
  };
  return {options, journal, finalize: () => {finalizedHeight = 101n;}, prefunded: () => {alreadyFunded = true;},
    counts: () => ({signCount, broadcastCount})};
}

test('funding freezes and persists one transfer, waits for finality, and never funds twice', async () => {
  const fixture = fundingFixture();
  const pending = await fundAllocator(fixture.options);
  assert.equal(pending.pendingFinality, true);
  assert.equal(pending.funded, false);
  assert.equal(fixture.journal.record('funding').value, target);
  fixture.finalize();
  const complete = await fundAllocator(fixture.options);
  assert.equal(complete.funded, true);
  assert.deepEqual(await fundAllocator(fixture.options), complete);
  assert.deepEqual(fixture.counts(), {signCount: 1, broadcastCount: 1});
});

test('resuming a funding predecessor uses its original signed bytes under a later purchase reservation', async () => {
  const fixture = fundingFixture();
  await assert.rejects(fundAllocator({...fixture.options, wait: async () => {throw new Error('Interrupted before publication');}}),
    /Interrupted before publication/);
  const signed = fixture.journal.record('funding-signed');
  const purchase = memoryJournal(), release = memoryJournal();
  purchase.save('purchase', {chainId:11155111, admin, nonce:signed.step.nonce + 1, block:80, blockHash:'0x'+(80).toString(16).padStart(64,'0')});
  const options = {...fixture.options, replacementPrepared: (nonce, resumingSigned) =>
    releaseReservesNonce(fixture.options.client, nonce, {release, purchase, resumingSigned})};
  assert.equal((await fundAllocator(options)).pendingFinality, true);
  fixture.finalize();
  assert.equal((await fundAllocator(options)).funded, true);
  assert.deepEqual(fixture.journal.record('funding-signed'), signed);
  assert.deepEqual(fixture.counts(), {signCount:1, broadcastCount:1});
});

test('a finalized prefunded operator needs no administrator transaction', async () => {
  const fixture = fundingFixture();
  fixture.prefunded();
  fixture.options.replacementPrepared = () => true;
  assert.equal((await fundAllocator(fixture.options)).alreadyFunded, true);
  assert.equal((await fundAllocator(fixture.options)).funded, true);
  assert.deepEqual(fixture.counts(), {signCount: 0, broadcastCount: 0});
});

test('new funding is refused after replacement nonces are frozen', async () => {
  const fixture = fundingFixture();
  fixture.options.replacementPrepared = () => true;
  await assert.rejects(fundAllocator(fixture.options), /before freezing replacement/);
  assert.equal(fixture.journal.has('funding-signed'), false);
  assert.deepEqual(fixture.counts(), {signCount: 0, broadcastCount: 0});
});

test('funding signature verification rejects altered value, target, chain, sender, nonce, data and fees', async () => {
  const fixture = fundingFixture();
  await fundAllocator(fixture.options);
  const plan = fixture.journal.record('funding');
  const attempt = fixture.journal.record('funding-signed');
  await validateFundingAttempt(attempt, plan);
  for (const mutation of [{value: 1n}, {to: address}, {chainId: 1}, {nonce: 21}, {data: '0x01'}, {gasPrice: 1n}]) {
    const raw = await account.signTransaction({type: 'legacy', chainId: 11155111, nonce: plan.nonce, to: recipient,
      value: BigInt(plan.value), data: '0x', gas: BigInt(plan.fees.gasLimit), gasPrice: BigInt(plan.fees.gasPrice), ...mutation});
    await assert.rejects(validateFundingAttempt({...attempt, raw, hash: keccak256(raw)}, plan));
  }
  await assert.rejects(validateFundingAttempt(attempt, {...plan, admin: recipient}));
});

test('a depleted sponsor starts a new funding round and reuses its signed attempt after interruption', async () => {
  const first = fundingFixture();
  await fundAllocator(first.options);
  first.finalize();
  await fundAllocator(first.options);
  const original = first.journal.record('funding-signed');
  const next = fundingFixture(first.journal, 21);
  assert.equal((await fundAllocator(next.options)).pendingFinality, true);
  assert.equal(first.journal.record('funding-2').nonce, 21);
  assert.deepEqual(first.journal.record('funding-signed'), original);
  assert.notEqual(first.journal.record('funding-2-signed').hash, original.hash);
  next.finalize();
  assert.equal((await fundAllocator(next.options)).funded, true);
  assert.equal((await fundAllocator(next.options)).funded, true);
  assert.deepEqual(next.counts(), {signCount: 1, broadcastCount: 1});
});

test('legacy prefunded rounds recheck current and finalized balances', async () => {
  const fixture = fundingFixture();
  fixture.journal.save('funding', {version: 1, chainId: 11155111, admin: address, recipient,
    targetBalanceWei: target, alreadyFunded: true, block: 42, blockHash: '0x' + '00'.repeat(32)});
  assert.equal((await fundAllocator(fixture.options)).pendingFinality, true);
  assert.equal(fixture.journal.record('funding-2').value, target);
});

test('an unfinished round for the other operator reserves the administrator nonce across restarts', async () => {
  const pending = fundingFixture();
  await fundAllocator(pending.options);
  const other = fundingFixture();
  other.options.otherJournal = pending.journal;
  await assert.rejects(fundAllocator(other.options), /other operator funding round/);
  assert.equal(other.journal.has('funding'), false);
  pending.finalize();
  await fundAllocator(pending.options);
  assert.equal((await fundAllocator(other.options)).pendingFinality, true);
});

for (const resuming of [false, true]) test(`an unsigned peer draft releases its nonce (resuming=${resuming})`, async () => {
  const stalled = fundingFixture();
  await assert.rejects(fundAllocator({...stalled.options, profile: {address: '0x' + '33'.repeat(20)},
    sign: async () => { throw new Error('signer interrupted'); }}), /signer interrupted/);
  const first = fundingFixture();
  if (resuming) await fundAllocator(first.options);
  first.options.otherJournal = stalled.journal;
  assert.equal((await fundAllocator(first.options)).pendingFinality, true);
  assert.equal(stalled.journal.has('funding-superseded'), true);
  assert.equal(stalled.journal.has('funding-signed'), false);
  assert.deepEqual(first.counts(), {signCount: 1, broadcastCount: 1});
  first.finalize();
  assert.equal((await fundAllocator(first.options)).funded, true);
});

test('a stale unsigned funding round is requoted with a fresh balance and administrator nonce', async () => {
  const fixture = fundingFixture();
  await assert.rejects(fundAllocator({...fixture.options, sign: async () => {throw new Error('signer interrupted');}}), /signer interrupted/);
  const draft = fixture.journal.record('funding');
  assert.equal(fixture.journal.has('funding-signed'), false);
  const resumed = fundingFixture(fixture.journal, draft.nonce + 1);
  const balance = resumed.options.client.getBalance;
  resumed.options.client.getBalance = async input => input.address === recipient && !resumed.counts().broadcastCount ? 99n : balance(input);
  assert.equal((await fundAllocator(resumed.options)).pendingFinality, true);
  assert.equal(fixture.journal.record('funding-superseded').nonce, draft.nonce);
  assert.equal(fixture.journal.record('funding-2').nonce, draft.nonce + 1);
  assert.equal(fixture.journal.record('funding-2').value, (BigInt(target) - 99n).toString());
});

for (const resume of ['loser', 'next top-up']) {
  test('a finalized competing funding payment releases both journals on ' + resume, async () => {
    const winner = fundingFixture();
    await fundAllocator(winner.options);
    const winning = winner.journal.record('funding-signed');
    const loser = memoryJournal();
    const unpaid = '0x' + '33'.repeat(20);
    const plan = {...winner.journal.record('funding'), recipient: unpaid};
    const step = {...winning.step, to: unpaid};
    const raw = await winner.options.sign(step);
    const attempt = {step, raw, hash: keccak256(raw)};
    loser.save('funding', plan);
    loser.save('funding-signed', attempt);

    const client = winner.options.client;
    const getBlock = client.getBlock;
    client.getBlock = async options => {
      const block = await getBlock(options);
      return {...block, transactions: block.number === 100n ? [winning.hash] : []};
    };
    client.getTransaction = async ({hash}) => {
      assert.equal(hash, winning.hash);
      return {hash, from: address, nonce: plan.nonce, blockHash: (await getBlock({blockNumber: 100n})).hash};
    };
    const getBalance = client.getBalance;
    client.getBalance = async args => args.address === unpaid ? 0n : getBalance(args);
    const loserOptions = {...winner.options, otherJournal: winner.journal, journal: loser, profile: {address: unpaid}};
    await assert.rejects(fundAllocator(loserOptions), /Conflicting administrator nonce/);
    assert.equal(loser.has('funding-complete'), false);
    winner.finalize();
    await fundAllocator(winner.options);

    if (resume === 'loser') {
      assert.equal((await fundAllocator(loserOptions)).outcome, 'displaced');
    } else {
      client.getBalance = async args => args.address === recipient ? 0n : args.address === unpaid ? 0n : getBalance(args);
      await assert.rejects(fundAllocator({...winner.options, otherJournal: loser, sign: async () => {
        throw new Error('stop before signing the top-up');
      }}), /stop before signing the top-up/);
      assert.equal(winner.journal.record('funding-2').nonce, plan.nonce + 1);
    }
    const recorded = loser.record('funding-complete');
    assert.equal(recorded.transactionHash, winning.hash);
    assert.equal(recorded.originalTransactionHash, attempt.hash);
    assert.equal(recorded.nonce, plan.nonce);
    assert.equal(recorded.funded, false);
    assert.deepEqual(loser.record('funding-signed'), attempt);
    assert.equal(winner.counts().broadcastCount, 1);
  });
}

function movingBalanceFixture(finalized, latest) {
  const fixture = fundingFixture();
  const balances = {finalized, latest};
  const getBalance = fixture.options.client.getBalance;
  fixture.options.client.getBalance = input => input.address === recipient
    ? (input.blockTag === 'latest' ? balances.latest : balances.finalized)
    : getBalance(input);
  fixture.options.targetBalanceWei = '100';
  return {...fixture, balances};
}

for (const [finalized, latest] of [[40n, 25n], [25n, 40n]]) {
  test(`a busy sponsor can receive the smaller safe top-up (finalized=${finalized}, latest=${latest})`, async () => {
    const fixture = movingBalanceFixture(finalized, latest);
    const estimateGas = fixture.options.client.estimateGas;
    fixture.options.client.estimateGas = async request => {
      assert.equal(request.value, 60n);
      fixture.balances.finalized = 32n;
      fixture.balances.latest = 18n;
      return estimateGas(request);
    };
    assert.equal((await fundAllocator(fixture.options)).pendingFinality, true);
    const plan = fixture.journal.record('funding');
    assert.equal(plan.value, '60');
    assert.equal(plan.baselineBalanceWei, '40');
    assert.equal(plan.finalizedBalanceWei, String(finalized));
    assert.equal(plan.latestBalanceWei, String(latest));
    assert.equal(fixture.journal.has('funding-superseded'), false);
    assert.deepEqual(fixture.counts(), {signCount: 1, broadcastCount: 1});
  });
}

test('an intervening deposit reduces the unsigned amount without losing the original plan or nonce', async () => {
  const fixture = movingBalanceFixture(20n, 10n);
  fixture.options.client.estimateGas = async ({value}) => {
    assert.equal(value, 80n);
    fixture.balances.latest = 55n;
    return 21_000n;
  };
  await fundAllocator(fixture.options);
  assert.equal(fixture.journal.record('funding').value, '80');
  assert.equal(fixture.journal.has('funding-signed'), false);
  assert.equal(fixture.journal.record('funding-superseded').nonce, 20);
  const next = fixture.journal.record('funding-2');
  assert.equal(next.nonce, 20);
  assert.equal(next.value, '45');
  assert.equal(fixture.journal.record('funding-2-signed').step.value, '45');
  assert.deepEqual(fixture.counts(), {signCount: 1, broadcastCount: 1});
});

for (const [finalized, latest] of [[100n, 80n], [80n, 102n]]) {
  test(`one view at target defers funding without occupying the sender nonce (finalized=${finalized}, latest=${latest})`, async () => {
    const fixture = movingBalanceFixture(finalized, latest);
    fixture.options.replacementPrepared = () => true;
    const result = await fundAllocator(fixture.options);
    assert.equal(result.funded, false);
    assert.equal(result.pendingFinality, true);
    assert.equal(result.finalizedBalanceWei, String(finalized));
    assert.equal(result.latestBalanceWei, String(latest));
    assert.equal(fixture.journal.has('funding'), false);
    assert.deepEqual(fixture.counts(), {signCount: 0, broadcastCount: 0});
    fixture.balances.finalized = 90n;
    fixture.balances.latest = 91n;
    fixture.options.replacementPrepared = () => false;
    await fundAllocator(fixture.options);
    assert.equal(fixture.journal.record('funding-signed').step.value, '9');
  });
}

test('a target-reaching deposit between planning and signing prevents broadcast', async () => {
  const fixture = movingBalanceFixture(45n, 40n);
  fixture.options.client.estimateGas = async () => {
    fixture.balances.latest = 110n;
    return 21_000n;
  };
  const result = await fundAllocator(fixture.options);
  assert.equal(result.pendingFinality, true);
  assert.equal(result.funded, false);
  assert.ok(fixture.journal.has('funding-superseded'));
  assert.ok(!fixture.journal.has('funding-signed'));
  fixture.balances.finalized = 110n;
  assert.equal((await fundAllocator(fixture.options)).funded, true);
  assert.deepEqual(fixture.counts(), {signCount: 0, broadcastCount: 0});
});

test('a finalized funding transaction preserves its signed journal when balance confirmation takes longer', async () => {
  const fixture = movingBalanceFixture(70n, 75n);
  await fundAllocator(fixture.options);
  const frozen = fixture.journal.record('funding-signed');
  fixture.finalize();
  fixture.balances.finalized = 96n;
  fixture.balances.latest = 108n;
  const completed = await fundAllocator(fixture.options);
  assert.equal(completed.transactionHash, frozen.hash);
  assert.equal(completed.funded, false);
  assert.equal(completed.pendingFinality, true);
  assert.ok(fixture.journal.has('funding-complete'));
  assert.equal((await fundAllocator(fixture.options)).pendingFinality, true);
  fixture.balances.finalized = 108n;
  const ready = await fundAllocator(fixture.options);
  assert.equal(ready.funded, true);
  assert.notEqual(ready.pendingFinality, true);
  assert.deepEqual(fixture.journal.record('funding-signed'), frozen);
  assert.equal(fixture.journal.has('funding-2'), false);
  assert.deepEqual(fixture.counts(), {signCount: 1, broadcastCount: 1});
});
