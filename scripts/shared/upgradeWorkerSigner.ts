import assert from 'node:assert/strict';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction, type AccountInfo, type Connection, type SimulatedTransactionResponse } from '@solana/web3.js';
import { runWorkerTransaction, type WorkerTransactionOperation } from '../ops/worker-transaction/index.ts';
import { runWorkerTransactionBatch } from '../ops/worker-transaction/batch.ts';
import { buildTransaction } from '../ops/worker-transaction/transaction.ts';
import { syncParentDirectory, writeDurableFile } from './durableFile.ts';
import { operationPathCandidates, prepareOperationPath, resolveOperationPath } from './operationLocations.ts';
import { BPF_LOADER_UPGRADEABLE, assertProgramBinaryFitsProgramData, assertProgramImageEquivalent, programImagesAreEquivalent, sha256 } from './upgradeProgramSnapshot.ts';
import { assertResumeBufferComplete, inspectResumeBufferAccount } from './upgradeResumeBuffer.ts';

const LOADER = new PublicKey(BPF_LOADER_UPGRADEABLE);
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const CHUNK_BYTES = 900;
const BATCH_SIZE = 32;
const MAX_FEE = 10_000;
type ChainAccount = AccountInfo<Buffer> | null;
type ProgramState = { deploymentSlot: number; payloadBytes: number; payloadSha256: string; lamports: number };
type Intent = { version: 1; programId: string; programData: string; authority: string; buffer: string; seed: string; elfSha256: string; elfBytes: number; chunkBytes: number; batchSize: number; maxFeeLamports: number };
type TransactionReceipt = { operationId: string; signature: string; finalizedSlot: number; feeLamports: number };
type Costs = { bufferRentLamports: number; bufferFundingLamports: number; estimatedFeesLamports: number; maxFeesLamports: number };
type UpgradeJournal = { version: 1; intent: Intent; intentSha256: string; before: ProgramState; creation: { kind: 'create' | 'allocate' | 'observed'; fundingLamports: number }; costs: Costs; transactions: Record<string, TransactionReceipt>; expectedPayloadBytes?: number; completed?: TransactionReceipt };
export type WorkerSignedUpgradeOptions = {
  root: string;
  connection: Connection;
  programId: PublicKey;
  authority: string;
  localBinary: Buffer;
  expectedElfSha256: string;
  assertReady: () => Promise<void>;
  verifyUpgrade: (minSlot: number, expectedPayloadBytes: number) => Promise<void>;
  write: boolean;
  recoverOnly?: boolean;
};
type Dependencies = { transaction?: typeof runWorkerTransaction; batch?: typeof runWorkerTransactionBatch };

function integer(value: number, label: string): number {
  assert(Number.isSafeInteger(value) && value >= 0, `Invalid ${label}`);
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

export async function runWorkerSignedUpgrade(options: WorkerSignedUpgradeOptions, dependencies: Dependencies = {}) {
  assert(!options.recoverOnly || options.write, 'Worker upgrade recovery requires write authorization');
  const binary = Buffer.from(options.localBinary), root = path.resolve(options.root), connection = options.connection;
  assert(/^[a-f0-9]{64}$/.test(options.expectedElfSha256) && sha256(binary) === options.expectedElfSha256, 'Approved Worker upgrade ELF hash differs');
  assert(binary.length >= 64 && binary.length <= 10 * 1024 * 1024 - 45 && binary.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 2, 1])) && binary.readUInt32LE(48) === 3, 'Worker upgrade requires an ELF64 SBPF v3 artifact');
  const authority = new PublicKey(options.authority), program = new PublicKey(options.programId.toBytes());
  assert.equal(authority.toBase58(), options.authority);
  const identity = sha256(Buffer.from(JSON.stringify([program.toBase58(), options.authority, options.expectedElfSha256])));
  const id = `worker-upgrade-${identity.slice(0, 20)}`, seed = `upgrade-${identity.slice(0, 24)}`;
  const buffer = await PublicKey.createWithSeed(authority, seed, LOADER);
  const programData = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
  const intent: Intent = { version: 1, programId: program.toBase58(), programData: programData.toBase58(), authority: options.authority, buffer: buffer.toBase58(), seed, elfSha256: options.expectedElfSha256, elfBytes: binary.length, chunkBytes: CHUNK_BYTES, batchSize: BATCH_SIZE, maxFeeLamports: MAX_FEE };
  const intentSha256 = sha256(Buffer.from(JSON.stringify(intent)));
  const directory = resolveOperationPath(root, `worker-upgrades/${id}`), journalPath = path.join(directory, 'journal.json');
  const createId = `${id}-create`, upgradeId = `${id}-upgrade`;
  const chunks = Array.from({ length: Math.ceil(binary.length / CHUNK_BYTES) }, (_, index) => ({ index, offset: index * CHUNK_BYTES, bytes: binary.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES) }));
  const batches = Array.from({ length: Math.ceil(chunks.length / BATCH_SIZE) }, (_, index) => ({ id: `${id}-batch-${String(index).padStart(3, '0')}`, chunks: chunks.slice(index * BATCH_SIZE, (index + 1) * BATCH_SIZE) }));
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
    assert(/^[a-f0-9]{64}$/.test(value.before.payloadSha256));
    assertProgramBinaryFitsProgramData({ programId: intent.programId, binaryBytes: binary.length, programDataBytes: value.before.payloadBytes });
    if (value.expectedPayloadBytes !== undefined) assert(value.expectedPayloadBytes === value.before.payloadBytes || value.expectedPayloadBytes === binary.length, 'Recorded Worker upgrade payload size is outside the reviewed scope');
    integer(value.costs.bufferRentLamports, 'recorded buffer rent'); integer(value.costs.estimatedFeesLamports, 'recorded fee estimate');
    assert(value.creation.fundingLamports <= value.costs.bufferRentLamports && value.costs.bufferFundingLamports === value.creation.fundingLamports, 'Recorded buffer funding exceeds its budget');
    assert(value.creation.kind !== 'observed' || value.creation.fundingLamports === 0, 'Observed buffers cannot require creation funding');
    assert.equal(value.costs.maxFeesLamports, (chunks.length + 2) * MAX_FEE, 'Recorded Worker upgrade fee budget differs');
    return value;
  };
  let journal = loadJournal();
  if (options.recoverOnly && !journal) return { mode: 'recovered' as const, cleanupComplete: true };
  const persist = () => writeDurableFile({ filePath: journalPath, source: JSON.stringify(journal, null, 2) + '\n', mode: 'replace', permissions: 0o600, verificationMessage: 'Worker upgrade journal persistence failed' });
  const readProgram = async (minContextSlot?: number) => {
    assert.equal(await connection.getGenesisHash(), GENESIS, 'Worker upgrade requires mainnet');
    const result = await connection.getMultipleAccountsInfoAndContext([program, programData], { commitment: 'finalized', ...(minContextSlot === undefined ? {} : { minContextSlot }) });
    if (minContextSlot !== undefined) assert(result.context.slot >= minContextSlot, 'Stale Worker upgrade program read');
    return programState(result.value, intent);
  };
  const readBuffer = async (minContextSlot?: number) => {
    const result = await connection.getAccountInfoAndContext(buffer, { commitment: 'finalized', ...(minContextSlot === undefined ? {} : { minContextSlot }) });
    if (minContextSlot !== undefined) assert(result.context.slot >= minContextSlot, 'Stale Worker upgrade buffer read');
    return result;
  };
  const inspectBuffer = (account: ChainAccount, slot = 0) => inspectResumeBufferAccount({ contextSlot: slot, pubkey: buffer, account, expectedAuthority: intent.authority, localBinary: binary, minimumRentExemptLamports: journal!.costs.bufferRentLamports });
  const ready = async () => {
    await options.assertReady();
    assert.deepEqual((await readProgram()).state, journal!.before, 'Deployed program changed during the Worker upload');
  };
  const baseOperation = (operationId: string, instructions: TransactionInstruction[], accounts: PublicKey[]): WorkerTransactionOperation => ({
    id: operationId, cluster: 'mainnet-beta', authority: intent.authority, instructions, simulationAccounts: accounts.map(String), maxFeeLamports: MAX_FEE,
    preflight: async () => { throw new Error('Worker upgrade operation has no preflight'); },
    validateSimulation: () => { throw new Error('Worker upgrade operation has no simulation validation'); },
    verify: async () => { throw new Error('Worker upgrade operation has no final verification'); },
  });
  const createOperation = (): WorkerTransactionOperation => {
    assert(journal);
    const funding = journal.creation.fundingLamports;
    const instructions = journal.creation.kind === 'create'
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
  const writeOperation = (chunk: typeof chunks[number], preflight?: () => Promise<void>): WorkerTransactionOperation => {
    const data = Buffer.alloc(12); data.writeUInt32LE(chunk.offset); data.writeBigUInt64LE(BigInt(chunk.bytes.length), 4);
    const check = (account: ChainAccount, slot = 0) => { inspectBuffer(account, slot); assert(account!.data.subarray(37 + chunk.offset, 37 + chunk.offset + chunk.bytes.length).equals(chunk.bytes), 'Worker upgrade buffer chunk differs'); };
    return {
      ...baseOperation(`${id}-write-${String(chunk.index).padStart(5, '0')}`, [loaderInstruction(1, [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }], Buffer.concat([data, chunk.bytes]))], [buffer]),
      preflight: preflight ?? (async () => { const result = await readBuffer(); inspectBuffer(result.value, result.context.slot); }),
      validateSimulation: result => check(simulationAccounts(result, 1)[0]),
      verify: async (_connection, slot) => { const result = await readBuffer(slot); check(result.value, result.context.slot); },
    };
  };
  const writeBatch = (batch: typeof batches[number]) => {
    let snapshot: ReturnType<typeof inspectBuffer> | undefined;
    let minimumSlot = 0;
    return {
      operations: batch.chunks.map(chunk => writeOperation(chunk, async () => {
        assert(snapshot && snapshot.contextSlot >= minimumSlot, 'Worker upload batch requires a refreshed buffer snapshot');
      })),
      beforeBatch: async () => {
        snapshot = undefined;
        await ready();
        const result = await readBuffer(minimumSlot);
        integer(result.context.slot, 'batch buffer context slot');
        const observed = inspectBuffer(result.value, result.context.slot);
        minimumSlot = observed.contextSlot;
        snapshot = observed;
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
    await options.verifyUpgrade(slot, expectedPayloadBytes);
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
  const description = (costs: Costs) => ({ programId: intent.programId, buffer: intent.buffer, elfSha256: intent.elfSha256, elfBytes: binary.length, writeTransactions: chunks.length, batches: batches.length, costs });
  const plan = async () => {
    await options.assertReady();
    const current = await readProgram();
    assertProgramBinaryFitsProgramData({ programId: intent.programId, binaryBytes: binary.length, programDataBytes: current.state.payloadBytes });
    const observed = await readBuffer();
    const rent = integer(await connection.getMinimumBalanceForRentExemption(37 + binary.length, 'finalized'), 'buffer rent');
    const creation = journal?.creation ?? { kind: observed.value === null ? 'create' as const : emptySystemAccount(observed.value) ? 'allocate' as const : 'observed' as const, fundingLamports: emptySystemAccount(observed.value) ? Math.max(0, rent - integer(observed.value?.lamports ?? 0, 'buffer balance')) : 0 };
    const temporary: UpgradeJournal = journal ?? { version: 1, intent, intentSha256, before: current.state, creation, costs: { bufferRentLamports: rent, bufferFundingLamports: creation.fundingLamports, estimatedFeesLamports: 0, maxFeesLamports: (chunks.length + 2) * MAX_FEE }, transactions: {} };
    const previous = journal; journal = temporary;
    try {
      if (!emptySystemAccount(observed.value)) inspectBuffer(observed.value, observed.context.slot);
      const block = await connection.getLatestBlockhash('finalized');
      const fee = async (operation: WorkerTransactionOperation) => {
        const value = (await connection.getFeeForMessage(buildTransaction(intent.authority, operation.instructions, block.blockhash).message, 'finalized')).value;
        assert(value !== null && integer(value, 'estimated fee') <= MAX_FEE, 'Worker upgrade fee exceeds its cap');
        return value;
      };
      const [createFee, writeFee, upgradeFee] = await Promise.all([creation.kind === 'observed' ? 0 : fee(createOperation()), fee(writeOperation(chunks[0])), fee(upgradeOperation())]);
      temporary.costs.estimatedFeesLamports = createFee + chunks.length * writeFee + upgradeFee;
      return { current, journal: temporary };
    } finally { journal = previous; }
  };
  if (!options.write) {
    const prepared = await plan();
    return { mode: 'preflight' as const, ...description(prepared.journal.costs), alreadyCurrent: programImagesAreEquivalent({ localBinary: binary, deployedImage: prepared.current.image, payloadCapacity: prepared.current.state.payloadBytes }) };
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
      if (programImagesAreEquivalent({ localBinary: binary, deployedImage: prepared.current.image, payloadCapacity: prepared.current.state.payloadBytes })) {
        await options.verifyUpgrade(prepared.current.state.deploymentSlot, prepared.current.state.payloadBytes);
        return { mode: 'already-current' as const, ...description(prepared.journal.costs), finalizedSlot: prepared.current.state.deploymentSlot, expectedPayloadBytes: prepared.current.state.payloadBytes, cleanupComplete: true };
      }
      freezeBinary(path.join(directory, 'shared-minter.so'), binary);
      journal = prepared.journal; persist();
    }
    const create = createOperation(), upgrade = upgradeOperation();
    try {
      if (!hasChild(upgradeId)) {
        await ready();
        if (hasChild(createId) || emptySystemAccount((await readBuffer()).value)) {
          assert(journal.creation.kind !== 'observed', 'Previously observed upload buffer disappeared');
          const result = await runTransaction(create, { root, write: true }, { connection });
          assert(result.mode === 'complete');
          journal.transactions[createId] = { operationId: createId, signature: result.signature, finalizedSlot: result.finalizedSlot, feeLamports: result.feeLamports }; persist();
        }
        for (const batch of batches) {
          const observed = await readBuffer(); inspectBuffer(observed.value, observed.context.slot);
          const matching = batch.chunks.every(chunk => observed.value!.data.subarray(37 + chunk.offset, 37 + chunk.offset + chunk.bytes.length).equals(chunk.bytes));
          if (!matching || hasChild(batch.id)) {
            const result = await runBatch({ root, connection, id: batch.id, authority: intent.authority, ...writeBatch(batch) });
            assert(result.cleanupComplete, 'Worker upload batch cleanup is incomplete');
            assert('results' in result, 'Worker upload batch did not establish finality');
            for (const receipt of result.results) journal.transactions[receipt.operationId] = receipt;
            persist();
          }
        }
      }
      const result = await runTransaction(upgrade, { root, write: true }, { connection });
      assert(result.mode === 'complete');
      const expectedPayloadBytes = journal.expectedPayloadBytes;
      assert(expectedPayloadBytes !== undefined, 'Worker upgrade has no simulation-pinned payload size');
      const receipt = { operationId: upgradeId, signature: result.signature, finalizedSlot: result.finalizedSlot, feeLamports: result.feeLamports };
      journal.transactions[upgradeId] = receipt; journal.completed = receipt; persist();
      const report = { mode: 'complete' as const, ...description(journal.costs), signature: receipt.signature, finalizedSlot: receipt.finalizedSlot, expectedPayloadBytes, feeLamports: Object.values(journal.transactions).reduce((sum, value) => sum + value.feeLamports, 0), cleanupComplete: true };
      writeDurableFile({ filePath: path.join(directory, 'receipt.json'), source: JSON.stringify(report, null, 2) + '\n', mode: 'replace', permissions: 0o600, verificationMessage: 'Worker upgrade receipt persistence failed' });
      return report;
    } catch (error) {
      try { await recoverChildren(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Worker upgrade stopped and signer recovery remains incomplete'); }
      throw error;
    }
  } finally { closeSync(lock); rmSync(lockPath, { force: true }); }
}

export async function recoverWorkerSignedUpgrade(options: Pick<WorkerSignedUpgradeOptions, 'root' | 'connection' | 'programId' | 'expectedElfSha256'>, dependencies: Dependencies = {}) {
  assert(/^[a-f0-9]{64}$/.test(options.expectedElfSha256), 'Invalid approved Worker upgrade hash');
  const roots = operationPathCandidates(options.root, 'worker-upgrades');
  const names = new Set(roots.flatMap(directory => existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []));
  const rejectExecution = async () => { throw new Error('Worker upgrade cleanup cannot execute transactions'); };
  const failures: unknown[] = [];
  for (const name of names) {
    try {
      const directory = resolveOperationPath(options.root, `worker-upgrades/${name}`), file = path.join(directory, 'journal.json');
      if (!existsSync(file)) continue;
      const journal = JSON.parse(readFileSync(file, 'utf8')) as UpgradeJournal;
      if (journal.intent?.programId !== options.programId.toBase58() || journal.intent.elfSha256 !== options.expectedElfSha256) continue;
      const identity = sha256(Buffer.from(JSON.stringify([journal.intent.programId, journal.intent.authority, journal.intent.elfSha256])));
      assert.equal(name, `worker-upgrade-${identity.slice(0, 20)}`, 'Worker upgrade journal directory differs from its identity');
      const result = await runWorkerSignedUpgrade({ ...options, authority: journal.intent.authority, localBinary: readFileSync(path.join(directory, 'shared-minter.so')), assertReady: rejectExecution, verifyUpgrade: rejectExecution, write: true, recoverOnly: true }, dependencies);
      assert(result.mode === 'recovered' && result.cleanupComplete, 'Worker upgrade cleanup is incomplete');
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Worker upgrade recovery is incomplete; preserve all journals');
  return { mode: 'recovered' as const, cleanupComplete: true };
}
