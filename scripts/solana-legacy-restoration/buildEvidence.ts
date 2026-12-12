import assert from 'node:assert/strict';
import { PublicKey, type Connection } from '@solana/web3.js';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { sha256 } from './plan.ts';

const REQUIRED_SOURCES = [
  'onchain/Anchor.toml', 'onchain/Cargo.lock', 'onchain/Cargo.toml', 'onchain/programs/box_minter/Cargo.toml',
  'onchain/programs/box_minter/src/lib.rs', 'onchain/programs/box_minter/src/retired_drop.rs',
  'onchain/programs/box_minter/tests/split_payments_sbf.rs', 'onchain/programs/box_minter/tests/support/retired_drop_existing_programs.rs',
];
const DEPENDENCIES: Record<string, string> = { mpl_core: MPL_CORE_PROGRAM_ADDRESS, bubblegum: BUBBLEGUM_PROGRAM_ADDRESS, compression: MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, mpl_noop: MPL_NOOP_PROGRAM_ADDRESS, spl_noop: SPL_NOOP_PROGRAM_ADDRESS };
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
type BuildEvidence = {
  status: 'built-and-tested'; cluster: 'mainnet-beta'; builtAt: string; sha256: string; bytes: number; sbpfVersion: 3;
  sourceHashes: Record<string, string>; tests: string[]; noSignaturesOrBroadcasts: true;
  dependencies: { name: string; address: string; programData?: string; bytes: number; sha256: string; elfFlags: number }[];
};
function object(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function digest(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

export function validateBuildEvidence(value: unknown, elf: Uint8Array, readSource: (relativePath: string) => Uint8Array): BuildEvidence {
  assert(object(value), 'A tested build report is required');
  assert(elf.length >= 64 && Buffer.from(elf).subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 2, 1])) && Buffer.from(elf).readUInt32LE(48) === 3, 'Build artifact is not an SBPF v3 ELF');
  assert(value.status === 'built-and-tested' && value.cluster === 'mainnet-beta' && value.sbpfVersion === 3 && value.noSignaturesOrBroadcasts === true, 'Build report does not attest a tested mainnet SBPF v3 artifact');
  assert.equal(value.sha256, sha256(elf), 'Build report belongs to another ELF');
  assert.equal(value.bytes, elf.length, 'Build report artifact length differs');
  assert(typeof value.builtAt === 'string' && Number.isFinite(Date.parse(value.builtAt)));
  const tests = value.tests;
  assert(Array.isArray(tests) && new Set(tests).size === tests.length && ['split_payments_sbf', 'retired_drop_existing_programs'].every((name) => tests.includes(name)), 'Required exact-ELF test suites are missing from the build report');
  assert(object(value.sourceHashes) && REQUIRED_SOURCES.every((file) => Object.hasOwn(value.sourceHashes!, file)), 'Build report source coverage is incomplete');
  for (const [file, expected] of Object.entries(value.sourceHashes)) {
    assert(/^onchain\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(file) && !file.split('/').some((part) => part === '.' || part === '..') && digest(expected), 'Invalid build report source path or hash');
    assert.equal(sha256(readSource(file)), expected, `Tested build source changed: ${file}`);
  }
  assert(Array.isArray(value.dependencies) && value.dependencies.length === Object.keys(DEPENDENCIES).length, 'Build report protocol dependencies are incomplete');
  const seen = new Set<string>();
  for (const entry of value.dependencies) {
    assert(object(entry) && typeof entry.name === 'string' && !seen.has(entry.name));
    assert.equal(entry.address, DEPENDENCIES[entry.name], 'Unexpected tested protocol dependency');
    assert(Number.isSafeInteger(entry.bytes) && Number(entry.bytes) >= 64 && digest(entry.sha256) && Number.isSafeInteger(entry.elfFlags));
    if (entry.programData !== undefined) assert(typeof entry.programData === 'string' && new PublicKey(entry.programData).toBase58() === entry.programData);
    seen.add(entry.name);
  }
  return value as unknown as BuildEvidence;
}

export async function verifyBuildDependencies(connection: Connection, evidence: BuildEvidence): Promise<void> {
  for (const dependency of evidence.dependencies) {
    const program = await connection.getAccountInfo(new PublicKey(dependency.address), 'finalized');
    assert(program?.executable, 'A tested protocol dependency is unavailable');
    let payload: Buffer;
    if (dependency.programData) {
      assert(program.owner.toBase58() === LOADER && program.data.readUInt32LE(0) === 2 && new PublicKey(program.data.subarray(4, 36)).toBase58() === dependency.programData, 'Protocol ProgramData identity changed');
      const data = await connection.getAccountInfo(new PublicKey(dependency.programData), 'finalized');
      assert(data && data.owner.toBase58() === LOADER && !data.executable && data.data.readUInt32LE(0) === 3);
      payload = data.data.subarray(45);
    } else {
      assert.equal(program.owner.toBase58(), 'BPFLoader2111111111111111111111111111111111');
      payload = program.data;
    }
    assert.equal(payload.length, dependency.bytes, 'Tested protocol image length changed; rehearse again');
    assert.equal(sha256(payload), dependency.sha256, 'Tested protocol image changed; rehearse again');
    assert.equal(payload.readUInt32LE(48), dependency.elfFlags);
  }
}
