import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {keccak256, parseAbi} from 'viem';
import {privateKeyToAddress} from 'viem/accounts';
import {writeJsonOnce} from '../shared/durableJsonJournal.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {encryptAllocatorKey, decryptAllocatorKey, provisionAllocatorSecret, withPasswordDescriptor, verifyAllocatorWithCast} from './allocator.mjs';
import {replacementJournal} from './replacement.mjs';
import {signMainnetAdmin} from './signing.mjs';
import {admin, collection, quoteSigner, loadMainnetEnvironment, mainnetDirectory, mainnetProvider, root, safeMainnetFailure} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetFeeQuote, mainnetTransactionFees, readAttempts, runMainnetTransaction,
  verifyMainnetAttempt} from './mainnet-transactions.mjs';

export const mainnetAllocatorDirectory = resolve(root, '.operations/dmx-mainnet-allocator');
export const mainnetAllocatorKeystore = resolve(homedir(), '.foundry/keystores/mons-shop-dmx-mainnet-allocator');
const passwordReference = {service: 'mons.shop.111k.sepolia.keystore', account: 'mons-shop-111k-sepolia-deployer'};
const secretName = 'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET';

function readPrivateJson(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe mainnet allocator file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function withPassword(run) {
  const result = spawnSync('security', ['find-generic-password', '-s', passwordReference.service, '-a', passwordReference.account, '-w'],
    {stdio: ['ignore', 'pipe', 'pipe']});
  assert.ok(result.status === 0 && result.stdout.length > 1, 'Could not unlock the existing administrator password reference');
  const output = result.stdout;
  let length = output.length;
  if (output[length - 1] === 10) --length;
  if (output[length - 1] === 13) --length;
  try {return withPasswordDescriptor(mainnetAllocatorDirectory, output.subarray(0, length), run);}
  finally {output.fill(0); result.stderr?.fill(0);}
}

function passwordBytes(fd) {
  const size = fstatSync(fd).size;
  assert.ok(size > 0 && size <= 4096);
  const password = Buffer.alloc(size);
  assert.equal(readSync(fd, password, 0, size, 0), size);
  return password;
}

export function readMainnetAllocatorProfile() {
  const profile = readPrivateJson(resolve(mainnetAllocatorDirectory, 'profile.json'));
  assert.deepEqual(Object.keys(profile).sort(), ['address', 'chainId', 'keychain', 'keystore']);
  assert.equal(profile.chainId, 1);
  assert.equal(profile.keystore, mainnetAllocatorKeystore);
  assert.deepEqual(profile.keychain, passwordReference);
  assert.match(profile.address, /^0x[0-9a-f]{40}$/);
  assert.ok(![admin, collection, quoteSigner].includes(profile.address), 'Use a separate mainnet allocator');
  assert.equal(readPrivateJson(profile.keystore).address?.toLowerCase(), profile.address.slice(2));
  return profile;
}

export function signV3AdministratorFunding(step, allocator) {
  const profile = readMainnetAllocatorProfile();
  assert.equal(profile.address, allocator);
  assert.equal(step.to, admin);
  assert.equal(step.gasLimit, '21000');
  assert.ok(BigInt(step.value) > 0n && BigInt(step.value) <= 15_000_000_000_000_000n);
  assert.ok(BigInt(step.maxFeePerGas) * 21000n <= 100_000_000_000_000n);
  return withPassword(fd => {
    const result = spawnSync('cast', ['mktx', '--chain', '1', '--nonce', String(step.nonce),
      '--value', step.value, '--gas-limit', step.gasLimit, '--gas-price', step.maxFeePerGas,
      '--priority-gas-price', step.maxPriorityFeePerGas, '--keystore', profile.keystore,
      '--password-file', '/dev/fd/3', admin], {stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8'});
    assert.equal(result.status, 0, 'Could not sign the allocator funding transfer');
    const raw = result.stdout.trim();
    assert.match(raw, /^0x02[0-9a-f]+$/i);
    return raw;
  });
}

export function initializeMainnetAllocator() {
  privateDirectory(mainnetAllocatorDirectory, root);
  if (existsSync(resolve(mainnetAllocatorDirectory, 'profile.json'))) {
    const profile = readMainnetAllocatorProfile();
    withPassword(fd => verifyAllocatorWithCast(profile.keystore, fd, profile.address));
    return profile;
  }
  const parent = dirname(mainnetAllocatorKeystore);
  mkdirSync(parent, {recursive: true, mode: 0o700});
  assert.ok(!lstatSync(parent).isSymbolicLink() && realpathSync(parent) === parent, 'Unsafe external keystore directory');
  return withPassword(fd => {
    const password = passwordBytes(fd);
    try {
      if (!existsSync(mainnetAllocatorKeystore)) {
        const key = randomBytes(32);
        try {writeJsonOnce(mainnetAllocatorKeystore, encryptAllocatorKey(key, password));}
        finally {key.fill(0);}
      }
      const key = decryptAllocatorKey(readPrivateJson(mainnetAllocatorKeystore), password);
      let address;
      try {address = privateKeyToAddress('0x' + key.toString('hex')).toLowerCase();}
      finally {key.fill(0);}
      verifyAllocatorWithCast(mainnetAllocatorKeystore, fd, address);
      const profile = {chainId: 1, address, keystore: mainnetAllocatorKeystore, keychain: passwordReference};
      writeJsonOnce(resolve(mainnetAllocatorDirectory, 'profile.json'), profile);
      return readMainnetAllocatorProfile();
    } finally {password.fill(0);}
  });
}

export async function provisionMainnetAllocator(profile, start, unlock = withPassword) {
  return unlock(fd => provisionAllocatorSecret(profile, fd, start, secretName));
}

export async function assertMainnetFundingWindow(client) {
  if (!existsSync(resolve(mainnetDirectory, 'source.json'))) return;
  const source = readPrivateJson(resolve(mainnetDirectory, 'source.json'));
  assert.ok(existsSync(resolve(mainnetDirectory, 'closed-complete.json')), 'Finish the frozen mainnet release before allocator funding');
  const complete = readPrivateJson(resolve(mainnetDirectory, 'closed-complete.json'));
  assert.equal(source.chainId, 1); assert.equal(source.admin, admin);
  assert.equal(complete.chainId, 1); assert.equal(complete.controller, source.address);
  assert.equal(complete.allFinalized, true); assert.equal(complete.saleOpen, false);
  const open = await client.readContract({address: source.address, abi: parseAbi(['function saleOpen() view returns(bool)']), functionName: 'saleOpen'});
  assert.equal(open, false, 'This funding operation requires the completed, closed mainnet controller');
  assert.ok(await client.getTransactionCount({address: admin}) >= source.startNonce + 4, 'The frozen deployment nonces are still in use');
}

export async function fundMainnetAllocator({client, journal, profile, targetBalanceWei, fixedValueWei, maximumFeeWei, maximumTransferWei,
  directory = mainnetAllocatorDirectory, sign = signMainnetAdmin, fundingAdmin = admin,
  deploymentReady = () => assertMainnetFundingWindow(client), transactionRunner = runMainnetTransaction}) {
  assert.equal(await client.getChainId(), 1);
  if (!journal.has('funding')) {
    await deploymentReady();
    assert.ok(!(targetBalanceWei && fixedValueWei), 'Choose a target balance or a fixed refill amount');
    assert.match(fixedValueWei ?? targetBalanceWei ?? '', /^[1-9][0-9]*$/, 'Provide an explicit allocator funding amount');
    assert.match(maximumFeeWei ?? '', /^[1-9][0-9]*$/, 'Provide an explicit funding fee ceiling');
    const block = await client.getBlock({blockTag: 'finalized'});
    const [balance, latest, code, nonces] = await Promise.all([
      client.getBalance({address: profile.address, blockNumber: block.number}), client.getBalance({address: profile.address}),
      client.getCode({address: profile.address}),
      Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: fundingAdmin, blockTag}))),
    ]);
    assert.ok(!code || code === '0x', 'The mainnet allocator must be an externally owned account');
    if (!fixedValueWei) assert.equal(balance, latest, 'Wait for allocator balance finality before funding');
    assert.deepEqual(nonces, [nonces[0], nonces[0]], 'Resolve pending administrator transactions first');
    if (!fixedValueWei && balance >= BigInt(targetBalanceWei)) {
      journal.save('funding', {version: 1, chainId: 1, admin: fundingAdmin, recipient: profile.address, targetBalanceWei,
        alreadyFunded: true, block: Number(block.number), blockHash: block.hash});
    } else {
      const value = fixedValueWei ? BigInt(fixedValueWei) : BigInt(targetBalanceWei) - balance;
      if (maximumTransferWei !== undefined) assert.ok(value <= BigInt(maximumTransferWei), 'Funding value exceeds the approved transfer');
      const estimate = await client.estimateGas({account: fundingAdmin, to: profile.address, value});
      const quote = await mainnetFeeQuote(client);
      const fees = mainnetTransactionFees(estimate, quote, maximumFeeWei);
      const step = {...fees, nonce: nonces[0], to: profile.address, value: value.toString(), dataHash: keccak256('0x')};
      journal.save('funding', {version: 1, chainId: 1, admin: fundingAdmin, recipient: profile.address,
        ...(fixedValueWei ? {fixedValueWei} : {targetBalanceWei}),
        baselineBalanceWei: balance.toString(), maximumFeeWei, quote, step, block: Number(block.number), blockHash: block.hash});
    }
  }
  const plan = journal.record('funding');
  assert.equal(plan.version, 1); assert.equal(plan.chainId, 1); assert.equal(plan.admin, fundingAdmin);
  assert.equal(plan.recipient, profile.address);
  assert.equal(plan.fixedValueWei, fixedValueWei);
  if (targetBalanceWei) assert.equal(plan.targetBalanceWei, targetBalanceWei);
  if (maximumFeeWei && !plan.alreadyFunded) assert.equal(plan.maximumFeeWei, maximumFeeWei);
  assert.equal((await client.getBlock({blockNumber: BigInt(plan.block)})).hash, plan.blockHash);
  if (plan.alreadyFunded) {
    const finalized = await client.getBlock({blockTag: 'finalized'});
    assert.ok(await client.getBalance({address: profile.address, blockNumber: finalized.number}) >= BigInt(plan.targetBalanceWei));
    return {address: profile.address, funded: true, alreadyFunded: true, targetBalanceWei: plan.targetBalanceWei};
  }
  assert.equal(plan.step.to, profile.address);
  if (maximumTransferWei !== undefined) assert.ok(BigInt(plan.step.value) <= BigInt(maximumTransferWei), 'Funding value exceeds the approved transfer');
  assert.equal(plan.step.dataHash, keccak256('0x'));
  if (fixedValueWei) assert.equal(plan.step.value, fixedValueWei);
  else assert.equal(BigInt(plan.step.value) + BigInt(plan.baselineBalanceWei), BigInt(plan.targetBalanceWei));
  const check = async () => {
    await deploymentReady();
    const code = await client.getCode({address: profile.address});
    assert.ok(!code || code === '0x');
    if (!fixedValueWei) assert.equal(await client.getBalance({address: profile.address}), BigInt(plan.baselineBalanceWei), 'Allocator balance changed before funding');
    return checkMainnetOffer(client, fundingAdmin, plan.step, '0x');
  };
  await transactionRunner({client, journal, name: 'funding', admin: fundingAdmin, step: plan.step, data: '0x',
    maximumFeeWei: plan.maximumFeeWei, sign: (step, data) => sign(step, data, {directory, admin: fundingAdmin}),
    beforeSign: check, beforeBroadcast: check});
  const proof = await verifyMainnetAttempt(client, readAttempts('funding', journal), true);
  const amount = fixedValueWei ? {fixedValueWei} : {targetBalanceWei: plan.targetBalanceWei};
  if (!proof) return {address: profile.address, funded: false, pendingFinality: true,
    transactionHash: readAttempts('funding', journal).at(-1).hash, ...amount};
  if (!fixedValueWei) assert.ok(await client.getBalance({address: profile.address, blockNumber: BigInt(proof.block)}) >= BigInt(plan.targetBalanceWei));
  if (!journal.has('funding-complete')) journal.save('funding-complete', {...proof, ...amount});
  return {address: profile.address, funded: true, ...amount, ...proof};
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {
      'target-balance-wei': {type: 'string'}, 'maximum-fee-wei': {type: 'string'},
    }});
    privateDirectory(mainnetAllocatorDirectory, root);
    const command = positionals[0];
    const result = await withMetadataLock(resolve(mainnetAllocatorDirectory, '.allocator.lock'), async () => {
      if (command === 'init') return initializeMainnetAllocator();
      const profile = readMainnetAllocatorProfile();
      if (command === 'address') return {address: profile.address};
      if (command === 'provision') {loadMainnetEnvironment(); return provisionMainnetAllocator(profile);}
      assert.equal(command, 'fund', 'Expected init, address, provision, or fund');
      return fundMainnetAllocator({client: mainnetProvider(), journal: replacementJournal(mainnetAllocatorDirectory), profile,
        targetBalanceWei: values['target-balance-wei'], maximumFeeWei: values['maximum-fee-wei']});
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {console.error(safeMainnetFailure(error)); process.exitCode = error?.exitCode ?? 1;}
}
