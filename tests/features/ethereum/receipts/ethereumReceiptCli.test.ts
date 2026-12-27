import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReceiptCliArgs } from '../../../../scripts/ethereum-receipts/cli.ts';

const prepare = ['prepare', '--directory', '/private/operation', '--network', 'mainnet', '--deployment-id', 'mainnet-v1',
  '--holder', '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93', '--token-ids', '4009,2900',
  '--image-manifest', '/private/images.json', '--max-fee-wei', '100000000000000'];
test('receipt CLI freezes explicit mainnet scope and numerically ordered originals', () => {
  const result = parseReceiptCliArgs(prepare)!;
  assert.equal(result.command, 'prepare');
  assert.deepEqual(result.prepare?.tokenIds, ['2900', '4009']);
  assert.equal(result.prepare?.network, 'mainnet');
  assert.equal(parseReceiptCliArgs(['--help']), null);
});
test('receipt CLI rejects unsafe scope, duplicate IDs, receipts, fee omissions and later overrides', () => {
  for (const [oldValue, newValue] of [['mainnet', 'sepolia'], ['mainnet-v1', 'another'], ['4009,2900', '2900,2900'],
    ['4009,2900', '1002900'], ['4009,2900', '0'], ['100000000000000', '-1'], ['100000000000000', '1e10']]) {
    assert.throws(() => parseReceiptCliArgs(prepare.map(value => value === oldValue ? newValue : value)));
  }
  assert.throws(() => parseReceiptCliArgs([...prepare, '--holder', prepare[8]]), /Duplicate/);
  assert.throws(() => parseReceiptCliArgs(['broadcast', '--directory', '/private/operation', '--token-ids', '2900']), /frozen/);
  assert.throws(() => parseReceiptCliArgs(['sign', '--directory', '/private/operation']), /--signers/);
  assert.throws(() => parseReceiptCliArgs(['apply', '--directory', '/private/operation', '--signers', '/key']), /only to sign/);
});
test('authorization renewal is an explicit sign-only option', () => {
  const renewal = parseReceiptCliArgs(['sign', '--directory', '/private/operation', '--signers', '/key', '--renew-authorization']);
  const ordinary = parseReceiptCliArgs(['sign', '--directory', '/private/operation', '--signers', '/key']);
  assert.ok(renewal?.command === 'sign' && ordinary?.command === 'sign');
  assert.equal(renewal.renewAuthorization, true);
  assert.equal(ordinary.renewAuthorization, undefined);
  for (const command of ['prepare', 'broadcast', 'verify', 'apply', 'observe', 'finalize']) {
    assert.throws(() => parseReceiptCliArgs([command, '--directory', '/private/operation', '--renew-authorization']), /only to sign/);
  }
});
