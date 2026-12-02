import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decryptAllocatorKey, encryptAllocatorKey, fundAllocator, provisionAllocatorSecret,
  validateFundingAttempt, verifyAllocatorWithCast, withPasswordDescriptor } from './allocator.mjs';
import { root } from './sepolia.mjs';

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

test('secret provisioning sends exactly one secret through stdin and never through arguments', t => {
  const directory = testDirectory(t);
  const password = Buffer.from('known-throwaway-keystore-password');
  const key = Buffer.from(privateKey.slice(2), 'hex');
  const keystore = resolve(directory, 'throwaway-keystore');
  writeFileSync(keystore, JSON.stringify(encryptAllocatorKey(key, password)), {mode: 0o600});
  let sent = 0;
  withPasswordDescriptor(directory, password, fd => {
    const result = provisionAllocatorSecret({keystore, address}, fd, (_command, args, options) => {
      ++sent;
      assert.ok(args.includes('bulk'));
      assert.ok(!args.some(value => value.includes(privateKey) || value.includes(password.toString())));
      assert.deepEqual(JSON.parse(options.input.toString()), {ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET: privateKey});
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
      return {status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)};
    });
    assert.equal(result.provisioned, true);
    assert.equal(result.address, address);
  });
  assert.equal(sent, 1);
  assert.deepEqual(readdirSync(directory), ['throwaway-keystore']);
  key.fill(0);
  password.fill(0);
});

function memoryJournal() {
  const records = new Map();
  return {records, has: name => records.has(name), record: name => structuredClone(records.get(name)), save: (name, value) => {
    if (records.has(name)) assert.deepEqual(records.get(name), value);
    else records.set(name, structuredClone(value));
  }};
}

function fundingFixture() {
  let mined = false;
  let finalizedHeight = 80n;
  let alreadyFunded = false;
  let signCount = 0;
  let broadcastCount = 0;
  let sent;
  const blockHash = number => '0x' + number.toString(16).padStart(64, '0');
  const journal = memoryJournal();
  const client = {
    getChainId: async () => 11155111,
    getCode: async () => undefined,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? finalizedHeight : 103n);
      return {number, hash: blockHash(number), baseFeePerGas: 1n};
    },
    getBalance: async ({address: targetAddress, blockNumber, blockTag}) => targetAddress === address ? 10n ** 18n :
      alreadyFunded || mined && (blockTag === 'latest' || blockNumber >= 100n) ? BigInt(target) : 0n,
    getTransactionCount: async () => mined ? 21 : 20,
    estimateGas: async () => 21_000n,
    getGasPrice: async () => 1000n,
    call: async () => ({data: '0x'}),
    request: async () => mined ? {transactionHash: sent.hash, blockNumber: '0x64', blockHash: blockHash(100n),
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
        assert.deepEqual(journal.record('funding-signed'), attempt, 'signed bytes must be durable before broadcast');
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
