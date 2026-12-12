import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { build } from 'esbuild';
import bs58 from 'bs58';
import { PublicKey, TransactionInstruction, VersionedTransaction, type Connection } from '@solana/web3.js';
import { operationPathCandidates, prepareOperationPath, resolveOperationPath } from '../../shared/operationLocations.ts';
import { writeDurableFile } from '../../shared/durableFile.ts';
import { readApiIdentity } from '../../shared/workerConfig.ts';
import { createWorkerVersionClient, type TemporaryWorkerVersion, type WorkerSnapshot } from './cloudflare.ts';
import { createWorkerPreviewClient } from './preview.ts';
import { assertSignedTransaction, buildTransaction } from './transaction.ts';
import { workerBatchManifestSha256, type WorkerTransactionBatchSignerConfig } from './batchSigner.ts';
import {
  WorkerSubmissionPending, isPendingRpcError, isTransientSubmissionError, readSignatureStatuses, retrySignedSubmission,
  simulateWorkerTransaction, submitSignedTransaction, type WorkerTransactionOperation,
} from './index.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
type Target = { accountId: string; workerName: string };
type PreviewClient = ReturnType<typeof createWorkerPreviewClient>;
export type WorkerTransactionBatchResult = { operationId: string; signature: string; finalizedSlot: number; feeLamports: number };
type BatchTiming = { phase: string; startedAt: string; completedAt: string; durationMs: number; status: 'ok' | 'failed' };
export type WorkerTransactionBatchProgress = { event: 'worker_transaction_batch'; operationId: string; phase: string; status: 'started' | 'ok' | 'failed' | 'checked'; at: string; durationMs?: number; blockHeight?: number; lastValidBlockHeight?: number; remainingBlocks?: number };
export type WorkerTransactionBatchJournal = {
  version: 1; kind: 'batch'; operationId: string; intentHash: string; attemptId: string;
  target: Target; signerBinding: string; signerTransport: 'remote-preview'; snapshot: WorkerSnapshot;
  prepared: { blockhash: string; lastValidBlockHeight: number; slot: number; messagesBase64: string[]; manifestSha256: string };
  uploadStarted: boolean; workerVersion?: TemporaryWorkerVersion; signingStarted?: boolean;
  signed?: { transactionBase64: string; signature: string }[];
  finalized: Record<string, WorkerTransactionBatchResult>;
  cleanup?: Awaited<ReturnType<PreviewClient['verifyRemoved']>>;
  timings?: BatchTiming[];
  blockheightChecks?: { phase: string; checkedAt: string; blockHeight: number; lastValidBlockHeight: number; remainingBlocks: number }[];
};
export type WorkerTransactionBatchOptions = {
  root: string; connection: Connection; id: string; authority: string;
  operations: WorkerTransactionOperation[]; beforeBatch: () => Promise<void>;
  checkCancelled?: () => void;
  cloudflare?: Target; signerBinding?: string; recoverOnly?: boolean;
};
type Dependencies = {
  versionClient?: ReturnType<typeof createWorkerVersionClient>;
  previewClient?: PreviewClient;
  bundle?: (config: WorkerTransactionBatchSignerConfig) => Promise<string>;
  fetch?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  onProgress?: (event: WorkerTransactionBatchProgress) => void;
};
type Complete = { signatures: string[]; results: WorkerTransactionBatchResult[]; cleanupComplete: true };
type Recovered = { mode: 'recovered'; cleanupComplete: true };

function primaryCheckout(root: string): string | undefined {
  try {
    const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    return path.basename(common) === '.git' ? path.dirname(common) : undefined;
  } catch { return undefined; }
}
function credentials(root: string): string {
  if (process.env.CLOUDFLARE_API_TOKEN?.trim()) return process.env.CLOUDFLARE_API_TOKEN.trim();
  for (const directory of [...new Set([root, primaryCheckout(root)].filter((value): value is string => Boolean(value)))]) {
    for (const name of ['.env.local', '.env']) {
      const file = path.join(directory, name);
      if (existsSync(file)) { const token = parseEnv(readFileSync(file, 'utf8')).CLOUDFLARE_API_TOKEN?.trim(); if (token) return token; }
    }
  }
  throw new Error('CLOUDFLARE_API_TOKEN is unavailable.');
}
async function configuredTarget(root: string): Promise<Target> {
  let identity;
  try { identity = await readApiIdentity(root); }
  catch (error) {
    const primary = primaryCheckout(root);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !primary || primary === root) throw error;
    identity = await readApiIdentity(primary);
  }
  return { accountId: identity.accountId, workerName: identity.apiWorkerName };
}
async function signerBundle(config: WorkerTransactionBatchSignerConfig): Promise<string> {
  const result = await build({ stdin: { contents: `import { createWorkerTransactionBatchSigner } from './scripts/ops/worker-transaction/batchSigner.ts';\nexport default createWorkerTransactionBatchSigner(${JSON.stringify(config)});`,
    resolveDir: ROOT, sourcefile: 'worker-transaction-batch-entry.ts', loader: 'ts' }, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, external: ['node:*'], logLevel: 'silent' });
  assert.equal(result.outputFiles.length, 1);
  return result.outputFiles[0].text;
}
async function concurrent<T, R>(items: readonly T[], action: (value: T, index: number) => Promise<R>,
  { checkCancelled, settleAll }: { checkCancelled?: () => void; settleAll?: boolean } = {}): Promise<R[]> {
  let cursor = 0;
  let cancelled: unknown;
  const result = new Array<R>(items.length), errors: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (cursor < items.length && (settleAll || !errors.length) && !cancelled) {
      try { checkCancelled?.(); } catch (error) { cancelled = error; return; }
      const index = cursor++;
      try { result[index] = await action(items[index], index); } catch (error) { errors.push(error); }
    }
  }));
  if (cancelled) throw cancelled;
  if (errors.length) throw new AggregateError(errors, `Batch operation failed; preserve the recorded attempt: ${errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`);
  return result;
}
function canRestartUnsignedBatch(journal: WorkerTransactionBatchJournal): boolean {
  if (journal.signed !== undefined || journal.signingStarted === true || Object.keys(journal.finalized).length) return false;
  if (journal.uploadStarted === false) return journal.workerVersion === undefined && !journal.cleanup;
  return journal.uploadStarted === true && journal.signingStarted === false && Boolean(journal.workerVersion?.preview);
}
function acquire(file: string): number {
  try { const descriptor = openSync(file, 'wx', 0o600); writeFileSync(descriptor, String(process.pid)); return descriptor; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Worker transaction locked at ${file}; confirm its process stopped before removing only the lock.`);
  }
}
function pendingCleanup(root: string, id: string, target: Target) {
  const names = new Set(operationPathCandidates(root, 'worker-transactions').flatMap(directory => existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []));
  for (const name of names) {
    if (name === id) continue;
    const file = name === 'locks' ? resolveOperationPath(root, 'worker-transactions/locks/journal.json')
      : path.join(resolveOperationPath(root, `worker-transactions/${name}`), 'journal.json');
    if (!existsSync(file)) continue;
    const other = JSON.parse(readFileSync(file, 'utf8'));
    assert(other.version === 1 && typeof other.target?.accountId === 'string' && typeof other.target?.workerName === 'string', 'Invalid Worker cleanup journal');
    if (other.target.accountId.toLowerCase() === target.accountId && other.target.workerName === target.workerName &&
      !(other.cleanup?.expired === true || other.cleanup?.absent === true) &&
      (other.uploadStarted !== false || other.workerVersion || other.signed || other.restoration?.started)) {
      throw new Error(`Operation ${name} has unresolved Worker cleanup; resume it first.`);
    }
  }
}

export function runWorkerTransactionBatch(options: WorkerTransactionBatchOptions & { recoverOnly: true }, dependencies?: Dependencies): Promise<Recovered>;
export function runWorkerTransactionBatch(options: WorkerTransactionBatchOptions & { recoverOnly?: false }, dependencies?: Dependencies): Promise<Complete>;
export function runWorkerTransactionBatch(options: WorkerTransactionBatchOptions, dependencies?: Dependencies): Promise<Complete | Recovered>;
export async function runWorkerTransactionBatch(options: WorkerTransactionBatchOptions, dependencies: Dependencies = {}): Promise<Complete | Recovered> {
  const root = path.resolve(options.root), connection = options.connection, id = options.id, authority = options.authority;
  const { beforeBatch, checkCancelled } = options, recoverOnly = options.recoverOnly === true;
  const requestedTarget = options.cloudflare && { ...options.cloudflare }, requestedBinding = options.signerBinding;
  assert(/^[a-z][a-z0-9-]{0,63}$/.test(id) && id !== 'locks' && typeof beforeBatch === 'function', 'Invalid batch ID or readiness check');
  assert(Array.isArray(options.operations) && options.operations.length >= 1 && options.operations.length <= 64, 'Batch must contain 1–64 operations');
  const operations = options.operations.map(operation => ({ ...operation,
    instructions: operation.instructions.map(instruction => new TransactionInstruction({ programId: new PublicKey(instruction.programId.toBytes()),
      keys: instruction.keys.map(key => ({ ...key, pubkey: new PublicKey(key.pubkey.toBytes()) })), data: Buffer.from(instruction.data) })),
    simulationAccounts: [...operation.simulationAccounts], preflight: operation.preflight.bind(operation), validateSimulation: operation.validateSimulation.bind(operation), verify: operation.verify.bind(operation),
  }));
  assert.equal(new Set(operations.map(operation => operation.id)).size, operations.length, 'Batch operation IDs must be distinct');
  const intent = operations.map(operation => {
    assert(operation.authority === authority && operation.cluster === 'mainnet-beta' && /^[a-z][a-z0-9-]{0,63}$/.test(operation.id), 'Batch operations must share the mainnet authority');
    assert(operation.simulationAccounts.length <= 20 && ['preflight', 'validateSimulation', 'verify'].every(key => typeof operation[key as keyof WorkerTransactionOperation] === 'function'));
    const maxFeeLamports = operation.maxFeeLamports ?? 10_000;
    assert(Number.isSafeInteger(maxFeeLamports) && maxFeeLamports > 0, 'Invalid batch fee limit');
    return { id: operation.id, maxFeeLamports, simulationAccounts: operation.simulationAccounts,
      message: Buffer.from(buildTransaction(authority, operation.instructions, PublicKey.default.toBase58()).message.serialize()).toString('base64') };
  });
  const intentHash = hash(JSON.stringify({ id, authority, intent }));
  const directory = resolveOperationPath(root, `worker-transactions/${id}`), journalFile = path.join(directory, 'journal.json');
  if (recoverOnly && !existsSync(journalFile)) return { mode: 'recovered', cleanupComplete: true };
  const lockFile = path.join(directory, 'operation.lock'); prepareOperationPath(root, lockFile);
  const locks = [{ path: lockFile, descriptor: acquire(lockFile) }];
  let journal: WorkerTransactionBatchJournal | undefined, preview: PreviewClient | undefined, targetLocked = false;
  let failure: unknown, result: WorkerTransactionBatchResult[] | undefined;
  const persist = () => writeDurableFile({ filePath: journalFile, source: JSON.stringify(journal, null, 2) + '\n', mode: 'replace', permissions: 0o600, verificationMessage: 'Batch journal persistence failed' });
  const initialTimings: BatchTiming[] = [];
  const progress = (event: Omit<WorkerTransactionBatchProgress, 'event' | 'operationId' | 'at'>) => {
    const value: WorkerTransactionBatchProgress = { event: 'worker_transaction_batch', operationId: id, at: new Date().toISOString(), ...event };
    try {
      if (dependencies.onProgress) dependencies.onProgress(value);
      else console.log(JSON.stringify(value));
    } catch {}
  };
  const phase = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
    const startedAt = new Date().toISOString(), started = performance.now();
    let status: BatchTiming['status'] = 'failed';
    progress({ phase: name, status: 'started' });
    try { const value = await action(); status = 'ok'; return value; }
    finally {
      const durationMs = Math.round(performance.now() - started);
      const timing = { phase: name, startedAt, completedAt: new Date().toISOString(), durationMs, status };
      if (journal && targetLocked) { (journal.timings ??= []).push(timing); persist(); } else initialTimings.push(timing);
      progress({ phase: name, status, durationMs });
    }
  };
  const liveBlockhash = async (stage: string) => {
    assert(journal);
    const blockHeight = await connection.getBlockHeight('finalized');
    assert(Number.isSafeInteger(blockHeight) && blockHeight >= 0, 'Invalid finalized block height');
    const lastValidBlockHeight = journal.prepared.lastValidBlockHeight, remainingBlocks = lastValidBlockHeight - blockHeight;
    (journal.blockheightChecks ??= []).push({ phase: stage, checkedAt: new Date().toISOString(), blockHeight, lastValidBlockHeight, remainingBlocks });
    persist();
    progress({ phase: stage, status: 'checked', blockHeight, lastValidBlockHeight, remainingBlocks });
    assert(remainingBlocks >= 0, `Recorded batch expired before ${stage}; inspect it before any replacement`);
  };
  const cleanup = async () => {
    if (!journal || journal.cleanup || !targetLocked || !preview || (!journal.uploadStarted && !journal.workerVersion && !journal.signed)) return;
    assert(journal.workerVersion?.preview, 'Batch preview upload outcome is unresolved; preserve its journal for inspection');
    await preview.remove({ snapshot: journal.snapshot, version: journal.workerVersion });
    journal.cleanup = await preview.verifyRemoved({ snapshot: journal.snapshot, version: journal.workerVersion });
    assert.equal(journal.cleanup.expired, true, 'Batch signer cleanup is not established');
    journal.workerVersion.preview.token = '';
    persist();
  };
  try {
    if (existsSync(journalFile)) {
      journal = JSON.parse(readFileSync(journalFile, 'utf8'));
      assert(journal?.version === 1 && journal.kind === 'batch' && journal.operationId === id && journal.signerTransport === 'remote-preview', 'Batch ID belongs to invalid or different operation evidence');
    }
    const selected = journal?.target ?? requestedTarget ?? await configuredTarget(root);
    const target = { ...selected, accountId: selected.accountId.toLowerCase() };
    const signerBinding = journal?.signerBinding ?? requestedBinding ?? 'COSIGNER_SECRET';
    assert(/^[a-f0-9]{32}$/.test(target.accountId) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(target.workerName));
    assert(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(signerBinding));
    const token = dependencies.versionClient && dependencies.previewClient ? '' : credentials(root);
    const versionClient = dependencies.versionClient ?? createWorkerVersionClient({ token, target, signerBinding });
    preview = dependencies.previewClient ?? createWorkerPreviewClient({ versionClient, token, target, signerBinding });
    for (const file of operationPathCandidates(root, `worker-transactions/locks/${target.accountId}-${target.workerName}.lock`).reverse()) {
      prepareOperationPath(root, file); locks.push({ path: file, descriptor: acquire(file) });
    }
    targetLocked = true;
    assert.equal(resolveOperationPath(root, `worker-transactions/${id}`), directory, 'Batch evidence location changed');
    assert(!requestedTarget || (requestedTarget.accountId.toLowerCase() === target.accountId && requestedTarget.workerName === target.workerName), 'Batch Worker target differs from its journal');
    assert(!requestedBinding || requestedBinding === signerBinding, 'Batch signer binding differs from its journal');
    if (journal) assert.equal(journal.intentHash, intentHash, 'Batch operation input differs from its recorded journal');
    if (recoverOnly) {
      await phase('cleanup', cleanup);
      assert(!journal || journal.cleanup?.expired || (!journal.uploadStarted && !journal.workerVersion && !journal.signed), 'Batch cleanup is incomplete');
      return { mode: 'recovered', cleanupComplete: true };
    }
    if (!journal?.cleanup?.expired || !operations.every(op => Object.hasOwn(journal!.finalized, op.id))) pendingCleanup(root, id, target);
    assert.equal(await connection.getGenesisHash(), GENESIS, 'Batch RPC cluster mismatch');
    if (journal && canRestartUnsignedBatch(journal)) {
      if (journal.workerVersion) {
        await phase('cleanup', cleanup);
        assert.equal(journal.cleanup?.expired, true, 'Batch signer cleanup is incomplete');
      }
      const archive = path.join(directory, `${journal.attemptId}.json`);
      assert(/^[a-f0-9-]{36}$/.test(journal.attemptId) && !existsSync(archive), 'Invalid or duplicate unsigned batch attempt');
      renameSync(journalFile, archive);
      journal = undefined;
    }
    if (!journal) {
      const snapshot = await versionClient.snapshot();
      assert(snapshot.durableObjects || snapshot.latestDurableObjects, 'Batch signing requires the existing Durable Object remote-preview transport');
      await phase('preparation-readiness', beforeBatch);
      await phase('unsigned-preflight', () => concurrent(operations, operation => operation.preflight(connection)));
      const draft = await phase('draft-blockhash', () => connection.getLatestBlockhashAndContext('finalized'));
      assert(Number.isSafeInteger(draft.context.slot) && draft.context.slot >= 0 && Number.isSafeInteger(draft.value.lastValidBlockHeight) && draft.value.lastValidBlockHeight > 0);
      const draftTransactions = operations.map(operation => buildTransaction(authority, operation.instructions, draft.value.blockhash));
      const simulations = await phase('unsigned-simulation', () => concurrent(operations, (operation, index) => simulateWorkerTransaction(operation, connection, draftTransactions[index], draft.context.slot, false)));
      const minContextSlot = Math.max(draft.context.slot, ...simulations.map(result => result.slot));
      const block = await phase('blockhash', () => connection.getLatestBlockhashAndContext({ commitment: 'finalized', minContextSlot }));
      assert(Number.isSafeInteger(block.context.slot) && block.context.slot >= minContextSlot && Number.isSafeInteger(block.value.lastValidBlockHeight) && block.value.lastValidBlockHeight > 0, 'Final batch blockhash context predates unsigned simulation');
      const transactions = operations.map(operation => buildTransaction(authority, operation.instructions, block.value.blockhash));
      const messagesBase64 = transactions.map(transaction => Buffer.from(transaction.message.serialize()).toString('base64'));
      assert.equal(new Set(messagesBase64).size, messagesBase64.length, 'Batch messages must be distinct');
      const manifestSha256 = workerBatchManifestSha256(messagesBase64), bearer = randomBytes(32).toString('hex'), expiresAt = Date.now() + 120_000;
      const bundle = await phase('signer-bundle', () => (dependencies.bundle ?? signerBundle)({ messagesBase64, authority, signerBinding, tokenHash: hash(bearer), expiresAt }));
      journal = { version: 1, kind: 'batch', operationId: id, intentHash, attemptId: randomUUID(), target, signerBinding, signerTransport: 'remote-preview', snapshot,
        prepared: { ...block.value, slot: block.context.slot, messagesBase64, manifestSha256 }, uploadStarted: false, signingStarted: false, finalized: {}, timings: initialTimings };
      persist();
      journal.workerVersion = await phase('preview-upload', () => {
        checkCancelled?.();
        return preview!.upload({ snapshot, bundle, operationId: journal!.attemptId, expiresAt, messageSha256: manifestSha256,
          onUploadChange: started => { if (started) checkCancelled?.(); journal!.uploadStarted = started; persist(); },
          onVersionCreated: version => { journal!.workerVersion = version; persist(); } });
      });
      persist();
      assert(journal.workerVersion.preview, 'Batch signer must be a remote preview');
      await phase('signing-readiness', beforeBatch);
      await liveBlockhash('signing');
      const response = await phase('signing', () => {
        checkCancelled?.();
        journal!.signingStarted = true;
        persist();
        return (dependencies.fetch ?? fetch)(`${journal!.workerVersion!.url}/sign`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'cf-workers-preview-token': journal!.workerVersion!.preview!.token }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      });
      assert(response.ok && response.headers.get('X-Worker-Transaction-Message-Sha256') === manifestSha256, 'Batch signer response does not match the frozen manifest');
      const text = await response.text(); assert(text.length <= 16_384, 'Batch signer response is too large');
      const signedResponse = JSON.parse(text);
      assert(Array.isArray(signedResponse.signatures) && signedResponse.signatures.length === operations.length, 'Batch signer returned the wrong signature count');
      journal.signed = transactions.map((transaction, index) => {
        const signature = signedResponse.signatures[index]; assert(typeof signature === 'string' && signature.length <= 100);
        transaction.signatures[0] = bs58.decode(signature);
        assert.equal(assertSignedTransaction(transaction, transaction.message.serialize(), authority), signature);
        return { transactionBase64: Buffer.from(transaction.serialize()).toString('base64'), signature };
      });
      persist();
    }
    assert(journal.signed, 'Unsigned batch attempt requires inspection; no replacement message was created');
    assert.equal(journal.signed.length, operations.length, 'Saved batch size differs');
    assert.equal(journal.prepared.messagesBase64.length, operations.length, 'Saved manifest size differs');
    assert(Number.isSafeInteger(journal.prepared.slot) && journal.prepared.slot >= 0 && Number.isSafeInteger(journal.prepared.lastValidBlockHeight) && journal.prepared.lastValidBlockHeight > 0, 'Saved batch lifetime is invalid');
    assert.equal(journal.prepared.manifestSha256, workerBatchManifestSha256(journal.prepared.messagesBase64), 'Saved batch manifest differs');
    const transactions = journal.signed.map((signed, index) => {
      const expected = buildTransaction(authority, operations[index].instructions, journal!.prepared.blockhash).message.serialize();
      assert.equal(Buffer.from(expected).toString('base64'), journal!.prepared.messagesBase64[index], 'Saved batch message differs');
      const transaction = VersionedTransaction.deserialize(Buffer.from(signed.transactionBase64, 'base64'));
      assert.equal(assertSignedTransaction(transaction, expected, authority), signed.signature, 'Saved batch signature differs');
      return transaction;
    });
    const signatures = journal.signed.map(signed => signed.signature);
    const statuses = () => readSignatureStatuses(connection, signatures, journal!.prepared.slot);
    let observed = await phase('recorded-status', statuses);
    const verified = new Set<number>();
    const verifyFinalized = async () => {
      await concurrent(operations, async (operation, index) => {
        const status = observed[index];
        if (status?.err) throw new Error(`Batch transaction ${operation.id} failed; preserve its journal for inspection.`);
        if (status?.confirmationStatus !== 'finalized' || verified.has(index)) return;
        assert(Number.isSafeInteger(status.slot) && status.slot >= journal!.prepared.slot, 'Invalid batch finalization slot');
        const details = await connection.getTransaction(signatures[index], { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
        assert(details?.meta && !details.meta.err && details.slot === status.slot && details.transaction.signatures[0] === signatures[index] &&
          Buffer.from(details.transaction.message.serialize()).equals(Buffer.from(transactions[index].message.serialize())) &&
          Number.isSafeInteger(details.meta.fee) && details.meta.fee >= 0 && details.meta.fee <= (operation.maxFeeLamports ?? 10_000), 'Finalized batch transaction details differ');
        await operation.verify(connection, status.slot);
        journal!.finalized[operation.id] = { operationId: operation.id, signature: signatures[index], finalizedSlot: status.slot, feeLamports: details.meta.fee };
        persist();
        verified.add(index);
      }, { settleAll: true });
    };
    await phase('recorded-verification', verifyFinalized);
    const wait = dependencies.wait ?? (milliseconds => new Promise<void>(resolve => setTimeout(resolve, milliseconds)));
    const inFlight = new Set<number>();
    let missing = operations.map((_, index) => index).filter(index => !observed[index]);
    let submissionFailure: unknown;
    try {
      await retrySignedSubmission(async retry => {
        if (retry) {
          observed = await statuses();
          await verifyFinalized();
          missing = missing.filter(index => !observed[index]);
        }
        if (!missing.length) return true;
        assert(missing.every(index => !Object.hasOwn(journal!.finalized, operations[index].id)), 'Previously finalized batch transaction status is unavailable');
        const height = await connection.getBlockHeight('finalized');
        assert(Number.isSafeInteger(height) && height >= 0, 'Invalid finalized block height');
        if (height > journal!.prepared.lastValidBlockHeight) {
          observed = await statuses();
          await verifyFinalized();
          assert(missing.every(index => observed[index]), 'Recorded batch expired without confirmation; inspect it before any replacement');
          return true;
        }
        await phase('submission-readiness', beforeBatch);
        await phase('signed-preflight', () => concurrent(missing, index => operations[index].preflight(connection)));
        await liveBlockhash('signed simulation');
        await phase('signed-simulation', () => concurrent(missing, index => simulateWorkerTransaction(operations[index], connection, transactions[index], journal!.prepared.slot, true)));
        await liveBlockhash('submission');
        const accepted = await phase('broadcast', () => concurrent(missing, index => {
          inFlight.add(index);
          return submitSignedTransaction(connection, transactions[index], signatures[index]);
        }, { checkCancelled }));
        missing = missing.filter((_, index) => !accepted[index]);
        return !missing.length;
      }, wait);
    } catch (error) {
      if (!inFlight.size && !observed.some(status => status && status.confirmationStatus !== 'finalized')) throw error;
      submissionFailure = error;
    }
    const stopped = submissionFailure && !isTransientSubmissionError(submissionFailure);
    try {
      await phase('finality', async () => {
        const pending = () => observed.some((status, index) => (!submissionFailure || status || inFlight.has(index)) &&
          !status?.err && status?.confirmationStatus !== 'finalized');
        for (let attempt = 0; attempt < 60 && pending(); attempt++) {
          await wait(1000); observed = await statuses();
          if (isPendingRpcError(submissionFailure) && missing.some(index => !observed[index])) break;
        }
      });
      await phase('final-verification', verifyFinalized);
    } catch (error) {
      if (stopped) throw submissionFailure;
      throw error;
    }
    if (stopped || (submissionFailure && verified.size !== operations.length)) throw submissionFailure;
    assert(observed.every(status => status?.confirmationStatus === 'finalized'), 'Batch finalization is unknown; retry the exact recorded batch');
    result = operations.map(operation => journal!.finalized[operation.id]);
  } catch (error) {
    failure = error;
    if (!recoverOnly && journal?.signed && isPendingRpcError(error)) {
      failure = new WorkerSubmissionPending();
      try { checkCancelled?.(); } catch (cancelled) { failure = cancelled; }
    }
  }
  finally {
    const pending = failure instanceof WorkerSubmissionPending && journal?.signed && (journal.workerVersion?.preview?.expiresAt ?? 0) > Date.now();
    try { if (!pending) await phase('cleanup', cleanup); }
    catch (error) { failure = failure ? new AggregateError([failure, error], 'Batch stopped and signer cleanup is incomplete; preserve its journal') : error; }
    for (const lock of locks.reverse()) { closeSync(lock.descriptor); rmSync(lock.path, { force: true }); }
  }
  if (failure) throw failure;
  assert(result && journal?.cleanup?.expired, 'Batch signer cleanup is incomplete');
  return { signatures: result.map(entry => entry.signature), results: result, cleanupComplete: true };
}
