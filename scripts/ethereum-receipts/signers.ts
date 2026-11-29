import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readFile, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseOwnershipStagingName, writeOwnershipFile } from '../shared/ownershipFile.ts';
import { requireReceiptAddress } from './model.ts';
import { assertReceiptDirectory, operationPaths, readReceiptJson } from './files.ts';

export type ReceiptTransactionRequest = {
  to: string; data: string; nonce: number; gasLimit: string; maxFeePerGas: string; maxPriorityFeePerGas: string;
};
export type ReceiptSigner = {
  address(expected: string): Promise<string>;
  signDigest(expected: string, digest: string): Promise<string>;
  signTransaction(expected: string, transaction: ReceiptTransactionRequest): Promise<string>;
};
type SignerProfile = { keystore: string; passwordFile?: string; keychain?: { service: string; account: string } };
export type ReceiptSignerProfiles = { version: 1; signers: Record<string, SignerProfile> };
type Command = (command: string, args: string[], input?: Buffer) => Buffer;
type SignerTemporaryOwner = { version: 1; host: string; pid: number; directory: string };
export async function cleanupReceiptSignerTemporaryFiles(directory: string): Promise<void> {
  await assertReceiptDirectory(directory);
  const { chain, lock } = operationPaths(directory);
  const uid = process.getuid?.();
  assert.ok(uid !== undefined && (await lstat(chain)).uid === uid, 'Receipt signer cleanup requires local directory ownership');
  const lockInfo = await lstat(lock), markers = await readdir(lock);
  assert.ok(lockInfo.isDirectory() && !lockInfo.isSymbolicLink() && lockInfo.uid === uid && (lockInfo.mode & 0o077) === 0 &&
    markers.length === 1 && /^[a-f0-9-]{36}\.json$/.test(markers[0]), 'Signer cleanup requires the operation lock');
  const lockOwner = await readReceiptJson<{ host: string; pid: number; id: string }>(join(lock, markers[0]));
  assert.ok(lockOwner && lockOwner.host === hostname() && lockOwner.pid === process.pid && `${lockOwner.id}.json` === markers[0],
    'Signer cleanup requires ownership of the operation lock');
  for (const name of await readdir(chain)) {
    if (!name.startsWith('.signer-')) continue;
    assert.match(name, /^\.signer-[A-Za-z0-9]{6}$/, 'Unrecognized signer temporary directory');
    const path = join(chain, name), entry = await lstat(path);
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink() && entry.uid === uid && (entry.mode & 0o077) === 0,
      'Unsafe signer temporary directory');
    const children = await readdir(path);
    const staged = children.length === 1 ? parseOwnershipStagingName(children[0]) : null;
    assert.ok(staged?.target === 'owner.json' || children.every(child => child === 'password' || child === 'owner.json'),
      'Unrecognized signer temporary contents');
    for (const child of children) {
      const file = await lstat(join(path, child));
      assert.ok(file.isFile() && !file.isSymbolicLink() && file.uid === uid && (file.mode & 0o077) === 0 && file.nlink === 1 &&
        file.size <= (child === 'password' ? 2 * 1024 * 1024 : 1024), 'Unsafe signer temporary file');
    }
    let ownerPid: number | undefined;
    if (staged) {
      assert.ok(staged.local, 'Another host owns receipt signer temporary files');
      ownerPid = staged.pid;
    } else if (children.includes('owner.json')) {
      const owner = await readReceiptJson<SignerTemporaryOwner>(join(path, 'owner.json'));
      assert.ok(owner && owner.version === 1 && owner.host === hostname() && owner.directory === name &&
        Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff, 'Unrecognized signer temporary owner');
      ownerPid = owner.pid;
    }
    if (ownerPid !== undefined) {
      let active = true;
      try { process.kill(ownerPid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; active = false; }
      assert.ok(!active, 'Another process owns receipt signer temporary files');
    }
    for (const child of children) await unlink(join(path, child));
    await rmdir(path);
  }
}
function run(command: string, args: string[], input?: Buffer): Buffer {
  try { return execFileSync(command, args, { input, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] }); }
  catch { throw new Error(`${command === 'security' ? 'Keychain access' : 'Wallet command'} failed; private details suppressed`); }
}
export function parseReceiptSignerProfiles(value: unknown): ReceiptSignerProfiles {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Invalid signer profile');
  const input = value as ReceiptSignerProfiles;
  assert.deepEqual(Object.keys(input).sort(), ['signers', 'version']);
  assert.equal(input.version, 1);
  assert.ok(input.signers && typeof input.signers === 'object' && !Array.isArray(input.signers));
  for (const [address, profile] of Object.entries(input.signers)) {
    assert.equal(requireReceiptAddress(address), address, 'Signer profile addresses must be lowercase');
    assert.ok(profile && typeof profile === 'object' && !Array.isArray(profile));
    assert.ok(typeof profile.keystore === 'string' && profile.keystore.length > 0);
    assert.equal(Boolean(profile.passwordFile) !== Boolean(profile.keychain), true, 'Choose one password source');
    assert.deepEqual(Object.keys(profile).sort(), (profile.keychain ? ['keychain', 'keystore'] : ['keystore', 'passwordFile']).sort());
    if (profile.keychain) {
      assert.deepEqual(Object.keys(profile.keychain).sort(), ['account', 'service']);
      for (const name of ['account', 'service'] as const) assert.ok(typeof profile.keychain[name] === 'string' && profile.keychain[name].length > 0 && profile.keychain[name].length <= 200);
    } else assert.ok(typeof profile.passwordFile === 'string' && profile.passwordFile.length > 0);
  }
  return input;
}
export async function createReceiptSigner(configuration: string, temporaryDirectory: string, command: Command = run): Promise<ReceiptSigner> {
  const configPath = resolve(configuration);
  const entry = await lstat(configPath);
  assert.ok(entry.isFile() && !entry.isSymbolicLink() && (entry.mode & 0o077) === 0 && entry.size <= 1024 * 1024, 'Signer configuration must be a private bounded regular file');
  const source = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { throw new Error('Signer configuration is not valid JSON'); }
  const profiles = parseReceiptSignerProfiles(parsed);
  const resolvePath = (value: string) => value.startsWith('~/') ? join(homedir(), value.slice(2)) : isAbsolute(value) ? value : resolve(dirname(configPath), value);
  const withWallet = async <T>(expected: string, work: (args: string[]) => T): Promise<T> => {
    const profile = profiles.signers[requireReceiptAddress(expected)];
    assert.ok(profile, `No signer profile for ${expected}`);
    const keystore = resolvePath(profile.keystore);
    const keyStat = await lstat(keystore);
    assert.ok(keyStat.isFile() && !keyStat.isSymbolicLink(), 'Keystore must be a regular file');
    let temporary: string | undefined;
    try {
      let passwordFile: string;
      if (profile.keychain) {
        temporary = await mkdtemp(join(temporaryDirectory, '.signer-'));
        const owner: SignerTemporaryOwner = { version: 1, host: hostname(), pid: process.pid, directory: basename(temporary) };
        await writeOwnershipFile(join(temporary, 'owner.json'), owner);
        const password = command('security', ['find-generic-password', '-s', profile.keychain.service, '-a', profile.keychain.account, '-w']);
        passwordFile = join(temporary, 'password');
        try { await writeFile(passwordFile, password, { mode: 0o600, flag: 'wx' }); } finally { password.fill(0); }
      } else {
        passwordFile = resolvePath(profile.passwordFile!);
        const stat = await lstat(passwordFile);
        assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Password source must be a private regular file');
      }
      const args = ['--keystore', keystore, '--password-file', passwordFile];
      const actual = command('cast', ['wallet', 'address', ...args]).toString().trim().toLowerCase();
      assert.equal(actual, expected.toLowerCase(), 'Keystore does not match the required signer');
      return work(args);
    } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
  };
  return {
    address: expected => withWallet(expected, () => expected.toLowerCase()),
    signDigest: (expected, digest) => {
      assert.match(digest, /^0x[a-f0-9]{64}$/i, 'Invalid authorization digest');
      return withWallet(expected, args => command('cast', ['wallet', 'sign', '--no-hash', digest, ...args]).toString().trim());
    },
    signTransaction: (expected, tx) => withWallet(expected, args => command('cast', ['mktx', tx.to, tx.data, '--chain', '1',
      '--nonce', String(tx.nonce), '--gas-limit', tx.gasLimit, '--gas-price', tx.maxFeePerGas,
      '--priority-gas-price', tx.maxPriorityFeePerGas, '--value', '0', ...args]).toString().trim()),
  };
}
export function decodeReceiptTransaction(raw: string): Record<string, any> {
  assert.match(raw, /^0x(?:[a-f0-9]{2})+$/i, 'Invalid signed transaction encoding');
  const result = run('cast', ['decode-transaction', raw]).toString();
  try {
    let decoded = JSON.parse(result);
    if (typeof decoded === 'string') decoded = JSON.parse(decoded);
    return decoded;
  } catch { throw new Error('Wallet returned invalid decoded transaction JSON'); }
}
