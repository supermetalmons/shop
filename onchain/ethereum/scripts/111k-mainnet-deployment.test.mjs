import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { checkMainnetJournal, parse111kMainnetDeploymentArgs } from './111k-mainnet-deployment.mjs';

test('the original mainnet release accepts only historical verification and receipt reconciliation', () => {
  for (const command of ['verify', 'reconcile']) {
    const directory = '/tmp/111k-mainnet';
    assert.deepEqual(parse111kMainnetDeploymentArgs([command, '--directory', directory, '--network', 'mainnet']), { command, directory });
    for (const option of ['--keystore', '--password-file', '--deployment-id', '--network', '--directory']) {
      assert.throws(() => parse111kMainnetDeploymentArgs([command, '--directory', directory, option, 'other']));
    }
    assert.throws(() => parse111kMainnetDeploymentArgs([command]));
  }
  for (const command of ['prepare', 'sign', 'broadcast', 'deploy', 'open', 'reserve']) {
    assert.throws(() => parse111kMainnetDeploymentArgs([command, '--directory', '/tmp/111k-mainnet']), /verify\|reconcile/);
  }
});

test('verification requires the original manifest, signed bytes, creation transaction and fee fields', () => {
  const manifest = { deployer: '0x' + '11'.repeat(20), creationCode: '0x1234', nonce: '1', gasLimit: '50000', gasPrice: '3000', maximumFeeWei: '150000000' };
  const raw = '0x010203';
  const hash = '0x' + Buffer.from(keccak_256(Buffer.from(raw.slice(2), 'hex'))).toString('hex');
  const deploy = { raw, hash, action: 'deploy', chainId: 1, from: manifest.deployer, to: null, data: manifest.creationCode,
    nonce: manifest.nonce, gasLimit: manifest.gasLimit, gasPrice: manifest.gasPrice, maximumFeeWei: manifest.maximumFeeWei, valueWei: '0' };
  const context = { manifest, manifestSha256: 'a'.repeat(64), journal: { version: 1, actions: { deploy } } };
  const release = { manifestSha256: context.manifestSha256, transactionHash: hash };
  checkMainnetJournal(context, release);
  assert.throws(() => checkMainnetJournal({ ...context, manifestSha256: 'b'.repeat(64) }, release), /manifest changed/);
  for (const change of [{ hash: '0xdead' }, { raw: '0x010204' }, { raw: raw + '0' }, { chainId: 11155111 }, { action: 'open' },
    { from: '' }, { to: manifest.deployer }, { valueWei: '1' }, { nonce: '2' }, { data: '0x' }, { gasLimit: '1' },
    { gasPrice: '2' }, { maximumFeeWei: '3' }]) {
    const journal = { version: 1, actions: { deploy: { ...deploy, ...change } } };
    assert.throws(() => checkMainnetJournal({ ...context, journal }, release));
  }
});
