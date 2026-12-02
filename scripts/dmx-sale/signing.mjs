import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export function signSepoliaAdmin(step, data, {directory, admin}) {
  const value = step.value ?? '0';
  assert.match(value, /^(0|[1-9][0-9]*)$/, 'Invalid unsigned transaction value');
  const account = 'mons-shop-111k-sepolia-deployer';
  const keystore = resolve(homedir(), '.foundry/keystores', account);
  const password = spawnSync('security', ['find-generic-password', '-s', 'mons.shop.111k.sepolia.keystore', '-a', account, '-w'],
    {stdio: ['ignore','pipe','ignore']});
  assert.ok(password.status === 0 && password.stdout.length > 1, 'Could not unlock the existing Sepolia admin keystore');
  const wallet = ['--keystore', keystore, '--password-file', '/dev/fd/3'];
  const cast = args => {
    const path = resolve(directory, randomUUID() + '.tmp');
    const fd = openSync(path, 'wx+', 0o600);
    try {
      unlinkSync(path);
      writeSync(fd, password.stdout, 0, password.stdout.length, 0);
      const result = spawnSync('cast', args, {stdio: ['ignore','pipe','pipe',fd], encoding: 'utf8', maxBuffer: 2_000_000});
      assert.equal(result.status, 0, 'Cast could not use the Sepolia keystore');
      return result.stdout.trim();
    } finally { closeSync(fd); }
  };
  try {
    assert.equal(cast(['wallet','address',...wallet]).toLowerCase(), admin, 'Wrong Sepolia admin keystore');
    const raw = cast(['mktx', '--legacy', '--chain', '11155111', '--nonce', String(step.nonce), '--value', value,
      '--gas-limit', step.gasLimit, '--gas-price', step.gasPrice, ...wallet, ...(step.to ? [step.to, data] : ['--create', data])]);
    assert.match(raw, /^0x(?:[a-f0-9]{2})+$/i, 'Cast could not sign the frozen transaction');
    return raw;
  } finally { password.stdout.fill(0); }
}
