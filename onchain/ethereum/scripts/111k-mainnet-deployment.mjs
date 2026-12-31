import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import release from '../../../releases/111k-mainnet-v1/deployment-closed.json' with { type: 'json' };
import { load111kVerification, reconcile111kMainnetReceipt, verificationRpc, verify111kDeployment } from './111k-verification.mjs';

const repository = fileURLToPath(new URL('../../../', import.meta.url));

function privateDirectory(directory) {
  const allowed = filename => {
    const relative = path.relative(repository, filename);
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      assert.ok(relative.startsWith(`.operations${path.sep}`) || relative.startsWith(`.cache${path.sep}`) || relative.startsWith(`onchain${path.sep}ethereum${path.sep}.local${path.sep}`),
        'Mainnet release state must be private and ignored or outside the repository');
    }
  };
  allowed(directory);
  assert.ok(fs.lstatSync(directory).isDirectory() && (fs.statSync(directory).mode & 0o077) === 0,
    'Mainnet release directory must have mode 0700');
  const canonical = fs.realpathSync(directory);
  allowed(canonical);
  return canonical;
}

export function parse111kMainnetDeploymentArgs(argv) {
  const [command, ...args] = argv;
  assert.ok(['verify', 'reconcile'].includes(command), 'Use verify|reconcile --directory PATH [--network mainnet]');
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    assert.ok(['--directory', '--network'].includes(key) && args[index + 1] && !Object.hasOwn(values, key),
      'Invalid or repeated verification option');
    values[key] = args[index + 1];
  }
  assert.equal(values['--network'] ?? 'mainnet', 'mainnet', 'This runner supports Ethereum mainnet only');
  assert.ok(values['--directory'], 'An explicit private --directory is required');
  return { command, directory: path.resolve(values['--directory']) };
}

export function checkMainnetJournal({ manifest, manifestSha256, journal }, expected = release) {
  assert.equal(manifestSha256, expected.manifestSha256, 'Frozen deployment manifest changed');
  assert.equal(journal.version, 1, 'Unsupported mainnet transaction journal');
  const record = journal.actions.deploy;
  assert.equal(record?.hash, expected.transactionHash, 'Unexpected deployment transaction');
  assert.match(record.raw, /^0x(?:[a-f0-9]{2})+$/i);
  const hash = Buffer.from(keccak_256(Buffer.from(record.raw.slice(2), 'hex'))).toString('hex');
  assert.equal('0x' + hash, expected.transactionHash, 'Journaled transaction changed');
  assert.equal(record.action, 'deploy');
  assert.equal(record.chainId, 1);
  assert.equal(record.from, manifest.deployer);
  assert.equal(record.to, null);
  assert.equal(record.data, manifest.creationCode);
  assert.equal(record.valueWei, '0');
  for (const key of ['nonce', 'gasLimit', 'gasPrice', 'maximumFeeWei']) assert.equal(record[key], manifest[key], `Journal ${key} changed`);
}

async function main(argv) {
  const { command, directory } = parse111kMainnetDeploymentArgs(argv);
  const context = await load111kVerification(privateDirectory(directory));
  checkMainnetJournal(context);
  const configs = fs.readFileSync(path.join(context.directory, 'config.snapshot.json'));
  assert.equal(createHash('sha256').update(configs).digest('hex'), context.manifest.configSnapshotSha256,
    'Frozen configuration changed');
  const rpc = verificationRpc(process.env, fetch, 1);
  if (command === 'reconcile') {
    const receipt = await reconcile111kMainnetReceipt(context, rpc);
    assert.equal(receipt.blockNumber, release.deploymentBlock);
    return receipt;
  }
  const report = await verify111kDeployment(context, rpc, 'closed', release);
  assert.equal(report.deploymentBlock, release.deploymentBlock);
  assert.equal(report.runtimeKeccak256, release.runtimeKeccak256);
  return report;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(report => {
    console.log(JSON.stringify(report, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2));
  }).catch(() => {
    console.error('111K mainnet verification failed. Check the private release and Ethereum mainnet RPC.');
    process.exitCode = 1;
  });
}
