import {apiWorkerName} from '../../cloud/workers/api/resources.ts';
import {cfBinary, createOperatorDirectory, operatorEnvironment} from '../shared/cloudflareCli.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, unlinkSync, writeSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { privateDirectory } from '../tarot/claimLinks.ts';
import { boundedFees, perTxCap, transactionGasCap } from './deployment.mjs';
import { canonicalAttempt, waitForWinner } from './releaseRecovery.mjs';
import { releaseReservesNonce } from './releaseNonce.mjs';
export { releaseReservesNonce };
import { allocatorDirectory, safeSponsorDirectory, replacementJournal, latestFundingRound, requireSettledRedemptions, withAdminNonceLock } from './adminNonce.mjs';
import { admin, provider, root, safeFailure } from './sepolia.mjs';
import { signSepoliaAdmin } from './signing.mjs';

const allocator = {
  directory: allocatorDirectory,
  keystore: resolve(homedir(), '.foundry/keystores/mons-shop-dmx-sepolia-allocator'),
  secret: 'ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET',
};
const safeSponsor = {
  directory: safeSponsorDirectory,
  keystore: resolve(homedir(), '.foundry/keystores/mons-shop-passkey-safe-sepolia-sponsor'),
  secret: 'PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET',
};
const passwordReference = {service: 'mons.shop.111k.sepolia.keystore', account: 'mons-shop-111k-sepolia-deployer'};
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

function withAdminPassword(directory, run) {
  const result = spawnSync('security', ['find-generic-password', '-s', passwordReference.service,
    '-a', passwordReference.account, '-w'], {stdio: ['ignore', 'pipe', 'pipe']});
  assert.ok(result.status === 0 && result.stdout.length > 1, 'Could not unlock the existing Sepolia password reference');
  const output = result.stdout;
  let end = output.length;
  if (output[end - 1] === 10) --end;
  if (output[end - 1] === 13) --end;
  try {return withPasswordDescriptor(directory, output.subarray(0, end), run);}
  finally {output.fill(0); result.stderr?.fill(0);}
}

function readKeystore(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe allocator keystore: expected a private regular file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function verifyAllocatorWithCast(path, fd, expectedAddress, execute = spawnSync) {
  const result = execute('cast', ['wallet', 'address', '--keystore', path, '--password-file', '/dev/fd/3'],
    {stdio: ['ignore', 'pipe', 'pipe', fd]});
  assert.equal(result.status, 0, 'Cast could not unlock the allocator keystore');
  assert.equal(result.stdout.toString().trim().toLowerCase(), expectedAddress, 'Cast derived a different allocator address');
}

function readOperatorProfile({directory, keystore}) {
  const path = resolve(directory, 'profile.json');
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe allocator profile');
  const profile = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(profile).sort(), ['address', 'keychain', 'keystore']);
  assert.equal(profile.keystore, keystore);
  assert.deepEqual(profile.keychain, passwordReference);
  assert.match(profile.address, /^0x[0-9a-f]{40}$/);
  assert.equal(readKeystore(profile.keystore).address?.toLowerCase(), profile.address.slice(2), 'Allocator profile and keystore disagree');
  return profile;
}

function initializeOperator(operator) {
  const {directory, keystore: keystorePath} = operator;
  const profileFile = resolve(directory, 'profile.json');
  if (existsSync(profileFile)) {
    const profile = readOperatorProfile(operator);
    withAdminPassword(directory, fd => verifyAllocatorWithCast(profile.keystore, fd, profile.address));
    return profile;
  }
  const parent = dirname(keystorePath);
  mkdirSync(parent, {recursive: true, mode: 0o700});
  assert.ok(!lstatSync(parent).isSymbolicLink() && realpathSync(parent) === parent, 'Unsafe external keystore directory');
  return withAdminPassword(directory, fd => {
    const password = readPasswordDescriptor(fd);
    try {
      if (!existsSync(keystorePath)) {
        const key = randomBytes(32);
        try {
          const encrypted = encryptAllocatorKey(key, password);
          writeJsonOnce(keystorePath, encrypted);
        } finally {key.fill(0);}
      }
      const encrypted = readKeystore(keystorePath);
      const key = decryptAllocatorKey(encrypted, password);
      let address;
      try {address = keyAddress(key);} finally {key.fill(0);}
      verifyAllocatorWithCast(keystorePath, fd, address);
      const profile = {keystore: keystorePath, keychain: passwordReference, address};
      writeJsonOnce(profileFile, profile);
      return profile;
    } finally {password.fill(0);}
  });
}

function allocatorSecretInput(profile, fd) {
  const password = readPasswordDescriptor(fd);
  let key;
  try {
    key = decryptAllocatorKey(readKeystore(profile.keystore), password);
    assert.equal(keyAddress(key), profile.address);
    return Buffer.from('0x' + key.toString('hex'));
  } finally {password.fill(0); key?.fill(0);}
}

export async function provisionAllocatorSecret(profile, fd, start = spawn, secretName = allocator.secret) {
  const env = {...operatorEnvironment(), CI: 'true'};
  using directory = createOperatorDirectory();
  const payload = allocatorSecretInput(profile, fd);
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGTSTP'];
  let child, interrupted, killTimer;
  function cancel(signal) {
    if (interrupted) return;
    interrupted = signal === 'SIGTSTP' ? 'SIGTERM' : signal;
    child.kill(interrupted);
    if (signal === 'SIGTSTP') child.kill('SIGCONT');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  }
  try {
    child = start(process.execPath, [cfBinary, 'workers', 'secrets', 'update', secretName,
      '--worker', apiWorkerName, '--type', 'secret_text'], {cwd: directory.path, env, stdio: ['pipe', 'ignore', 'ignore']});
    for (const signal of signals) process.on(signal, cancel);
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve([code, signal])));
    let failed = false;
    const markFailed = () => {failed = true;};
    child.on('error', markFailed);
    child.stdin.on('error', markFailed);
    child.stdin.end(payload);
    const [code, signal] = await closed;
    interrupted ??= signal;
    if (code !== 0 || interrupted || failed) {
      throw Object.assign(new Error('Allocator secret provisioning did not complete; verify its status before retrying'), {
        exitCode: interrupted ? 128 + constants.signals[interrupted] : code > 0 ? code : 1,
      });
    }
    return {address: profile.address, secretName, provisioned: true};
  } finally {
    clearTimeout(killTimer);
    for (const signal of signals) process.off(signal, cancel);
    payload.fill(0);
  }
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

async function finalizedNonceReceipt(client, plan, finalized) {
  const countAt = blockNumber => client.getTransactionCount({address: plan.admin, blockNumber});
  if (await countAt(finalized.number) <= plan.nonce) return null;
  let low = BigInt(plan.block);
  let high = finalized.number;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (await countAt(mid) > plan.nonce) high = mid;
    else low = mid + 1n;
  }
  const block = await client.getBlock({blockNumber: low, includeTransactions: false});
  for (let i = 0; i < block.transactions.length; i += 8) {
    const batch = await Promise.all(block.transactions.slice(i, i + 8).map(hash => client.getTransaction({hash})));
    const tx = batch.find(tx => tx.from.toLowerCase() === plan.admin && tx.nonce === plan.nonce);
    if (!tx) continue;
    assert.equal(tx.blockHash, block.hash, 'Funding nonce lookup changed; retry');
    const winner = await canonicalAttempt(client, [tx], finalized.number);
    assert.equal(winner?.receipt.blockHash, block.hash, 'Finalized funding receipt is unavailable; retry');
    return winner.receipt;
  }
  throw new Error('Could not identify the finalized administrator transaction; retry with a consistent RPC');
}

async function recipientBalances(client, address, finalized) {
  const block = finalized ?? await client.getBlock({blockTag: 'finalized'});
  const [finalizedBalance, latestBalance] = await Promise.all([
    client.getBalance({address, blockNumber: block.number}),
    client.getBalance({address, blockTag: 'latest'}),
  ]);
  assert.equal((await client.getBlock({blockNumber: block.number})).hash, block.hash, 'Funding checkpoint changed; retry');
  return {block, finalizedBalance, latestBalance, higher: finalizedBalance > latestBalance ? finalizedBalance : latestBalance};
}

function balanceResult(address, targetBalanceWei, balances) {
  const funded = balances.finalizedBalance >= BigInt(targetBalanceWei) && balances.latestBalance >= BigInt(targetBalanceWei);
  return {address, targetBalanceWei, funded, ...(funded ? {alreadyFunded: true} : {pendingFinality: true,
    finalizedBalanceWei: balances.finalizedBalance.toString(), latestBalanceWei: balances.latestBalance.toString()})};
}

function fundingAmounts(target, balances) {
  return {value: (target - balances.higher).toString(), baselineBalanceWei: balances.higher.toString(),
    finalizedBalanceWei: balances.finalizedBalance.toString(), latestBalanceWei: balances.latestBalance.toString(),
    block: Number(balances.block.number), blockHash: balances.block.hash};
}

async function settleFundingRound(client, journal, name, adminAddress) {
  if (!journal.has(name + '-signed')) return null;
  const plan = journal.record(name);
  const attempt = journal.record(name + '-signed');
  assert.equal(plan.admin, adminAddress);
  assert.equal(plan.chainId, 11155111);
  assert.equal(plan.version, 1);
  assert.equal((await client.getBlock({blockNumber: BigInt(plan.block)})).hash, plan.blockHash, 'Funding baseline was reorganized');
  await validateFundingAttempt(attempt, plan);
  const finalized = await client.getBlock({blockTag: 'finalized'});
  const original = await canonicalAttempt(client, [attempt], finalized.number);
  const receipt = original?.receipt ?? await finalizedNonceReceipt(client, plan, finalized);
  if (!receipt) return null;
  assert.equal(receipt.from.toLowerCase(), plan.admin);
  assert.ok(receipt.status === '0x1' || receipt.status === '0x0', 'Unknown funding receipt status');
  const displaced = receipt.transactionHash !== attempt.hash;
  if (!displaced) {
    assert.equal(receipt.to?.toLowerCase(), plan.recipient);
    assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(plan.fees.gasPrice));
    assert.ok(BigInt(receipt.gasUsed) <= BigInt(plan.fees.gasLimit));
  }
  const target = BigInt(plan.targetBalanceWei);
  const balances = await recipientBalances(client, plan.recipient, finalized);
  const funded = balances.finalizedBalance >= target && balances.latestBalance >= target;
  const result = {address: plan.recipient, funded,
    transactionHash: receipt.transactionHash, targetBalanceWei: plan.targetBalanceWei, block: Number(BigInt(receipt.blockNumber)),
    blockHash: receipt.blockHash, ...(displaced ? {outcome: 'displaced', originalTransactionHash: attempt.hash, nonce: plan.nonce}
      : receipt.status === '0x1' ? {valueWei: plan.value} : {outcome: 'reverted', nonce: plan.nonce})};
  journal.save(name + '-complete', result);
  return !funded && balances.higher >= target ? {...result, ...balanceResult(plan.recipient, plan.targetBalanceWei, balances)} : result;
}

export async function fundAllocator({client, journal, profile, targetBalanceWei = defaultTarget, fundingAdmin = admin,
  sign = signSepoliaAdmin, wait = waitForWinner, directory = allocatorDirectory, otherJournal,
  replacementPrepared = async (nonce, resumingSigned) => {
    await requireSettledRedemptions(client, resumingSigned ? nonce : Infinity);
    return releaseReservesNonce(client, nonce, {resumingSigned});
  }}) {
  assert.match(targetBalanceWei, /^[1-9][0-9]*$/);
  assert.equal(await client.getChainId(), 11155111);
  const target = BigInt(targetBalanceWei);
  let round = latestFundingRound(journal);
  if (round.pending && !journal.has(round.name + '-signed')) {
    const draft = journal.record(round.name);
    assert.ok(draft.admin === fundingAdmin && draft.recipient === profile.address && draft.chainId === 11155111 &&
      draft.targetBalanceWei === targetBalanceWei, 'Resume the unsigned funding round with its original operator and target');
    journal.save(round.name + '-superseded', {nonce: draft.nonce, reason: 'Requote unsigned funding round'});
    round = latestFundingRound(journal);
  }
  let peer = otherJournal && latestFundingRound(otherJournal);
  if (peer?.pending && !otherJournal.has(peer.name + '-signed')) {
    const draft = otherJournal.record(peer.name);
    assert.ok(draft.chainId === 11155111 && draft.admin === fundingAdmin, 'Unexpected peer funding scope');
    otherJournal.save(peer.name + '-superseded', {nonce: draft.nonce, reason: 'Requote unsigned funding round'});
    peer = null;
  }
  let name = round.name;
  if (!round.pending) {
    const [balances, code] = await Promise.all([recipientBalances(client, profile.address), client.getCode({address: profile.address})]);
    assert.ok(!code || code === '0x', 'The funding recipient must be an externally owned account');
    if (balances.higher >= target) {
      const status = balanceResult(profile.address, targetBalanceWei, balances);
      if (!status.funded) return status;
      const {block} = balances;
      if (!journal.has(name)) {
        journal.save(name, {version: 1, chainId: 11155111, admin: fundingAdmin, recipient: profile.address, targetBalanceWei,
          alreadyFunded: true, block: Number(block.number), blockHash: block.hash});
      }
      if (journal.has(name + '-complete')) {
        const prior = journal.record(name + '-complete');
        if (prior.address === profile.address && prior.targetBalanceWei === targetBalanceWei) return {...prior, funded: true};
      }
      return status;
    }
    if (peer?.pending) {
      assert.ok(await settleFundingRound(client, otherJournal, peer.name, fundingAdmin),
        'Resume the other operator funding round before reserving another administrator nonce');
    }
    const nonces = await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: fundingAdmin, blockTag})));
    assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before funding');
    assert.ok(!await replacementPrepared(nonces[0]), 'Fund before freezing replacement or native purchase nonces, or wait for finality');
    const amounts = fundingAmounts(target, balances);
    const estimate = await client.estimateGas({account: fundingAdmin, to: profile.address, data: '0x', value: BigInt(amounts.value)});
    const fees = boundedFees(estimate, await client.getGasPrice());
    if (journal.has(name)) name = round.next;
    journal.save(name, {version: 1, chainId: 11155111, admin: fundingAdmin, recipient: profile.address,
      targetBalanceWei, ...amounts, nonce: nonces[0], fees});
  }
  let plan = journal.record(name);
  assert.equal(plan.version, 1);
  assert.equal(plan.chainId, 11155111);
  assert.equal(plan.admin, fundingAdmin);
  assert.equal(plan.recipient, profile.address);
  assert.equal(plan.targetBalanceWei, targetBalanceWei, 'Resume with the original funding target');
  assert.equal((await client.getBlock({blockNumber: BigInt(plan.block)})).hash, plan.blockHash, 'Funding baseline was reorganized');
  assert.equal(BigInt(plan.value) + BigInt(plan.baselineBalanceWei), target);
  assert.ok(BigInt(plan.value) > 0n);
  assert.ok(!journal.has(name + '-complete') || journal.has(name + '-signed'), 'Funding journal is missing its signed transaction');
  const check = async () => {
    assert.equal(await client.getChainId(), 11155111);
    assert.ok(!await replacementPrepared(plan.nonce, journal.has(name + '-signed')), 'Administrator nonce is reserved by the replacement or native purchase');
    const code = await client.getCode({address: plan.recipient});
    assert.ok(!code || code === '0x', 'The allocator account gained executable code');
    assert.ok(await client.getBalance({address: fundingAdmin, blockTag: 'latest'}) >= BigInt(plan.value) + BigInt(plan.fees.maximumFeeWei), 'Insufficient administrator funding balance');
  };
  if (round.pending) {
    const completed = await settleFundingRound(client, journal, name, fundingAdmin);
    if (completed) return completed;
    if (peer?.pending) {
      const other = otherJournal.record(peer.name);
      assert.ok(other.admin !== plan.admin || other.chainId !== plan.chainId || other.nonce !== plan.nonce,
        'Conflicting administrator nonce in existing funding journals. Reconcile the finalized transaction before broadcasting.');
    }
  }
  if (!journal.has(name + '-signed')) {
    await check();
    assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: fundingAdmin, blockTag}))),
      [plan.nonce, plan.nonce], 'Administrator nonce changed before funding');
    assert.ok(BigInt(plan.fees.gasPrice) >= await client.getGasPrice(), 'Funding gas quote changed before signing');
    const balances = await recipientBalances(client, plan.recipient);
    if (balances.higher > BigInt(plan.baselineBalanceWei)) {
      journal.save(name + '-superseded', {nonce: plan.nonce, reason: 'Recipient balance increased before signing'});
      if (balances.higher >= target) return balanceResult(plan.recipient, targetBalanceWei, balances);
      name = latestFundingRound(journal).next;
      plan = {...plan, ...fundingAmounts(target, balances)};
      journal.save(name, plan);
    }
    const step = {...plan.fees, nonce: plan.nonce, to: plan.recipient, value: plan.value, dataHash: keccak256('0x')};
    await client.call({account: fundingAdmin, to: plan.recipient, value: BigInt(plan.value), data: '0x', gas: BigInt(plan.fees.gasLimit)});
    const raw = await sign(step, '0x', {directory, admin: fundingAdmin});
    const attempt = {raw, hash: keccak256(raw), step};
    await validateFundingAttempt(attempt, plan);
    journal.save(name + '-signed', attempt);
  }
  const attempt = journal.record(name + '-signed');
  await validateFundingAttempt(attempt, plan);
  await wait(client, [attempt], {address: fundingAdmin, beforeBroadcast: check});
  return await settleFundingRound(client, journal, name, fundingAdmin) ??
    {address: profile.address, funded: false, pendingFinality: true, transactionHash: attempt.hash, targetBalanceWei};
}

async function runAllocator(action, options = {}) {
  const operator = options.safeSponsor ? safeSponsor : allocator;
  const {directory} = operator;
  assert.ok(['init', 'address', 'provision', 'fund'].includes(action), 'Use init, address, provision, or fund [--target-balance-wei WEI]');
  privateDirectory(directory, root, action === 'init' ? 'create' : 'existing');
  if (action === 'address') return {address: readOperatorProfile(operator).address};
  return withMetadataLock(resolve(directory, 'operation.lock'), async () => {
    if (action === 'init') {
      const profile = initializeOperator(operator);
      return {address: profile.address, keystore: profile.keystore, profile: resolve(directory, 'profile.json')};
    }
    const profile = readOperatorProfile(operator);
    if (action === 'provision') return withAdminPassword(directory, fd => provisionAllocatorSecret(profile, fd, undefined, operator.secret));
    const peer = operator === safeSponsor ? allocator : safeSponsor;
    return withAdminNonceLock(() => fundAllocator({
      client: provider(), journal: replacementJournal(directory), otherJournal: replacementJournal(peer.directory),
      profile, directory, targetBalanceWei: options.targetBalanceWei ?? defaultTarget,
    }));
  });
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {'target-balance-wei': {type: 'string'}, 'safe-sponsor': {type: 'boolean'}}});
    assert.equal(positionals.length, 1);
    assert.ok(positionals[0] === 'fund' || values['target-balance-wei'] === undefined);
    console.log(JSON.stringify(await runAllocator(positionals[0], {targetBalanceWei: values['target-balance-wei'], safeSponsor: values['safe-sponsor']}), null, 2));
  } catch (error) {console.error(safeFailure(error)); process.exitCode = error?.exitCode ?? 1;}
}
