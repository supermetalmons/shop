import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticatorKeychain } from './authenticator-keychain.mjs';

const legacy = { service: 'mons.shop.111k.sepolia.keystore', account: 'mons-shop-111k-sepolia-deployer' };
const dedicated = { service: 'mons.shop.passkey.acceptance', account: 'test-authenticator' };

test('new authenticator stores accept a dedicated reference and otherwise retain the legacy default', () => {
  assert.deepEqual(authenticatorKeychain(null), legacy);
  assert.deepEqual(authenticatorKeychain(null, dedicated), dedicated);
});

test('saved references resume without flags and reject either conflicting selector', () => {
  const envelope = { keychain: dedicated, data: 'encrypted-test-credential' };
  assert.deepEqual(authenticatorKeychain(envelope), dedicated);
  assert.deepEqual(authenticatorKeychain(envelope, dedicated), dedicated);
  for (const supplied of [legacy, { ...dedicated, service: 'another-service' }, { ...dedicated, account: 'another-account' }]) {
    assert.throws(() => authenticatorKeychain(envelope, supplied), /differs from the saved test authenticator/);
  }
  assert.equal(envelope.data, 'encrypted-test-credential');
  assert.deepEqual(envelope.keychain, dedicated);
});

test('legacy envelopes keep their original reference rather than adopting new flags', () => {
  const envelope = { salt: 'saved-salt', data: 'encrypted-test-credential' };
  assert.deepEqual(authenticatorKeychain(envelope), legacy);
  assert.deepEqual(authenticatorKeychain(envelope, legacy), legacy);
  assert.throws(() => authenticatorKeychain(envelope, dedicated), /differs from the saved test authenticator/);
  assert.deepEqual(envelope, { salt: 'saved-salt', data: 'encrypted-test-credential' });
});

test('partial or malformed references fail without falling back to another Keychain entry', () => {
  for (const reference of [null, {}, { service: dedicated.service }, { account: dedicated.account },
    { ...dedicated, service: '' }, { ...dedicated, account: ' ' }, { ...dedicated, service: 'bad\nname' },
    { ...dedicated, account: undefined }, { ...dedicated, password: 'unexpected' }]) {
    assert.throws(() => authenticatorKeychain(null, reference));
    assert.throws(() => authenticatorKeychain({ keychain: reference }));
  }
});
