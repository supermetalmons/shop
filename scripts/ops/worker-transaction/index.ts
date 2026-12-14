import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { build } from 'esbuild';
import { readApiIdentity } from '../../shared/workerConfig.ts';
import { PublicKey, SolanaJSONRPCError, TransactionInstruction, VersionedTransaction, type Connection, type SignatureStatus, type SimulatedTransactionResponse } from '@solana/web3.js';
import bs58 from 'bs58';
import { SOLANA_GENESIS_HASHES } from '../../../shared/solanaGenesis.ts';
import { createScriptSolanaConnection } from '../../shared/solanaRpcEnvironment.ts';
import { SolanaRpcUnavailable, isTransientSolanaRpcCode, isTransientTransactionError } from '../../shared/solanaRpcTransport.ts';
import { operationPathCandidates, prepareOperationPath, resolveOperationPath } from '../../shared/operationLocations.ts';
import { writeDurableFile } from '../../shared/durableFile.ts';
import { createWorkerVersionClient, type WorkerSnapshot, type TemporaryWorkerVersion, type SourceRestoration } from './cloudflare.ts';
import { createWorkerPreviewClient } from './preview.ts';
import { assertSignedTransaction, buildTransaction } from './transaction.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

export type WorkerTransactionOperation = {
  id: string;
  cluster: keyof typeof SOLANA_GENESIS_HASHES;
  authority: string;
  instructions: TransactionInstruction[];
  simulationAccounts: string[];
  maxFeeLamports?: number;
  preflight: (connection: Connection) => Promise<void>;
  validateSimulation: (result: SimulatedTransactionResponse) => void | Promise<void>;
  verify: (connection: Connection, finalizedSlot: number) => Promise<void>;
};

export type WorkerTransactionOptions = {
  write?: boolean;
  recoverOnly?: boolean;
  checkCancelled?: () => void;
  root?: string;
  cloudflare?: { accountId: string; workerName: string };
  signerBinding?: string;
};

type VersionClient = ReturnType<typeof createWorkerVersionClient>;
type Cleanup = (Awaited<ReturnType<VersionClient['verifyRemoved']>> & { expired?: never }) |
  { expired: true; absent?: never; restoredVersion?: never; previewStatus: number; productionUnchanged: boolean };
type Client = Omit<VersionClient, 'verifyRemoved' | 'upload'> & {
  upload(options: Parameters<VersionClient['upload']>[0] & { expiresAt: number; messageSha256: string }): Promise<TemporaryWorkerVersion>;
  verifyRemoved(options: Parameters<VersionClient['verifyRemoved']>[0]): Promise<Cleanup>;
};
type Prepared = { transactionBase64: string; blockhash: string; lastValidBlockHeight: number; slot: number };
type RecoveryOutcome = {
  status: 'absent' | 'unsigned' | 'finalized' | 'failed' | 'pending' | 'expired' | 'unknown';
  checkedAt: string;
  signature?: string;
  slot?: number;
  feeLamports?: number;
};
type RecoveryResult = { mode: 'recovered'; outcome: RecoveryOutcome; cleanupComplete: boolean };
export type WorkerTransactionJournal = {
  version: 1;
  operationId: string;
  intentHash: string;
  attemptId: string;
  target: { accountId: string; workerName: string };
  signerBinding: string;
  signerTransport?: 'remote-preview';
  signerExpiresAt?: number;
  snapshot: WorkerSnapshot;
  prepared: Prepared;
  uploadStarted: boolean;
  workerVersion?: TemporaryWorkerVersion;
  restoration?: SourceRestoration;
  signed?: { transactionBase64: string; signature: string };
  finalized?: { slot: number; feeLamports: number };
  cleanup?: Cleanup;
  recovery?: RecoveryOutcome;
};

type Dependencies = {
  connection?: Connection;
  client?: VersionClient;
  previewClient?: typeof createWorkerPreviewClient;
  bundle?: typeof signerBundle;
  fetch?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
};

function hash(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }

function operationIntent(operation: WorkerTransactionOperation) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(operation.id) || !Object.hasOwn(SOLANA_GENESIS_HASHES, operation.cluster)) throw new Error('Invalid operation ID or cluster.');
  const maxFeeLamports = operation.maxFeeLamports ?? 10_000;
  if (!Number.isSafeInteger(maxFeeLamports) || maxFeeLamports <= 0 || operation.simulationAccounts.length > 20 ||
    !(['preflight', 'validateSimulation', 'verify'] as const).every(key => typeof operation[key] === 'function')) throw new Error('Operation checks, simulation accounts, or fee limit are invalid.');
  buildTransaction(operation.authority, operation.instructions, '11111111111111111111111111111111');
  return { id: operation.id, cluster: operation.cluster, authority: operation.authority, maxFeeLamports,
    simulationAccounts: operation.simulationAccounts,
    instructions: operation.instructions.map(instruction => ({ programId: instruction.programId.toBase58(),
      keys: instruction.keys.map(key => ({ address: key.pubkey.toBase58(), isSigner: key.isSigner, isWritable: key.isWritable })),
      data: instruction.data.toString('base64') })),
  };
}

function save(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeDurableFile({ filePath: file, source: `${JSON.stringify(value, null, 2)}\n`, mode: 'replace',
    verificationMessage: `Worker transaction file verification failed: ${file}` });
}

function cloudflareToken(root: string): string {
  if (process.env.CLOUDFLARE_API_TOKEN?.trim()) return process.env.CLOUDFLARE_API_TOKEN.trim();
  for (const name of ['.env.local', '.env']) {
    const file = path.join(root, name);
    if (existsSync(file)) {
      const token = parseEnv(readFileSync(file, 'utf8')).CLOUDFLARE_API_TOKEN?.trim();
      if (token) return token;
    }
  }
  throw new Error('CLOUDFLARE_API_TOKEN is unavailable.');
}

async function workerTarget(root: string): Promise<NonNullable<WorkerTransactionOptions['cloudflare']>> {
  const { accountId, apiWorkerName } = await readApiIdentity(root);
  return { accountId, workerName: apiWorkerName };
}

function acquireWorkerTransactionLock(file: string): number {
  mkdirSync(path.dirname(file), { recursive: true });
  try { return openSync(file, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let pid = 'unknown';
    try { const value = readFileSync(file, 'utf8').trim(); if (/^\d+$/.test(value)) pid = value; } catch {}
    throw new Error(`Worker transaction locked by PID ${pid}. Verify it has stopped before removing only ${file}; preserve all journals and retry.`);
  }
}

function workerOperationJournalPath(root: string, operationId: string): string {
  const directory = `worker-transactions/${operationId}`;
  return operationId === 'locks'
    ? resolveOperationPath(root, `${directory}/journal.json`)
    : path.join(resolveOperationPath(root, directory), 'journal.json');
}

function requireReservedOperationRecovery(operationId: string, journal: WorkerTransactionJournal | undefined): void {
  if (operationId === 'locks' && (!journal || journal.version !== 1 || journal.operationId !== operationId)) {
    throw new Error('Operation ID "locks" is reserved for target locks; only an existing operation journal can be resumed.');
  }
}

export function assertNoPendingWorkerCleanup(root: string, operationId: string, target: NonNullable<WorkerTransactionOptions['cloudflare']>): void {
  const names = new Set(operationPathCandidates(root, 'worker-transactions').flatMap(directory =>
    existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []));
  for (const name of names) {
    if (name === operationId) continue;
    const file = workerOperationJournalPath(root, name);
    if (!existsSync(file)) continue;
    let pending: WorkerTransactionJournal;
    try { pending = JSON.parse(readFileSync(file, 'utf8')); }
    catch { throw new Error(`Cannot inspect Worker cleanup journal ${file}; preserve it and resolve it before starting another operation.`); }
    if (pending?.version !== 1 || typeof pending.target?.accountId !== 'string' || typeof pending.target?.workerName !== 'string') {
      throw new Error(`Invalid Worker cleanup journal ${file}; preserve it for inspection.`);
    }
    if (pending.target.accountId.toLowerCase() === target.accountId.toLowerCase() && pending.target.workerName === target.workerName &&
      pending.cleanup?.absent !== true && pending.cleanup?.expired !== true &&
      (pending.uploadStarted !== false || pending.workerVersion || pending.signed || pending.restoration?.started)) {
      throw new Error(`Operation ${name} has unresolved Worker cleanup. Resume that operation before starting another for ${target.workerName}.`);
    }
  }
}

async function signerBundle(config: { messageBase64: string; authority: string; signerBinding: string; tokenHash: string; expiresAt: number }): Promise<string> {
  const result = await build({
    stdin: { contents: `import { createWorkerTransactionSigner } from './scripts/ops/worker-transaction/signer.ts';\nexport default createWorkerTransactionSigner(${JSON.stringify(config)});`,
      resolveDir: ROOT, sourcefile: 'worker-transaction-entry.ts', loader: 'ts' },
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, external: ['node:*'], logLevel: 'silent',
  });
  if (result.outputFiles.length !== 1) throw new Error('Unexpected signer bundle output.');
  return result.outputFiles[0].text;
}

class TransientSubmissionError extends Error {}

export class WorkerSubmissionPending extends TransientSubmissionError {
  constructor() {
    super('Signed transaction unresolved. Inspect the recorded signature before resuming the same operation.');
  }
}

export async function simulateWorkerTransaction(operation: WorkerTransactionOperation, connection: Connection, transaction: VersionedTransaction, slot: number, signed: boolean) {
  const result = await connection.simulateTransaction(transaction, { commitment: 'finalized', minContextSlot: slot, sigVerify: signed,
    ...(operation.simulationAccounts.length ? { accounts: { encoding: 'base64' as const, addresses: operation.simulationAccounts } } : {}),
  });
  const err = result.value.err;
  if (err !== null || !Number.isSafeInteger(result.context.slot) || result.context.slot < slot) {
    const Failure = isTransientTransactionError(err) ? TransientSubmissionError : Error;
    throw new Failure(`Transaction simulation rejected: ${JSON.stringify({ operationId: operation.id, signed, minContextSlot: slot,
      contextSlot: result.context.slot, err: (JSON.stringify(err) ?? '').length <= 1024 ? err : 'oversized RPC transaction error' })}`);
  }
  await operation.validateSimulation(result.value);
  const fee = (await connection.getFeeForMessage(transaction.message, 'finalized')).value;
  if (!Number.isSafeInteger(fee) || fee! < 0 || fee! > (operation.maxFeeLamports ?? 10_000)) throw new Error('Transaction fee is unavailable or exceeds the operation limit.');
  return { slot: result.context.slot, feeLamports: fee!, unitsConsumed: result.value.unitsConsumed };
}

export function isPendingRpcError(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(isPendingRpcError);
  return error instanceof WorkerSubmissionPending || error instanceof SolanaRpcUnavailable ||
    (error instanceof SolanaJSONRPCError && isTransientSolanaRpcCode(error.code));
}

function isTransientSubmissionError(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(isTransientSubmissionError);
  return error instanceof TransientSubmissionError || isPendingRpcError(error);
}

export async function reconcileSubmission(failure: unknown, verify: () => Promise<void>) {
  const stopped = failure && !isTransientSubmissionError(failure);
  try { await verify(); }
  catch (error) { throw stopped ? failure : error; }
  if (stopped) throw failure;
}

export async function retrySignedSubmission(submit: (retry: boolean) => Promise<boolean | 'expired'>, wait: (ms: number) => Promise<void>) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await wait(1000);
    try {
      const result = await submit(attempt > 1);
      if (result) return result;
    } catch (error) {
      if (attempt === 3 || !isTransientSubmissionError(error)) throw error;
    }
  }
  throw new WorkerSubmissionPending();
}

export async function submitSignedTransaction(connection: Connection, transaction: VersionedTransaction, signature: string) {
  const bytes = transaction.serialize();
  let submitted: string;
  try { submitted = await connection.sendRawTransaction(bytes, { skipPreflight: false, preflightCommitment: 'finalized', maxRetries: 3 }); }
  catch (error) {
    if (isPendingRpcError(error)) return false;
    throw error;
  }
  if (submitted !== signature) throw new Error('Unexpected submission signature.');
  return true;
}

async function prepare(operation: WorkerTransactionOperation, connection: Connection) {
  await operation.preflight(connection);
  const block = await connection.getLatestBlockhashAndContext('finalized');
  const transaction = buildTransaction(operation.authority, operation.instructions, block.value.blockhash);
  const { feeLamports, unitsConsumed } = await simulateWorkerTransaction(operation, connection, transaction, block.context.slot, false);
  return { prepared: { transactionBase64: Buffer.from(transaction.serialize()).toString('base64'),
    ...block.value, slot: block.context.slot }, simulation: { feeLamports, unitsConsumed } };
}

async function cleanupWorkerTransaction(client: Client, journal: WorkerTransactionJournal, persist: () => void): Promise<void> {
  if (journal.uploadStarted === false && !journal.workerVersion && !journal.signed) return;
  const versions = journal.workerVersion ? [journal.workerVersion] : await client.findOperation({ operationId: journal.attemptId, snapshot: journal.snapshot });
  if (versions.length !== 1) throw new Error('Worker upload outcome is unresolved. Preserve the journal and retry recovery.');
  const version = versions[0];
  journal.workerVersion = version;
  persist();
  await client.remove({ snapshot: journal.snapshot, version, restoration: journal.restoration,
    onRestorationChange: state => { journal.restoration = state; persist(); } });
  journal.cleanup = await client.verifyRemoved({ snapshot: journal.snapshot, version });
  if (journal.workerVersion.preview) journal.workerVersion.preview.token = '';
  persist();
}

type Lifetime = Pick<Prepared, 'slot' | 'lastValidBlockHeight'>;

export async function readSignatureStatuses(connection: Connection, signatures: string[], prepared: Lifetime, phase?: 'expired') {
  const { slot, lastValidBlockHeight } = prepared;
  if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight <= 0) {
    throw new Error('Invalid recorded transaction lifetime.');
  }
  let minContextSlot = slot;
  if (phase === 'expired') {
    const epoch = await connection.getEpochInfo({ commitment: 'finalized', minContextSlot });
    if (!Number.isSafeInteger(epoch.absoluteSlot) || epoch.absoluteSlot < slot || !Number.isSafeInteger(epoch.blockHeight) ||
      epoch.blockHeight === undefined || epoch.blockHeight <= lastValidBlockHeight) throw new SolanaRpcUnavailable('Transaction expiry is not confirmed.');
    minContextSlot = epoch.absoluteSlot;
  }
  const { context, value } = await connection.getSignatureStatuses(signatures, { searchTransactionHistory: true });
  if (!Array.isArray(value) || value.length !== signatures.length) throw new Error('Incomplete transaction status response.');
  if (!Number.isSafeInteger(context?.slot) || context.slot < minContextSlot) throw new SolanaRpcUnavailable('Stale transaction status response.');
  for (const status of value) {
    if (status !== null && (!Number.isSafeInteger(status?.slot) || status.slot < slot || status.slot > context.slot ||
      !['processed', 'confirmed', 'finalized'].includes(status.confirmationStatus ?? '') ||
      !(status.err === null || typeof status.err === 'string' || typeof status.err === 'object'))) {
      throw new Error('Invalid transaction status response.');
    }
  }
  return value;
}

export async function isBlockhashLive(connection: Connection, prepared: Lifetime) {
  const height = await connection.getBlockHeight('finalized');
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('Invalid finalized block height.');
  return height <= prepared.lastValidBlockHeight;
}

function recordedFinality(journal: WorkerTransactionJournal) {
  return journal.finalized ?? (journal.recovery?.status === 'finalized' || journal.recovery?.status === 'failed' ? journal.recovery : undefined);
}

function recordedTransaction(operation: WorkerTransactionOperation, connection: Connection, journal: WorkerTransactionJournal) {
  if (!journal.signed) throw new Error('No signed transaction is recorded.');
  const { signature } = journal.signed;
  const expected = buildTransaction(operation.authority, operation.instructions, journal.prepared.blockhash).message.serialize();
  const transaction = VersionedTransaction.deserialize(Buffer.from(journal.signed.transactionBase64, 'base64'));
  if (assertSignedTransaction(transaction, expected, operation.authority) !== signature) throw new Error('Recorded transaction identity mismatch.');
  const prior = recordedFinality(journal);
  const status = async (phase?: 'expired') => {
    const [observed] = await readSignatureStatuses(connection, [signature], journal.prepared, phase);
    if (prior && (observed?.confirmationStatus !== 'finalized' || observed.slot !== prior.slot)) {
      throw new Error('Recorded finalization is not confirmed.');
    }
    return observed;
  };
  const verifyDetails = async (observed: SignatureStatus) => {
    const details = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    if (!details?.meta || details.slot !== observed.slot || details.transaction.signatures.length !== 1 ||
      details.transaction.signatures[0] !== signature || !Buffer.from(details.transaction.message.serialize()).equals(Buffer.from(expected)) ||
      !isDeepStrictEqual(details.meta.err, observed.err) || !Number.isSafeInteger(details.meta.fee) || details.meta.fee < 0 ||
      details.meta.fee > (operation.maxFeeLamports ?? 10_000) ||
      (prior && (prior.feeLamports !== details.meta.fee || Boolean(details.meta.err) !== ('status' in prior && prior.status === 'failed')))) {
      throw new Error('Recorded transaction details are incomplete or inconsistent.');
    }
    return { slot: observed.slot, feeLamports: details.meta.fee };
  };
  return { signature, transaction, status, verifyDetails };
}

async function settleWorkerTransaction(operation: WorkerTransactionOperation, connection: Connection, journal: WorkerTransactionJournal,
  persist: () => void, checkCancelled: () => void, wait = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))) {
  const { signature, transaction, status, verifyDetails } = recordedTransaction(operation, connection, journal);
  let observed = await status();
  let dispatched = false;
  let submissionFailure: unknown;
  try {
    const result = await retrySignedSubmission(async retry => {
      if (retry) observed = await status();
      if (observed) return true;
      if (!await isBlockhashLive(connection, journal.prepared)) return 'expired';
      await operation.preflight(connection);
      await simulateWorkerTransaction(operation, connection, transaction, journal.prepared.slot, true);
      if (!await isBlockhashLive(connection, journal.prepared)) return 'expired';
      checkCancelled();
      dispatched = true;
      return submitSignedTransaction(connection, transaction, signature);
    }, wait);
    if (result === 'expired') {
      observed = await status('expired');
      if (!observed) throw new Error('Recorded transaction expired without confirmation. Inspect its signature before proceeding.');
    }
  } catch (error) {
    if (!dispatched) throw error;
    submissionFailure = error;
  }
  await reconcileSubmission(submissionFailure, async () => {
    for (let attempt = 0; attempt < 60 && !observed?.err && observed?.confirmationStatus !== 'finalized'; attempt++) {
      await wait(1000);
      observed = await status();
      if (!observed && isPendingRpcError(submissionFailure)) break;
    }
    if (observed?.err) throw new Error('Recorded transaction failed on-chain. Preserve its journal for inspection.');
    if (observed?.confirmationStatus !== 'finalized') {
      throw submissionFailure ?? new Error('Finalization is not established. Preserve the journal and retry the same operation.');
    }
    const finalized = await verifyDetails(observed);
    await operation.verify(connection, observed.slot);
    journal.finalized = finalized;
    persist();
  });
}

async function inspectRecordedOutcome(operation: WorkerTransactionOperation, connection: Connection, journal: WorkerTransactionJournal): Promise<RecoveryOutcome> {
  const checkedAt = new Date().toISOString();
  if (!journal.signed) return { status: 'unsigned', checkedAt };
  const { signature, status, verifyDetails } = recordedTransaction(operation, connection, journal);
  try {
    if (await connection.getGenesisHash() !== SOLANA_GENESIS_HASHES[operation.cluster]) throw new Error('RPC cluster mismatch.');
    const observed = await status() ?? await status('expired');
    if (!observed) return { status: 'expired', checkedAt, signature };
    if (observed.confirmationStatus !== 'finalized') return { status: 'pending', checkedAt, signature };
    return { status: observed.err ? 'failed' : 'finalized', checkedAt, signature, ...await verifyDetails(observed) };
  } catch {
    return { status: 'unknown', checkedAt, signature };
  }
}

export function snapshotOperation(operation: WorkerTransactionOperation): WorkerTransactionOperation {
  return {
    ...operation,
    instructions: operation.instructions.map(instruction => new TransactionInstruction({
      programId: new PublicKey(instruction.programId.toBytes()),
      keys: instruction.keys.map(key => ({ ...key, pubkey: new PublicKey(key.pubkey.toBytes()) })),
      data: Buffer.from(instruction.data),
    })),
    simulationAccounts: [...operation.simulationAccounts],
    preflight: operation.preflight.bind(operation),
    validateSimulation: operation.validateSimulation.bind(operation),
    verify: operation.verify.bind(operation),
  };
}

async function runWorkerTransactionInternal(operation: WorkerTransactionOperation, options: WorkerTransactionOptions = {}, dependencies: Dependencies = {}) {
  operation = snapshotOperation(operation);
  options = { ...options, ...(options.cloudflare ? { cloudflare: { ...options.cloudflare } } : {}) };
  if (options.recoverOnly && !options.write) throw new Error('Recovery cleanup requires explicit write authorization.');
  const intent = operationIntent(operation);
  const intentHash = hash(JSON.stringify(intent));
  const root = path.resolve(options.root ?? ROOT);
  const journalPath = workerOperationJournalPath(root, operation.id);
  const directory = path.dirname(journalPath);
  let journal: WorkerTransactionJournal | undefined = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')) : undefined;
  requireReservedOperationRecovery(operation.id, journal);
  if (options.recoverOnly && !journal) return { mode: 'recovered' as const, outcome: { status: 'absent' as const, checkedAt: new Date().toISOString() }, cleanupComplete: true };
  const connect = () => dependencies.connection ?? createScriptSolanaConnection({ cluster: operation.cluster, root, checkCancelled: options.checkCancelled, retrySubmissions: false });
  if (!options.write) {
    const connection = connect();
    if (await connection.getGenesisHash() !== SOLANA_GENESIS_HASHES[operation.cluster]) throw new Error('RPC cluster mismatch.');
    if (journal && journal.intentHash !== intentHash) throw new Error('Operation input differs from its recorded journal.');
    if (journal && recordedFinality(journal)) {
      const { signature, status, verifyDetails } = recordedTransaction(operation, connection, journal);
      const observed = await status();
      if (!observed || observed.err) throw new Error('Recorded finalization is not confirmed.');
      const finalized = await verifyDetails(observed);
      await operation.verify(connection, observed.slot);
      return { mode: 'verified' as const, signature, ...finalized, cleanupComplete: Boolean(journal.cleanup) };
    }
    return { mode: 'preflight' as const, intent, ...(await prepare(operation, connection)).simulation, pendingAttempt: journal?.attemptId };
  }
  const operationLockPath = path.join(directory, 'operation.lock');
  prepareOperationPath(root, operationLockPath);
  const operationLock = acquireWorkerTransactionLock(operationLockPath);
  const locks: Array<{ path: string; descriptor: number }> = [];
  let targetLocked = false;
  let settlementPending = false;
  const checkCancelled = () => options.checkCancelled?.();
  let client: Client | undefined;
  const persist = () => save(journalPath, journal);
  try {
    writeFileSync(operationLock, String(process.pid));
    journal = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')) : undefined;
    requireReservedOperationRecovery(operation.id, journal);
    if (options.recoverOnly && !journal) return { mode: 'recovered' as const, outcome: { status: 'absent' as const, checkedAt: new Date().toISOString() }, cleanupComplete: true };
    const selectedTarget = journal?.target ?? options.cloudflare ?? await workerTarget(root);
    const target = { ...selectedTarget, accountId: selectedTarget.accountId.toLowerCase() };
    const signerBinding = journal?.signerBinding ?? options.signerBinding ?? 'COSIGNER_SECRET';
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(signerBinding)) throw new Error('Invalid signer binding name.');
    const versionClient = dependencies.client ?? createWorkerVersionClient({ token: cloudflareToken(root), target, signerBinding });
    const previewClient = () => (dependencies.previewClient ?? createWorkerPreviewClient)({ versionClient,
      token: cloudflareToken(root), target, signerBinding });
    client = journal?.signerTransport === 'remote-preview' ? previewClient() : versionClient;
    for (const lockPath of operationPathCandidates(root, `worker-transactions/locks/${target.accountId}-${target.workerName}.lock`).reverse()) {
      prepareOperationPath(root, lockPath);
      const descriptor = acquireWorkerTransactionLock(lockPath);
      locks.push({ path: lockPath, descriptor });
      writeFileSync(descriptor, String(process.pid));
    }
    if (workerOperationJournalPath(root, operation.id) !== journalPath) throw new Error('Worker operation evidence location changed; preserve its journal and retry.');
    targetLocked = true;
    if (journal) {
      if (journal.version !== 1 || journal.operationId !== operation.id) throw new Error('Invalid operation journal.');
      const targetMismatch = (options.cloudflare && (options.cloudflare.accountId.toLowerCase() !== target.accountId || options.cloudflare.workerName !== target.workerName)) ||
        (options.signerBinding && options.signerBinding !== signerBinding);
      const settleBeforeCleanup = !options.recoverOnly && journal.signerTransport === 'remote-preview' && journal.signed &&
        journal.intentHash === intentHash && !targetMismatch;
      if (!journal.cleanup && !settleBeforeCleanup) await cleanupWorkerTransaction(client, journal, persist);
      if (targetMismatch) throw new Error('Worker target or signer binding differs from the recorded journal.');
      if (journal.intentHash !== intentHash) throw new Error('Operation input differs from its recorded journal; cleanup completed before refusing submission.');
      if (options.recoverOnly) {
        const outcome = await inspectRecordedOutcome(operation, connect(), journal);
        if (outcome.status !== 'unknown' || !journal.recovery || !recordedFinality(journal)) journal.recovery = outcome;
        persist();
        const cleanupComplete = Boolean(journal.cleanup?.absent || journal.cleanup?.expired) ||
          (journal.uploadStarted === false && !journal.workerVersion && !journal.signed);
        return { mode: 'recovered' as const, outcome, cleanupComplete };
      }
      if (!journal.signed) {
        const archive = path.join(directory, `${journal.attemptId}.json`);
        if (operation.id === 'locks') save(archive, journal);
        else renameSync(journalPath, archive);
        journal = undefined;
      }
    }
    if (!journal) assertNoPendingWorkerCleanup(root, operation.id, target);
    const connection = connect();
    if (await connection.getGenesisHash() !== SOLANA_GENESIS_HASHES[operation.cluster]) throw new Error('RPC cluster mismatch.');
    if (!journal) {
      const snapshot = await client.snapshot();
      const remotePreview = Boolean(snapshot.durableObjects || snapshot.latestDurableObjects);
      client = remotePreview ? previewClient() : versionClient;
      const { prepared } = await prepare(operation, connection);
      const unsigned = VersionedTransaction.deserialize(Buffer.from(prepared.transactionBase64, 'base64'));
      const token = randomBytes(32).toString('hex');
      const signerExpiresAt = Date.now() + (remotePreview ? 120_000 : 15 * 60_000);
      const bundle = await (dependencies.bundle ?? signerBundle)({ messageBase64: Buffer.from(unsigned.message.serialize()).toString('base64'),
        authority: operation.authority, signerBinding, tokenHash: hash(token), expiresAt: signerExpiresAt });
      journal = { version: 1, operationId: operation.id, intentHash, attemptId: randomUUID(), target, signerBinding, snapshot, prepared, uploadStarted: false,
        signerExpiresAt, ...(remotePreview ? { signerTransport: 'remote-preview' } : {}) };
      persist();
      checkCancelled();
      journal.workerVersion = await client.upload({ snapshot, bundle, operationId: journal.attemptId,
        expiresAt: signerExpiresAt, messageSha256: hash(unsigned.message.serialize()),
        onUploadChange: started => { if (started) checkCancelled(); journal!.uploadStarted = started; persist(); },
        onVersionCreated: version => { journal!.workerVersion = version; persist(); } });
      persist();
      await client.assertUnchanged(snapshot);
      checkCancelled();
      const response = await (dependencies.fetch ?? fetch)(`${journal.workerVersion.url}/sign`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`,
          ...(journal.workerVersion.preview ? { 'cf-workers-preview-token': journal.workerVersion.preview.token } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`Temporary signer returned HTTP ${response.status}.`);
      const result = await response.json() as { signature?: string };
      if (typeof result.signature !== 'string' || result.signature.length > 100) throw new Error('Invalid signer response.');
      unsigned.signatures[0] = bs58.decode(result.signature);
      const signature = assertSignedTransaction(unsigned, unsigned.message.serialize(), operation.authority);
      journal.signed = { transactionBase64: Buffer.from(unsigned.serialize()).toString('base64'), signature };
      persist();
    }
    await settleWorkerTransaction(operation, connection, journal, persist, checkCancelled, dependencies.wait);
    if (!journal.cleanup) await cleanupWorkerTransaction(client, journal, persist);
    const receipt = { operationId: operation.id, intentHash, intent, signature: journal.signed!.signature, finalizedSlot: journal.finalized!.slot,
      feeLamports: journal.finalized!.feeLamports, worker: { target, sourceVersion: journal.snapshot.versionId, previousLatestVersion: journal.snapshot.latestVersionId,
        ...(journal.workerVersion?.preview ? { previewSession: journal.workerVersion.operationId, signerExpiresAt: journal.signerExpiresAt }
          : { temporaryVersion: journal.workerVersion?.id }), ...journal.cleanup } };
    save(path.join(directory, 'receipt.json'), receipt);
    return { mode: 'complete' as const, ...receipt };
  } catch (error) {
    if (!options.recoverOnly && journal?.signed && !journal.finalized && isPendingRpcError(error)) {
      checkCancelled();
      settlementPending = true;
      throw new WorkerSubmissionPending();
    }
    throw error;
  } finally {
    const preservePreviewRetry = settlementPending && journal?.signerTransport === 'remote-preview' &&
      !journal.finalized && (journal.workerVersion?.preview?.expiresAt ?? 0) > Date.now();
    try { if (journal && !journal.cleanup && client && targetLocked && !preservePreviewRetry) await cleanupWorkerTransaction(client, journal, persist); }
    finally {
      for (const lock of locks.reverse()) { closeSync(lock.descriptor); rmSync(lock.path, { force: true }); }
      closeSync(operationLock); rmSync(operationLockPath, { force: true });
    }
  }
}

type TransactionResult = Exclude<Awaited<ReturnType<typeof runWorkerTransactionInternal>>, { mode: 'recovered' }>;
export function runWorkerTransaction(operation: WorkerTransactionOperation, options: WorkerTransactionOptions & { recoverOnly: true }, dependencies?: Dependencies): Promise<RecoveryResult>;
export function runWorkerTransaction(operation: WorkerTransactionOperation, options?: WorkerTransactionOptions & { recoverOnly?: false }, dependencies?: Dependencies): Promise<TransactionResult>;
export function runWorkerTransaction(operation: WorkerTransactionOperation, options: WorkerTransactionOptions, dependencies?: Dependencies): Promise<TransactionResult | RecoveryResult>;
export function runWorkerTransaction(operation: WorkerTransactionOperation, options: WorkerTransactionOptions = {}, dependencies: Dependencies = {}): Promise<TransactionResult | RecoveryResult> {
  return runWorkerTransactionInternal(operation, options, dependencies);
}
