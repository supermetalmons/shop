import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PublicKey, type Connection, type Keypair } from '@solana/web3.js';
import { writeDurableFile } from './durableFile.ts';
import { prepareOperationPath } from './operationLocations.ts';
import { BPF_LOADER_UPGRADEABLE, programImagesAreEquivalent, sha256 } from './upgradeProgramSnapshot.ts';
import { loadResumeBufferKeypair } from './upgradeResumeBuffer.ts';

const loader = new PublicKey(BPF_LOADER_UPGRADEABLE);

export type FreshDropProgramRecord = { sha256: string; bytes: number; finalizedSlot?: number };

function legacyProgramKeypair(root: string, programId: string) {
  let directory = root;
  for (const part of ['onchain', 'target', 'deploy']) {
    directory = join(directory, part);
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  }
  const legacyName = /^box_minter-keypair(?:\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.bak|\.bak\.\d+)?\.json$/;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !legacyName.test(entry.name)) continue;
    try { return loadResumeBufferKeypair(join(directory, entry.name), programId); }
    catch { continue; }
  }
}

function verifyProgramKeypair(filePath: string, programId: string) {
  try {
    assert(lstatSync(filePath).isFile());
    loadResumeBufferKeypair(filePath, programId);
  } catch {
    throw new Error(`Expected a private program keypair for ${programId} at ${filePath}.`);
  }
}

export function prepareFreshProgramKeypair(root: string, program: PublicKey, generated?: Keypair): string {
  const programId = program.toBase58();
  const repository = realpathSync(root);
  const filePath = join(repository, '.operations', 'drop-program-keypairs', `${programId}.json`);
  prepareOperationPath(repository, filePath);
  const directory = lstatSync(dirname(filePath));
  assert((directory.mode & 0o077) === 0 && (!process.getuid || directory.uid === process.getuid()),
    'The program keypair directory must be private and owned by the deployer.');
  if (!lstatSync(filePath, { throwIfNoEntry: false })) {
    const keypair = generated ?? legacyProgramKeypair(repository, programId);
    assert(keypair && keypair.publicKey.equals(program), `Restore the private program keypair for ${programId} at ${filePath}.`);
    writeDurableFile({ filePath, source: JSON.stringify([...keypair.secretKey]), mode: 'create',
      verificationMessage: 'Unable to verify the new program keypair.' });
  }
  verifyProgramKeypair(filePath, programId);
  return filePath;
}

export async function ensureFreshDropProgram({
  connection, programId, payer, prepareProgramKeypair, artifact, minimumSlot, recorded, record, deploy, allowRetry,
}: {
  connection: Pick<Connection, 'getMultipleAccountsInfoAndContext'>;
  programId: PublicKey;
  payer: PublicKey;
  prepareProgramKeypair(): string;
  minimumSlot: number;
  artifact: { path: string; bytes: number; sha256: string; verify(): void };
  recorded?: FreshDropProgramRecord;
  record(value: FreshDropProgramRecord): void;
  deploy(programKeypairPath: string): void;
  allowRetry?: boolean;
}): Promise<number> {
  artifact.verify();
  const binary = readFileSync(artifact.path);
  const pin = { sha256: sha256(binary), bytes: binary.length };
  assert(pin.bytes > 0 && pin.sha256 === artifact.sha256 && pin.bytes === artifact.bytes, 'Fresh program artifact changed.');
  if (recorded) {
    assert(recorded.sha256 === pin.sha256 && recorded.bytes === pin.bytes, 'Fresh program differs from the journaled ELF.');
    assert(recorded.finalizedSlot === undefined || Number.isSafeInteger(recorded.finalizedSlot) && recorded.finalizedSlot >= 0,
      'Invalid finalized program slot in deployment journal.');
  }

  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  const read = async (commitment: 'finalized' | 'processed', minContextSlot: number) => {
    const { context, value } = await connection.getMultipleAccountsInfoAndContext([programId, programData], { commitment, minContextSlot });
    assert(Number.isSafeInteger(context.slot) && context.slot >= minContextSlot && value.length === 2,
      'Stale or incomplete program snapshot.');
    const [program, data] = value;
    if (program === null && data === null) return { slot: context.slot, deployed: false };
    assert(program?.executable && program.owner.equals(loader) && program.data.length === 36 &&
      program.data.readUInt32LE(0) === 2 && program.data.subarray(4).equals(programData.toBuffer()), 'Unexpected program account or ProgramData pointer.');
    assert(data && !data.executable && data.owner.equals(loader) && data.data.length > 45 &&
      data.data.readUInt32LE(0) === 3 && data.data.readBigUInt64LE(4) <= BigInt(context.slot), 'Invalid ProgramData account.');
    assert(data.data[12] === 1 && data.data.subarray(13, 45).equals(payer.toBuffer()), 'Unexpected program upgrade authority.');
    const image = data.data.subarray(45);
    assert(programImagesAreEquivalent({ localBinary: binary, deployedImage: image, payloadCapacity: image.length }),
      'Existing program differs from the tested ELF. Fresh deployment cannot upgrade a program.');
    return { slot: context.slot, deployed: true };
  };

  assert(Number.isSafeInteger(minimumSlot) && minimumSlot >= 0, 'Invalid minimum deployment slot.');
  let state = await read('finalized', Math.max(minimumSlot, recorded?.finalizedSlot ?? 0));
  if (!state.deployed) {
    assert(recorded?.finalizedSlot === undefined, 'The finalized program disappeared. Preserve the journal and inspect the deployment.');
    const recovery = `Preserve the journal and reconcile program ${programId.toBase58()} and the CLI upload buffer before retrying.`;
    assert(!recorded || allowRetry === true, `Earlier CLI deployment is unconfirmed. ${recovery}`);
    assert(!(await read('processed', state.slot)).deployed, 'Program is awaiting finality. Rerun the same deployment after it finalizes.');
    artifact.verify();
    const programKeypairPath = prepareProgramKeypair();
    record(pin);
    artifact.verify();
    verifyProgramKeypair(programKeypairPath, programId.toBase58());
    try { deploy(programKeypairPath); }
    catch (cause) { throw new Error(`CLI deployment is unconfirmed. ${recovery}`, { cause }); }
    state = await read('finalized', state.slot);
    assert(state.deployed, `CLI returned without a finalized program. ${recovery}`);
  }
  record({ ...pin, finalizedSlot: state.slot });
  return state.slot;
}
