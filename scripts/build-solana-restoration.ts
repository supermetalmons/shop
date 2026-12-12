import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { createScriptSolanaConnection } from './shared/solanaRpcEnvironment.ts';
import { createSolanaBuildWorkspace } from './shared/solanaBuild.ts';
import { writeDurableFile } from './shared/durableFile.ts';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS } from '../shared/solanaProgramAddresses.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const DEPENDENCIES = [
  ['mpl_core', MPL_CORE_PROGRAM_ADDRESS], ['bubblegum', BUBBLEGUM_PROGRAM_ADDRESS],
  ['compression', MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS], ['mpl_noop', MPL_NOOP_PROGRAM_ADDRESS], ['spl_noop', SPL_NOOP_PROGRAM_ADDRESS],
] as const;

async function prepareRestorationTestPrograms(directory: string) {
  const connection = createScriptSolanaConnection({ cluster: 'mainnet-beta', root: ROOT });
  assert.equal(await connection.getGenesisHash(), '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  mkdirSync(path.join(directory, 'mainnet-beta'), { recursive: true });
  const programs = [];
  for (const [name, address] of DEPENDENCIES) {
    const result = await connection.getAccountInfoAndContext(new PublicKey(address), 'finalized');
    const account = result.value;
    assert(account?.executable, 'Fixture dependency is not executable');
    let bytes: Buffer;
    let programData: string | undefined;
    if (account.owner.toBase58() === 'BPFLoaderUpgradeab1e11111111111111111111111') {
      assert.equal(account.data.readUInt32LE(0), 2);
      programData = new PublicKey(account.data.subarray(4, 36)).toBase58();
      const data = await connection.getAccountInfo(new PublicKey(programData), { commitment: 'finalized', minContextSlot: result.context.slot });
      assert(data);
      assert(data.owner.equals(account.owner) && !data.executable && data.data.readUInt32LE(0) === 3);
      bytes = data.data.subarray(45);
    } else {
      assert.equal(account.owner.toBase58(), 'BPFLoader2111111111111111111111111111111111');
      bytes = account.data;
    }
    assert(bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])));
    writeFileSync(path.join(directory, 'mainnet-beta', `${name}.so`), bytes);
    programs.push({ name, address, programData, slot: result.context.slot, bytes: bytes.length, sha256: hash(bytes), elfFlags: bytes.readUInt32LE(48) });
  }
  writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(programs, null, 2) + '\n');
  return programs;
}

async function buildSolanaRestoration(outputDirectory: string) {
  const output = path.resolve(outputDirectory);
  assert(output.startsWith(path.join(ROOT, '.operations') + path.sep), 'Build output must be under this checkout’s .operations directory');
  assert(!existsSync(path.join(output, 'build-report.json')), 'A frozen build already exists; use a new build directory');
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const fixtures = path.join(output, 'test-programs');
  const dependencies = await prepareRestorationTestPrograms(fixtures);
  const logPath = path.join(output, 'build.log');
  const log = openSync(logPath, 'w', 0o600);
  const workspace = createSolanaBuildWorkspace({ onchainDirectory: path.join(ROOT, 'onchain'), buildFeature: 'mainnet-program-id' });
  const sourceHashes: Record<string, string> = {};
  const collect = (directory: string, relative = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'target') continue;
      const next = path.join(relative, entry.name), absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) collect(absolute, next);
      else if (entry.isFile()) sourceHashes[`onchain/${next}`] = hash(readFileSync(absolute));
    }
  };
  collect(workspace.directory);
  const run = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; label: string }) => {
    console.log(options.label);
    const result = spawnSync(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', log, log] });
    if (result.error || result.status !== 0) throw new Error(`${options.label} failed; inspect ${logPath}`, { cause: result.error });
  };
  try {
    const artifact = await workspace.build(run);
    const lifecycleLogOffset = statSync(logPath).size;
    run('cargo', ['test', '--locked', '--features', 'retired-drop-tests', '--test', 'two_config_existing_programs', 'retired_drop_existing_programs'], {
      cwd: workspace.directory,
      env: { ...workspace.env, BOX_MINTER_SBF_PATH: artifact.path, TWO_CONFIG_FIXTURES_DIR: fixtures },
      label: 'Retired-drop lifecycle tests against the exact SBPF v3 ELF and live protocol binaries',
    });
    assert.match(readFileSync(logPath).subarray(lifecycleLogOffset).toString('utf8'), /test result: ok\. [1-9]\d* passed; 0 failed/, 'The real-program lifecycle suite did not run successfully');
    artifact.verify();
    const destination = path.join(output, 'shared-minter.so');
    copyFileSync(artifact.path, destination);
    chmodSync(destination, 0o400);
    assert.equal(hash(readFileSync(destination)), artifact.sha256);
    for (const [file, expected] of Object.entries(sourceHashes)) assert.equal(hash(readFileSync(path.join(ROOT, file))), expected, 'Source changed while the build was running');
    const report = { status: 'built-and-tested', builtAt: new Date().toISOString(), cluster: 'mainnet-beta', artifact: destination, sha256: artifact.sha256, bytes: artifact.bytes, sbpfVersion: 3, sourceHashes, dependencies, tests: ['split_payments_sbf', 'retired_drop_existing_programs'], logPath, noSignaturesOrBroadcasts: true };
    writeDurableFile({ filePath: path.join(output, 'build-report.json'), source: JSON.stringify(report, null, 2) + '\n', mode: 'create', permissions: 0o600, verificationMessage: 'Frozen build report persistence failed' });
    return report;
  } finally {
    closeSync(log);
    workspace.cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(process.argv.length === 4 && process.argv[2] === '--out', 'Usage: build-solana-restoration.ts --out .operations/<build-directory>');
  buildSolanaRestoration(process.argv[3]).then((report) => console.log(JSON.stringify(report, null, 2))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
