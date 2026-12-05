import assert from 'node:assert/strict';

const legacy = { service: 'mons.shop.111k.sepolia.keystore', account: 'mons-shop-111k-sepolia-deployer' };

function checked(reference) {
  assert.ok(reference && typeof reference === 'object' && !Array.isArray(reference), 'Invalid test authenticator Keychain reference');
  assert.deepEqual(Object.keys(reference).sort(), ['account', 'service'], 'Supply both --keychain-service and --keychain-account');
  for (const value of [reference.service, reference.account]) {
    assert.ok(typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value),
      'Supply both --keychain-service and --keychain-account with nonempty names');
  }
  return { service: reference.service, account: reference.account };
}

export function authenticatorKeychain(envelope, supplied) {
  const requested = supplied === undefined ? null : checked(supplied);
  assert.ok(envelope === null || typeof envelope === 'object' && !Array.isArray(envelope), 'Invalid saved test authenticator envelope');
  const existing = envelope === null ? null : Object.hasOwn(envelope, 'keychain') ? checked(envelope.keychain) : { ...legacy };
  if (existing && requested) assert.deepEqual(requested, existing, 'The supplied Keychain reference differs from the saved test authenticator');
  return existing ?? requested ?? { ...legacy };
}
