import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

function withAdminWallet({directory, admin}, work) {
  const account = 'mons-shop-111k-sepolia-deployer';
  const keystore = resolve(homedir(), '.foundry/keystores', account);
  const password = spawnSync('security', ['find-generic-password', '-s', 'mons.shop.111k.sepolia.keystore', '-a', account, '-w'],
    {stdio: ['ignore','pipe','ignore']});
  assert.ok(password.status === 0 && password.stdout.length > 1, 'Could not unlock the existing administrator keystore');
  const wallet = ['--keystore', keystore, '--password-file', '/dev/fd/3'];
  const cast = args => {
    const path = resolve(directory, randomUUID() + '.tmp');
    const fd = openSync(path, 'wx+', 0o600);
    try {
      unlinkSync(path);
      writeSync(fd, password.stdout, 0, password.stdout.length, 0);
      const result = spawnSync('cast', args, {stdio: ['ignore','pipe','pipe',fd], encoding: 'utf8', maxBuffer: 2_000_000});
      assert.equal(result.status, 0, 'Cast could not use the administrator keystore');
      return result.stdout.trim();
    } finally { closeSync(fd); }
  };
  try {
    assert.equal(cast(['wallet','address',...wallet]).toLowerCase(), admin, 'Wrong administrator keystore');
    return work(cast, wallet);
  } finally { password.stdout.fill(0); }
}

function signAdmin(step, data, {directory, admin, chainId}) {
  assert.ok(chainId === 1 || chainId === 11155111, 'Unsupported administrator signing chain');
  const value = step.value ?? '0';
  assert.match(value, /^(0|[1-9][0-9]*)$/, 'Invalid unsigned transaction value');
  return withAdminWallet({directory, admin}, (cast, wallet) => {
    const fees = chainId === 1
      ? ['--gas-price', step.maxFeePerGas, '--priority-gas-price', step.maxPriorityFeePerGas]
      : ['--legacy', '--gas-price', step.gasPrice];
    assert.ok(fees.every(value => typeof value === 'string' && value.length > 0), 'Incomplete frozen transaction fees');
    const raw = cast(['mktx', '--chain', String(chainId), '--nonce', String(step.nonce), '--value', value,
      '--gas-limit', step.gasLimit, ...fees, ...wallet, ...(step.to ? [step.to, data] : ['--create', data])]);
    assert.match(raw, /^0x(?:[a-f0-9]{2})+$/i, 'Cast could not sign the frozen transaction');
    return raw;
  });
}

export function signAdminDigest(digest, options) {
  assert.match(digest, /^0x[0-9a-f]{64}$/i, 'Invalid administrator signing digest');
  return withAdminWallet(options, (cast, wallet) => {
    const signature = cast(['wallet', 'sign', '--no-hash', digest, ...wallet]);
    assert.match(signature, /^0x[0-9a-f]{130}$/i, 'Cast could not sign the administrator digest');
    return signature;
  });
}

export function signSepoliaAdmin(step, data, options) {
  return signAdmin(step, data, {...options, chainId: 11155111});
}

export function signMainnetAdmin(step, data, options) {
  return signAdmin(step, data, {...options, chainId: 1});
}
