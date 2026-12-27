import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import { Keypair, SolanaJSONRPCError, SystemProgram, VersionedTransaction, type Connection } from '@solana/web3.js';
import { runWorkerTransactionBatch, type WorkerTransactionBatchJournal, type WorkerTransactionBatchProgress } from '../../../scripts/ops/worker-transaction/batch.ts';
import { createWorkerTransactionBatchSigner, workerBatchManifestSha256, type WorkerTransactionBatchSignerConfig } from '../../../scripts/ops/worker-transaction/batchSigner.ts';
import { WorkerSubmissionPending, runWorkerTransaction, type WorkerTransactionOperation } from '../../../scripts/ops/worker-transaction/index.ts';
import { buildTransaction } from '../../../scripts/ops/worker-transaction/transaction.ts';
import type { WorkerSnapshot } from '../../../scripts/ops/worker-transaction/cloudflare.ts';
import { CommandCancelledError } from '../../../scripts/shared/upgradeCommandRunner.ts';
import { SolanaRpcUnavailable } from '../../../scripts/shared/solanaRpcTransport.ts';

type Dependencies = NonNullable<Parameters<typeof runWorkerTransactionBatch>[1]>;
function fixture(t: TestContext, count = 3) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'worker-batch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payer = Keypair.generate(), target = { accountId: 'a'.repeat(32), workerName: 'batch-test' };
  const journalPath = path.join(root, '.operations/worker-transactions/test-batch/journal.json');
  const journal = () => JSON.parse(readFileSync(journalPath, 'utf8')) as WorkerTransactionBatchJournal;
  const versionId = randomUUID();
  const snapshot: WorkerSnapshot = { deploymentId: randomUUID(), versionId, latestVersionId: versionId, previewSuffix: 'batch-test.test.workers.dev',
    compatibilityDate: '2026-08-08', compatibilityFlags: ['nodejs_compat'], secretNames: ['COSIGNER_SECRET'], durableObjects: { migrationTag: 'v1', bindings: [] } };
  const state = { events: [] as string[], progress: [] as WorkerTransactionBatchProgress[], simulations: [] as boolean[], simulatedMessages: [] as { signed: boolean; message: string; blockhash: string }[], blockhashRequests: [] as unknown[], uploads: 0, sends: [] as string[], blockhashReads: 0, blockHeight: 150,
    config: undefined as WorkerTransactionBatchSignerConfig | undefined, confirmed: new Set<string>(), failed: new Set<string>(),
    failCleanup: false, failReady: false, failVerify: false, land: true, partial: false, wrongDetails: false, fee: 5000, unknownUpload: false, rejectSign: false, doWorker: true };
  const operations: WorkerTransactionOperation[] = Array.from({ length: count }, (_, index) => ({
    id: `write-${index}`, cluster: 'mainnet-beta', authority: payer.publicKey.toBase58(), maxFeeLamports: 5000,
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: index + 1 })], simulationAccounts: [],
    preflight: async () => { state.events.push(`preflight-${index}`); if (state.failReady) throw new Error('Readiness changed'); },
    validateSimulation: result => { assert.equal(result.err, null); state.events.push(`simulation-${index}`); },
    verify: async () => { state.events.push(`verify-${index}`); if (state.failVerify) throw new Error('Domain verification failed'); },
  }));
  const connection = {
    getGenesisHash: async () => '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    getLatestBlockhashAndContext: async (options: unknown) => { state.events.push('blockhash'); state.blockhashReads++; state.blockhashRequests.push(options); return { context: { slot: 100 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 } }; },
    simulateTransaction: async (transaction: VersionedTransaction, args: { minContextSlot: number; sigVerify: boolean }) => {
      state.simulations.push(args.sigVerify);
      state.simulatedMessages.push({ signed: args.sigVerify, message: Buffer.from(transaction.message.serialize()).toString('base64'), blockhash: transaction.message.recentBlockhash });
      return { context: { slot: args.minContextSlot }, value: { err: null, logs: [], unitsConsumed: 500, accounts: [] } };
    },
    getFeeForMessage: async () => ({ value: state.fee }),
    getSignatureStatuses: async (signatures: string[]) => ({ context: { slot: 260 }, value: signatures.map(signature => state.confirmed.has(signature) || state.failed.has(signature)
      ? { confirmationStatus: 'finalized', slot: 110, err: state.failed.has(signature) ? { InstructionError: [0, 'Custom'] } : null } : null) }),
    getBlockHeight: async () => state.blockHeight,
    getEpochInfo: async () => ({ absoluteSlot: 250, blockHeight: state.blockHeight }),
    sendRawTransaction: async (bytes: Uint8Array) => {
      const transaction = VersionedTransaction.deserialize(bytes), signature = bs58.encode(transaction.signatures[0]);
      const saved = journal(); assert.equal(saved.signed?.length, count);
      assert(saved.signed.some(item => item.signature === signature && item.transactionBase64 === Buffer.from(bytes).toString('base64')));
      assert.equal(saved.prepared.manifestSha256, workerBatchManifestSha256(saved.prepared.messagesBase64));
      state.events.push('send'); state.sends.push(signature);
      if (state.land && (!state.partial || state.sends.length === 1)) state.confirmed.add(signature);
      return signature;
    },
    getTransaction: async (signature: string) => {
      const saved = journal().signed!.find(item => item.signature === signature)!;
      const transaction = VersionedTransaction.deserialize(Buffer.from(saved.transactionBase64, 'base64'));
      return { slot: state.wrongDetails ? 109 : 110, transaction: { signatures: [signature], message: transaction.message }, meta: { err: null, fee: 5000 } };
    },
  } as unknown as Connection;
  const versionClient = {
    snapshot: async () => state.doWorker ? snapshot : { ...snapshot, durableObjects: undefined },
    assertUnchanged: async () => {},
  } as unknown as NonNullable<Dependencies['versionClient']>;
  const previewClient = {
    upload: async (options: Parameters<NonNullable<Dependencies['previewClient']>['upload']>[0]) => {
      state.events.push('upload'); state.uploads++; assert.equal(journal().uploadStarted, false);
      options.onUploadChange(true); assert.equal(journal().uploadStarted, true);
      if (state.unknownUpload) throw new Error('Unknown upload outcome');
      const version = { id: options.operationId, operationId: options.operationId, url: 'https://batch-test.test.workers.dev',
        preview: { token: 'preview-capability', expiresAt: options.expiresAt, messageSha256: options.messageSha256 } };
      options.onVersionCreated?.(version); return version;
    },
    remove: async () => { state.events.push('cleanup'); if (state.failCleanup) throw new Error('Cleanup unavailable'); },
    verifyRemoved: async () => ({ expired: true as const, previewStatus: 410, productionUnchanged: true }),
  } as unknown as NonNullable<Dependencies['previewClient']>;
  const dependencies: Dependencies = { versionClient, previewClient,
    bundle: async config => { state.config = config; return 'fixed-bundle'; },
    fetch: async (input, init) => {
      assert.equal(journal().signingStarted, true);
      state.events.push('sign');
      if (state.rejectSign) throw new Error('Sign response unavailable');
      return createWorkerTransactionBatchSigner(state.config!).fetch(new Request(input, init), { COSIGNER_SECRET: bs58.encode(payer.secretKey) });
    }, wait: async () => {}, onProgress: event => { state.progress.push(event); },
  };
  const options = { root, connection, id: 'test-batch', authority: payer.publicKey.toBase58(), operations,
    beforeBatch: async () => { state.events.push('ready'); if (state.failReady) throw new Error('Readiness changed'); }, cloudflare: target };
  return { root, payer, target, snapshot, state, options, operations, dependencies, journal, journalPath,
    run: () => runWorkerTransactionBatch(options, dependencies) };
}

test('fixed batch signer rejects request input and binds expiry responses to the entire manifest', async () => {
  const payer = Keypair.generate(), bearer = 'b'.repeat(64), now = 1000;
  const messagesBase64 = [1, 2].map(lamports => Buffer.from(buildTransaction(payer.publicKey.toBase58(), [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports })], Keypair.generate().publicKey.toBase58()).message.serialize()).toString('base64'));
  const config = { messagesBase64, authority: payer.publicKey.toBase58(), signerBinding: 'COSIGNER_SECRET', tokenHash: createHash('sha256').update(bearer).digest('hex'), expiresAt: now + 1000 };
  const signer = createWorkerTransactionBatchSigner(config, { now: () => now });
  const env = { COSIGNER_SECRET: bs58.encode(payer.secretKey) };
  for (const request of [new Request('https://worker/sign?message=anything', { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } }),
    new Request('https://worker/sign', { method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, body: '{}' })]) assert.equal((await signer.fetch(request, env)).status, 400);
  assert.equal((await signer.fetch(new Request('https://worker/sign', { method: 'POST' }), env)).status, 401);
  const response = await signer.fetch(new Request('https://worker/sign', { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } }), env);
  assert.equal(response.status, 200); assert.equal((await response.json()).signatures.length, 2);
  assert.equal(response.headers.get('X-Worker-Transaction-Message-Sha256'), workerBatchManifestSha256(messagesBase64));
  const expired = await createWorkerTransactionBatchSigner(config, { now: () => now + 1000 }).fetch(new Request('https://worker/sign', { method: 'POST' }), env);
  assert.equal(expired.status, 410); assert.deepEqual(await expired.json(), { error: 'expired' });
  assert.equal(expired.headers.get('X-Worker-Transaction-Message-Sha256'), workerBatchManifestSha256(messagesBase64));
  assert.throws(() => createWorkerTransactionBatchSigner({ ...config, messagesBase64: [messagesBase64[0], messagesBase64[0]] }), /distinct/);
  assert.throws(() => createWorkerTransactionBatchSigner({ ...config, messagesBase64: Array(65).fill(messagesBase64[0]) }), /1–64/);
});

test('batch freezes messages after readiness, journals all signatures before sends, and cleans one preview', async t => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.cleanupComplete, true); assert.equal(result.results.length, 3);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 3); assert.equal(f.state.blockhashReads, 2);
  assert.equal(f.state.events.filter(event => event === 'cleanup').length, 1);
  assert(f.state.events.indexOf('blockhash') > f.state.events.indexOf('preflight-2'));
  assert.equal(f.journal().version, 1); assert.equal(f.journal().kind, 'batch'); assert.equal(f.journal().cleanup?.expired, true);
  assert.equal(f.journal().workerVersion?.preview?.token, '');
  assert.equal(statSync(f.journalPath).mode & 0o777, 0o600);
  assert.deepEqual(result.signatures, f.journal().signed!.map(item => item.signature));
  assert.deepEqual(result.results.map(item => item.operationId), f.operations.map(operation => operation.id));
});

test('fully finalized batch resumes through recorded verification without readiness, signing, or broadcasting', async t => {
  const f = fixture(t); await f.run(); const signed = f.journal().signed;
  f.state.failReady = true; f.state.events.length = 0;
  const result = await f.run();
  assert.equal(result.results.length, 3); assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 3);
  assert(!f.state.events.includes('ready')); assert(!f.state.events.includes('sign')); assert(!f.state.events.includes('blockhash'));
  assert.deepEqual(f.journal().signed, signed);
});

test('batch cancellation propagates before upload, signing and every send while settling dispatched work', async t => {
  for (const stage of ['preview-upload', 'signing', 'broadcast', 'partial'] as const) {
    const f = fixture(t, 6), cancelled = new CommandCancelledError('SIGINT');
    const checkCancelled = () => {
      if (stage === 'partial' ? f.state.sends.length === 4 : f.state.progress.at(-1)?.phase === stage) throw cancelled;
    };
    await assert.rejects(runWorkerTransactionBatch({ ...f.options, checkCancelled }, f.dependencies), error => error === cancelled);
    assert.equal(f.state.uploads, stage === 'preview-upload' ? 0 : 1);
    assert.equal(f.state.events.includes('sign'), stage === 'broadcast' || stage === 'partial');
    assert.equal(f.state.sends.length, stage === 'partial' ? 4 : 0);
    assert.equal(Object.keys(f.journal().finalized).length, f.state.sends.length);
    assert.equal(f.state.events.includes('cleanup'), stage !== 'preview-upload');
  }
});

test('batch cancellation during preview setup prevents upload and can retry', async t => {
  const f = fixture(t, 1), preview = f.dependencies.previewClient!, upload = preview.upload;
  let preparing = false;
  preview.upload = async options => {
    preparing = true;
    options.onUploadChange(true);
    assert.fail('Preview upload proceeded after cancellation');
  };
  const checkCancelled = () => { if (preparing) throw new CommandCancelledError('SIGINT'); };
  await assert.rejects(runWorkerTransactionBatch({ ...f.options, checkCancelled }, f.dependencies), CommandCancelledError);
  assert.equal(f.journal().uploadStarted, false);
  assert(!f.state.events.includes('cleanup'));
  preview.upload = upload;
  await f.run();
  assert.equal(f.state.uploads, 1);
});

test('a failed signature does not prevent journaling the other finalized sends, including partial cancellation', async t => {
  for (const cancel of [false, true]) {
    const f = fixture(t, 8), connection = f.options.connection, send = connection.sendRawTransaction;
    connection.sendRawTransaction = async (...args) => {
      const signature = await send(...args);
      if (signature === f.state.sends[0]) f.state.failed.add(signature);
      return signature;
    };
    const checkCancelled = () => { if (cancel && f.state.sends.length === 6) throw new CommandCancelledError('SIGINT'); };
    await assert.rejects(runWorkerTransactionBatch({ ...f.options, checkCancelled }, f.dependencies), cancel ? CommandCancelledError : /failed/);
    assert.equal(f.state.sends.length, cancel ? 6 : 8);
    const saved = f.journal();
    assert.equal(saved.cleanup?.expired, true);
    assert.deepEqual(Object.values(saved.finalized).map(entry => entry.signature).sort(), f.state.sends.slice(1).sort());
  }
});

test('a batch cancelled before signing restarts only after verified preview cleanup', async t => {
  for (const scenario of ['cleaned', 'interrupted', 'legacy'] as const) {
    const f = fixture(t, 1);
    f.state.failCleanup = scenario === 'interrupted';
    const checkCancelled = () => { if (f.state.progress.at(-1)?.phase === 'signing') throw new CommandCancelledError('SIGINT'); };
    await assert.rejects(runWorkerTransactionBatch({ ...f.options, checkCancelled }, f.dependencies),
      f.state.failCleanup ? /cleanup is incomplete/ : /SIGINT/);
    const stopped = f.journal();
    assert.equal(stopped.signingStarted, false);
    assert(!f.state.events.includes('sign'));
    const archive = path.join(path.dirname(f.journalPath), `${stopped.attemptId}.json`);
    if (scenario === 'legacy') {
      delete stopped.signingStarted;
      writeFileSync(f.journalPath, JSON.stringify(stopped));
      await assert.rejects(f.run(), /requires inspection/);
      assert.equal(existsSync(archive), false);
      assert.equal(f.state.uploads, 1);
      continue;
    }
    if (f.state.failCleanup) {
      await assert.rejects(f.run(), /cleanup is incomplete/);
      assert.equal(existsSync(archive), false);
      assert.equal(f.state.uploads, 1);
      f.state.failCleanup = false;
    }
    await f.run();
    const previous = JSON.parse(readFileSync(archive, 'utf8'));
    assert.equal(previous.cleanup.expired, true);
    assert.equal(previous.workerVersion.preview.token, '');
    assert.equal(f.state.uploads, 2);
    assert.equal(f.state.sends.length, 1);
  }
});

test('transient signed simulation errors retry the same messages with fresh readiness and lifetime checks', async t => {
  for (const failure of ['transport', 'blockhash', 'expired', 'readiness'] as const) {
    const f = fixture(t, 1), simulate = f.options.connection.simulateTransaction;
    let signed = 0;
    f.options.connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean }) => {
      const result = await simulate(transaction, options);
      if (options.sigVerify && ++signed === 1) {
        if (failure === 'transport') throw new SolanaRpcUnavailable('RPC unavailable');
        if (failure === 'expired') f.state.blockHeight = 201;
        if (failure === 'readiness') f.state.failReady = true;
        result.value.err = 'BlockhashNotFound';
      }
      return result;
    }) as Connection['simulateTransaction'];
    if (failure === 'expired' || failure === 'readiness') {
      await assert.rejects(f.run(), failure === 'expired' ? /expired/ : /Readiness changed/);
      assert.equal(f.state.sends.length, 0); assert.equal(signed, 1);
    } else {
      await f.run();
      assert.equal(f.state.sends.length, 1); assert.equal(signed, 2);
      assert.equal(f.state.events.filter(event => event === 'ready').length, 4);
      assert(f.state.events.indexOf('send') < f.state.events.indexOf('cleanup'));
    }
    assert(f.state.simulatedMessages.filter(entry => entry.signed).every(entry => entry.message === f.journal().prepared.messagesBase64[0]));
    assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 2);
    assert.equal(f.journal().cleanup?.expired, true);
  }
});

test('signed readiness and per-operation preflight distinguish retryable RPC failures from permanent errors', async t => {
  for (const code of [-32016, -32005, -32603, -32602]) {
    const f = fixture(t, 1);
    let attempts = 0;
    const check = async () => {
      if (!f.state.events.includes('sign')) return;
      attempts++;
      throw new SolanaJSONRPCError({ code, message: 'Readiness RPC failed' });
    };
    if (code === -32016) f.options.beforeBatch = check;
    else f.operations[0].preflight = check;
    if (code === -32602) {
      await assert.rejects(f.run(), /Readiness RPC failed/);
      assert.equal(attempts, 1);
      assert.equal(f.journal().cleanup?.expired, true);
    } else {
      await assert.rejects(f.run(), WorkerSubmissionPending);
      assert.equal(attempts, 3);
      assert.equal(f.journal().cleanup, undefined);
    }
    assert.equal(f.state.sends.length, 0);
  }
});

test('a sustained signed simulation outage leaves time to resume the same batch before preview cleanup', async t => {
  const f = fixture(t), simulate = f.options.connection.simulateTransaction;
  const remove = f.dependencies.previewClient!.remove;
  f.dependencies.previewClient!.remove = async options => { f.state.blockHeight = 201; await remove(options); };
  f.options.connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean }) => {
    if (options.sigVerify) throw new SolanaRpcUnavailable('RPC offline');
    return simulate(transaction, options);
  }) as Connection['simulateTransaction'];
  await assert.rejects(f.run(), WorkerSubmissionPending);
  const saved = f.journal();
  assert.equal(saved.cleanup, undefined);
  assert.equal(f.state.sends.length, 0);
  await assert.rejects(runWorkerTransactionBatch({ ...f.options, id: 'another-batch' }, f.dependencies), /unresolved Worker cleanup/);
  f.options.connection.simulateTransaction = simulate;
  const result = await f.run();
  assert.deepEqual(result.signatures, saved.signed!.map(item => item.signature));
  assert.equal(f.state.uploads, 1);
  assert.equal(f.journal().cleanup?.expired, true);
});

test('a status outage preserves a signed batch and permits verifying earlier completed batches', async t => {
  const f = fixture(t, 1), statuses = f.options.connection.getSignatureStatuses;
  f.options.connection.getSignatureStatuses = async () => { throw new SolanaRpcUnavailable('offline'); };
  await assert.rejects(f.run(), WorkerSubmissionPending);
  const saved = f.journal();
  assert.equal(saved.cleanup, undefined);
  assert.equal(f.state.sends.length, 0);
  f.options.connection.getSignatureStatuses = statuses;
  await f.run();
  const pending = path.join(f.root, '.operations/worker-transactions/later-batch');
  mkdirSync(pending);
  writeFileSync(path.join(pending, 'journal.json'), JSON.stringify({ ...saved, operationId: 'later-batch' }));
  assert.deepEqual((await f.run()).signatures, saved.signed!.map(item => item.signature));
  assert.equal(f.state.uploads, 1);
  assert.equal(f.state.sends.length, 1);
});

test('an ambiguous broadcast retries only the missing signature and preserves acknowledged or landed sends', async t => {
  const f = fixture(t), send = f.options.connection.sendRawTransaction;
  f.options.connection.sendRawTransaction = async (...args) => {
    const index = f.state.sends.length, signature = await send(...args);
    if (index === 0) f.state.confirmed.delete(signature);
    if (index < 2) throw new SolanaRpcUnavailable('Broadcast response lost');
    return signature;
  };
  const result = await f.run();
  assert.deepEqual(f.state.sends, [...result.signatures, result.signatures[0]]);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 2);
  assert.equal(f.state.events.filter(event => event === 'ready').length, 4);
  assert(f.state.events.lastIndexOf('send') < f.state.events.indexOf('cleanup'));
});

test('final verification clears only transient errors after a lost batch response', async t => {
  for (const failure of ['status', 'processed', 'hard'] as const) {
    const f = fixture(t, 2), connection = f.options.connection;
    const send = connection.sendRawTransaction, status = connection.getSignatureStatuses, simulate = connection.simulateTransaction;
    connection.sendRawTransaction = async (...args) => { await send(...args); throw new SolanaRpcUnavailable('Lost response'); };
    let reads = 0;
    connection.getSignatureStatuses = async (...args) => {
      if (f.state.sends.length && ++reads <= 2) {
        if (failure === 'status') throw new SolanaRpcUnavailable('Temporarily unavailable');
        return { context: { slot: 105 }, value: [null, null] };
      }
      return status(...args);
    };
    connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean }) => {
      const result = await simulate(transaction, options);
      if (f.state.sends.length) result.value.err = failure === 'hard' && bs58.encode(transaction.signatures[0]) === f.state.sends[0] ? 'InvalidAccountData' : 'AlreadyProcessed';
      return result;
    }) as Connection['simulateTransaction'];
    if (failure === 'hard') await assert.rejects(f.run(), /InvalidAccountData/);
    else assert.equal((await f.run()).results.length, 2);
    assert.equal(f.state.sends.length, 2);
    assert.equal(Object.keys(f.journal().finalized).length, 2);
    assert.equal(f.journal().cleanup?.expired, true);
  }
});

test('unacknowledged sends and a genesis outage on resume preserve the batch retry window', async t => {
  const f = fixture(t, 2), connection = f.options.connection;
  const send = connection.sendRawTransaction, genesis = connection.getGenesisHash;
  let waits = 0;
  f.dependencies.wait = async () => { waits++; };
  connection.sendRawTransaction = async (...args) => {
    const signature = await send(...args);
    if (signature === f.state.sends[0]) return signature;
    f.state.confirmed.delete(signature);
    throw new SolanaRpcUnavailable('Lost response');
  };
  await assert.rejects(f.run(), WorkerSubmissionPending);
  const saved = f.journal();
  assert.equal(f.state.sends.length, 4);
  assert.equal(waits, 3);
  assert.equal(saved.cleanup, undefined);
  assert.equal(saved.finalized['write-0'].signature, f.state.sends[0]);
  connection.getGenesisHash = async () => { throw new SolanaRpcUnavailable('Genesis unavailable'); };
  await assert.rejects(f.run(), WorkerSubmissionPending);
  assert.equal(f.journal().cleanup, undefined);
  connection.getGenesisHash = genesis;
  connection.sendRawTransaction = send;
  assert.deepEqual((await f.run()).signatures, saved.signed!.map(entry => entry.signature));
  assert.equal(f.state.uploads, 1);
  assert.equal(f.journal().cleanup?.expired, true);
});

test('permanent signed RPC rejections stop retries and clean the preview', async t => {
  for (const method of ['getSignatureStatuses', 'getBlockHeight', 'simulateTransaction', 'getFeeForMessage', 'sendRawTransaction'] as const) {
    const f = fixture(t, 1), connection = f.options.connection;
    const original = connection[method].bind(connection) as (...args: unknown[]) => Promise<unknown>;
    let failures = 0;
    Object.assign(connection, { [method]: async (...args: unknown[]) => {
      if (!f.state.events.includes('sign')) return original(...args);
      failures++;
      throw new SolanaJSONRPCError({ code: -32602, message: 'Invalid parameters' });
    } });
    await assert.rejects(f.run(), /Invalid parameters/);
    assert.equal(failures, 1);
    assert.equal(f.journal().cleanup?.expired, true);
  }
});

test('a valid operation ID inherited from Object.prototype is not a finalization record', async t => {
  const f = fixture(t, 1);
  f.operations[0].id = 'constructor';
  const result = await f.run();
  assert.equal(result.results[0].operationId, 'constructor');
  assert.equal(f.state.sends.length, 1);
  assert.deepEqual((await f.run()).results, result.results);
  assert.equal(f.state.sends.length, 1);
});

test('mixed finality retries only missing exact messages and preserves all batch membership', async t => {
  const f = fixture(t); f.state.partial = true;
  await assert.rejects(f.run(), /finalization is unknown/);
  const saved = f.journal(), landed = [...f.state.confirmed][0];
  assert.equal(saved.cleanup?.expired, true); assert.equal(saved.signed!.length, 3);
  f.state.partial = false; f.state.events.length = 0;
  const result = await f.run();
  assert.equal(result.results.length, 3); assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 2);
  assert.equal(f.state.sends.filter(signature => signature === landed).length, 1); assert.equal(f.state.sends.length, 5);
  assert.deepEqual(f.journal().signed, saved.signed);
});

test('readiness failure on signed resume still cleans the saved preview and never submits', async t => {
  const f = fixture(t); f.state.land = false; f.state.failCleanup = true;
  await assert.rejects(f.run(), /cleanup is incomplete/);
  const signed = f.journal().signed; f.state.failCleanup = false; f.state.failReady = true; f.state.events.length = 0;
  await assert.rejects(f.run(), /Readiness changed/);
  assert(f.state.events.includes('cleanup')); assert(!f.state.events.includes('send')); assert(!f.state.events.includes('sign'));
  assert.equal(f.journal().cleanup?.expired, true); assert.deepEqual(f.journal().signed, signed);
});

test('cleanup-only recovery does not invoke readiness, RPC, signing, or rebroadcast', async t => {
  const f = fixture(t); f.state.land = false; f.state.failCleanup = true;
  await assert.rejects(f.run());
  const saved = f.journal().signed; f.state.failCleanup = false; f.state.failReady = true; f.state.events.length = 0;
  f.options.connection.getGenesisHash = async () => { throw new Error('RPC unavailable'); };
  const result = await runWorkerTransactionBatch({ ...f.options, recoverOnly: true }, f.dependencies);
  assert.deepEqual(result, { mode: 'recovered', cleanupComplete: true }); assert.deepEqual(f.state.events, ['cleanup']);
  assert.deepEqual(f.journal().signed, saved);
  const absent = fixture(t);
  assert.deepEqual(await runWorkerTransactionBatch({ ...absent.options, recoverOnly: true }, absent.dependencies), result);
  assert.equal(existsSync(path.join(absent.root, '.operations')), false);
});

test('corrupted messages and changed intents never broadcast and still clean recorded previews', async t => {
  for (const mutation of ['message', 'intent'] as const) {
    const f = fixture(t); f.state.land = false; f.state.failCleanup = true; await assert.rejects(f.run());
    if (mutation === 'message') {
      const saved = f.journal(); saved.signed![0].signature = bs58.encode(Buffer.alloc(64, 1)); writeFileSync(f.journalPath, JSON.stringify(saved));
    } else f.operations[0].instructions[0].data[4] ^= 1;
    f.state.failCleanup = false; f.state.events.length = 0;
    await assert.rejects(f.run(), /differs/);
    assert.deepEqual(f.state.events, ['cleanup']); assert.equal(f.journal().cleanup?.expired, true);
    assert.equal(f.state.sends.length, 3); assert.equal(f.state.uploads, 1);
  }
});

test('expired or failed outcomes never create replacement messages or send again', async t => {
  for (const outcome of ['expired', 'failed'] as const) {
    const f = fixture(t); f.state.land = false; await assert.rejects(f.run(), /unknown/);
    const saved = f.journal();
    if (outcome === 'expired') f.state.blockHeight = 201;
    else f.state.failed.add(saved.signed![0].signature);
    await assert.rejects(f.run(), outcome === 'expired' ? /expired/ : /failed/);
    assert.deepEqual(f.journal().signed, saved.signed); assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 3); assert.equal(f.state.blockhashReads, 2);
  }
});

test('stale post-expiry batch history stays unresolved until a fresh status arrives', async t => {
  const f = fixture(t, 1), connection = f.options.connection;
  f.state.land = false;
  await assert.rejects(f.run(), /unknown/);
  f.state.blockHeight = 201;
  let heightReads = 0;
  connection.getBlockHeight = async () => heightReads++ === 0 ? 201 : 198;
  const statuses = connection.getSignatureStatuses;
  connection.getSignatureStatuses = async () => ({ context: { slot: 249 }, value: [null] });
  await assert.rejects(f.run(), WorkerSubmissionPending);
  assert.equal(heightReads, 1);
  connection.getSignatureStatuses = statuses;
  f.state.confirmed.add(f.state.sends[0]);
  assert.equal((await f.run()).results[0].finalizedSlot, 110);
  assert.equal(f.state.sends.length, 1);
  assert.equal(f.state.uploads, 1);
});

test('fee cap and non-DO targets stop before any upload', async t => {
  for (const reason of ['fee', 'transport'] as const) {
    const f = fixture(t);
    if (reason === 'fee') f.state.fee = 5001; else f.state.doWorker = false;
    await assert.rejects(f.run()); assert.equal(f.state.uploads, 0); assert.equal(f.state.sends.length, 0);
  }
});

test('unknown unsigned upload and lost signer response preserve attempt without replacements', async t => {
  for (const failure of ['upload', 'sign'] as const) {
    const f = fixture(t);
    if (failure === 'upload') f.state.unknownUpload = true; else f.state.rejectSign = true;
    await assert.rejects(f.run()); const saved = f.journal();
    await assert.rejects(f.run());
    assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 0); assert.equal(f.state.blockhashReads, 2);
    assert.equal(f.journal().attemptId, saved.attemptId); assert.equal(f.journal().signed, undefined);
  }
});

test('unstarted or rejected uploads can archive and retry an unsigned batch', async t => {
  for (const rejected of [false, true]) {
    const f = fixture(t, 1), preview = f.dependencies.previewClient!, upload = preview.upload;
    preview.upload = async options => {
      if (rejected) { options.onUploadChange(true); options.onUploadChange(false); }
      throw new Error('Upload stopped');
    };
    await assert.rejects(f.run(), /Upload stopped/);
    const attemptId = f.journal().attemptId;
    const archive = path.join(path.dirname(f.journalPath), `${attemptId}.json`);
    await runWorkerTransactionBatch({ ...f.options, recoverOnly: true }, f.dependencies);
    assert.equal(existsSync(archive), false);
    const saved = f.journal();
    preview.upload = upload;
    await f.run();
    assert.deepEqual(JSON.parse(readFileSync(archive, 'utf8')), saved);
    assert.notEqual(f.journal().attemptId, attemptId);
    assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 1);
  }
});

test('pending single-operation cleanup blocks a batch and pending batch cleanup blocks a single operation', async t => {
  const f = fixture(t), pending = path.join(f.root, '.operations/worker-transactions/other');
  mkdirSync(pending, { recursive: true, mode: 0o700 }); writeFileSync(path.join(pending, 'journal.json'), JSON.stringify({ version: 1, operationId: 'other', target: f.target, uploadStarted: true }));
  await assert.rejects(f.run(), /unresolved Worker cleanup/); assert.equal(f.state.uploads, 0);
  rmSync(pending, { recursive: true }); f.state.land = false; f.state.failCleanup = true; await assert.rejects(f.run());
  await assert.rejects(runWorkerTransaction({ ...f.operations[0], id: 'single-after-batch' }, { root: f.root, write: true, cloudflare: f.target }, {
    connection: f.options.connection, client: f.dependencies.versionClient,
  }), /unresolved Worker cleanup/);
  assert.equal(f.state.uploads, 1);
});

test('transaction details must match the recorded message and finalized slot', async t => {
  const f = fixture(t); f.state.wrongDetails = true;
  await assert.rejects(f.run(), /details differ/);
  assert.equal(f.journal().cleanup?.expired, true); assert.equal(Object.keys(f.journal().finalized).length, 0);
});

test('readiness is rechecked after upload and its failure cleans the unsigned preview', async t => {
  const f = fixture(t); let checks = 0;
  f.options.beforeBatch = async () => { if (++checks === 2) throw new Error('Readiness changed after upload'); };
  await assert.rejects(f.run(), /after upload/);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 0); assert(!f.state.events.includes('sign'));
  assert.equal(f.journal().signed, undefined); assert.equal(f.journal().cleanup?.expired, true);
});

test('blockhash expiry before signing or before broadcast cannot submit a transaction', async t => {
  for (const stage of ['signing', 'broadcast'] as const) {
    const f = fixture(t);
    if (stage === 'signing') f.state.blockHeight = 201;
    else {
      const simulate = f.options.connection.simulateTransaction;
      f.options.connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean }) => {
        if (options.sigVerify) f.state.blockHeight = 201;
        return simulate(transaction, options);
      }) as Connection['simulateTransaction'];
    }
    await assert.rejects(f.run(), /expired before/);
    assert.equal(f.state.sends.length, 0); assert.equal(f.state.uploads, 1); assert.equal(f.journal().cleanup?.expired, true);
    assert.equal(Boolean(f.journal().signed), stage === 'broadcast');
  }
});

test('batch size and sole authority restrictions are enforced before provider work', async t => {
  const f = fixture(t);
  for (const operations of [[], Array.from({ length: 65 }, (_, i) => ({ ...f.operations[0], id: `write-${i}` }))]) {
    await assert.rejects(runWorkerTransactionBatch({ ...f.options, operations }, f.dependencies), /1–64/);
  }
  f.operations[0].authority = Keypair.generate().publicKey.toBase58();
  await assert.rejects(f.run(), /share the mainnet authority/);
  assert.equal(f.state.uploads, 0); assert.equal(f.state.blockhashReads, 0);
});

test('the maximum batch signs and finalizes every fixed message with one preview', async t => {
  const f = fixture(t, 64), result = await f.run();
  assert.equal(result.results.length, 64); assert.equal(new Set(result.signatures).size, 64);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends.length, 64); assert.equal(f.state.blockhashReads, 2);
  assert.equal(f.state.events.filter(event => event === 'cleanup').length, 1);
});

test('phase timing and blockheight budget metadata are retained without signer capabilities', async t => {
  const f = fixture(t); await f.run();
  const saved = f.journal();
  for (const phase of ['preparation-readiness', 'unsigned-preflight', 'unsigned-simulation', 'preview-upload', 'signing-readiness', 'submission-readiness', 'signed-preflight', 'signed-simulation', 'broadcast', 'cleanup']) {
    const timing = saved.timings?.find(entry => entry.phase === phase);
    assert(timing); assert.equal(timing.status, 'ok'); assert(timing.durationMs >= 0);
    assert(Number.isFinite(Date.parse(timing.startedAt))); assert(Number.isFinite(Date.parse(timing.completedAt)));
  }
  assert.deepEqual(saved.blockheightChecks?.map(entry => entry.phase), ['signing', 'signed simulation', 'submission']);
  assert(saved.blockheightChecks?.every(entry => entry.remainingBlocks === 50));
  const printed = JSON.stringify(f.state.progress);
  assert(!printed.includes('preview-capability')); assert(!printed.includes(f.state.config!.tokenHash));
  assert(!printed.includes('messagesBase64')); assert(!printed.includes('Bearer'));
});

test('an exhausted lifetime is rejected before any signed simulation begins', async t => {
  const f = fixture(t); let ready = 0;
  f.options.beforeBatch = async () => { if (++ready === 3) f.state.blockHeight = 201; };
  await assert.rejects(f.run(), /expired before signed simulation/);
  assert.deepEqual(f.state.simulations, [false, false, false]);
  assert.equal(f.state.sends.length, 0); assert.equal(f.journal().signed?.length, 3);
  assert.equal(f.journal().blockheightChecks?.at(-1)?.remainingBlocks, -1);
  assert.equal(f.journal().cleanup?.expired, true);
});

test('simulation failures identify the instruction operation, signature mode, error and context without raw logs', async t => {
  const f = fixture(t), simulate = f.options.connection.simulateTransaction;
  f.options.connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean; minContextSlot: number }) => {
    if (!options.sigVerify) return simulate(transaction, options);
    return { context: { slot: 110 }, value: { err: 'BlockhashNotFound', logs: ['sensitive raw program log'], accounts: [] } };
  }) as Connection['simulateTransaction'];
  await assert.rejects(f.run(), error => {
    assert(error instanceof Error); assert.match(error.message, /BlockhashNotFound/);
    assert.match(error.message, /"operationId":"write-0"/); assert.match(error.message, /"signed":true/);
    assert.match(error.message, /"minContextSlot":100/); assert.match(error.message, /"contextSlot":110/);
    assert(!error.message.includes('sensitive raw program log')); return true;
  });
  assert.equal(f.state.sends.length, 0); assert.equal(f.journal().cleanup?.expired, true);
  assert.equal(f.journal().timings?.find(entry => entry.phase === 'signed-simulation')?.status, 'failed');
  assert.equal(f.journal().timings?.filter(entry => entry.phase === 'signed-simulation').length, 3);
});

test('unsigned simulation uses a draft hash and only the later final messages are frozen and signed', async t => {
  const f = fixture(t); await f.run();
  const saved = f.journal();
  const unsigned = f.state.simulatedMessages.filter(message => !message.signed), signed = f.state.simulatedMessages.filter(message => message.signed);
  assert.equal(unsigned.length, 3); assert.equal(signed.length, 3);
  assert(unsigned.every(message => message.blockhash === unsigned[0].blockhash));
  assert.notEqual(unsigned[0].blockhash, saved.prepared.blockhash);
  assert(signed.every(message => message.blockhash === saved.prepared.blockhash));
  assert.deepEqual(signed.map(message => message.message), saved.prepared.messagesBase64);
  assert.deepEqual(f.state.config?.messagesBase64, saved.prepared.messagesBase64);
  assert(!JSON.stringify(saved.prepared).includes(unsigned[0].blockhash));
  const unsignedDone = f.state.progress.findIndex(event => event.phase === 'unsigned-simulation' && event.status === 'ok');
  const finalHashStart = f.state.progress.findIndex(event => event.phase === 'blockhash' && event.status === 'started');
  assert(finalHashStart > unsignedDone);
  assert.deepEqual(f.state.blockhashRequests, ['finalized', { commitment: 'finalized', minContextSlot: 100 }]);
  const originalSigned = saved.signed, blockhashReads = f.state.blockhashReads;
  await f.run();
  assert.equal(f.state.blockhashReads, blockhashReads); assert.deepEqual(f.journal().signed, originalSigned);
});

test('the final blockhash must include every unsigned simulation context', async t => {
  for (const stale of [false, true]) {
    const f = fixture(t); let simulation = 0;
    const originalSimulation = f.options.connection.simulateTransaction;
    f.options.connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean; minContextSlot: number }) => {
      const response = await originalSimulation(transaction, options);
      return { ...response, context: { slot: options.sigVerify ? options.minContextSlot : 101 + simulation++ } };
    }) as Connection['simulateTransaction'];
    const originalBlockhash = f.options.connection.getLatestBlockhashAndContext;
    f.options.connection.getLatestBlockhashAndContext = async options => {
      const response = await originalBlockhash(options);
      return { ...response, context: { slot: f.state.blockhashReads === 1 ? 100 : stale ? 102 : 103 } };
    };
    if (stale) {
      await assert.rejects(f.run(), /predates unsigned simulation/);
      assert.equal(f.state.uploads, 0); assert.equal(f.state.sends.length, 0); assert.equal(existsSync(f.journalPath), false);
    } else {
      await f.run(); assert.equal(f.journal().prepared.slot, 103);
    }
    assert.deepEqual(f.state.blockhashRequests[1], { commitment: 'finalized', minContextSlot: 103 });
  }
});
