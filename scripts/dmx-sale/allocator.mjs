import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { privateDirectory, writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { boundedFees, perTxCap, transactionGasCap } from './deployment.mjs';
import { canonicalAttempt, waitForWinner } from './releaseRecovery.mjs';
import { replacementJournal } from './replacement.mjs';
import { admin, provider, root, safeFailure } from './sepolia.mjs';
import { signSepoliaAdmin } from './signing.mjs';

const allocatorDirectory = resolve(root, '.operations/dmx-stripe-allocator');
const accountName = 'mons-shop-dmx-sepolia-allocator';
const keystorePath = resolve(homedir(), '.foundry/keystores', accountName);
const passwordReference = {service: 'mons.shop.111k.sepolia.keystore', account: 'mons-shop-111k-sepolia-deployer'};
const secretName = 'ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET';
const defaultTarget = '20000000000000000';
const kdfParameters = {dklen: 32, n: 262144, r: 8, p: 1};

function keyAddress(key) {
  assert.ok(Buffer.isBuffer(key) && key.length === 32, 'Invalid allocator key material');
  return privateKeyToAddress('0x' + key.toString('hex')).toLowerCase();
}

function bytes(value, length) {
  assert.ok(typeof value === 'string' && new RegExp(`^[0-9a-fA-F]{${length * 2}}$`).test(value), 'Invalid encrypted keystore field');
  return Buffer.from(value, 'hex');
}

export function encryptAllocatorKey(key, password) {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const derived = scryptSync(password, salt, 32, {N: kdfParameters.n, r: 8, p: 1, maxmem: 512 * 1024 * 1024});
  try {
    const cipher = createCipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
    const ciphertext = Buffer.concat([cipher.update(key), cipher.final()]);
    const macInput = Buffer.concat([derived.subarray(16, 32), ciphertext]);
    try {
      return {version: 3, id: randomUUID(), address: keyAddress(key).slice(2), crypto: {
        cipher: 'aes-128-ctr', cipherparams: {iv: iv.toString('hex')}, ciphertext: ciphertext.toString('hex'),
        kdf: 'scrypt', kdfparams: {...kdfParameters, salt: salt.toString('hex')}, mac: keccak256(macInput).slice(2),
      }};
    } finally {macInput.fill(0);}
  } finally {derived.fill(0);}
}

export function decryptAllocatorKey(keystore, password) {
  assert.ok(keystore?.version === 3 && keystore.crypto?.cipher === 'aes-128-ctr' && keystore.crypto.kdf === 'scrypt',
    'Unsupported encrypted allocator keystore');
  const cipher = keystore.crypto;
  const parameters = cipher.kdfparams;
  assert.ok(parameters?.dklen === 32 && parameters.r === 8 && parameters.p === 1 && Number.isSafeInteger(parameters.n) &&
    parameters.n >= 8192 && parameters.n <= 262144 && (parameters.n & (parameters.n - 1)) === 0, 'Unsupported allocator KDF parameters');
  const derived = scryptSync(password, bytes(parameters.salt, 32), 32,
    {N: parameters.n, r: parameters.r, p: parameters.p, maxmem: 512 * 1024 * 1024});
  const ciphertext = bytes(cipher.ciphertext, 32);
  const macInput = Buffer.concat([derived.subarray(16, 32), ciphertext]);
  try {
    const mac = bytes(keccak256(macInput).slice(2), 32);
    assert.ok(timingSafeEqual(mac, bytes(cipher.mac, 32)), 'Could not unlock the allocator keystore');
    const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), bytes(cipher.cipherparams.iv, 16));
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      assert.equal(keyAddress(key).slice(2), keystore.address.toLowerCase(), 'Allocator keystore address mismatch');
      return key;
    } catch (error) {key.fill(0); throw error;}
  } finally {derived.fill(0); macInput.fill(0);}
}

export function withPasswordDescriptor(directory, password, run) {
  const path = resolve(directory, randomUUID() + '.password');
  const fd = openSync(path, 'wx+', 0o600);
  try {
    unlinkSync(path);
    assert.equal(writeSync(fd, password, 0, password.length, 0), password.length);
    return run(fd);
  } finally {closeSync(fd);}
}

function readPasswordDescriptor(fd) {
  const size = fstatSync(fd).size;
  assert.ok(size > 0 && size <= 4096, 'Invalid referenced password');
  const buffer = Buffer.alloc(size);
  assert.equal(readSync(fd, buffer, 0, size, 0), size);
  return buffer;
}

function withAdminPassword(run) {
  const result = spawnSync('security', ['find-generic-password', '-s', passwordReference.service,
    '-a', passwordReference.account, '-w'], {stdio: ['ignore', 'pipe', 'pipe']});
  assert.ok(result.status === 0 && result.stdout.length > 1, 'Could not unlock the existing Sepolia password reference');
  const output = result.stdout;
  let end = output.length;
  if (output[end - 1] === 10) --end;
  if (output[end - 1] === 13) --end;
  try {return withPasswordDescriptor(allocatorDirectory, output.subarray(0, end), run);}
  finally {output.fill(0); result.stderr?.fill(0);}
}

function readKeystore(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Allocator keystore must be a private regular file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function verifyAllocatorWithCast(path, fd, expectedAddress, execute = spawnSync) {
  const result = execute('cast', ['wallet', 'address', '--keystore', path, '--password-file', '/dev/fd/3'],
    {stdio: ['ignore', 'pipe', 'pipe', fd]});
  assert.equal(result.status, 0, 'Cast could not unlock the allocator keystore');
  assert.equal(result.stdout.toString().trim().toLowerCase(), expectedAddress, 'Cast derived a different allocator address');
}

function readAllocatorProfile(directory = allocatorDirectory) {
  const path = resolve(directory, 'profile.json');
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe allocator profile');
  const profile = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(profile).sort(), ['address', 'keychain', 'keystore']);
  assert.equal(profile.keystore, keystorePath);
  assert.deepEqual(profile.keychain, passwordReference);
  assert.match(profile.address, /^0x[0-9a-f]{40}$/);
  assert.equal(readKeystore(profile.keystore).address?.toLowerCase(), profile.address.slice(2), 'Allocator profile and keystore disagree');
  return profile;
}

function initializeAllocator() {
  const profileFile = resolve(allocatorDirectory, 'profile.json');
  if (existsSync(profileFile)) {
    const profile = readAllocatorProfile();
    withAdminPassword(fd => verifyAllocatorWithCast(profile.keystore, fd, profile.address));
    return profile;
  }
  const parent = dirname(keystorePath);
  mkdirSync(parent, {recursive: true, mode: 0o700});
  assert.ok(!lstatSync(parent).isSymbolicLink() && realpathSync(parent) === parent, 'Unsafe external keystore directory');
  return withAdminPassword(fd => {
    const password = readPasswordDescriptor(fd);
    try {
      if (!existsSync(keystorePath)) {
        const key = randomBytes(32);
        try {
          const encrypted = encryptAllocatorKey(key, password);
          writeTarotJsonOnce(keystorePath, encrypted);
        } finally {key.fill(0);}
      }
      const encrypted = readKeystore(keystorePath);
      const key = decryptAllocatorKey(encrypted, password);
      let address;
      try {address = keyAddress(key);} finally {key.fill(0);}
      verifyAllocatorWithCast(keystorePath, fd, address);
      const profile = {keystore: keystorePath, keychain: passwordReference, address};
      writeTarotJsonOnce(profileFile, profile);
      return profile;
    } finally {password.fill(0);}
  });
}

export function provisionAllocatorSecret(profile, fd, execute = spawnSync) {
  const password = readPasswordDescriptor(fd);
  let key;
  let payload;
  try {
    key = decryptAllocatorKey(readKeystore(profile.keystore), password);
    assert.equal(keyAddress(key), profile.address);
    payload = Buffer.from(JSON.stringify({[secretName]: '0x' + key.toString('hex')}));
    const result = execute(process.execPath, [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), 'secret', 'bulk',
      '--config', resolve(root, 'cloud/workers/api/wrangler.jsonc'), '--env-file', resolve(root, 'cloud/workers/api/release.env')],
    {cwd: root, input: payload, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false'}});
    const status = result.status;
    result.stdout?.fill(0);
    result.stderr?.fill(0);
    assert.equal(status, 0, 'Could not provision the allocator secret; inspect authentication and retry');
    return {address: profile.address, secretName, provisioned: true};
  } finally {password.fill(0); key?.fill(0); payload?.fill(0);}
}

export async function validateFundingAttempt(attempt, plan) {
  const {raw, hash, step} = attempt;
  assert.equal(keccak256(raw), hash);
  assert.deepEqual(step, {...plan.fees, nonce: plan.nonce, to: plan.recipient, value: plan.value,
    dataHash: keccak256('0x')});
  const tx = parseTransaction(raw);
  assert.equal(tx.type, 'legacy');
  assert.equal(tx.chainId, 11155111);
  assert.equal((await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase(), plan.admin);
  assert.equal(tx.nonce, plan.nonce);
  assert.equal(tx.to?.toLowerCase(), plan.recipient);
  assert.equal(tx.value, BigInt(plan.value));
  assert.equal(tx.data ?? '0x', '0x');
  assert.equal(tx.gas.toString(), plan.fees.gasLimit);
  assert.equal(tx.gasPrice.toString(), plan.fees.gasPrice);
  assert.equal(tx.gas * tx.gasPrice, BigInt(plan.fees.maximumFeeWei));
  assert.ok(tx.gas > 0n && tx.gas <= transactionGasCap && tx.gas * tx.gasPrice <= perTxCap);
}

export async function fundAllocator({client, journal, profile, targetBalanceWei = defaultTarget, fundingAdmin = admin,
  sign = signSepoliaAdmin, wait = waitForWinner, directory = allocatorDirectory,
  replacementPrepared = () => existsSync(resolve(root, '.operations/dmx-sale-sepolia-v2/source.json'))}) {
  assert.match(targetBalanceWei, /^[1-9][0-9]*$/);
  assert.equal(await client.getChainId(), 11155111);
  const target = BigInt(targetBalanceWei);
  if (!journal.has('funding')) {
    assert.ok(!journal.has('funding-signed') && !journal.has('funding-complete'), 'Funding journal is missing its frozen plan');
    const block = await client.getBlock({blockTag: 'finalized'});
    const [finalizedBalance, latestBalance, code] = await Promise.all([
      client.getBalance({address: profile.address, blockNumber: block.number}),
      client.getBalance({address: profile.address, blockTag: 'latest'}), client.getCode({address: profile.address}),
    ]);
    assert.ok(!code || code === '0x', 'The allocator must be an externally owned account');
    if (finalizedBalance >= target) {
      journal.save('funding', {version: 1, chainId: 11155111, admin: fundingAdmin, recipient: profile.address,
        targetBalanceWei, alreadyFunded: true, block: Number(block.number), blockHash: block.hash});
    } else {
      assert.ok(!replacementPrepared(), 'Fund the allocator before freezing replacement administrator nonces');
      assert.equal(finalizedBalance, latestBalance, 'Allocator balance is not finalized; wait before funding');
      const nonces = await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: fundingAdmin, blockTag})));
      assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before funding');
      const value = (target - latestBalance).toString();
      const estimate = await client.estimateGas({account: fundingAdmin, to: profile.address, data: '0x', value: BigInt(value)});
      const fees = boundedFees(estimate, await client.getGasPrice());
      journal.save('funding', {version: 1, chainId: 11155111, admin: fundingAdmin, recipient: profile.address,
        targetBalanceWei, value, baselineBalanceWei: latestBalance.toString(), nonce: nonces[0], fees,
        block: Number(block.number), blockHash: block.hash});
    }
  }
  const plan = journal.record('funding');
  assert.equal(plan.version, 1);
  assert.equal(plan.chainId, 11155111);
  assert.equal(plan.admin, fundingAdmin);
  assert.equal(plan.recipient, profile.address);
  assert.equal(plan.targetBalanceWei, targetBalanceWei, 'Resume with the original funding target');
  assert.equal((await client.getBlock({blockNumber: BigInt(plan.block)})).hash, plan.blockHash, 'Funding baseline was reorganized');
  if (plan.alreadyFunded) {
    assert.ok(await client.getBalance({address: profile.address, blockNumber: BigInt(plan.block)}) >= target);
    return {address: profile.address, funded: true, alreadyFunded: true, targetBalanceWei};
  }
  assert.equal(BigInt(plan.value) + BigInt(plan.baselineBalanceWei), target);
  assert.ok(BigInt(plan.value) > 0n);
  assert.ok(!journal.has('funding-complete') || journal.has('funding-signed'), 'Funding journal is missing its signed transaction');
  const step = {...plan.fees, nonce: plan.nonce, to: plan.recipient, value: plan.value, dataHash: keccak256('0x')};
  const check = async () => {
    assert.equal(await client.getChainId(), 11155111);
    const code = await client.getCode({address: plan.recipient});
    assert.ok(!code || code === '0x', 'The allocator account gained executable code');
    assert.ok(await client.getBalance({address: fundingAdmin, blockTag: 'latest'}) >= BigInt(plan.value) + BigInt(plan.fees.maximumFeeWei), 'Insufficient administrator funding balance');
  };
  if (!journal.has('funding-signed')) {
    assert.ok(!replacementPrepared(), 'Fund before starting replacement');
    await check();
    assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: fundingAdmin, blockTag}))),
      [plan.nonce, plan.nonce], 'Administrator nonce changed before funding');
    assert.equal((await client.getBalance({address: plan.recipient, blockTag: 'latest'})).toString(), plan.baselineBalanceWei,
      'Allocator balance changed before signing');
    assert.ok(BigInt(plan.fees.gasPrice) >= await client.getGasPrice(), 'Funding gas quote changed before signing');
    await client.call({account: fundingAdmin, to: plan.recipient, value: BigInt(plan.value), data: '0x', gas: BigInt(plan.fees.gasLimit)});
    const raw = await sign(step, '0x', {directory, admin: fundingAdmin});
    const attempt = {raw, hash: keccak256(raw), step};
    await validateFundingAttempt(attempt, plan);
    journal.save('funding-signed', attempt);
  }
  const attempt = journal.record('funding-signed');
  await validateFundingAttempt(attempt, plan);
  await wait(client, [attempt], {address: fundingAdmin, beforeBroadcast: check});
  const finalized = await client.getBlock({blockTag: 'finalized'});
  const winner = await canonicalAttempt(client, [attempt], finalized.number);
  if (!winner) return {address: profile.address, funded: false, pendingFinality: true, transactionHash: attempt.hash, targetBalanceWei};
  const receipt = winner.receipt;
  assert.equal(receipt.status, '0x1');
  assert.equal(receipt.from.toLowerCase(), fundingAdmin);
  assert.equal(receipt.to.toLowerCase(), plan.recipient);
  assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(plan.fees.gasPrice));
  assert.ok(BigInt(receipt.gasUsed) <= BigInt(plan.fees.gasLimit));
  assert.ok(await client.getBalance({address: plan.recipient, blockNumber: BigInt(receipt.blockNumber)}) >= target,
    'The finalized funding transaction did not establish the target balance');
  const result = {address: profile.address, funded: true, transactionHash: attempt.hash, targetBalanceWei,
    valueWei: plan.value, block: Number(BigInt(receipt.blockNumber)), blockHash: receipt.blockHash};
  journal.save('funding-complete', result);
  return result;
}

async function runAllocator(action, options = {}) {
  assert.ok(['init', 'address', 'provision', 'fund'].includes(action), 'Use init, address, provision, or fund [--target-balance-wei WEI]');
  privateDirectory(allocatorDirectory, root, action === 'init' ? 'create' : 'existing');
  if (action === 'address') return {address: readAllocatorProfile().address};
  return withMetadataLock(resolve(allocatorDirectory, 'operation.lock'), async () => {
    if (action === 'init') {
      const profile = initializeAllocator();
      return {address: profile.address, keystore: profile.keystore, profile: resolve(allocatorDirectory, 'profile.json')};
    }
    const profile = readAllocatorProfile();
    if (action === 'provision') return withAdminPassword(fd => provisionAllocatorSecret(profile, fd));
    return fundAllocator({client: provider(), journal: replacementJournal(allocatorDirectory), profile,
      targetBalanceWei: options.targetBalanceWei ?? defaultTarget});
  });
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {'target-balance-wei': {type: 'string'}}});
    assert.equal(positionals.length, 1);
    assert.ok(positionals[0] === 'fund' || values['target-balance-wei'] === undefined);
    console.log(JSON.stringify(await runAllocator(positionals[0], {targetBalanceWei: values['target-balance-wei']}), null, 2));
  } catch (error) {console.error(safeFailure(error)); process.exitCode = 1;}
}
