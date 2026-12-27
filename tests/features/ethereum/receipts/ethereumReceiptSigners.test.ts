import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, realpath, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createReceiptSigner, parseReceiptSignerProfiles } from '../../../../scripts/ethereum-receipts/signers.ts';
import { ensureReceiptDirectory, operationPaths } from '../../../../scripts/ethereum-receipts/files.ts';
import { runReceiptOperation } from '../../../../scripts/ethereum-receipts/operation.ts';
import { receiptMetadataFixture } from '../../../helpers/ethereumReceiptMetadataFixture.ts';

const address = `0x${'11'.repeat(20)}`;
test('signer profiles accept references and reject secret literals or ambiguous sources', () => {
  const profile = { version: 1, signers: { [address]: { keystore: '~/key', keychain: { service: 'service', account: 'account' } } } };
  assert.deepEqual(parseReceiptSignerProfiles(profile), profile);
  for (const bad of [{ ...profile, privateKey: 'secret' }, { version: 1, signers: { [address]: { keystore: '/key', password: 'secret' } } },
    { version: 1, signers: { [address]: { ...profile.signers[address], passwordFile: '/password' } } }]) {
    assert.throws(() => parseReceiptSignerProfiles(bad));
  }
});
test('wrong keystore identity never reaches signing and temporary passwords are removed', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-signers-')));
  try {
    const configuration = join(directory, 'signers.json');
    await writeFile(join(directory, 'key'), '{}', { mode: 0o600 });
    await writeFile(configuration, JSON.stringify({ version: 1, signers: { [address]: {
      keystore: 'key', keychain: { service: 'service', account: 'account' },
    } } }), { mode: 0o600 });
    let signs = 0;
    const password = Buffer.from('synthetic test password\n');
    const signer = await createReceiptSigner(configuration, directory, (command, args) => {
      if (command === 'security') return password;
      if (args.includes('sign')) signs++;
      return Buffer.from(`0x${'22'.repeat(20)}\n`);
    });
    await assert.rejects(signer.signDigest(address, `0x${'33'.repeat(32)}`), /does not match/);
    assert.equal(signs, 0);
    assert.ok(password.every(byte => byte === 0));
    assert.deepEqual((await readdir(directory)).sort(), ['key', 'signers.json']);
    await writeFile(configuration, '{"private":"synthetic-sensitive-marker', { mode: 0o600 });
    await assert.rejects(createReceiptSigner(configuration, directory), error => error instanceof Error &&
      error.message === 'Signer configuration is not valid JSON' && !error.message.includes('synthetic-sensitive-marker'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('finalize resumes after a signer interruption and removes its orphan password', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-signer-interruption-')));
  try {
    const operation = join(directory, 'operation');
    await ensureReceiptDirectory(operation);
    const paths = operationPaths(operation), configuration = join(directory, 'signers.json');
    await writeFile(join(directory, 'key'), '{}', { mode: 0o600 });
    await writeFile(configuration, JSON.stringify({ version: 1, signers: { [address]: {
      keystore: 'key', keychain: { service: 'service', account: 'account' },
    } } }), { mode: 0o600 });
    const script = `import { createReceiptSigner } from ${JSON.stringify(new URL('../../../../scripts/ethereum-receipts/signers.ts', import.meta.url).href)};
      import { withMetadataLock } from ${JSON.stringify(new URL('../../../../scripts/ethereum-metadata/lock.ts', import.meta.url).href)};
      await withMetadataLock(${JSON.stringify(paths.lock)}, async () => {
        const signer = await createReceiptSigner(${JSON.stringify(configuration)}, ${JSON.stringify(paths.chain)}, command => {
          if (command === 'security') return Buffer.from('synthetic interrupted password');
          process.exit(86);
        });
        await signer.address(${JSON.stringify(address)});
      });`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 86, child.stderr);
    const [orphan] = await readdir(paths.chain);
    assert.match(orphan, /^\.signer-/);
    assert.equal(await readFile(join(paths.chain, orphan, 'password'), 'utf8'), 'synthetic interrupted password');
    assert.equal(JSON.parse(await readFile(join(paths.chain, orphan, 'owner.json'), 'utf8')).pid, child.pid);
    await assert.rejects(runReceiptOperation('finalize', { directory: operation }), /Prepare the receipt operation first/);
    assert.deepEqual(await readdir(paths.chain), []);
    await assert.rejects(runReceiptOperation('verify', { directory: operation }), /Prepare the receipt operation first/);
    assert.deepEqual(await readdir(paths.chain), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('signer owner JSON is published atomically and incomplete writes recover before finalization', async t => {
  for (const partial of ['', '{"version":']) await t.test(partial ? 'partial' : 'empty', async child => {
    const fixture = await receiptMetadataFixture(child, { applied: true });
    fixture.advance();
    const paths = operationPaths(fixture.directory), configuration = join(fixture.temporary, 'signers.json');
    await writeFile(join(fixture.temporary, 'key'), '{}', { mode: 0o600 });
    await writeFile(configuration, JSON.stringify({ version: 1, signers: { [address]: {
      keystore: 'key', keychain: { service: 'service', account: 'account' },
    } } }), { mode: 0o600 });
    const script = `import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const original = fs.open;
      fs.open = async (path, ...args) => {
        const handle = await original(path, ...args);
        if (String(path).startsWith(${JSON.stringify(join(paths.chain, '.signer-'))}) && String(path).includes('.owner-')) {
          await handle.writeFile(${JSON.stringify(partial)});
          await handle.sync();
          process.exit(86);
        }
        return handle;
      };
      syncBuiltinESMExports();
      const { createReceiptSigner } = await import(${JSON.stringify(new URL('../../../../scripts/ethereum-receipts/signers.ts', import.meta.url).href)});
      const { withMetadataLock } = await import(${JSON.stringify(new URL('../../../../scripts/ethereum-metadata/lock.ts', import.meta.url).href)});
      await withMetadataLock(${JSON.stringify(paths.lock)}, async () => {
        const signer = await createReceiptSigner(${JSON.stringify(configuration)}, ${JSON.stringify(paths.chain)}, () => process.exit(87));
        await signer.address(${JSON.stringify(address)});
      });`;
    const interrupted = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 10000 });
    assert.equal(interrupted.status, 86, interrupted.stderr);
    const orphan = (await readdir(paths.chain)).find(name => name.startsWith('.signer-'))!;
    const [staging] = await readdir(join(paths.chain, orphan));
    assert.match(staging, /^owner\.json\.owner-[a-f0-9]{64}-\d+\.tmp$/);
    assert.equal(await readFile(join(paths.chain, orphan, staging), 'utf8'), partial);
    await assert.rejects(stat(join(paths.chain, orphan, 'owner.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(paths.chain, orphan, 'password')), { code: 'ENOENT' });
    const result = await runReceiptOperation('finalize', { directory: fixture.directory }, { metadata: fixture.dependencies }) as { status: string };
    assert.equal(result.status, 'complete');
    await assert.rejects(stat(join(paths.chain, orphan)), { code: 'ENOENT' });
  });
});

test('partial signer staging preserves active and foreign owners and malformed canonical markers', async t => {
  for (const scenario of ['active', 'foreign', 'canonical']) await t.test(scenario, async child => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-signer-staging-')));
    child.after(() => rm(directory, { recursive: true, force: true }));
    await ensureReceiptDirectory(directory);
    const temporary = await mkdtemp(join(operationPaths(directory).chain, '.signer-'));
    const hostHash = createHash('sha256').update(scenario === 'foreign' ? `${hostname()}-foreign` : hostname()).digest('hex');
    const marker = join(temporary, scenario === 'canonical' ? 'owner.json' : `owner.json.owner-${hostHash}-${process.pid}.tmp`);
    await writeFile(marker, '{', { mode: 0o600 });
    await assert.rejects(runReceiptOperation('verify', { directory }), /Another host|Another process|Invalid receipt evidence JSON/);
    assert.equal(await readFile(marker, 'utf8'), '{');
  });
});
test('legacy signer cleanup runs for every phase and preserves active, unknown and symlink entries', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-signer-cleanup-')));
  try {
    const operation = join(directory, 'operation');
    await ensureReceiptDirectory(operation);
    const paths = operationPaths(operation);
    for (const command of ['prepare', 'sign', 'broadcast', 'verify', 'apply', 'observe', 'finalize'] as const) {
      const legacy = await mkdtemp(join(paths.chain, '.signer-'));
      await writeFile(join(legacy, 'password'), 'synthetic legacy password', { mode: 0o600 });
      await assert.rejects(runReceiptOperation(command, { directory: operation }));
      assert.deepEqual(await readdir(paths.chain), []);
    }
    const active = await mkdtemp(join(paths.chain, '.signer-'));
    await writeFile(join(active, 'password'), 'synthetic active password', { mode: 0o600 });
    await writeFile(join(active, 'owner.json'), JSON.stringify({ version: 1, host: hostname(), pid: process.pid,
      directory: basename(active) }), { mode: 0o600 });
    await assert.rejects(runReceiptOperation('verify', { directory: operation }), /Another process owns/);
    assert.equal(await readFile(join(active, 'password'), 'utf8'), 'synthetic active password');
    await rm(active, { recursive: true });
    const unknown = await mkdtemp(join(paths.chain, '.signer-'));
    await writeFile(join(unknown, 'other'), 'preserve this file', { mode: 0o600 });
    await assert.rejects(runReceiptOperation('verify', { directory: operation }), /Unrecognized signer temporary contents/);
    assert.equal(await readFile(join(unknown, 'other'), 'utf8'), 'preserve this file');
    await rm(unknown, { recursive: true });
    const external = await mkdtemp(join(directory, 'external-'));
    await writeFile(join(external, 'password'), 'preserve external password', { mode: 0o600 });
    await symlink(external, join(paths.chain, '.signer-abcdef'));
    await assert.rejects(runReceiptOperation('verify', { directory: operation }), /Unsafe signer temporary directory/);
    assert.equal(await readFile(join(external, 'password'), 'utf8'), 'preserve external password');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
