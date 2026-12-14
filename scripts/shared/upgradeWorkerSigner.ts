import assert from 'node:assert/strict';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction, type AccountInfo, type Connection, type SimulatedTransactionResponse } from '@solana/web3.js';
import { SOLANA_GENESIS_HASHES } from '../../shared/solanaGenesis.ts';
import { WorkerSubmissionPending, runWorkerTransaction, type WorkerTransactionOperation } from '../ops/worker-transaction/index.ts';
import { runWorkerTransactionBatch, type WorkerTransactionBatchJournal } from '../ops/worker-transaction/batch.ts';
import { buildTransaction } from '../ops/worker-transaction/transaction.ts';
import { syncParentDirectory, writeDurableFile } from './durableFile.ts';
import { operationPathCandidates, prepareOperationPath, resolveOperationPath } from './operationLocations.ts';
import { BPF_LOADER_UPGRADEABLE, assertProgramBinaryFitsProgramData, assertProgramImageEquivalent, programImagesAreEquivalent, sha256 } from './upgradeProgramSnapshot.ts';
import { assertResumeBufferComplete, inspectResumeBufferAccount } from './upgradeResumeBuffer.ts';

const LOADER = new PublicKey(BPF_LOADER_UPGRADEABLE);
const CHUNK_BYTES = 900;
const BATCH_SIZE = 32;
const MAX_FEE = 10_000;
type ChainAccount = AccountInfo<Buffer> | null;
type ProgramState = { deploymentSlot: number; payloadBytes: number; payloadSha256: string; lamports: number };
type Intent = { version: 1; programId: string; programData: string; authority: string; buffer: string; seed: string; elfSha256: string; elfBytes: number; chunkBytes: number; batchSize: number; maxFeeLamports: number; supersededSlot?: number };
type TransactionReceipt = { operationId: string; signature: string; finalizedSlot: number; feeLamports: number };
type Costs = { bufferRentLamports: number; bufferFundingLamports: number; estimatedFeesLamports: number; maxFeesLamports: number };
type UpgradeJournal = { version: 1; intent: Intent; intentSha256: string; configsSha256: string; before: ProgramState; creation: { kind: 'create' | 'allocate' | 'observed'; fundingLamports: number }; costs: Costs; transactions: Record<string, TransactionReceipt>; expectedPayloadBytes?: number; completed?: TransactionReceipt };
export type WorkerSignedUpgradeOptions = {
  root: string;
  connection: Connection;
  programId: PublicKey;
  authority: string;
  localBinary: Buffer;
  expectedElfSha256: string;
  configsSha256: string;
  assertReady: (minContextSlot: number) => Promise<number>;
  verifyUpgrade: (minSlot: number, expectedPayloadBytes: number) => Promise<void>;
  checkCancelled?: () => void;
  write: boolean;
  recoverOnly?: boolean;
};
type Dependencies = { transaction?: typeof runWorkerTransaction; batch?: typeof runWorkerTransactionBatch };

function integer(value: number, label: string): number {
  assert(Number.isSafeInteger(value) && value >= 0, `Invalid ${label}`);
  return value;
}
function bufferRent(value: number): number {
  assert(Number.isSafeInteger(value) && value > 0, 'Invalid Worker upgrade buffer rent');
  return value;
}
function emptySystemAccount(account: ChainAccount): boolean {
  return account === null || (!account.executable && account.owner.equals(SystemProgram.programId) && account.data.length === 0);
}
function simulationAccounts(result: SimulatedTransactionResponse, count: number): ChainAccount[] {
  assert.equal(result.err, null, 'Worker upgrade simulation failed');
  assert(result.accounts && result.accounts.length === count, 'Worker upgrade simulation account coverage differs');
  return result.accounts.map(account => account && account.lamports !== 0
    ? { ...account, owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') } as AccountInfo<Buffer> : null);
}
function programState(accounts: ChainAccount[], intent: Intent): { state: ProgramState; image: Buffer } {
  const [program, data] = accounts;
  assert(program?.executable && program.owner.equals(LOADER) && program.data.length === 36 && program.data.readUInt32LE(0) === 2, 'Worker upgrade program identity differs');
  assert.equal(new PublicKey(program.data.subarray(4)).toBase58(), intent.programData, 'Worker upgrade ProgramData address differs');
  assert(data && !data.executable && data.owner.equals(LOADER) && data.data.length >= 45 && data.data.readUInt32LE(0) === 3 && data.data[12] === 1, 'Worker upgrade ProgramData state differs');
  assert.equal(new PublicKey(data.data.subarray(13, 45)).toBase58(), intent.authority, 'Worker upgrade authority differs');
  const image = data.data.subarray(45);
  return { image, state: { deploymentSlot: integer(Number(data.data.readBigUInt64LE(4)), 'deployment slot'), payloadBytes: image.length, payloadSha256: sha256(image), lamports: integer(data.lamports, 'ProgramData balance') } };
}
function loaderInstruction(kind: number, keys: TransactionInstruction['keys'], tail = Buffer.alloc(0)): TransactionInstruction {
  const tag = Buffer.alloc(4); tag.writeUInt32LE(kind);
  return new TransactionInstruction({ programId: LOADER, keys, data: Buffer.concat([tag, tail]) });
}
function freezeBinary(file: string, binary: Buffer): void {
  if (!existsSync(file)) {
    const descriptor = openSync(file, 'wx', 0o400);
    try { writeFileSync(descriptor, binary); fsyncSync(descriptor); } finally { closeSync(descriptor); }
    syncParentDirectory(file);
  }
  assert.equal(sha256(readFileSync(file)), sha256(binary), 'Frozen Worker upgrade ELF differs');
}

function upgradeIdentity(programId: string, authority: string, elfSha256: string, supersededSlot?: number) {
  const fields = [programId, authority, elfSha256];
  if (supersededSlot !== undefined) fields.push(String(integer(supersededSlot, 'superseded upgrade slot')));
  return sha256(Buffer.from(JSON.stringify(fields)));
}

function upgradeJournalNames(root: string) {
  const roots = operationPathCandidates(root, 'worker-upgrades');
  return new Set(roots.flatMap(directory => existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []));
}

function matchingUpgrade(options: Pick<WorkerSignedUpgradeOptions, 'root' | 'programId' | 'expectedElfSha256'>, name: string) {
  const directory = resolveOperationPath(options.root, `worker-upgrades/${name}`), file = path.join(directory, 'journal.json');
  if (!existsSync(file)) return;
  const journal = JSON.parse(readFileSync(file, 'utf8')) as UpgradeJournal;
  if (journal.intent?.programId !== options.programId.toBase58() || journal.intent.elfSha256 !== options.expectedElfSha256) return;
  const identity = upgradeIdentity(journal.intent.programId, journal.intent.authority, journal.intent.elfSha256, journal.intent.supersededSlot);
  assert.equal(name, `worker-upgrade-${identity.slice(0, 20)}`, 'Worker upgrade journal directory differs from its identity');
  return { directory, journal };
}

export async function runWorkerSignedUpgrade(options: WorkerSignedUpgradeOptions, dependencies: Dependencies = {}) {
  if (options.recoverOnly) {
    assert(options.write, 'Worker upgrade recovery requires write authorization');
    return recoverWorkerSignedUpgrade(options, dependencies);
  }
  for (const name of upgradeJournalNames(options.root)) {
    const match = matchingUpgrade(options, name);
    if (match && !match.journal.completed) assert.equal(match.journal.intent.authority, options.authority, 'Unfinished Worker upgrade belongs to another authority');
  }
  let supersededSlot: number | undefined, minimumSlot = 0;
  for (;;) {
    const result = await runUpgradeAttempt(options, dependencies, supersededSlot, minimumSlot);
    if (result.mode !== 'superseded') return result;
    supersededSlot = result.slot;
    minimumSlot = result.minimumSlot;
  }
}

async function runUpgradeAttempt(options: WorkerSignedUpgradeOptions, dependencies: Dependencies, supersededSlot?: number, minimumSlot = 0) {
  if (!options.recoverOnly) assert(/^[a-f0-9]{64}$/.test(options.configsSha256), 'Invalid Worker upgrade config audit hash');
  const binary = Buffer.from(options.localBinary), root = path.resolve(options.root), connection = options.connection;
  assert(/^[a-f0-9]{64}$/.test(options.expectedElfSha256) && sha256(binary) === options.expectedElfSha256, 'Approved Worker upgrade ELF hash differs');
  assert(binary.length >= 64 && binary.length <= 10 * 1024 * 1024 - 45 && binary.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 2, 1])) && binary.readUInt32LE(48) === 3, 'Worker upgrade requires an ELF64 SBPF v3 artifact');
  const authority = new PublicKey(options.authority), program = new PublicKey(options.programId.toBytes());
  assert.equal(authority.toBase58(), options.authority);
  const identity = upgradeIdentity(program.toBase58(), options.authority, options.expectedElfSha256, supersededSlot);
  const id = `worker-upgrade-${identity.slice(0, 20)}`, seed = `upgrade-${identity.slice(0, 24)}`;
  const buffer = await PublicKey.createWithSeed(authority, seed, LOADER);
  const programData = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
  const intent: Intent = { version: 1, programId: program.toBase58(), programData: programData.toBase58(), authority: options.authority, buffer: buffer.toBase58(), seed, elfSha256: options.expectedElfSha256, elfBytes: binary.length, chunkBytes: CHUNK_BYTES, batchSize: BATCH_SIZE, maxFeeLamports: MAX_FEE,
    ...(supersededSlot === undefined ? {} : { supersededSlot }) };
  const intentSha256 = sha256(Buffer.from(JSON.stringify(intent)));
  const directory = resolveOperationPath(root, `worker-upgrades/${id}`), journalPath = path.join(directory, 'journal.json');
  const createId = `${id}-create`, upgradeId = `${id}-upgrade`;
  const chunks = Array.from({ length: Math.ceil(binary.length / CHUNK_BYTES) }, (_, index) => ({
    id: `${id}-write-${String(index).padStart(5, '0')}`, offset: index * CHUNK_BYTES, bytes: binary.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES),
  }));
  const batches = Array.from({ length: Math.ceil(chunks.length / BATCH_SIZE) }, (_, index) => ({ id: `${id}-batch-${String(index).padStart(3, '0')}`, chunks: chunks.slice(index * BATCH_SIZE, (index + 1) * BATCH_SIZE) }));
  const fullFeeCap = (chunks.length + 2) * MAX_FEE;
  const runTransaction = dependencies.transaction ?? runWorkerTransaction, runBatch = dependencies.batch ?? runWorkerTransactionBatch;
  const childPath = (operationId: string) => path.join(resolveOperationPath(root, `worker-transactions/${operationId}`), 'journal.json');
  const hasChild = (operationId: string) => existsSync(childPath(operationId));
  const loadJournal = (): UpgradeJournal | undefined => {
    if (!existsSync(journalPath)) return undefined;
    const value = JSON.parse(readFileSync(journalPath, 'utf8')) as UpgradeJournal;
    assert(value.version === 1 && value.intentSha256 === intentSha256, 'Worker upgrade journal belongs to another intent');
    assert.deepEqual(value.intent, intent, 'Worker upgrade intent changed');
    assert(value.before && value.creation && value.transactions && value.costs, 'Worker upgrade journal is incomplete');
    integer(value.creation.fundingLamports, 'recorded buffer funding');
    assert(['create', 'allocate', 'observed'].includes(value.creation.kind), 'Invalid recorded buffer creation');
    integer(value.before.deploymentSlot, 'recorded deployment slot'); integer(value.before.lamports, 'recorded ProgramData balance');
    if (supersededSlot !== undefined) assert(value.before.deploymentSlot > supersededSlot, 'Worker upgrade baseline predates the superseded deployment');
    if (value.completed) {
      assert.equal(value.completed.operationId, upgradeId, 'Worker upgrade completion belongs to another operation');
      assert.deepEqual(value.completed, value.transactions[upgradeId], 'Worker upgrade completion receipt differs');
      assert(integer(value.completed.finalizedSlot, 'completed upgrade slot') > value.before.deploymentSlot, 'Worker upgrade completion slot did not advance');
    } else if (!options.recoverOnly) {
      assert.equal(value.configsSha256, options.configsSha256, 'Shared program config audit changed since the Worker upgrade began or its original audit is missing');
    }
    assert(/^[a-f0-9]{64}$/.test(value.before.payloadSha256));
    assertProgramBinaryFitsProgramData({ programId: intent.programId, binaryBytes: binary.length, programDataBytes: value.before.payloadBytes });
    if (value.expectedPayloadBytes !== undefined) assert(value.expectedPayloadBytes === value.before.payloadBytes || value.expectedPayloadBytes === binary.length, 'Recorded Worker upgrade payload size is outside the reviewed scope');
    integer(value.costs.estimatedFeesLamports, 'recorded fee estimate');
    if (!options.recoverOnly) assert(value.creation.fundingLamports <= bufferRent(value.costs.bufferRentLamports), 'Recorded buffer funding exceeds its budget');
    assert.equal(value.costs.bufferFundingLamports, value.creation.fundingLamports, 'Recorded buffer funding differs');
    assert(value.creation.kind !== 'observed' || value.creation.fundingLamports === 0, 'Observed buffers cannot require creation funding');
    assert.equal(value.costs.maxFeesLamports, fullFeeCap, 'Recorded Worker upgrade fee budget differs');
    return value;
  };
  let journal = loadJournal();
  if (options.recoverOnly && !journal) return { mode: 'recovered' as const, cleanupComplete: true };
  const persist = () => writeDurableFile({ filePath: journalPath, source: JSON.stringify(journal, null, 2) + '\n', mode: 'replace', permissions: 0o600, verificationMessage: 'Worker upgrade journal persistence failed' });
  const readProgram = async (slot = 0) => {
    assert.equal(await connection.getGenesisHash(), SOLANA_GENESIS_HASHES['mainnet-beta'], 'Worker upgrade requires mainnet');
    const minContextSlot = Math.max(minimumSlot, slot);
    const result = await connection.getMultipleAccountsInfoAndContext([program, programData], { commitment: 'finalized', minContextSlot });
    assert(integer(result.context.slot, 'program context slot') >= minContextSlot, 'Stale Worker upgrade program read');
    minimumSlot = result.context.slot;
    const current = programState(result.value, intent);
    assert(current.state.deploymentSlot <= result.context.slot, 'Worker upgrade deployment slot is ahead of the finalized snapshot');
    if (supersededSlot !== undefined) assert(current.state.deploymentSlot > supersededSlot, 'Worker upgrade read predates the superseded deployment');
    return current;
  };
  const readReadyProgram = async (slot = 0) => {
    const required = Math.max(minimumSlot, slot);
    const observed = integer(await options.assertReady(required), 'readiness context slot');
    assert(observed >= required, 'Stale Worker upgrade readiness check');
    minimumSlot = observed;
    return readProgram();
  };
  let completedProgram: ReturnType<typeof programState> | undefined;
  if (journal?.completed && !options.recoverOnly) {
    const slot = journal.completed.finalizedSlot;
    completedProgram = await readReadyProgram(slot);
    if (completedProgram.state.deploymentSlot > slot) return { mode: 'superseded' as const, slot, minimumSlot };
    assert.equal(completedProgram.state.deploymentSlot, slot, 'Worker upgrade deployment slot regressed');
  }
  const readBuffer = async (slot = 0) => {
    const minContextSlot = Math.max(minimumSlot, slot);
    const result = await connection.getAccountInfoAndContext(buffer, { commitment: 'finalized', minContextSlot });
    assert(integer(result.context.slot, 'buffer context slot') >= minContextSlot, 'Stale Worker upgrade buffer read');
    minimumSlot = Math.max(minimumSlot, result.context.slot);
    return result;
  };
  const inspectBuffer = (account: ChainAccount, slot = 0, rent = journal!.costs.bufferRentLamports) => inspectResumeBufferAccount({ contextSlot: slot, pubkey: buffer, account, expectedAuthority: intent.authority, localBinary: binary, minimumRentExemptLamports: rent });
  const assertBaseline = (current: ProgramState) => {
    assert(current.lamports >= journal!.before.lamports, 'ProgramData balance decreased during the Worker upload');
    assert.deepEqual(current, { ...journal!.before, lamports: current.lamports }, 'Deployed program changed during the Worker upload');
  };
  const ready = async () => assertBaseline((await readReadyProgram()).state);
  const baseOperation = (operationId: string, instructions: TransactionInstruction[], accounts: PublicKey[]): WorkerTransactionOperation => ({
    id: operationId, cluster: 'mainnet-beta', authority: intent.authority, instructions, simulationAccounts: accounts.map(String), maxFeeLamports: MAX_FEE,
    preflight: async () => { throw new Error('Worker upgrade operation has no preflight'); },
    validateSimulation: () => { throw new Error('Worker upgrade operation has no simulation validation'); },
    verify: async () => { throw new Error('Worker upgrade operation has no final verification'); },
  });
  const createOperation = (creation = journal!.creation): WorkerTransactionOperation => {
    const funding = creation.fundingLamports;
    const instructions = creation.kind === 'create'
      ? [SystemProgram.createAccountWithSeed({ fromPubkey: authority, newAccountPubkey: buffer, basePubkey: authority, seed, lamports: funding, space: 37 + binary.length, programId: LOADER })]
      : [...(funding ? [SystemProgram.transfer({ fromPubkey: authority, toPubkey: buffer, lamports: funding })] : []), SystemProgram.allocate({ accountPubkey: buffer, basePubkey: authority, seed, space: 37 + binary.length, programId: LOADER })];
    instructions.push(loaderInstruction(0, [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false }]));
    return {
      ...baseOperation(createId, instructions, [buffer]),
      preflight: async () => { await ready(); assert(emptySystemAccount((await readBuffer()).value), 'Worker upgrade buffer is already initialized'); },
      validateSimulation: result => { const [account] = simulationAccounts(result, 1); inspectBuffer(account); assert(account!.data.subarray(37).every(byte => byte === 0), 'Created buffer is not empty'); },
      verify: async (_connection, slot) => { const result = await readBuffer(slot); inspectBuffer(result.value, result.context.slot); },
    };
  };
  const matchesChunk = (account: ChainAccount, chunk: typeof chunks[number]) => account
    ? account.data.subarray(37 + chunk.offset, 37 + chunk.offset + chunk.bytes.length).equals(chunk.bytes)
    : chunk.bytes.every(byte => byte === 0);
  const writeOperation = (chunk: typeof chunks[number], preflight?: () => Promise<void>): WorkerTransactionOperation => {
    const data = Buffer.alloc(12); data.writeUInt32LE(chunk.offset); data.writeBigUInt64LE(BigInt(chunk.bytes.length), 4);
    const check = (account: ChainAccount, slot = 0) => { inspectBuffer(account, slot); assert(matchesChunk(account, chunk), 'Worker upgrade buffer chunk differs'); };
    return {
      ...baseOperation(chunk.id, [loaderInstruction(1, [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }], Buffer.concat([data, chunk.bytes]))], [buffer]),
      preflight: preflight ?? (async () => { const result = await readBuffer(); inspectBuffer(result.value, result.context.slot); }),
      validateSimulation: result => check(simulationAccounts(result, 1)[0]),
      verify: async (_connection, slot) => { const result = await readBuffer(slot); check(result.value, result.context.slot); },
    };
  };
  const writeBatch = (batch: typeof batches[number]) => {
    let snapshot: ReturnType<typeof inspectBuffer> | undefined;
    return {
      operations: batch.chunks.map(chunk => writeOperation(chunk, async () => {
        assert(snapshot, 'Worker upload batch requires a refreshed buffer snapshot');
      })),
      beforeBatch: async () => {
        snapshot = undefined;
        await ready();
        const result = await readBuffer();
        snapshot = inspectBuffer(result.value, result.context.slot);
      },
    };
  };
  const verifyTarget = async (slot: number) => {
    const expectedPayloadBytes = journal!.expectedPayloadBytes;
    assert(expectedPayloadBytes !== undefined, 'Worker upgrade has no simulation-pinned payload size');
    const current = await readProgram(slot);
    assertProgramImageEquivalent({ localBinary: binary, deployedImage: current.image, payloadCapacity: expectedPayloadBytes });
    assert.equal(current.state.deploymentSlot, slot, 'Worker upgrade deployment slot differs from its transaction');
    assert(slot > journal!.before.deploymentSlot, 'Worker upgrade deployment slot did not advance');
    assert(emptySystemAccount((await readBuffer(slot)).value), 'Worker upgrade buffer was not consumed');
    await options.verifyUpgrade(minimumSlot, expectedPayloadBytes);
  };
  const upgradeOperation = (): WorkerTransactionOperation => ({
    ...baseOperation(upgradeId, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), loaderInstruction(3, [
      { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ])], [program, programData, buffer]),
    preflight: async () => { await ready(); const result = await readBuffer(); assertResumeBufferComplete(inspectBuffer(result.value, result.context.slot), intent.elfSha256); },
    validateSimulation: result => {
      const accounts = simulationAccounts(result, 3), current = programState(accounts, intent);
      const payloadBytes = current.image.length;
      assert(payloadBytes === journal!.before.payloadBytes || payloadBytes === binary.length, 'Simulated Worker upgrade payload size is outside the reviewed scope');
      if (journal!.expectedPayloadBytes !== undefined) assert.equal(payloadBytes, journal!.expectedPayloadBytes, 'Worker upgrade payload size changed after unsigned simulation');
      assertProgramImageEquivalent({ localBinary: binary, deployedImage: current.image, payloadCapacity: payloadBytes });
      assert(accounts[2] === null, 'Simulated Worker upgrade did not consume the buffer');
      if (journal!.expectedPayloadBytes === undefined) {
        assert(!hasChild(upgradeId), 'Worker upgrade payload size must be pinned before its signing attempt exists');
        journal!.expectedPayloadBytes = payloadBytes;
        persist();
      }
    },
    verify: async (_connection, slot) => verifyTarget(slot),
  });
  const recoverChildren = async () => {
    const failures: unknown[] = [];
    for (const operation of [createOperation(), upgradeOperation()]) {
      if (!hasChild(operation.id)) continue;
      try {
        const result = await runTransaction(operation, { root, write: true, recoverOnly: true }, { connection });
        assert(result.cleanupComplete, 'Worker upgrade signer cleanup is incomplete');
      } catch (error) { failures.push(error); }
    }
    for (const batch of batches) {
      if (!hasChild(batch.id)) continue;
      try {
        const result = await runBatch({ root, connection, id: batch.id, authority: intent.authority, ...writeBatch(batch), recoverOnly: true });
        assert(result.cleanupComplete, 'Worker upgrade batch cleanup is incomplete');
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Worker upgrade signer recovery remains incomplete');
  };
  const description = (costs: Costs, writeTransactions: number, batchCount: number) => ({
    programId: intent.programId, buffer: intent.buffer, elfSha256: intent.elfSha256, elfBytes: binary.length, writeTransactions, batches: batchCount, costs,
  });
  const readUploadBuffer = () => {
    const receipts = Object.values(journal?.transactions ?? {});
    return readBuffer(Math.max(0, ...receipts.map(receipt => integer(receipt.finalizedSlot, 'recorded finalization slot'))));
  };
  const batchProgress = (batch: typeof batches[number], account: ChainAccount) => {
    if (!journal || !hasChild(batch.id)) {
      assert(!batch.chunks.some(chunk => journal?.transactions[chunk.id]), 'Missing finalized Worker upload batch journal');
      const complete = batch.chunks.every(chunk => matchesChunk(account, chunk));
      return { complete, remaining: complete ? 0 : batch.chunks.length };
    }
    const saved = JSON.parse(readFileSync(childPath(batch.id), 'utf8')) as WorkerTransactionBatchJournal;
    assert(saved.version === 1 && saved.kind === 'batch' && saved.operationId === batch.id && saved.finalized, 'Worker upload batch journal differs');
    let remaining = 0, complete = saved.cleanup?.expired === true;
    for (const chunk of batch.chunks) {
      const finalized = saved.finalized[chunk.id];
      if (!finalized) { remaining++; continue; }
      const recorded: TransactionReceipt | undefined = journal.transactions[chunk.id];
      if (!recorded) { complete = false; continue; }
      assert(account && matchesChunk(account, chunk), 'Finalized Worker upload chunk differs');
      assert.deepEqual(recorded, finalized, 'Worker upload batch receipt differs');
      assert(recorded.operationId === chunk.id && typeof recorded.signature === 'string' && recorded.signature &&
        recorded.finalizedSlot > 0 && integer(recorded.feeLamports, 'recorded fee') <= MAX_FEE, 'Invalid Worker upload batch receipt');
    }
    return { complete: complete && remaining === 0, remaining };
  };
  const plan = async () => {
    const current = completedProgram ?? await readReadyProgram();
    assertProgramBinaryFitsProgramData({ programId: intent.programId, binaryBytes: binary.length, programDataBytes: current.state.payloadBytes });
    const alreadyCurrent = programImagesAreEquivalent({ localBinary: binary, deployedImage: current.image, payloadCapacity: current.state.payloadBytes });
    const finalAttempt = journal && hasChild(upgradeId);
    if (journal && !(alreadyCurrent && finalAttempt)) assertBaseline(current.state);
    if (alreadyCurrent) {
      if (journal) {
        assert.equal(current.state.payloadBytes, journal.expectedPayloadBytes, 'Worker upgrade allocation differs from simulation');
        assert(current.state.deploymentSlot > journal.before.deploymentSlot, 'Worker upgrade deployment slot did not advance');
        assert(emptySystemAccount((await readBuffer(current.state.deploymentSlot)).value), 'Worker upgrade buffer was not consumed');
      }
      const report = description({ bufferRentLamports: 0, bufferFundingLamports: 0, estimatedFeesLamports: 0, maxFeesLamports: 0 }, 0, 0);
      return { current, alreadyCurrent: true as const, report };
    }
    const observed = await readUploadBuffer();
    const rent = journal?.costs.bufferRentLamports ?? bufferRent(await connection.getMinimumBalanceForRentExemption(37 + binary.length, 'finalized'));
    const needsCreation = emptySystemAccount(observed.value);
    const creation: UpgradeJournal['creation'] = journal?.creation ?? {
      kind: observed.value === null ? 'create' : needsCreation ? 'allocate' : 'observed',
      fundingLamports: needsCreation ? Math.max(0, rent - integer(observed.value?.lamports ?? 0, 'buffer balance')) : 0,
    };
    if (needsCreation) {
      assert(!finalAttempt && creation.kind !== 'observed' && !journal?.transactions[createId], 'Previously observed upload buffer disappeared');
    } else {
      const snapshot = inspectBuffer(observed.value, observed.context.slot, rent);
      if (finalAttempt) assertResumeBufferComplete(snapshot, intent.elfSha256);
    }
    const remaining = finalAttempt ? [] : batches.map(batch => batchProgress(batch, needsCreation ? null : observed.value).remaining).filter(count => count > 0);
    const writes = remaining.reduce((sum, count) => sum + count, 0);
    const block = await connection.getLatestBlockhash('finalized');
    const fee = async (operation: WorkerTransactionOperation) => {
      const value = (await connection.getFeeForMessage(buildTransaction(intent.authority, operation.instructions, block.blockhash).message, 'finalized')).value;
      assert(value !== null && integer(value, 'estimated fee') <= MAX_FEE, 'Worker upgrade fee exceeds its cap');
      return value;
    };
    const [createFee, writeFee, upgradeFee] = await Promise.all([needsCreation ? fee(createOperation(creation)) : 0, writes ? fee(writeOperation(chunks[0])) : 0, fee(upgradeOperation())]);
    const report = description({
      bufferRentLamports: rent, bufferFundingLamports: needsCreation ? creation.fundingLamports : 0,
      estimatedFeesLamports: createFee + writes * writeFee + upgradeFee, maxFeesLamports: (writes + (needsCreation ? 2 : 1)) * MAX_FEE,
    }, writes, remaining.length);
    return { current, alreadyCurrent: false as const, creation, report };
  };
  if (!options.write) {
    const prepared = await plan();
    return { mode: 'preflight' as const, ...prepared.report, alreadyCurrent: prepared.alreadyCurrent };
  }
  const lockPath = path.join(directory, 'operation.lock'); prepareOperationPath(root, lockPath);
  let lock: number;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Worker upgrade is locked; verify the owning process stopped before removing only ${lockPath}`); throw error; }
  try {
    writeFileSync(lock, String(process.pid));
    journal = loadJournal();
    if (options.recoverOnly) {
      if (journal) await recoverChildren();
      return { mode: 'recovered' as const, cleanupComplete: true };
    }
    if (!journal) {
      const prepared = await plan();
      if (prepared.alreadyCurrent) {
        await options.verifyUpgrade(minimumSlot, prepared.current.state.payloadBytes);
        return { mode: 'already-current' as const, ...prepared.report, finalizedSlot: prepared.current.state.deploymentSlot, expectedPayloadBytes: prepared.current.state.payloadBytes, cleanupComplete: true };
      }
      freezeBinary(path.join(directory, 'shared-minter.so'), binary);
      journal = { version: 1, intent, intentSha256, configsSha256: options.configsSha256, before: prepared.current.state, creation: prepared.creation,
        costs: { ...prepared.report.costs, maxFeesLamports: fullFeeCap }, transactions: {} };
      persist();
    }
    const create = createOperation(), upgrade = upgradeOperation();
    try {
      if (!hasChild(upgradeId)) {
        await ready();
        if (hasChild(createId) || emptySystemAccount((await readBuffer()).value)) {
          assert(journal.creation.kind !== 'observed', 'Previously observed upload buffer disappeared');
          const result = await runTransaction(create, { root, write: true, checkCancelled: options.checkCancelled }, { connection });
          assert(result.mode === 'complete');
          journal.transactions[createId] = { operationId: createId, signature: result.signature, finalizedSlot: result.finalizedSlot, feeLamports: result.feeLamports }; persist();
        }
        const observed = await readUploadBuffer();
        inspectBuffer(observed.value, observed.context.slot);
        for (const batch of batches) {
          if (batchProgress(batch, observed.value).complete) continue;
          const result = await runBatch({ root, connection, id: batch.id, authority: intent.authority, ...writeBatch(batch), checkCancelled: options.checkCancelled });
          assert(result.cleanupComplete, 'Worker upload batch cleanup is incomplete');
          assert('results' in result, 'Worker upload batch did not establish finality');
          for (const receipt of result.results) journal.transactions[receipt.operationId] = receipt;
          persist();
        }
      }
      const result = await runTransaction(upgrade, { root, write: true, checkCancelled: options.checkCancelled }, { connection });
      assert(result.mode === 'complete');
      const expectedPayloadBytes = journal.expectedPayloadBytes;
      assert(expectedPayloadBytes !== undefined, 'Worker upgrade has no simulation-pinned payload size');
      const receipt = { operationId: upgradeId, signature: result.signature, finalizedSlot: result.finalizedSlot, feeLamports: result.feeLamports };
      journal.transactions[upgradeId] = receipt; journal.completed = receipt; persist();
      const transactions = journal.transactions, receipts = Object.values(transactions);
      const written = (chunk: typeof chunks[number]) => Object.hasOwn(transactions, chunk.id);
      const costs = { ...journal.costs, maxFeesLamports: receipts.length * MAX_FEE };
      const report = { mode: 'complete' as const, ...description(costs, chunks.filter(written).length, batches.filter(batch => batch.chunks.some(written)).length),
        signature: receipt.signature, finalizedSlot: receipt.finalizedSlot, expectedPayloadBytes, feeLamports: receipts.reduce((sum, value) => sum + value.feeLamports, 0), cleanupComplete: true };
      writeDurableFile({ filePath: path.join(directory, 'receipt.json'), source: JSON.stringify(report, null, 2) + '\n', mode: 'replace', permissions: 0o600, verificationMessage: 'Worker upgrade receipt persistence failed' });
      return report;
    } catch (error) {
      if (error instanceof WorkerSubmissionPending) throw error;
      try { await recoverChildren(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Worker upgrade stopped and signer recovery remains incomplete'); }
      throw error;
    }
  } finally { closeSync(lock); rmSync(lockPath, { force: true }); }
}

export async function recoverWorkerSignedUpgrade(options: Pick<WorkerSignedUpgradeOptions, 'root' | 'connection' | 'programId' | 'expectedElfSha256'>, dependencies: Dependencies = {}) {
  assert(/^[a-f0-9]{64}$/.test(options.expectedElfSha256), 'Invalid approved Worker upgrade hash');
  const rejectExecution = async () => { throw new Error('Worker upgrade cleanup cannot execute transactions'); };
  const failures: unknown[] = [];
  for (const name of upgradeJournalNames(options.root)) {
    try {
      const match = matchingUpgrade(options, name);
      if (!match) continue;
      const { directory, journal } = match;
      const result = await runUpgradeAttempt({ ...options, authority: journal.intent.authority, configsSha256: journal.configsSha256, localBinary: readFileSync(path.join(directory, 'shared-minter.so')), assertReady: rejectExecution, verifyUpgrade: rejectExecution, write: true, recoverOnly: true }, dependencies, journal.intent.supersededSlot);
      assert(result.mode === 'recovered' && result.cleanupComplete, 'Worker upgrade cleanup is incomplete');
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Worker upgrade recovery is incomplete; preserve all journals');
  return { mode: 'recovered' as const, cleanupComplete: true };
}
