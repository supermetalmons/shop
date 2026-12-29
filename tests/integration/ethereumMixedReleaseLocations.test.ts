import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openMixedRun, parseMixedRun } from '../../scripts/ethereum-metadata/mixedReleaseRunJournal.ts';
import { runMixedRelease } from '../../scripts/ethereum-metadata/mixedReleaseRun.ts';
import { discoverMixedArtifacts } from '../../scripts/shared/ethereumMixedReleaseArtifacts.ts';
import { externalMixedBundles, trackExternalMixedBundle, withEthereumMixedReleaseLocationsLock } from '../../scripts/shared/ethereumMixedReleaseLocations.ts';

const previous = { chainId: 11155111, deploymentId: 'previous', batchId: 'test-batch',
  contractAddress: '0x' + '11'.repeat(20), metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/previous/' };

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mixed-registry-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const bundle = join(base, 'external');
  const policy = join(base, 'policy.json');
  mkdirSync(root);
  writeFileSync(policy, JSON.stringify(previous));
  const list = () => externalMixedBundles(root, 'previous');
  const record = () => trackExternalMixedBundle(root, bundle, policy);
  return { base, root, bundle, policy, list, record };
}

test('an invalid local mainnet draft leaves no run to block Sepolia cleanup and can be corrected in place', async t => {
  const { root, base, policy, list } = fixture(t);
  const bundle = join(root, '.operations', 'mainnet');
  mkdirSync(join(root, '.operations'), { mode: 0o700 });
  const source = join(base, 'source.json');
  writeFileSync(source, '{}');
  const options = parseMixedRun(['--bundle', bundle, '--policy', policy, '--source', source]);
  const mainnet = { ...previous, chainId: 1, deploymentId: 'mainnet-v1', metadataBaseUri: 'https://cdn.mons.shop/111k/' };
  for (const malformed of ['{"chainId":1,', 'null', '[]', JSON.stringify({ ...mainnet, batchId: '' })]) {
    writeFileSync(policy, malformed);
    await assert.rejects(openMixedRun(options, root));
    assert.ok(!existsSync(options.directory));
  }
  const discover = () => discoverMixedArtifacts(root, previous, []);
  assert.equal((await discover()).files.size, 0);
  writeFileSync(policy, JSON.stringify(mainnet));
  const { frozenFiles } = await openMixedRun(options, root);
  assert.deepEqual(JSON.parse(readFileSync(frozenFiles[0], 'utf8')), mainnet);
  assert.deepEqual(list(), []);
  assert.equal((await discover()).files.size, 0);
});

for (const local of [true, false]) test(`a hard kill during ${local ? 'local' : 'external'} input freezing keeps retirement blocked until retry`, async t => {
  const { root, base, policy, bundle: external } = fixture(t);
  const parent = local ? join(root, '.operations') : base;
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const bundle = local ? join(parent, 'prepared') : external;
  const source = join(base, 'original.json');
  writeFileSync(source, 'private export');
  const args = ['--bundle', bundle, '--policy', policy, '--source', source];
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      write(path, ...args);
      if (String(path).endsWith('/source-2.json')) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    const { runMixedRelease } = await import('./scripts/ethereum-metadata/mixedReleaseRun.ts');
    await runMixedRelease(${JSON.stringify(args)}, { root: ${JSON.stringify(root)}, files: async () => process.exit(1) });
  `], { timeout: 15000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const scratch = readdirSync(parent).filter(name => name.includes('.run.tmp-'));
  assert.equal(scratch.length, 1);
  const copy = join(parent, scratch[0], 'source-2.json');
  assert.equal(readFileSync(copy, 'utf8'), 'private export');
  await assert.rejects(discoverMixedArtifacts(root, previous, []), /input freeze/);
  const retry = () => runMixedRelease(args, { root, files: async () => { throw new Error('Reached preparation'); } });
  const link = join(parent, scratch[0], 'source-3.json');
  symlinkSync(source, link);
  await assert.rejects(retry(), /Unexpected file in interrupted input freeze/);
  assert.ok(existsSync(copy));
  unlinkSync(link);
  await assert.rejects(retry(), /Reached preparation/);
  assert.ok(!existsSync(join(parent, scratch[0])));
  assert.equal(readFileSync(source, 'utf8'), 'private export');
  const cleanup = await discoverMixedArtifacts(root, previous, []);
  assert.ok(cleanup.files.has(join(bundle + '.run', 'source-2.json')));
  assert.ok(!cleanup.files.has(source));
});

test('a malformed Sepolia identity cannot register an external draft', async t => {
  const { policy, list, record } = fixture(t);
  for (const change of [{ chainId: '11155111' }, { batchId: '../invalid' }, { contractAddress: '0x' + '00'.repeat(20) },
    { metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/other/' }]) {
    writeFileSync(policy, JSON.stringify({ ...previous, ...change }));
    await assert.rejects(record(), /Invalid mixed release identity/);
  }
  assert.deepEqual(list(), []);
});

test('only external Sepolia bundles need a private pointer, serialized against retirement', async t => {
  const { root, bundle, policy, list, record } = fixture(t);
  await trackExternalMixedBundle(root, join(root, '.operations', 'local'), policy);
  await withEthereumMixedReleaseLocationsLock('previous', root, async () => {
    await assert.rejects(record(), /Another metadata operation/);
  });
  assert.deepEqual(list(), []);
  await record();
  const [{ file }] = list();
  const before = statSync(file);
  assert.equal(before.mode & 0o777, 0o600);
  await record();
  assert.equal(statSync(file).ino, before.ino);
  assert.deepEqual(list(), [{ file, bundle }]);
  assert.deepEqual(externalMixedBundles(root, 'other'), []);
  assert.throws(() => externalMixedBundles(root, '../previous'));
});

test('modified, public and linked pointers cannot authorize cleanup', async t => {
  const { base, root, list, record } = fixture(t);
  await record();
  const [{ file }] = list();
  chmodSync(file, 0o644);
  assert.throws(list);
  chmodSync(file, 0o600);
  const copy = join(base, 'copy');
  linkSync(file, copy);
  assert.throws(list);
  unlinkSync(file);
  symlinkSync(copy, file);
  assert.throws(list);
  await assert.rejects(record());
  unlinkSync(file);
  await record();
  for (const path of [join(root, '.operations/mixed-locations/previous'), join(root, '.operations/mixed-locations'), join(root, '.operations')]) {
    renameSync(path, path + '-aside');
    symlinkSync(path + '-aside', path, 'dir');
    assert.throws(list);
    await assert.rejects(record());
    unlinkSync(path);
    renameSync(path + '-aside', path);
  }
  writeFileSync(file, JSON.stringify({ bundle: copy }, null, 2) + '\n');
  assert.throws(list, /location changed/);
  await assert.rejects(record(), /conflicts/);
});
