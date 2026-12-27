import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ComputeBudgetProgram, PublicKey, SystemInstruction, SystemProgram, type AccountInfo, type Connection, type SimulatedTransactionResponse, type TransactionInstruction } from '@solana/web3.js';
import { recoverWorkerSignedUpgrade, runWorkerSignedUpgrade, type WorkerSignedUpgradeOptions } from '../../../scripts/shared/upgradeWorkerSigner.ts';
import { sha256 } from '../../../scripts/shared/upgradeProgramSnapshot.ts';
import { buildTransaction } from '../../../scripts/ops/worker-transaction/transaction.ts';
import { WorkerSubmissionPending, type WorkerTransactionOperation, type WorkerTransactionOptions } from '../../../scripts/ops/worker-transaction/index.ts';
import type { WorkerTransactionBatchJournal, WorkerTransactionBatchOptions } from '../../../scripts/ops/worker-transaction/batch.ts';

const AUTHORITY = new PublicKey('kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx');
const PROGRAM = new PublicKey('7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU');
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const PROGRAM_DATA = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const RENT = 2_000_000;
type Account = AccountInfo<Buffer>;
const account = (owner: PublicKey, data: Buffer, lamports = RENT, executable = false): Account => ({ owner, data, lamports, executable, rentEpoch: 0 });
const copyAccount = (value: Account): Account => ({ ...value, data: Buffer.from(value.data) });
function fixture(t: TestContext, bytes = 1801) {
  const root = mkdtempSync(path.join(tmpdir(), 'worker-upgrade-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = Buffer.alloc(bytes, 7); binary.set([127, 69, 76, 70, 2, 1]); binary.writeUInt32LE(3, 48);
  const program = Buffer.alloc(36); program.writeUInt32LE(2); PROGRAM_DATA.toBuffer().copy(program, 4);
  const data = Buffer.alloc(45 + bytes + 32, 0); data.writeUInt32LE(3); data.writeBigUInt64LE(100n, 4); data[12] = 1; AUTHORITY.toBuffer().copy(data, 13); data.fill(9, 45);
  let accounts = new Map<string, Account>([[PROGRAM.toBase58(), account(LOADER, program, RENT, true)], [PROGRAM_DATA.toBase58(), account(LOADER, data)], [AUTHORITY.toBase58(), account(SystemProgram.programId, Buffer.alloc(0), 10_000_000)]]);
  const state = { slot: 200, ready: 0, verified: 0, creates: 0, upgrades: 0, writes: 0, bufferReads: 0, recoveries: 0, batchRecoveries: 0, failReady: false, failBatchAfter: -1, failAfterUpgrade: false, failBeforeUpgrade: false, corruptBeforeUpgrade: false, wrongGenesis: false, staleReads: false, failCleanup: false,
    upgradePayloadBytes: undefined as number | undefined, signedUpgradePayloadBytes: undefined as number | undefined, finalUpgradePayloadBytes: undefined as number | undefined,
    pinnedBeforeSigning: undefined as number | undefined, verifiedPayloadBytes: undefined as number | undefined, corruptUpgradeImage: false, corruptUpgradePadding: false };
  const batches: string[][] = [];
  const settled = new Map<string, { slot: number; signature: string }>();
  const operations: WorkerTransactionOperation[] = [];
  const childPath = (id: string) => path.join(root, '.operations/worker-transactions', id, 'journal.json');
  const saveChild = (id: string, value: object) => { const file = childPath(id); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ version: 1, operationId: id, ...value })); };
  const connection = {
    getGenesisHash: async () => state.wrongGenesis ? 'wrong-genesis' : GENESIS,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config?: { minContextSlot?: number }) => ({ context: { slot: Math.max(state.slot, config?.minContextSlot ?? 0) }, value: keys.map(key => accounts.has(key.toBase58()) ? copyAccount(accounts.get(key.toBase58())!) : null) }),
    getAccountInfoAndContext: async (key: PublicKey, config?: { minContextSlot?: number }) => {
      state.bufferReads++;
      return { context: { slot: state.staleReads ? 0 : Math.max(state.slot, config?.minContextSlot ?? 0) }, value: accounts.has(key.toBase58()) ? copyAccount(accounts.get(key.toBase58())!) : null };
    },
    getMinimumBalanceForRentExemption: async () => RENT,
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1000 }),
    getFeeForMessage: async () => ({ value: 5000 }),
  } as unknown as Connection;
  const mutate = (instructions: TransactionInstruction[]) => {
    const changed = new Map([...accounts].map(([key, value]) => [key, copyAccount(value)]));
    const get = (key: PublicKey) => changed.get(key.toBase58())!;
    for (const ix of instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (ix.programId.equals(SystemProgram.programId)) {
        const kind = SystemInstruction.decodeInstructionType(ix);
        if (kind === 'CreateWithSeed') {
          const decoded = SystemInstruction.decodeCreateWithSeed(ix);
          assert(decoded.fromPubkey.equals(AUTHORITY) && decoded.basePubkey.equals(AUTHORITY) && decoded.programId.equals(LOADER));
          assert(!changed.has(decoded.newAccountPubkey.toBase58()));
          changed.set(decoded.newAccountPubkey.toBase58(), account(LOADER, Buffer.alloc(decoded.space), Number(decoded.lamports)));
        } else if (kind === 'Transfer') {
          const decoded = SystemInstruction.decodeTransfer(ix), existing = get(decoded.toPubkey);
          changed.set(decoded.toPubkey.toBase58(), account(SystemProgram.programId, Buffer.alloc(0), (existing?.lamports ?? 0) + Number(decoded.lamports)));
        } else if (kind === 'AllocateWithSeed') {
          const decoded = SystemInstruction.decodeAllocateWithSeed(ix), existing = get(decoded.accountPubkey);
          assert(existing.owner.equals(SystemProgram.programId) && existing.data.length === 0);
          changed.set(decoded.accountPubkey.toBase58(), account(decoded.programId, Buffer.alloc(decoded.space), existing.lamports));
        } else assert.fail(`Unexpected System instruction ${kind}`);
      } else {
        assert(ix.programId.equals(LOADER));
        const kind = ix.data.readUInt32LE(0);
        if (kind === 0) {
          const buffer = get(ix.keys[0].pubkey); buffer.data.writeUInt32LE(1); buffer.data[4] = 1; AUTHORITY.toBuffer().copy(buffer.data, 5);
        } else if (kind === 1) {
          const buffer = get(ix.keys[0].pubkey), offset = ix.data.readUInt32LE(4), length = Number(ix.data.readBigUInt64LE(8));
          assert.equal(ix.data.length, 16 + length); assert(ix.keys[1].pubkey.equals(AUTHORITY) && ix.keys[1].isSigner);
          ix.data.subarray(16).copy(buffer.data, 37 + offset);
        } else if (kind === 3) {
          assert(ix.keys[0].pubkey.equals(PROGRAM_DATA) && ix.keys[1].pubkey.equals(PROGRAM) && ix.keys[3].pubkey.equals(AUTHORITY) && ix.keys[6].pubkey.equals(AUTHORITY));
          const target = get(PROGRAM_DATA), buffer = get(ix.keys[2].pubkey);
          assert.equal(sha256(buffer.data.subarray(37)), sha256(binary));
          if (state.upgradePayloadBytes !== undefined) target.data = Buffer.concat([target.data.subarray(0, 45), Buffer.alloc(state.upgradePayloadBytes)]);
          target.data.fill(0, 45); buffer.data.subarray(37).copy(target.data, 45); target.data.writeBigUInt64LE(BigInt(state.slot + 1), 4);
          if (state.corruptUpgradeImage) target.data[45] ^= 1;
          if (state.corruptUpgradePadding) target.data[target.data.length - 1] = 1;
          changed.delete(ix.keys[2].pubkey.toBase58());
        } else assert.fail(`Unexpected loader instruction ${kind}`);
      }
    }
    return changed;
  };
  const execute = async (operation: WorkerTransactionOperation) => {
    operations.push(operation);
    if (settled.has(operation.id)) {
      const previous = settled.get(operation.id)!; await operation.verify(connection, previous.slot);
      return { operationId: operation.id, signature: previous.signature, finalizedSlot: previous.slot, feeLamports: 5000 };
    }
    if (operation.id.endsWith('-upgrade') && state.corruptBeforeUpgrade) {
      state.corruptBeforeUpgrade = false;
      for (const value of accounts.values()) if (value.owner.equals(LOADER) && value.data.readUInt32LE(0) === 1) value.data[value.data.length - 1] ^= 1;
    }
    await operation.preflight(connection);
    assert.equal(buildTransaction(AUTHORITY.toBase58(), operation.instructions, PublicKey.default.toBase58()).message.header.numRequiredSignatures, 1);
    const next = mutate(operation.instructions);
    const result = { err: null, logs: [], accounts: operation.simulationAccounts.map(key => {
      const value = next.get(key);
      return value ? { ...value, owner: value.owner.toBase58(), data: [value.data.toString('base64'), 'base64'] } : null;
    }) } as unknown as SimulatedTransactionResponse;
    await operation.validateSimulation(result);
    const signature = `signature-${operation.id}`;
    if (operation.id.endsWith('-upgrade')) {
      const parent = path.join(root, '.operations/worker-upgrades', operation.id.slice(0, -'-upgrade'.length), 'journal.json');
      state.pinnedBeforeSigning = JSON.parse(readFileSync(parent, 'utf8')).expectedPayloadBytes;
      assert.equal(state.pinnedBeforeSigning, next.get(PROGRAM_DATA.toBase58())!.data.length - 45);
    }
    saveChild(operation.id, { signed: { signature } });
    if (operation.id.endsWith('-upgrade')) {
      const signedSimulation = structuredClone(result);
      if (state.signedUpgradePayloadBytes !== undefined) {
        const simulated = Buffer.from(signedSimulation.accounts![1]!.data[0], 'base64');
        const resized = Buffer.concat([simulated.subarray(0, 45), Buffer.alloc(state.signedUpgradePayloadBytes)]);
        simulated.subarray(45).copy(resized, 45);
        signedSimulation.accounts![1]!.data = [resized.toString('base64'), 'base64'];
      }
      await operation.validateSimulation(signedSimulation);
      if (state.finalUpgradePayloadBytes !== undefined) {
        const target = next.get(PROGRAM_DATA.toBase58())!, resized = Buffer.concat([target.data.subarray(0, 45), Buffer.alloc(state.finalUpgradePayloadBytes)]);
        target.data.subarray(45).copy(resized, 45); target.data = resized;
      }
    }
    if (operation.id.endsWith('-upgrade') && state.failBeforeUpgrade) throw new Error('Unknown upgrade submission');
    accounts = next; state.slot++;
    settled.set(operation.id, { signature, slot: state.slot });
    if (operation.id.endsWith('-create')) state.creates++;
    else if (operation.id.endsWith('-upgrade')) state.upgrades++;
    else state.writes++;
    if (operation.id.endsWith('-upgrade') && state.failAfterUpgrade) { state.failAfterUpgrade = false; throw new Error('Verification interrupted after upgrade'); }
    await operation.verify(connection, state.slot);
    saveChild(operation.id, { signed: { signature }, finalized: { slot: state.slot, feeLamports: 5000 }, cleanup: { expired: true } });
    return { operationId: operation.id, signature, finalizedSlot: state.slot, feeLamports: 5000 };
  };
  const dependencies = {
    transaction: (async (operation: WorkerTransactionOperation, options: WorkerTransactionOptions) => {
      if (options.recoverOnly) { state.recoveries++; if (state.failCleanup) throw new Error('Cleanup unavailable'); return { mode: 'recovered', outcome: { status: 'unknown' }, cleanupComplete: true }; }
      return { mode: 'complete', ...await execute(operation) };
    }) as unknown as NonNullable<Parameters<typeof runWorkerSignedUpgrade>[1]>['transaction'],
    batch: (async (options: WorkerTransactionBatchOptions) => {
      if (options.recoverOnly) { state.batchRecoveries++; return { mode: 'recovered', cleanupComplete: true }; }
      await options.beforeBatch(); batches.push(options.operations.map(operation => operation.id));
      const finalized: WorkerTransactionBatchJournal['finalized'] = {};
      saveChild(options.id, { kind: 'batch', uploadStarted: true, finalized });
      const results = [];
      for (const operation of options.operations) {
        const receipt = await execute(operation);
        results.push(receipt);
        finalized[operation.id] = receipt;
        if (state.failBatchAfter === results.length) {
          state.failBatchAfter = -1;
          saveChild(options.id, { kind: 'batch', uploadStarted: true, finalized });
          throw new Error('Batch interrupted');
        }
      }
      saveChild(options.id, { kind: 'batch', finalized, cleanup: { expired: true } });
      return { results, signatures: results.map(value => value.signature), cleanupComplete: true };
    }) as unknown as NonNullable<Parameters<typeof runWorkerSignedUpgrade>[1]>['batch'],
  };
  const options: WorkerSignedUpgradeOptions = { root, connection, programId: PROGRAM, authority: AUTHORITY.toBase58(), localBinary: binary, expectedElfSha256: sha256(binary), configsSha256: sha256(Buffer.from('original configs')),
    assertReady: async minimumSlot => { state.ready++; if (state.failReady) throw new Error('Canonical gate changed'); return Math.max(minimumSlot, state.slot); },
    verifyUpgrade: async (_slot: number, expectedPayloadBytes: number) => { state.verified++; state.verifiedPayloadBytes = expectedPayloadBytes; }, write: true };
  const run = async (write = true) => {
    const result = await runWorkerSignedUpgrade({ ...options, write }, dependencies);
    assert(result.mode !== 'recovered');
    return result;
  };
  const journalFile = () => path.join(root, '.operations/worker-upgrades', readdirSync(path.join(root, '.operations/worker-upgrades'))[0], 'journal.json');
  return { root, binary, state, batches, operations, options, dependencies, run, journalFile, get: (key: PublicKey) => accounts.get(key.toBase58()), set: (key: PublicKey, value: Account) => accounts.set(key.toBase58(), value) };
}

test('Worker upgrade preflight reports funding and fee caps without creating evidence or invoking signers', async t => {
  const f = fixture(t);
  const result = await f.run(false);
  assert.equal(result.mode, 'preflight'); assert.equal(result.writeTransactions, 3); assert.equal(result.batches, 1);
  assert.equal(result.costs.bufferRentLamports, RENT); assert.equal(result.costs.estimatedFeesLamports, 25_000); assert.equal(result.costs.maxFeesLamports, 50_000);
  assert.equal(existsSync(path.join(f.root, '.operations')), false); assert.equal(f.operations.length, 0); assert.equal(f.batches.length, 0);
});

test('Worker upgrade rejects missing or invalid rent before saving a plan and still allows cleanup of old plans', async t => {
  const f = fixture(t), connection = f.options.connection, quote = connection.getMinimumBalanceForRentExemption;
  for (const rent of [0, -1, 0.5, NaN]) {
    connection.getMinimumBalanceForRentExemption = async () => rent;
    for (const write of [false, true]) await assert.rejects(f.run(write), /Invalid Worker upgrade buffer rent/);
    assert.equal(existsSync(f.journalFile()), false);
    assert.equal(f.operations.length, 0);
  }
  connection.getMinimumBalanceForRentExemption = quote;
  f.state.failBatchAfter = 1;
  await assert.rejects(f.run(), /Batch interrupted/);
  const file = f.journalFile(), journal = JSON.parse(readFileSync(file, 'utf8'));
  journal.costs.bufferRentLamports = 0;
  writeFileSync(file, JSON.stringify(journal));
  const calls = f.operations.length, cleanups = f.state.batchRecoveries;
  for (const write of [false, true]) await assert.rejects(f.run(write), /Invalid Worker upgrade buffer rent/);
  await recoverWorkerSignedUpgrade(f.options, f.dependencies);
  assert.equal(f.state.batchRecoveries, cleanups + 1);
  assert.equal(f.operations.length, calls);
});

test('Worker upgrade writes fixed bounded batches and upgrades only the complete reviewed ELF', async t => {
  const f = fixture(t, 900 * 33 + 17);
  const result = await f.run();
  assert.equal(result.mode, 'complete'); assert.equal(f.state.creates, 1); assert.equal(f.state.upgrades, 1); assert.equal(f.state.writes, 34);
  assert.deepEqual(f.batches.map(value => value.length), [32, 2]); assert.equal(f.state.verified, 1);
  assert.equal(f.get(new PublicKey(result.buffer)), undefined);
  assert(f.get(PROGRAM_DATA)!.data.subarray(45, 45 + f.binary.length).equals(f.binary));
  assert(f.get(PROGRAM_DATA)!.data.subarray(45 + f.binary.length).every(byte => byte === 0));
  assert(f.state.ready < 12, 'Canonical gates must run per batch rather than per chunk');
  const journal = JSON.parse(readFileSync(f.journalFile(), 'utf8'));
  assert.equal(journal.intent.batchSize, 32); assert.equal(Object.keys(journal.transactions).length, 36); assert.equal(journal.completed.signature, result.signature);
});

test('Worker upgrade accepts a prefunded empty System buffer without another signer', async t => {
  const f = fixture(t), plan = await f.run(false), buffer = new PublicKey(plan.buffer);
  f.set(buffer, account(SystemProgram.programId, Buffer.alloc(0), RENT - 123));
  const result = await f.run();
  assert.equal(result.costs.bufferFundingLamports, 123);
  const create = f.operations.find(value => value.id.endsWith('-create'))!;
  assert.deepEqual(create.instructions.filter(ix => ix.programId.equals(SystemProgram.programId)).map(ix => SystemInstruction.decodeInstructionType(ix)), ['Transfer', 'AllocateWithSeed']);
  assert.equal(f.state.upgrades, 1);
});

test('Worker upgrade receipts count only the writes needed for an existing loader buffer', async t => {
  for (const writes of [0, 2]) {
    const f = fixture(t, 900 * (32 + writes)), buffer = new PublicKey((await f.run(false)).buffer);
    const data = Buffer.alloc(37 + f.binary.length);
    data.writeUInt32LE(1); data[4] = 1; AUTHORITY.toBuffer().copy(data, 5); f.binary.copy(data, 37, 0, 900 * 32);
    f.set(buffer, account(LOADER, data));
    const plan = await f.run(false);
    assert.equal(plan.writeTransactions, writes);
    assert.equal(plan.batches, writes ? 1 : 0);
    assert.deepEqual(plan.costs, { bufferRentLamports: RENT, bufferFundingLamports: 0, estimatedFeesLamports: (writes + 1) * 5000, maxFeesLamports: (writes + 1) * 10_000 });
    const result = await f.run();
    assert.equal(result.mode, 'complete');
    assert.equal(result.writeTransactions, plan.writeTransactions);
    assert.equal(result.batches, plan.batches);
    assert.deepEqual(result.costs, plan.costs);
    assert.equal(result.feeLamports, plan.costs.estimatedFeesLamports);
    assert.deepEqual(JSON.parse(readFileSync(path.join(path.dirname(f.journalFile()), 'receipt.json'), 'utf8')), result);
    assert.deepEqual(await f.run(), result);
    assert.equal(f.state.creates, 0);
    assert.equal(f.state.writes, writes);
    assert.equal((await f.run(false)).costs.maxFeesLamports, 0);
  }
});

test('Worker upgrade never plans or freezes a journal from reads older than its readiness or program snapshot', async t => {
  for (const stale of ['program', 'buffer']) {
    const f = fixture(t), connection = f.options.connection;
    const program = connection.getMultipleAccountsInfoAndContext, buffer = connection.getAccountInfoAndContext;
    connection.getMultipleAccountsInfoAndContext = async (keys, config) => {
      assert.deepEqual(config, { commitment: 'finalized', minContextSlot: 200 });
      const response = await program(keys, config);
      response.context.slot = stale === 'program' ? 199 : 201;
      return response;
    };
    connection.getAccountInfoAndContext = async (key, config) => {
      assert.deepEqual(config, { commitment: 'finalized', minContextSlot: 201 });
      const response = await buffer(key, config);
      response.context.slot = 200;
      return response;
    };
    for (const write of [false, true]) await assert.rejects(f.run(write), new RegExp(`Stale Worker upgrade ${stale} read`));
    assert.equal(existsSync(f.journalFile()), false);
    assert.equal(f.operations.length, 0);
    connection.getMultipleAccountsInfoAndContext = program;
    connection.getAccountInfoAndContext = buffer;
    assert.equal((await f.run()).mode, 'complete');
  }
});

test('Worker upgrade rejects unreviewed bytes, wrong network and readiness failures before signing', async t => {
  const f = fixture(t);
  await assert.rejects(runWorkerSignedUpgrade({ ...f.options, expectedElfSha256: 'f'.repeat(64) }, f.dependencies), /ELF hash differs/);
  f.state.wrongGenesis = true; await assert.rejects(f.run(), /requires mainnet/);
  f.state.wrongGenesis = false; f.state.failReady = true; await assert.rejects(f.run(), /Canonical gate changed/);
  assert.equal(f.operations.length, 0); assert.equal(f.batches.length, 0); assert.equal(f.state.upgrades, 0);
});

test('Worker upgrade refuses a foreign or incompatible existing buffer', async t => {
  const f = fixture(t), plan = await f.run(false), buffer = new PublicKey(plan.buffer);
  f.set(buffer, account(SystemProgram.programId, Buffer.from([1])));
  await assert.rejects(f.run(), /unexpected owner/);
  assert.equal(f.operations.length, 0); assert.equal(f.state.upgrades, 0);
});

test('Worker upgrade resumes the identical batch after partial finalized writes', async t => {
  const f = fixture(t, 900 * 4 + 1); f.state.failBatchAfter = 2;
  await assert.rejects(f.run(), /Batch interrupted/);
  const firstBatch = f.batches[0]; assert.equal(f.state.writes, 2); assert.equal(f.state.upgrades, 0); assert.equal(f.state.batchRecoveries, 1);
  const result = await f.run();
  assert.equal(result.mode, 'complete'); assert.deepEqual(f.batches[1], firstBatch); assert.equal(f.state.creates, 1); assert.equal(f.state.writes, 5); assert.equal(f.state.upgrades, 1);
});

test('Worker upgrade resumes a late batch using one buffer snapshot for all completed batches', async t => {
  const f = fixture(t, 900 * 66), batch = f.dependencies.batch!;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    if (!options.recoverOnly && options.id.endsWith('-002')) f.state.failBatchAfter = 1;
    return batch(options);
  }) as typeof batch;
  await assert.rejects(f.run(), /Batch interrupted/);
  assert.equal(f.state.writes, 65);
  const latestSlot = f.state.slot, read = f.options.connection.getAccountInfoAndContext;
  f.state.slot -= 2;
  f.options.connection.getAccountInfoAndContext = async key => read(key);
  await assert.rejects(f.run(false), /Stale Worker upgrade buffer read/);
  f.state.slot = latestSlot - 1;
  f.options.connection.getAccountInfoAndContext = async (key, config) => {
    const snapshot = await read(key, config);
    if (snapshot.context.slot < latestSlot) snapshot.value?.data.fill(0, 37 + 64 * 900);
    return snapshot;
  };
  const reads = f.state.bufferReads;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    assert(options.id.endsWith('-002'));
    f.state.slot = latestSlot;
    assert.equal(f.state.bufferReads - reads, 2, 'Expected creation verification and one shared upload snapshot');
    return batch(options);
  }) as typeof batch;
  const result = await f.run();
  assert.equal(result.mode, 'complete');
  assert.deepEqual(f.batches.map(ids => ids.length), [32, 32, 2, 2]);
  assert.equal(f.state.writes, 66);
  assert.equal(result.writeTransactions, 66);
  assert.equal(result.feeLamports, 68 * 5000);
});

test('Worker upgrade skips a matching batch only after verified cleanup and consistent receipts', async t => {
  for (const missing of ['cleanup', 'parent', 'child']) {
    const f = fixture(t);
    f.state.corruptUpgradeImage = true;
    await assert.rejects(f.run(), /does not match the local ELF/);
    f.state.corruptUpgradeImage = false;
    const file = f.journalFile(), journal = JSON.parse(readFileSync(file, 'utf8'));
    const childFile = path.join(f.root, '.operations/worker-transactions', path.basename(path.dirname(file)) + '-batch-000', 'journal.json');
    const child = JSON.parse(readFileSync(childFile, 'utf8')), first = f.batches[0][0];
    const buffer = f.get(new PublicKey(journal.intent.buffer))!.data;
    buffer[37] = 0;
    await assert.rejects(f.run(), /Finalized Worker upload chunk differs/);
    buffer[37] = f.binary[0];
    child.finalized[first].signature = 'different';
    writeFileSync(childFile, JSON.stringify(child));
    await assert.rejects(f.run(), /Worker upload batch receipt differs/);
    child.finalized[first] = journal.transactions[first];
    if (missing === 'cleanup') delete child.cleanup;
    if (missing === 'parent') delete journal.transactions[first];
    if (missing === 'child') delete child.finalized[first];
    writeFileSync(file, JSON.stringify(journal));
    writeFileSync(childFile, JSON.stringify(child));
    assert.equal((await f.run()).mode, 'complete');
    assert.deepEqual(f.batches, [f.batches[0], f.batches[0]]);
    assert.equal(f.state.writes, 3);
  }
});

test('Worker upgrade preflight budgets only outstanding transactions without touching saved evidence', async t => {
  const f = fixture(t, 900 * 33);
  f.state.failBatchAfter = 2;
  await assert.rejects(f.run(), /Batch interrupted/);
  const journal = readFileSync(f.journalFile(), 'utf8'), calls = f.operations.length;
  const partial = await f.run(false);
  assert.equal(partial.writeTransactions, 31);
  assert.equal(partial.batches, 2);
  assert.deepEqual(partial.costs, { bufferRentLamports: RENT, bufferFundingLamports: 0, estimatedFeesLamports: 160_000, maxFeesLamports: 320_000 });
  assert.equal(readFileSync(f.journalFile(), 'utf8'), journal);
  assert.equal(f.operations.length, calls);
  f.state.failBeforeUpgrade = true;
  await assert.rejects(f.run(), /Unknown upgrade submission/);
  const uploaded = await f.run(false);
  assert.equal(uploaded.writeTransactions, 0);
  assert.equal(uploaded.batches, 0);
  assert.deepEqual(uploaded.costs, { bufferRentLamports: RENT, bufferFundingLamports: 0, estimatedFeesLamports: 5000, maxFeesLamports: 10_000 });
  f.state.failBeforeUpgrade = false;
  f.state.failAfterUpgrade = true;
  await assert.rejects(f.run(), /Verification interrupted/);
  const checkCurrent = async () => {
    const current = await f.run(false);
    assert.equal(current.mode, 'preflight');
    assert(current.alreadyCurrent);
    assert.equal(current.writeTransactions, 0);
    assert.equal(current.batches, 0);
    assert.deepEqual(current.costs, { bufferRentLamports: 0, bufferFundingLamports: 0, estimatedFeesLamports: 0, maxFeesLamports: 0 });
  };
  await checkCurrent();
  assert.equal((await f.run()).mode, 'complete');
  await checkCurrent();
});

test('Worker upgrades pin the original config audit across upload and finality recovery', async t => {
  for (const landed of [false, true]) {
    const f = fixture(t);
    if (landed) f.state.failAfterUpgrade = true;
    else f.state.failBatchAfter = 1;
    await assert.rejects(f.run(), /interrupted/);
    const original = readFileSync(f.journalFile(), 'utf8'), calls = f.operations.length;
    assert.equal(JSON.parse(original).configsSha256, f.options.configsSha256);
    const changed = { ...f.options, configsSha256: sha256(Buffer.from('changed configs')) };
    await assert.rejects(runWorkerSignedUpgrade(changed, f.dependencies), /config audit changed/);
    assert.equal(f.operations.length, calls);
    assert.equal(readFileSync(f.journalFile(), 'utf8'), original);
    await recoverWorkerSignedUpgrade(changed, f.dependencies);
    assert.equal((await f.run()).mode, 'complete');
    assert.equal(f.state.upgrades, 1);
  }
});

test('Rediscovered authorities cannot bypass unfinished Worker upgrades, including a landed deployment', async t => {
  for (const landed of [false, true]) {
    const f = fixture(t);
    if (landed) f.state.failAfterUpgrade = true;
    else f.state.failBatchAfter = 1;
    await assert.rejects(f.run(), /interrupted/);
    const original = readFileSync(f.journalFile(), 'utf8'), calls = f.operations.length;
    const authority = PublicKey.unique();
    authority.toBuffer().copy(f.get(PROGRAM_DATA)!.data, 13);
    f.options.authority = authority.toBase58();
    f.options.configsSha256 = sha256(Buffer.from('changed configs'));
    for (const write of [false, true]) await assert.rejects(f.run(write), /Unfinished Worker upgrade belongs to another authority/);
    assert.equal(readdirSync(path.dirname(path.dirname(f.journalFile()))).length, 1);
    assert.equal(readFileSync(f.journalFile(), 'utf8'), original);
    const recoveries = f.state.recoveries;
    await recoverWorkerSignedUpgrade(f.options, f.dependencies);
    assert(f.state.recoveries > recoveries);
    assert.equal(f.operations.length, calls);
  }
});

test('A completed Worker upgrade permits a subsequent authority rotation', async t => {
  const f = fixture(t);
  await f.run();
  const authority = PublicKey.unique();
  authority.toBuffer().copy(f.get(PROGRAM_DATA)!.data, 13);
  f.options.authority = authority.toBase58();
  assert.equal((await f.run()).mode, 'already-current');
  assert.equal(f.state.upgrades, 1);
});

test('Older Worker journals without a config audit allow cleanup and completed retries only', async t => {
  for (const completed of [false, true]) {
    const f = fixture(t);
    if (completed) await f.run();
    else {
      f.state.failBatchAfter = 1;
      await assert.rejects(f.run(), /Batch interrupted/);
    }
    const file = f.journalFile(), journal = JSON.parse(readFileSync(file, 'utf8'));
    delete journal.configsSha256;
    writeFileSync(file, JSON.stringify(journal));
    await recoverWorkerSignedUpgrade(f.options, f.dependencies);
    if (completed) assert.equal((await f.run()).mode, 'complete');
    else await assert.rejects(f.run(), /original audit is missing/);
    assert.equal(f.state.upgrades, completed ? 1 : 0);
    assert.equal(f.state.creates, 1);
  }
});

test('Worker upgrade accepts a ProgramData top-up without overlooking other changes', async t => {
  const f = fixture(t);
  f.state.failBatchAfter = 1;
  await assert.rejects(f.run(), /Batch interrupted/);
  const data = f.get(PROGRAM_DATA)!;
  data.lamports--;
  await assert.rejects(f.run(false), /balance decreased/);
  await assert.rejects(f.run(), /balance decreased/);
  data.lamports += 2;
  assert.equal((await f.run(false)).mode, 'preflight');
  data.data[45] ^= 1;
  await assert.rejects(f.run(false), /Deployed program changed/);
  await assert.rejects(f.run(), /Deployed program changed/);
  data.data[45] ^= 1;
  data.data[13] ^= 1;
  await assert.rejects(f.run(), /authority differs/);
  data.data[13] ^= 1;
  assert.equal((await f.run()).mode, 'complete');
  assert.equal(f.state.creates, 1);
});

test('A superseded Worker upgrade gets a fresh rollback buffer and resumable transaction IDs', async t => {
  const f = fixture(t);
  const first = await f.run();
  assert.equal(first.mode, 'complete');
  const retry = await f.run();
  assert.equal(retry.mode, 'complete');
  assert.equal(retry.signature, first.signature);
  assert.equal(f.state.upgrades, 1);
  const firstFile = f.journalFile(), firstJournal = readFileSync(firstFile, 'utf8');
  f.binary[64] ^= 1;
  f.options.expectedElfSha256 = sha256(f.binary);
  assert.equal((await f.run()).mode, 'complete');
  f.binary[64] ^= 1;
  f.options.expectedElfSha256 = first.elfSha256;
  const ready = f.options.assertReady;
  const required: number[] = [];
  f.options.assertReady = async minimum => {
    required.push(minimum);
    return ready(minimum);
  };
  const rollback = await f.run(false);
  assert.deepEqual(required, [first.finalizedSlot, f.state.slot]);
  f.options.assertReady = ready;
  assert.notEqual(rollback.buffer, first.buffer);
  f.state.failBatchAfter = 1;
  await assert.rejects(f.run(), /Batch interrupted/);
  const batch = f.batches.at(-1);
  const recovered: string[] = [], runBatch = f.dependencies.batch!;
  const recover = (write: boolean) => runWorkerSignedUpgrade({ ...f.options, write, recoverOnly: true }, {
    ...f.dependencies,
    batch: (async (options: WorkerTransactionBatchOptions) => {
      assert(options.recoverOnly);
      recovered.push(options.operations[0].id);
      return runBatch(options);
    }) as typeof runBatch,
  });
  await assert.rejects(recover(false), /requires write authorization/);
  assert.equal(recovered.length, 0);
  assert.deepEqual(await recover(true), { mode: 'recovered', cleanupComplete: true });
  assert(recovered.includes(batch![0]));
  const result = await f.run();
  assert.equal(result.mode, 'complete');
  assert.equal(result.buffer, rollback.buffer);
  assert.notEqual(result.signature, first.signature);
  assert.deepEqual(f.batches.at(-1), batch);
  assert.equal(readFileSync(firstFile, 'utf8'), firstJournal);
  assert.equal((await f.run()).buffer, result.buffer);
  assert.equal(f.state.creates, 3);
  assert.equal(f.state.upgrades, 3);
});

test('a pending signed submission can resume before the upgrade runner cleans up its preview', async t => {
  const f = fixture(t);
  await assert.rejects(runWorkerSignedUpgrade(f.options, {
    ...f.dependencies, batch: async () => { throw new WorkerSubmissionPending(); },
  }), WorkerSubmissionPending);
  assert.equal(f.state.recoveries, 0);
  assert.equal((await f.run()).mode, 'complete');
  assert.equal(f.state.creates, 1);
});

test('Worker upgrade passes cancellation through creation, upload and upgrade, leaving cleanup available', async t => {
  const f = fixture(t);
  const transaction = f.dependencies.transaction!, batch = f.dependencies.batch!;
  const checkCancelled = () => { throw new Error('Cancelled before the final signing request'); };
  f.options.checkCancelled = checkCancelled;
  f.dependencies.transaction = (async (operation: WorkerTransactionOperation, options: WorkerTransactionOptions, supplied: Parameters<typeof transaction>[2]) => {
    assert.equal(options.checkCancelled, options.recoverOnly ? undefined : checkCancelled);
    if (operation.id.endsWith('-upgrade')) options.checkCancelled?.();
    return transaction(operation, options, supplied);
  }) as typeof transaction;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    assert.equal(options.checkCancelled, options.recoverOnly ? undefined : checkCancelled);
    return batch(options);
  }) as typeof batch;
  await assert.rejects(f.run(), /Cancelled before the final signing request/);
  assert.equal(f.state.upgrades, 0);
  assert.equal(f.state.batchRecoveries, 1);
  assert.equal(f.state.recoveries, 1);
});

test('Worker upgrade retries recorded finality and cleanup when the target image already matches', async t => {
  const f = fixture(t); f.state.failAfterUpgrade = true;
  await assert.rejects(f.run(), /Verification interrupted/);
  const writes = f.state.writes; assert.equal(f.state.upgrades, 1); assert(f.state.recoveries > 0);
  f.state.failReady = true;
  const result = await f.run();
  assert.equal(result.mode, 'complete'); assert.equal(f.state.upgrades, 1); assert.equal(f.state.writes, writes); assert.equal(f.state.verified, 1);
  assert.equal(f.operations.filter(value => value.id.endsWith('-upgrade')).length, 2);
});

test('Worker upgrade will not upgrade a buffer corrupted after upload', async t => {
  const f = fixture(t); f.state.corruptBeforeUpgrade = true;
  await assert.rejects(f.run(), /does not match the verified ELF/);
  assert.equal(f.state.upgrades, 0); assert.equal(f.state.writes, 3); assert(f.state.batchRecoveries > 0);
});

test('Worker upgrade preserves an unresolved final transaction without a replacement upload', async t => {
  const f = fixture(t); f.state.failBeforeUpgrade = true;
  await assert.rejects(f.run(), /Unknown upgrade submission/);
  const writes = f.state.writes;
  await assert.rejects(f.run(), /Unknown upgrade submission/);
  assert.equal(f.state.writes, writes); assert.equal(f.state.creates, 1); assert.equal(f.state.upgrades, 0);
  const attempts = f.operations.filter(value => value.id.endsWith('-upgrade'));
  assert.equal(attempts.length, 2); assert.equal(attempts[0].id, attempts[1].id);
});

test('Worker upgrade rejects persisted intent changes and retains the journal', async t => {
  const f = fixture(t); f.state.failBatchAfter = 1;
  await assert.rejects(f.run(), /Batch interrupted/);
  const file = f.journalFile(), journal = JSON.parse(readFileSync(file, 'utf8')); journal.intent.buffer = PublicKey.default.toBase58(); writeFileSync(file, JSON.stringify(journal));
  const pending = readFileSync(file, 'utf8'), calls = f.operations.length;
  await assert.rejects(f.run(), /intent changed/);
  assert.equal(readFileSync(file, 'utf8'), pending); assert.equal(f.operations.length, calls);
});

test('Worker upgrade uses the current-image verification path when there is no operation to recover', async t => {
  const f = fixture(t), data = copyAccount(f.get(PROGRAM_DATA)!); data.data.fill(0, 45); f.binary.copy(data.data, 45); f.set(PROGRAM_DATA, data);
  const plan = await f.run(false);
  assert.equal(plan.writeTransactions, 0);
  assert.equal(plan.costs.bufferFundingLamports, 0);
  assert.equal(plan.costs.maxFeesLamports, 0);
  const result = await f.run();
  assert.equal(result.mode, 'already-current'); assert.equal(f.state.verified, 1); assert.equal(f.operations.length, 0); assert.equal(f.batches.length, 0);
});

test('Worker upgrade loader encoding covers every byte once and pins all upgrade accounts', async t => {
  const f = fixture(t, 1907), result = await f.run();
  assert.equal(result.mode, 'complete');
  const buffer = new PublicKey(result.buffer), writes = f.operations.filter(value => value.id.includes('-write-'));
  let offset = 0;
  for (const operation of writes) {
    assert.equal(operation.instructions.length, 1);
    const ix = operation.instructions[0];
    assert(ix.programId.equals(LOADER)); assert.equal(ix.data.readUInt32LE(0), 1); assert.equal(ix.data.readUInt32LE(4), offset);
    const length = Number(ix.data.readBigUInt64LE(8)); assert(length > 0 && length <= 900); assert.equal(ix.data.length, 16 + length);
    assert(ix.data.subarray(16).equals(f.binary.subarray(offset, offset + length))); offset += length;
    assert.deepEqual(ix.keys.map(key => [key.pubkey.toBase58(), key.isSigner, key.isWritable]), [[result.buffer, false, true], [AUTHORITY.toBase58(), true, false]]);
  }
  assert.equal(offset, f.binary.length);
  const create = f.operations.find(value => value.id.endsWith('-create'))!, init = create.instructions.at(-1)!;
  assert.deepEqual(init.data, Buffer.alloc(4)); assert.equal(init.keys[0].pubkey.toBase58(), result.buffer); assert.equal(init.keys[1].pubkey.toBase58(), AUTHORITY.toBase58());
  const created = SystemInstruction.decodeCreateWithSeed(create.instructions[0]);
  assert.equal(created.space, 37 + f.binary.length); assert.equal(created.lamports, RENT);
  assert(buffer.equals(await PublicKey.createWithSeed(AUTHORITY, created.seed, LOADER)));
  const upgrade = f.operations.find(value => value.id.endsWith('-upgrade'))!.instructions.at(-1)!;
  assert.deepEqual(upgrade.data, Buffer.from([3, 0, 0, 0]));
  assert.deepEqual(upgrade.keys.map(key => [key.pubkey.toBase58(), key.isSigner, key.isWritable]), [
    [PROGRAM_DATA.toBase58(), false, true], [PROGRAM.toBase58(), false, true], [result.buffer, false, true], [AUTHORITY.toBase58(), false, true],
    ['SysvarRent111111111111111111111111111111111', false, false], ['SysvarC1ock11111111111111111111111111111111', false, false], [AUTHORITY.toBase58(), true, false],
  ]);
});

test('Worker upgrade cleanup reconstructs frozen intents without current source or chain readiness', async t => {
  const f = fixture(t); f.state.failBatchAfter = 1;
  await assert.rejects(f.run(), /Batch interrupted/);
  const directory = path.dirname(f.journalFile());
  assert(readFileSync(path.join(directory, 'shared-minter.so')).equals(f.binary));
  f.state.failReady = true; f.state.wrongGenesis = true;
  const calls = f.operations.length, ready = f.state.ready, recoveries = f.state.recoveries, batchRecoveries = f.state.batchRecoveries;
  const result = await recoverWorkerSignedUpgrade(f.options, f.dependencies);
  assert.equal(result.mode, 'recovered'); assert.equal(f.state.ready, ready); assert.equal(f.operations.length, calls);
  assert(f.state.recoveries > recoveries); assert(f.state.batchRecoveries > batchRecoveries); assert.equal(f.state.upgrades, 0);
});

test('Worker upgrade cleanup refuses an altered frozen ELF and creates nothing for absent work', async t => {
  const f = fixture(t);
  await recoverWorkerSignedUpgrade(f.options, f.dependencies);
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
  f.state.failBatchAfter = 1; await assert.rejects(f.run(), /Batch interrupted/);
  const frozen = path.join(path.dirname(f.journalFile()), 'shared-minter.so');
  rmSync(frozen); writeFileSync(frozen, Buffer.alloc(f.binary.length));
  const recoveries = f.state.recoveries;
  await assert.rejects(recoverWorkerSignedUpgrade(f.options, f.dependencies), /recovery is incomplete/);
  assert.equal(f.state.recoveries, recoveries);
});

test('Worker upload refreshes one full buffer snapshot per phase for all 32 write preflights', async t => {
  const f = fixture(t, 900 * 32), original = f.dependencies.batch!;
  let phases = 0;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    if (options.recoverOnly) return original(options);
    assert.equal(options.operations.length, 32);
    await assert.rejects(options.operations[0].preflight(f.options.connection), /requires a refreshed buffer snapshot/);
    for (let phase = 0; phase < 3; phase++) {
      const before = f.state.bufferReads;
      await options.beforeBatch();
      assert.equal(f.state.bufferReads, before + 1);
      await Promise.all(options.operations.map(operation => operation.preflight(f.options.connection)));
      assert.equal(f.state.bufferReads, before + 1, 'Write preflights reread the same buffer');
      phases++;
    }
    return original(options);
  }) as typeof f.dependencies.batch;
  const result = await f.run();
  assert.equal(result.mode, 'complete'); assert.equal(phases, 3); assert.equal(f.state.writes, 32); assert.equal(f.state.upgrades, 1);
});

test('Worker upload rejects buffer changes between phases and invalidates the previous snapshot', async t => {
  const f = fixture(t, 900 * 32), original = f.dependencies.batch!;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    if (options.recoverOnly) return original(options);
    await options.beforeBatch();
    await Promise.all(options.operations.map(operation => operation.preflight(f.options.connection)));
    const buffer = f.get(new PublicKey(options.operations[0].simulationAccounts[0]))!;
    buffer.data[37 + 950] = 255;
    await assert.rejects(options.beforeBatch(), /does not match the verified ELF/);
    await assert.rejects(options.operations[0].preflight(f.options.connection), /requires a refreshed buffer snapshot/);
    throw new Error('Buffer change stopped the batch');
  }) as typeof f.dependencies.batch;
  await assert.rejects(f.run(), /Buffer change stopped the batch/);
  assert.equal(f.state.writes, 0); assert.equal(f.state.upgrades, 0);
});

test('Worker upload invalidates its phase snapshot when readiness fails or the refreshed read is stale', async t => {
  for (const failure of ['readiness', 'stale'] as const) {
    const f = fixture(t), original = f.dependencies.batch!;
    f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
      if (options.recoverOnly) return original(options);
      await options.beforeBatch();
      if (failure === 'readiness') f.state.failReady = true;
      else f.state.staleReads = true;
      await assert.rejects(options.beforeBatch(), failure === 'readiness' ? /Canonical gate changed/ : /Stale Worker upgrade buffer read/);
      await assert.rejects(options.operations[0].preflight(f.options.connection), /requires a refreshed buffer snapshot/);
      throw new Error('Readiness change stopped the batch');
    }) as typeof f.dependencies.batch;
    await assert.rejects(f.run(), /Readiness change stopped the batch/);
    assert.equal(f.state.writes, 0); assert.equal(f.state.upgrades, 0);
  }
});

test('Worker upload simulations and finalized verification inspect live state after the shared snapshot', async t => {
  const f = fixture(t), original = f.dependencies.batch!;
  f.dependencies.batch = (async (options: WorkerTransactionBatchOptions) => {
    if (options.recoverOnly) return original(options);
    await options.beforeBatch();
    const operation = options.operations[0], buffer = f.get(new PublicKey(operation.simulationAccounts[0]))!;
    const simulated = Buffer.from(buffer.data); f.binary.subarray(0, 900).copy(simulated, 37); simulated[37 + 950] = 255;
    await assert.rejects(async () => operation.validateSimulation({ err: null, logs: [], accounts: [{ ...buffer, owner: LOADER.toBase58(), data: [simulated.toString('base64'), 'base64'] }] } as unknown as SimulatedTransactionResponse), /does not match the verified ELF/);
    buffer.data[37 + 950] = 255;
    const before = f.state.bufferReads;
    await assert.rejects(operation.verify(f.options.connection, f.state.slot), /does not match the verified ELF/);
    assert.equal(f.state.bufferReads, before + 1, 'Finalized verification reused the phase snapshot');
    throw new Error('Live state checks stopped the batch');
  }) as typeof f.dependencies.batch;
  await assert.rejects(f.run(), /Live state checks stopped the batch/);
  assert.equal(f.state.writes, 0); assert.equal(f.state.upgrades, 0);
});

test('Worker upgrade durably pins either the existing allocation or exact ELF length before signing', async t => {
  for (const shrink of [false, true]) {
    const f = fixture(t), expected = shrink ? f.binary.length : f.binary.length + 32;
    if (shrink) f.state.upgradePayloadBytes = f.binary.length;
    const result = await f.run();
    assert.equal(result.mode, 'complete'); assert.equal(result.expectedPayloadBytes, expected);
    assert.equal(f.state.pinnedBeforeSigning, expected); assert.equal(f.state.verifiedPayloadBytes, expected);
    const journal = JSON.parse(readFileSync(f.journalFile(), 'utf8'));
    assert.equal(journal.expectedPayloadBytes, expected); assert.equal(journal.before.payloadBytes, f.binary.length + 32);
    assert.equal(f.get(PROGRAM_DATA)!.data.length, 45 + expected);
    assert.equal(JSON.parse(readFileSync(path.join(path.dirname(f.journalFile()), 'receipt.json'), 'utf8')).expectedPayloadBytes, expected);
  }
});

test('Worker upgrade rejects every simulated allocation except the reviewed two sizes without pinning it', async t => {
  for (const difference of [-1, 1, 31, 33]) {
    const f = fixture(t); f.state.upgradePayloadBytes = f.binary.length + difference;
    await assert.rejects(f.run(), /payload size is outside the reviewed scope/);
    assert.equal(f.state.upgrades, 0); assert.equal(f.state.pinnedBeforeSigning, undefined);
    assert.equal(JSON.parse(readFileSync(f.journalFile(), 'utf8')).expectedPayloadBytes, undefined);
    const final = f.operations.find(operation => operation.id.endsWith('-upgrade'))!;
    assert.equal(existsSync(path.join(f.root, '.operations/worker-transactions', final.id, 'journal.json')), false);
  }
});

test('Worker upgrade does not pin a valid-sized simulation with changed ELF bytes or nonzero padding', async t => {
  for (const corruption of ['image', 'padding'] as const) {
    const f = fixture(t);
    if (corruption === 'image') f.state.corruptUpgradeImage = true;
    else f.state.corruptUpgradePadding = true;
    await assert.rejects(f.run(), corruption === 'image' ? /does not match the local ELF/ : /non-zero data/);
    assert.equal(f.state.upgrades, 0); assert.equal(f.state.pinnedBeforeSigning, undefined);
    assert.equal(JSON.parse(readFileSync(f.journalFile(), 'utf8')).expectedPayloadBytes, undefined);
  }
});

test('Worker upgrade rejects a capacity change between unsigned and signed simulations', async t => {
  for (const shrinkFirst of [false, true]) {
    const f = fixture(t), first = shrinkFirst ? f.binary.length : f.binary.length + 32;
    f.state.upgradePayloadBytes = first;
    f.state.signedUpgradePayloadBytes = shrinkFirst ? f.binary.length + 32 : f.binary.length;
    await assert.rejects(f.run(), /payload size changed after unsigned simulation/);
    assert.equal(f.state.upgrades, 0); assert.equal(f.state.pinnedBeforeSigning, first);
    assert.equal(JSON.parse(readFileSync(f.journalFile(), 'utf8')).expectedPayloadBytes, first);
  }
});

test('Worker upgrade requires finalized capacity to match the simulation pin', async t => {
  const f = fixture(t); f.state.upgradePayloadBytes = f.binary.length; f.state.finalUpgradePayloadBytes = f.binary.length + 32;
  await assert.rejects(f.run(), /expected exact ProgramData payload capacity/);
  assert.equal(f.state.upgrades, 1); assert.equal(f.state.verified, 0);
  const journal = JSON.parse(readFileSync(f.journalFile(), 'utf8'));
  assert.equal(journal.expectedPayloadBytes, f.binary.length); assert.equal(journal.completed, undefined);
});

test('Worker upgrade never learns a missing payload pin from an existing signing attempt', async t => {
  const f = fixture(t), original = f.dependencies.transaction!;
  f.dependencies.transaction = (async (operation: WorkerTransactionOperation, options: WorkerTransactionOptions, supplied: Parameters<typeof original>[2]) => {
    if (!options.recoverOnly && operation.id.endsWith('-upgrade')) {
      const file = path.join(f.root, '.operations/worker-transactions', operation.id, 'journal.json');
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ version: 1, operationId: operation.id, signed: { signature: 'retained-signature' } }));
    }
    return original(operation, options, supplied);
  }) as typeof f.dependencies.transaction;
  await assert.rejects(f.run(), /must be pinned before its signing attempt exists/);
  assert.equal(f.state.upgrades, 0); assert.equal(f.state.pinnedBeforeSigning, undefined);
  assert.equal(JSON.parse(readFileSync(f.journalFile(), 'utf8')).expectedPayloadBytes, undefined);
});
