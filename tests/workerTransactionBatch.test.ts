import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import { Keypair, SystemProgram, VersionedTransaction, type Connection } from '@solana/web3.js';
import { runWorkerTransactionBatch, type WorkerTransactionBatchJournal, type WorkerTransactionBatchProgress } from '../scripts/ops/worker-transaction/batch.ts';
import { createWorkerTransactionBatchSigner, workerBatchManifestSha256, type WorkerTransactionBatchSignerConfig } from '../scripts/ops/worker-transaction/batchSigner.ts';
import { runWorkerTransaction, type WorkerTransactionOperation } from '../scripts/ops/worker-transaction/index.ts';
import { buildTransaction } from '../scripts/ops/worker-transaction/transaction.ts';
import type { WorkerSnapshot } from '../scripts/ops/worker-transaction/cloudflare.ts';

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
    getSignatureStatuses: async (signatures: string[]) => ({ value: signatures.map(signature => state.confirmed.has(signature) || state.failed.has(signature)
      ? { confirmationStatus: 'finalized', slot: 110, err: state.failed.has(signature) ? { InstructionError: [0, 'Custom'] } : null } : null) }),
    getBlockHeight: async () => state.blockHeight,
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
