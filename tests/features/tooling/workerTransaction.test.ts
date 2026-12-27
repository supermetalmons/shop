import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Keypair, SolanaJSONRPCError, SystemInstruction, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { SolanaRpcUnavailable } from '../../../scripts/shared/solanaRpcTransport.ts';
import {
  WorkerSubmissionPending, runWorkerTransaction, type WorkerTransactionJournal, type WorkerTransactionOperation,
} from '../../../scripts/ops/worker-transaction/index.ts';
import { createWorkerTransactionSigner } from '../../../scripts/ops/worker-transaction/signer.ts';
import { type createWorkerVersionClient, type TemporaryWorkerVersion, type WorkerSnapshot } from '../../../scripts/ops/worker-transaction/cloudflare.ts';

function fixture(t: TestContext, legacy = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'worker-transaction-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const target = { accountId: 'a'.repeat(32), workerName: 'test-api' };
  const versionId = randomUUID();
  const snapshot: WorkerSnapshot = { deploymentId: randomUUID(), versionId, latestVersionId: versionId, previewSuffix: 'test-api.test.workers.dev',
    compatibilityDate: '2026-08-08', compatibilityFlags: ['nodejs_compat'], secretNames: ['COSIGNER_SECRET'] };
  const state = { sends: 0, uploads: 0, blockhashReads: 0, blockHeight: 150, simulations: [] as boolean[], events: [] as string[], confirmed: false,
    balance: 1, failPreflight: false, failVerify: false, failCleanup: false, failBroadcast: false, uploadMode: 'ok' as 'ok' | 'unknown' | 'rejected',
    visible: false, productionUnchanged: true, simulationAccounts: [] as string[][],
    version: undefined as TemporaryWorkerVersion | undefined, bundle: '', signature: '' };
  const directory = path.join(root, legacy ? '.cache' : '.operations', 'worker-transactions/test-transfer');
  if (legacy) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const journalPath = path.join(directory, 'journal.json');
  const journal = () => JSON.parse(readFileSync(journalPath, 'utf8')) as WorkerTransactionJournal;
  const connection = {
    getGenesisHash: async () => 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    getLatestBlockhashAndContext: async () => {
      state.blockhashReads++;
      return { context: { slot: 100 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 } };
    },
    simulateTransaction: async (_transaction: VersionedTransaction, options: { sigVerify: boolean; minContextSlot: number; accounts?: { addresses: string[] } }) => {
      state.simulations.push(options.sigVerify);
      state.simulationAccounts.push([...(options.accounts?.addresses ?? [])]);
      return { context: { slot: options.minContextSlot }, value: { err: null, logs: [], unitsConsumed: 500, accounts: [] } };
    },
    getFeeForMessage: async () => ({ value: 5000 }),
    getSignatureStatuses: async () => ({ context: { slot: 260 }, value: [state.confirmed ? { err: null, confirmationStatus: 'finalized', slot: 110 } : null] }),
    getBlockHeight: async () => state.blockHeight,
    getEpochInfo: async () => ({ absoluteSlot: 250, blockHeight: state.blockHeight }),
    sendRawTransaction: async (bytes: Uint8Array) => {
      const saved = journal();
      assert.equal(Buffer.from(bytes).toString('base64'), saved.signed?.transactionBase64);
      const transaction = VersionedTransaction.deserialize(bytes);
      assert.equal(Buffer.from(transaction.message.serialize()).toString('base64'), JSON.parse(state.bundle).messageBase64);
      state.events.push('broadcast'); state.sends++;
      if (state.failBroadcast) throw new SolanaRpcUnavailable('Broadcast response unavailable');
      state.confirmed = true;
      return saved.signed!.signature;
    },
    getTransaction: async () => {
      const transaction = VersionedTransaction.deserialize(Buffer.concat([
        Buffer.from([1]), bs58.decode(state.signature), Buffer.from(JSON.parse(state.bundle).messageBase64, 'base64'),
      ]));
      return { slot: 110, transaction: { signatures: [state.signature], message: transaction.message }, meta: { err: null, fee: 5000 } };
    },
  } as unknown as Connection;
  const operation: WorkerTransactionOperation = {
    id: 'test-transfer', cluster: 'devnet', authority: payer.publicKey.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient, lamports: 1 })],
    simulationAccounts: [recipient.toBase58()],
    preflight: async () => { state.events.push('preflight'); if (state.failPreflight) throw new Error('Business precondition unavailable'); },
    validateSimulation: result => { state.events.push('validate'); assert.equal(result.err, null); assert.equal(result.unitsConsumed, 500); },
    verify: async (_connection, slot) => {
      state.events.push('verify'); assert.equal(slot, 110);
      if (state.failVerify) throw new Error('Final verification unavailable');
      assert.ok(state.balance >= 1);
    },
  };
  const client = {
    snapshot: async () => { state.events.push('snapshot'); return snapshot; },
    assertUnchanged: async () => { state.events.push('unchanged'); },
    upload: async (options: { bundle: string; operationId: string; onUploadChange: (started: boolean) => void }) => {
      state.events.push('upload'); state.uploads++; state.bundle = options.bundle;
      options.onUploadChange(true); assert.equal(journal().uploadStarted, true);
      if (state.uploadMode === 'rejected') { options.onUploadChange(false); throw new Error('Cloudflare rejected upload'); }
      state.version = { id: randomUUID(), url: 'https://temporary-test-api.test.workers.dev', operationId: options.operationId };
      if (state.uploadMode === 'unknown') throw new Error('Cloudflare upload response lost');
      return state.version;
    },
    findOperation: async () => { state.events.push('discover'); return state.visible && state.version ? [state.version] : []; },
    remove: async () => { state.events.push('remove'); if (state.failCleanup) throw new Error('Cleanup unavailable'); },
    verifyRemoved: async () => { state.events.push('removed'); return { absent: true, previewStatus: 404, productionUnchanged: state.productionUnchanged }; },
  } as unknown as ReturnType<typeof createWorkerVersionClient>;
  const dependencies = { connection, client,
    bundle: async (config: Parameters<typeof createWorkerTransactionSigner>[0]) => JSON.stringify(config),
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      state.events.push('sign');
      const response = await createWorkerTransactionSigner(JSON.parse(state.bundle)).fetch(new Request(input, init), {
        COSIGNER_SECRET: bs58.encode(payer.secretKey),
      });
      if (response.ok) state.signature = (await response.clone().json()).signature;
      return response;
    },
    wait: async () => {},
  };
  const run = (write = false, selected = operation) => runWorkerTransaction(selected, { root, cloudflare: target, write }, dependencies);
  return { root, target, payer, recipient, state, operation, dependencies, run, journal, journalPath,
    receiptPath: path.join(directory, 'receipt.json'), lockPath: path.join(root, '.operations/worker-transactions/locks', `${target.accountId}-${target.workerName}.lock`) };
}

test('default invocation only validates and simulates without Cloudflare, signing, or files', async t => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.mode, 'preflight');
  assert.deepEqual(f.state.events, ['preflight', 'validate']);
  assert.deepEqual(f.state.simulations, [false]);
  assert.equal(f.state.sends, 0); assert.equal(f.state.uploads, 0);
  assert.equal(existsSync(path.join(f.root, '.cache')), false);
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
});

test('the default transaction target comes from the selected checkout without installing its dependencies', async t => {
  const f = fixture(t);
  const api = path.join(f.root, 'cloud/workers/api');
  mkdirSync(api, { recursive: true });
  writeFileSync(path.join(api, 'package.json'), '{"type":"module"}');
  writeFileSync(path.join(api, 'cloudflare.config.ts'),
    readFileSync(new URL('../../../cloud/workers/api/cloudflare.config.ts', import.meta.url)));
  writeFileSync(path.join(api, 'resources.ts'), 'throw new Error("Executable resources must not be loaded");');
  writeFileSync(path.join(api, 'resources.json'), JSON.stringify({ accountId: f.target.accountId, apiWorkerName: f.target.workerName }));
  await runWorkerTransaction(f.operation, { root: f.root, write: true }, f.dependencies);
  assert.deepEqual(f.journal().target, f.target);
});

test('new operations cannot use the target-lock directory as their ID', async t => {
  const f = fixture(t);
  for (const write of [false, true]) await assert.rejects(f.run(write, { ...f.operation, id: 'locks' }), /reserved/);
  assert.deepEqual(f.state.events, []);
  assert.equal(existsSync(path.join(f.root, '.cache')), false);
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
});

test('explicit write freezes one message, journals it before broadcast and saves verified cleanup receipt', async t => {
  const f = fixture(t);
  const result = await f.run(true);
  assert.equal(result.mode, 'complete');
  assert.deepEqual(f.state.simulations, [false, true]);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  assert.ok(f.state.events.indexOf('broadcast') < f.state.events.indexOf('verify'));
  assert.ok(f.state.events.indexOf('verify') < f.state.events.indexOf('remove'));
  const receipt = JSON.parse(readFileSync(f.receiptPath, 'utf8'));
  assert.equal(receipt.signature, f.state.signature); assert.equal(receipt.finalizedSlot, 110);
  assert.equal(receipt.feeLamports, 5000); assert.equal(receipt.worker.absent, true);
  assert.equal(f.journal().cleanup?.productionUnchanged, true);
  for (const filename of [f.receiptPath, f.journalPath]) {
    const source = readFileSync(filename, 'utf8');
    assert.equal(source, `${JSON.stringify(JSON.parse(source), null, 2)}\n`);
    assert.equal(statSync(filename).mode & 0o777, 0o600);
  }
  assert.equal(existsSync(f.lockPath), false);
  assert.equal(existsSync(f.lockPath.replace('/.operations/', '/.cache/')), false);
  assert.equal(statSync(path.join(f.root, '.operations')).mode & 0o777, 0o700);
});

test('cancellation stops upload, signing or submission while allowing in-flight verification and cleanup', async t => {
  for (const stage of ['upload', 'sign', 'send', 'verification'] as const) {
    const f = fixture(t), cancelled = new Error('Cancelled');
    const run = runWorkerTransaction(f.operation, { root: f.root, cloudflare: f.target, write: true, checkCancelled: () => {
      if (stage === 'upload' || (stage === 'sign' && f.state.events.includes('unchanged')) ||
        (stage === 'send' && f.state.simulations.includes(true)) || f.state.sends) throw cancelled;
    } }, f.dependencies);
    if (stage === 'verification') assert.equal((await run).mode, 'complete');
    else await assert.rejects(run, error => error === cancelled);
    assert.equal(f.state.uploads, stage === 'upload' ? 0 : 1);
    assert.equal(f.state.events.includes('sign'), stage === 'send' || stage === 'verification');
    assert.equal(f.state.sends, stage === 'verification' ? 1 : 0);
    assert.equal(f.state.events.includes('verify'), stage === 'verification');
    assert.equal(f.state.events.includes('removed'), stage !== 'upload');
  }
});

test('cancellation during upload preparation prevents the upload and leaves a resumable journal', async t => {
  const f = fixture(t), upload = f.dependencies.client.upload, cancelled = new Error('Cancelled');
  let preparing = false;
  f.dependencies.client.upload = async options => {
    preparing = true;
    options.onUploadChange(true);
    assert.fail('Upload proceeded after cancellation');
  };
  await assert.rejects(runWorkerTransaction(f.operation, { root: f.root, cloudflare: f.target, write: true,
    checkCancelled: () => { if (preparing) throw cancelled; },
  }, f.dependencies), error => error === cancelled);
  assert.equal(f.journal().uploadStarted, false);
  assert.equal(f.state.events.includes('discover'), false);
  f.dependencies.client.upload = upload;
  assert.equal((await f.run(true)).mode, 'complete');
});

test('lost broadcast responses recheck status and retry only the same missing transaction before cleanup', async t => {
  for (const landed of [false, true]) {
    const f = fixture(t), send = f.dependencies.connection.sendRawTransaction;
    f.dependencies.connection.sendRawTransaction = async (...args) => {
      const signature = await send(...args);
      if (f.state.sends === 1) { f.state.confirmed = landed; throw new SolanaRpcUnavailable('Lost response'); }
      return signature;
    };
    await f.run(true);
    assert.equal(f.state.sends, landed ? 1 : 2);
    assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 1);
    assert.equal(f.state.events.filter(event => event === 'preflight').length, 1 + f.state.sends);
    assert(f.state.events.indexOf('removed') > f.state.events.lastIndexOf('broadcast'));
  }
});

test('a lost broadcast is verified even when a retry is cancelled, fails readiness or loses RPC access', async t => {
  for (const failure of ['cancelled', 'readiness', 'rpc', 'processed'] as const) {
    const f = fixture(t), connection = f.dependencies.connection, cancelled = new Error('Cancelled');
    const send = connection.sendRawTransaction, status = connection.getSignatureStatuses;
    connection.sendRawTransaction = async (...args) => {
      await send(...args);
      f.state.failPreflight = failure === 'readiness';
      throw new SolanaRpcUnavailable('Lost response');
    };
    const simulate = connection.simulateTransaction;
    connection.simulateTransaction = (async (transaction: VersionedTransaction, options: { sigVerify: boolean }) => {
      const result = await simulate(transaction, options);
      if (failure === 'processed' && f.state.sends) result.value.err = 'AlreadyProcessed';
      return result;
    }) as Connection['simulateTransaction'];
    let reads = 0;
    connection.getSignatureStatuses = async (...args) => {
      if (f.state.sends) {
        reads++;
        if (failure === 'rpc' && reads <= 2) throw new SolanaRpcUnavailable('Status unavailable');
        if (reads === 1 || (failure === 'processed' && reads === 2)) return { context: { slot: 105 }, value: [null] };
      }
      return status(...args);
    };
    const run = runWorkerTransaction(f.operation, { root: f.root, cloudflare: f.target, write: true,
      checkCancelled: () => { if (failure === 'cancelled' && f.state.sends) throw cancelled; },
    }, f.dependencies);
    if (failure === 'rpc' || failure === 'processed') assert.equal((await run).mode, 'complete');
    else if (failure === 'cancelled') await assert.rejects(run, error => error === cancelled);
    else await assert.rejects(run, /Business precondition unavailable/);
    assert.equal(f.state.sends, 1);
    assert.equal(f.journal().finalized?.slot, 110);
    assert.deepEqual(f.state.events.slice(-3), ['verify', 'remove', 'removed']);
  }
});

test('stale follow-up history cannot turn a permanent rejection into a retry', async t => {
  const f = fixture(t), rpc = f.dependencies.connection;
  let sends = 0;
  rpc.sendRawTransaction = async () => { sends++; throw new Error('Permanent rejection'); };
  rpc.getSignatureStatuses = async () => ({ context: { slot: sends ? 99 : 110 }, value: [null] });
  await assert.rejects(f.run(true), /Permanent rejection/);
  assert.equal(sends, 1);
  assert.equal(f.journal().cleanup?.absent, true);
});

test('a signed block height outage reports a pending submission and resumes the same signature', async t => {
  const f = fixture(t), connection = f.dependencies.connection, height = connection.getBlockHeight;
  connection.getBlockHeight = async () => { throw new SolanaRpcUnavailable('Block height unavailable'); };
  await assert.rejects(f.run(true), WorkerSubmissionPending);
  const signed = f.journal().signed;
  assert.equal(f.state.sends, 0);
  connection.getBlockHeight = height;
  assert.equal((await f.run(true)).mode, 'complete');
  assert.deepEqual(f.journal().signed, signed);
  assert.equal(f.state.uploads, 1);
});

test('Durable Object Workers use a pinned preview capability and verify expiration before clearing it', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, '.env'), 'CLOUDFLARE_API_TOKEN=preview-test-token\n');
  const baseSnapshot = f.dependencies.client.snapshot;
  f.dependencies.client.snapshot = async () => ({ ...await baseSnapshot(), durableObjects: { migrationTag: 'v1', bindings: [] } });
  const previewFactory: NonNullable<NonNullable<Parameters<typeof runWorkerTransaction>[2]>['previewClient']> = ({ versionClient }) => ({
    ...versionClient,
    async upload(options) {
      const version = await versionClient.upload(options);
      assert.equal(f.journal().signerTransport, 'remote-preview');
      assert.equal(f.journal().signerExpiresAt, options.expiresAt);
      const message = Buffer.from(JSON.parse(f.state.bundle).messageBase64, 'base64');
      assert.equal(createHash('sha256').update(message).digest('hex'), options.messageSha256);
      assert.equal(JSON.parse(f.state.bundle).expiresAt, options.expiresAt);
      const preview = { ...version, id: options.operationId, url: 'https://test-api.test.workers.dev',
        preview: { token: 'preview-capability', expiresAt: options.expiresAt, messageSha256: options.messageSha256 } };
      options.onVersionCreated?.(preview);
      assert.equal(f.journal().workerVersion?.preview?.token, 'preview-capability');
      return preview;
    },
    async remove() { f.state.events.push('expired'); },
    async verifyRemoved() { return { expired: true as const, previewStatus: 410 as const, productionUnchanged: true as const }; },
  });
  Object.assign(f.dependencies, { previewClient: previewFactory });
  const fetch = f.dependencies.fetch;
  f.dependencies.fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('cf-workers-preview-token'), 'preview-capability');
    assert.equal(f.journal().workerVersion?.preview?.token, 'preview-capability');
    return fetch(input, init);
  };
  const result = await f.run(true);
  assert.equal(result.mode, 'complete');
  assert.equal(f.journal().cleanup?.expired, true);
  assert.equal(f.journal().workerVersion?.preview?.token, '');
  assert.equal(f.state.sends, 1);
  assert(f.state.events.indexOf('broadcast') < f.state.events.indexOf('expired'));
  const receipt = readFileSync(f.receiptPath, 'utf8');
  assert(!receipt.includes('preview-capability'));
  assert(!receipt.includes('temporaryVersion'));
  assert.equal(JSON.parse(receipt).worker.previewSession, f.journal().attemptId);
  const next = { ...f.operation, id: 'next-transfer', preflight: async () => { throw new Error('Next operation reached preflight'); } };
  await assert.rejects(f.run(true, next), /Next operation reached preflight/);
  assert.equal(f.state.sends, 1);
});

test('signed preview failures preserve retry time only for temporary outages and matching saved operations', async t => {
  for (const mismatch of [undefined, 'input', 'target', 'signer', 'expired', 'permanent', 'send'] as const) {
    const f = fixture(t);
    writeFileSync(path.join(f.root, '.env'), 'CLOUDFLARE_API_TOKEN=preview-test-token\n');
    const baseSnapshot = f.dependencies.client.snapshot;
    f.dependencies.client.snapshot = async () => ({ ...await baseSnapshot(), durableObjects: { migrationTag: 'v1', bindings: [] } });
    let previewVersion: TemporaryWorkerVersion & { preview: NonNullable<TemporaryWorkerVersion['preview']> };
    const previewFactory: NonNullable<NonNullable<Parameters<typeof runWorkerTransaction>[2]>['previewClient']> = ({ versionClient }) => ({
      ...versionClient,
      async upload(options) {
        const version = await versionClient.upload(options);
        previewVersion = { ...version, id: options.operationId, url: 'https://test-api.test.workers.dev',
          preview: { token: 'preview-capability', expiresAt: options.expiresAt, messageSha256: options.messageSha256 } };
        options.onVersionCreated?.(previewVersion);
        return previewVersion;
      },
      async remove() {
        f.state.events.push('expired');
        f.state.blockHeight = 201;
      },
      async verifyRemoved() { return { expired: true as const, previewStatus: 410 as const, productionUnchanged: true as const }; },
    });
    Object.assign(f.dependencies, { previewClient: previewFactory });
    const status = f.dependencies.connection.getSignatureStatuses;
    let statusReads = 0;
    f.dependencies.connection.getSignatureStatuses = async (...args) => {
      if (++statusReads === 1 && mismatch !== 'send') {
        if (mismatch === 'expired') previewVersion.preview!.expiresAt = Date.now() - 1;
        if (mismatch === 'permanent') throw new SolanaJSONRPCError({ code: -32602, message: 'Invalid status parameters' });
        throw new SolanaRpcUnavailable('Interrupted before first broadcast');
      }
      return status(...args);
    };
    f.state.failBroadcast = mismatch === 'send';
    await assert.rejects(f.run(true), mismatch === 'permanent' ? /Invalid status parameters/ : WorkerSubmissionPending);
    const signed = f.journal().signed;
    assert.ok(signed);
    assert.equal(f.state.sends, mismatch === 'send' ? 3 : 0);
    assert.equal(existsSync(f.lockPath), false);
    assert.equal(existsSync(f.lockPath.replace('/.operations/', '/.cache/')), false);
    assert.equal(existsSync(path.join(path.dirname(f.journalPath), 'operation.lock')), false);
    if (mismatch === 'expired' || mismatch === 'permanent') {
      assert.equal(f.journal().cleanup?.expired, true);
      assert.equal(f.journal().workerVersion?.preview?.token, '');
      assert.equal(f.state.blockHeight, 201);
      assert.equal(f.state.events.filter(event => event === 'expired').length, 1);
      continue;
    }
    assert.equal(f.journal().cleanup, undefined);
    assert.equal(f.journal().workerVersion?.preview?.token, 'preview-capability');
    assert.ok(f.journal().workerVersion!.preview!.expiresAt > Date.now());
    assert.equal(f.state.events.includes('expired'), false);
    assert.equal(f.state.blockHeight, 150);
    f.state.events.length = 0;
    if (mismatch === 'send') {
      assert.equal(statusReads, 4);
      f.state.failBroadcast = false;
      assert.equal((await f.run(true)).mode, 'complete');
      assert.deepEqual(f.journal().signed, signed);
      assert.equal(f.journal().cleanup?.expired, true);
      continue;
    }
    if (!mismatch) {
      const genesis = f.dependencies.connection.getGenesisHash;
      f.dependencies.connection.getGenesisHash = async () => { throw new SolanaRpcUnavailable('RPC genesis temporarily unavailable'); };
      await assert.rejects(f.run(true), WorkerSubmissionPending);
      assert.equal(f.journal().cleanup, undefined);
      assert.equal(f.journal().workerVersion?.preview?.token, 'preview-capability');
      assert.deepEqual(f.journal().signed, signed);
      assert.deepEqual(f.state.events, []);
      assert.equal(f.state.blockHeight, 150);
      assert.equal(f.state.sends, 0);
      assert.equal(existsSync(f.lockPath), false);
      assert.equal(existsSync(f.lockPath.replace('/.operations/', '/.cache/')), false);
      assert.equal(existsSync(path.join(path.dirname(f.journalPath), 'operation.lock')), false);
      f.dependencies.connection.getGenesisHash = genesis;
    }
    const operation = mismatch === 'input' ? { ...f.operation,
      instructions: [SystemProgram.transfer({ fromPubkey: f.payer.publicKey, toPubkey: f.recipient, lamports: 2 })] } : f.operation;
    const resume = runWorkerTransaction(operation, { root: f.root, write: true,
      cloudflare: mismatch === 'target' ? { ...f.target, workerName: 'other-api' } : f.target,
      ...(mismatch === 'signer' ? { signerBinding: 'OTHER_SECRET' } : {}),
    }, f.dependencies);
    if (mismatch) {
      await assert.rejects(resume, mismatch === 'input' ? /input differs/ : /target or signer binding differs/);
      assert.deepEqual(f.state.events, ['expired']);
      assert.equal(f.state.sends, 0);
    } else {
      assert.equal((await resume).mode, 'complete');
      assert.deepEqual(f.state.events, ['preflight', 'validate', 'broadcast', 'verify', 'expired']);
      assert.equal(f.state.sends, 1);
      assert.equal(f.state.blockhashReads, 1);
    }
    assert.deepEqual(f.journal().signed, signed);
    assert.equal(f.journal().cleanup?.expired, true);
    assert.equal(f.journal().workerVersion?.preview?.token, '');
    assert.equal(f.state.uploads, 1);
  }
});

test('legacy Worker journals resume in place and read-only inspection creates no new operation storage', async t => {
  const f = fixture(t, true);
  assert.equal((await f.run()).mode, 'preflight');
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
  f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  const signed = f.journal().signed;
  rmSync(path.join(f.root, '.operations'), { recursive: true });
  const before = readFileSync(f.journalPath, 'utf8');
  assert.equal((await f.run()).mode, 'verified');
  assert.equal(readFileSync(f.journalPath, 'utf8'), before);
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
  f.state.failCleanup = false;
  assert.equal((await f.run(true)).mode, 'complete');
  assert.deepEqual(f.journal().signed, signed);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  assert.equal(existsSync(path.join(f.root, '.operations/worker-transactions/test-transfer')), false);
  assert.ok(existsSync(f.receiptPath));
});

test('duplicate Worker operation evidence stops before signer cleanup or submission', async t => {
  const f = fixture(t);
  f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  const before = readFileSync(f.journalPath, 'utf8');
  const legacy = f.journalPath.replace('/.operations/', '/.cache/');
  mkdirSync(path.dirname(legacy), { recursive: true, mode: 0o700 });
  writeFileSync(legacy, before);
  f.state.failCleanup = false; f.state.events.length = 0;
  await assert.rejects(f.run(), /both .operations and .cache/);
  await assert.rejects(f.run(true), /both .operations and .cache/);
  assert.deepEqual(f.state.events, []);
  assert.equal(readFileSync(f.journalPath, 'utf8'), before);
  assert.equal(readFileSync(legacy, 'utf8'), before);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
});

test('preflight instruction replacement cannot change the recorded intent or signed transfer', async t => {
  const f = fixture(t);
  const original = { ...f.operation };
  f.operation.preflight = async connection => {
    await original.preflight(connection);
    f.operation.instructions = [SystemProgram.transfer({ fromPubkey: f.payer.publicKey, toPubkey: f.recipient, lamports: 2 })];
  };
  const result = await f.run(true);
  assert.equal(result.mode, 'complete');
  const transaction = VersionedTransaction.deserialize(Buffer.from(f.journal().signed!.transactionBase64, 'base64'));
  const instruction = TransactionMessage.decompile(transaction.message).instructions[0];
  assert.equal(SystemInstruction.decodeTransfer(instruction).lamports, 1n);
  const receipt = JSON.parse(readFileSync(f.receiptPath, 'utf8'));
  assert.equal(receipt.intent.instructions[0].data, instruction.data.toString('base64'));
  assert.equal((await f.run(false, original)).mode, 'verified');
  assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
});

test('pins nested instruction data, account metadata, simulation accounts, fee policy, and callbacks across awaits', async t => {
  const f = fixture(t);
  f.operation.maxFeeLamports = 5000;
  const original = { ...f.operation,
    instructions: [SystemProgram.transfer({ fromPubkey: f.payer.publicKey, toPubkey: f.recipient, lamports: 1 })],
    simulationAccounts: [...f.operation.simulationAccounts],
  };
  const replacement = Keypair.generate().publicKey;
  f.operation.preflight = async connection => {
    await original.preflight(connection);
    const instruction = f.operation.instructions[0];
    instruction.data.writeBigUInt64LE(2n, 4);
    instruction.keys[1].pubkey = replacement;
    instruction.keys[1].isWritable = false;
    f.operation.simulationAccounts[0] = replacement.toBase58();
    f.operation.maxFeeLamports = 1;
    f.operation.validateSimulation = () => assert.fail('Replaced simulation validator ran');
    f.operation.verify = async () => assert.fail('Replaced final verifier ran');
  };
  assert.equal((await f.run(true)).mode, 'complete');
  const transaction = VersionedTransaction.deserialize(Buffer.from(f.journal().signed!.transactionBase64, 'base64'));
  const instruction = TransactionMessage.decompile(transaction.message).instructions[0];
  const transfer = SystemInstruction.decodeTransfer(instruction);
  assert.equal(transfer.lamports, 1n);
  assert.equal(transfer.toPubkey.toBase58(), f.recipient.toBase58());
  assert.equal(instruction.keys[1].isWritable, true);
  assert.deepEqual(f.state.simulationAccounts, [[f.recipient.toBase58()], [f.recipient.toBase58()]]);
  const receipt = JSON.parse(readFileSync(f.receiptPath, 'utf8'));
  assert.equal(receipt.intent.instructions[0].data, instruction.data.toString('base64'));
  assert.equal(receipt.intent.instructions[0].keys[1].address, f.recipient.toBase58());
  assert.equal(receipt.intent.instructions[0].keys[1].isWritable, true);
  assert.deepEqual(receipt.intent.simulationAccounts, original.simulationAccounts);
  assert.equal(receipt.intent.maxFeeLamports, 5000);
  assert.equal((await f.run(false, original)).mode, 'verified');
  assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
});

test('changed input cleans an existing pending signer before refusing another transaction', async t => {
  const f = fixture(t);
  f.state.failVerify = true; f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  assert.ok(f.journal().signed); assert.equal(f.journal().cleanup, undefined);
  f.state.failCleanup = false; f.state.events.length = 0;
  const changed = { ...f.operation, instructions: [SystemProgram.transfer({ fromPubkey: f.payer.publicKey, toPubkey: f.recipient, lamports: 2 })] };
  await assert.rejects(f.run(true, changed), /input differs/);
  assert.deepEqual(f.state.events, ['remove', 'removed']);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  assert.equal(f.journal().cleanup?.absent, true);
});

test('finalized recovery runs the domain verifier against current state without redoing preflight or sending', async t => {
  const f = fixture(t);
  f.state.failVerify = true;
  await assert.rejects(f.run(true), /Final verification unavailable/);
  assert.equal(f.journal().finalized, undefined); assert.equal(f.journal().cleanup?.absent, true);
  f.state.failVerify = false; f.state.failPreflight = true; f.state.balance = 7; f.state.events.length = 0;
  const result = await f.run(true);
  assert.equal(result.mode, 'complete');
  assert.deepEqual(f.state.events, ['verify']);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  assert.deepEqual(f.state.simulations, [false, true]);
  assert.equal((await f.run()).mode, 'verified');
});

test('finalized recovery records successful cleanup after an unrelated production deployment', async t => {
  const f = fixture(t);
  f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  assert.ok(f.journal().finalized); assert.equal(f.journal().cleanup, undefined);
  f.state.failCleanup = false; f.state.productionUnchanged = false; f.state.events.length = 0;
  const result = await f.run(true);
  assert.equal(result.mode, 'complete');
  assert.deepEqual(f.state.events, ['remove', 'removed', 'verify']);
  assert.equal(f.journal().cleanup?.absent, true);
  assert.equal(f.journal().cleanup?.productionUnchanged, false);
  const receipt = JSON.parse(readFileSync(f.receiptPath, 'utf8'));
  assert.equal(receipt.worker.productionUnchanged, false);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
});

test('uncertain upload remains pending with no duplicate POST until its version is discoverable', async t => {
  const f = fixture(t);
  f.state.uploadMode = 'unknown';
  await assert.rejects(f.run(true), /outcome is unresolved/);
  const attempt = f.journal().attemptId;
  assert.equal(f.journal().uploadStarted, true); assert.equal(f.journal().signed, undefined);
  f.state.uploadMode = 'ok';
  await assert.rejects(f.run(true), /outcome is unresolved/);
  assert.equal(f.state.uploads, 1); assert.equal(f.journal().attemptId, attempt);
  f.state.visible = true;
  assert.equal((await f.run(true)).mode, 'complete');
  assert.equal(f.state.uploads, 2); assert.equal(f.state.sends, 1);
});

test('definitively rejected upload remains unsubmitted and a corrected retry can proceed', async t => {
  const f = fixture(t);
  f.state.uploadMode = 'rejected';
  await assert.rejects(f.run(true), /rejected upload/);
  assert.equal(f.journal().uploadStarted, false);
  assert.equal(f.state.events.includes('discover'), false);
  f.state.uploadMode = 'ok';
  assert.equal((await f.run(true)).mode, 'complete');
  assert.equal(f.state.uploads, 2); assert.equal(f.state.sends, 1);
});

test('stale lock reports its owner and preserves existing recovery evidence', async t => {
  for (const legacy of [false, true]) {
    const f = fixture(t);
    const held = legacy ? f.lockPath.replace('/.operations/', '/.cache/') : f.lockPath;
    const other = legacy ? f.lockPath : f.lockPath.replace('/.operations/', '/.cache/');
    mkdirSync(path.dirname(held), { recursive: true, mode: 0o700 });
    writeFileSync(held, '1234567');
    await assert.rejects(f.run(true), error => error instanceof Error && /1234567/.test(error.message) && /stopped/.test(error.message) && /preserve all journals/.test(error.message));
    assert.equal(readFileSync(held, 'utf8'), '1234567');
    assert.equal(existsSync(other), false);
    assert.equal(existsSync(path.join(path.dirname(f.journalPath), 'operation.lock')), false);
    assert.deepEqual(f.state.events, []);
  }
});

test('resume rejects a different Worker or signer binding after cleaning the saved version', async t => {
  for (const changed of [{ cloudflare: { accountId: 'b'.repeat(32), workerName: 'other-api' } }, { signerBinding: 'OTHER_KEY' }]) {
    const f = fixture(t);
    f.state.failVerify = true; f.state.failCleanup = true;
    await assert.rejects(f.run(true), /Cleanup unavailable/);
    f.state.failCleanup = false; f.state.events.length = 0;
    await assert.rejects(runWorkerTransaction(f.operation, { root: f.root, write: true, ...changed }, f.dependencies), /target or signer binding differs/);
    assert.deepEqual(f.state.events, ['remove', 'removed']);
    assert.equal(f.journal().cleanup?.absent, true);
    assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
  }
});

test('operation lock cannot be bypassed by choosing a different Worker target', async t => {
  const f = fixture(t);
  const lock = path.join(path.dirname(f.journalPath), 'operation.lock');
  mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  writeFileSync(lock, '7654321');
  await assert.rejects(runWorkerTransaction(f.operation, { root: f.root, write: true,
    cloudflare: { accountId: 'b'.repeat(32), workerName: 'other-api' } }, f.dependencies), /7654321/);
  assert.equal(readFileSync(lock, 'utf8'), '7654321');
  assert.deepEqual(f.state.events, []);
});

test('unresolved cleanup blocks another operation on the same Worker until the original resumes', async t => {
  for (const legacy of [false, true]) {
    const f = fixture(t, legacy);
    f.state.failCleanup = true;
    await assert.rejects(f.run(true), /Cleanup unavailable/);
    const pending = readFileSync(f.journalPath, 'utf8');
    const next = { ...f.operation, id: 'second-transfer', preflight: async () => { throw new Error('Next operation reached preflight'); } };
    if (!legacy) mkdirSync(path.join(f.root, '.cache/worker-transactions/second-transfer'), { recursive: true, mode: 0o700 });
    const runNext = () => runWorkerTransaction(next, { root: f.root, write: true,
      cloudflare: { ...f.target, accountId: f.target.accountId.toUpperCase() } }, f.dependencies);
    f.state.failCleanup = false; f.state.events.length = 0;
    await assert.rejects(runNext(), error => error instanceof Error && /unresolved Worker cleanup/i.test(error.message) && error.message.includes(f.operation.id));
    assert.deepEqual(f.state.events, []);
    assert.equal(readFileSync(f.journalPath, 'utf8'), pending);
    assert.deepEqual(f.state.simulations, [false, true]);
    assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
    assert.equal((await f.run(true)).mode, 'complete');
    f.state.events.length = 0;
    await assert.rejects(runNext(), /Next operation reached preflight/);
    assert.deepEqual(f.state.events, ['snapshot']);
    assert.equal(f.journal().cleanup?.absent, true);
    assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  }
});

test('retained locks operations block new work and resume in place in either root', async t => {
  for (const base of ['.cache', '.operations']) {
    const f = fixture(t);
    const preflight = await f.run();
    assert.ok(preflight.mode === 'preflight');
    f.state.failCleanup = true;
    await assert.rejects(f.run(true), /Cleanup unavailable/);
    const operation = { ...f.operation, id: 'locks' };
    const intentHash = createHash('sha256').update(JSON.stringify({ ...preflight.intent, id: operation.id })).digest('hex');
    const journalPath = path.join(f.root, base, 'worker-transactions/locks/journal.json');
    const saved = { ...f.journal(), operationId: operation.id, intentHash };
    writeFileSync(journalPath, JSON.stringify(saved));
    rmSync(f.journalPath);
    const pending = readFileSync(journalPath, 'utf8');
    const next = { ...f.operation, id: 'next-transfer', preflight: async () => { throw new Error('Next operation reached preflight'); } };
    f.state.failCleanup = false;
    f.state.events.length = 0;
    await assert.rejects(f.run(true, next), /Operation locks has unresolved Worker cleanup/);
    assert.deepEqual(f.state.events, []);
    assert.equal(readFileSync(journalPath, 'utf8'), pending);
    assert.equal((await f.run(false, operation)).mode, 'verified');
    assert.equal(readFileSync(journalPath, 'utf8'), pending);
    assert.equal((await f.run(true, operation)).mode, 'complete');
    const completed = JSON.parse(readFileSync(journalPath, 'utf8')) as WorkerTransactionJournal;
    assert.deepEqual(completed.signed, saved.signed);
    assert.equal(completed.cleanup?.absent, true);
    assert.ok(existsSync(path.join(path.dirname(journalPath), 'receipt.json')));
    assert.equal(existsSync(f.journalPath), false);
    assert.equal(existsSync(path.join(f.root, base === '.cache' ? '.operations' : '.cache', 'worker-transactions/locks/journal.json')), false);
    f.state.events.length = 0;
    await assert.rejects(f.run(true, next), /Next operation reached preflight/);
    assert.deepEqual(f.state.events, ['snapshot']);
    assert.equal(f.state.uploads, 1);
    assert.equal(f.state.sends, 1);
  }
});

test('duplicate retained locks journals fail closed without touching either copy', async t => {
  const f = fixture(t);
  const pending = JSON.stringify({ version: 1, operationId: 'locks', target: f.target, uploadStarted: true });
  const files = ['.cache', '.operations'].map(base => {
    const directory = path.join(f.root, base, 'worker-transactions/locks');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'journal.json');
    writeFileSync(file, pending);
    return file;
  });
  await assert.rejects(f.run(true), /both .operations and .cache/);
  await assert.rejects(f.run(true, { ...f.operation, id: 'locks' }), /both .operations and .cache/);
  assert.deepEqual(f.state.events, []);
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), pending);
});

test('unsigned retained locks journals remain resumable after replacement preflight fails', async t => {
  for (const base of ['.cache', '.operations']) {
    const f = fixture(t);
    const preflight = await f.run();
    assert.ok(preflight.mode === 'preflight');
    f.state.uploadMode = 'rejected';
    await assert.rejects(f.run(true), /rejected upload/);
    const operation = { ...f.operation, id: 'locks' };
    const intentHash = createHash('sha256').update(JSON.stringify({ ...preflight.intent, id: operation.id })).digest('hex');
    const journalPath = path.join(f.root, base, 'worker-transactions/locks/journal.json');
    const saved = { ...f.journal(), operationId: operation.id, intentHash };
    assert.equal(saved.signed, undefined);
    assert.equal(saved.uploadStarted, false);
    assert.equal(saved.cleanup, undefined);
    writeFileSync(journalPath, JSON.stringify(saved));
    rmSync(f.journalPath);
    const pending = readFileSync(journalPath, 'utf8');
    f.state.failPreflight = true;
    for (let retry = 0; retry < 2; retry++) {
      await assert.rejects(f.run(true, operation), /Business precondition unavailable/);
      assert.equal(readFileSync(journalPath, 'utf8'), pending);
      assert.deepEqual(JSON.parse(readFileSync(path.join(path.dirname(journalPath), `${saved.attemptId}.json`), 'utf8')), saved);
    }
    f.state.failPreflight = false;
    assert.equal((await f.run(false, operation)).mode, 'preflight');
    assert.equal(readFileSync(journalPath, 'utf8'), pending);
    assert.equal(f.state.uploads, 1);
    assert.equal(f.state.sends, 0);
  }
});

test('unresolved cleanup on another Worker does not block a new operation', async t => {
  const f = fixture(t);
  f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  const pending = readFileSync(f.journalPath, 'utf8');
  f.state.events.length = 0;
  const next = { ...f.operation, id: 'other-worker-transfer', preflight: async () => { throw new Error('Other Worker preflight reached'); } };
  await assert.rejects(runWorkerTransaction(next, { root: f.root, write: true,
    cloudflare: { ...f.target, workerName: 'other-api' } }, f.dependencies), /Other Worker preflight reached/);
  assert.deepEqual(f.state.events, ['snapshot']);
  assert.equal(readFileSync(f.journalPath, 'utf8'), pending);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
});

test('a definitively rejected unsubmitted upload does not block a different operation on the same Worker', async t => {
  const f = fixture(t);
  f.state.uploadMode = 'rejected';
  await assert.rejects(f.run(true), /rejected upload/);
  assert.equal(f.journal().uploadStarted, false);
  const pending = readFileSync(f.journalPath, 'utf8');
  f.state.events.length = 0;
  const next = { ...f.operation, id: 'next-transfer', preflight: async () => { throw new Error('Next operation preflight reached'); } };
  await assert.rejects(f.run(true, next), /Next operation preflight reached/);
  assert.deepEqual(f.state.events, ['snapshot']);
  assert.equal(readFileSync(f.journalPath, 'utf8'), pending);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 0);
});

test('read-only verification rejects corrupted signatures and unconfirmed recorded finalization', async t => {
  const f = fixture(t);
  await f.run(true);
  const original = f.journal();
  for (const field of ['signature', 'transactionBase64'] as const) {
    const corrupted = structuredClone(original);
    if (field === 'signature') corrupted.signed!.signature = bs58.encode(Buffer.alloc(64, 1));
    else {
      const bytes = Buffer.from(corrupted.signed!.transactionBase64, 'base64');
      bytes[5] ^= 1; corrupted.signed!.transactionBase64 = bytes.toString('base64');
    }
    const source = JSON.stringify(corrupted);
    writeFileSync(f.journalPath, source); f.state.events.length = 0;
    await assert.rejects(f.run(), /identity mismatch|invalid authority signature/);
    assert.equal(readFileSync(f.journalPath, 'utf8'), source);
    assert.deepEqual(f.state.events, []);
  }
  writeFileSync(f.journalPath, JSON.stringify(original)); f.state.confirmed = false;
  await assert.rejects(f.run(), /finalization is not confirmed/);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.sends, 1);
  assert.deepEqual(f.state.events, []);
});

test('all verification modes reject transaction details that conflict with the signed operation or saved finality', async t => {
  for (const savedBy of ['operation', 'recovery']) {
    const f = fixture(t), connection = f.dependencies.connection;
    const recover = () => runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
    if (savedBy === 'operation') await f.run(true);
    else {
      f.state.failVerify = true;
      await assert.rejects(f.run(true), /Final verification unavailable/);
      assert.equal((await recover()).outcome.status, 'finalized');
      f.state.failVerify = false;
    }
    const original = f.journal();
    const details = await connection.getTransaction(f.state.signature, { maxSupportedTransactionVersion: 0 });
    assert.ok(details?.meta);
    const otherMessage = new TransactionMessage({
      payerKey: f.payer.publicKey, recentBlockhash: original.prepared.blockhash, instructions: [],
    }).compileToV0Message();
    f.state.events.length = 0;
    for (const changed of [
      { ...details, slot: details.slot - 1 },
      { ...details, transaction: { ...details.transaction, signatures: ['different'] } },
      { ...details, transaction: { ...details.transaction, message: otherMessage } },
      { ...details, meta: { ...details.meta, err: 'AccountInUse' } },
      { ...details, meta: { ...details.meta, fee: 5001 } },
    ]) {
      connection.getTransaction = (async () => changed) as Connection['getTransaction'];
      for (const write of [false, true]) await assert.rejects(f.run(write), /incomplete or inconsistent/);
      assert.equal((await recover()).outcome.status, 'unknown');
      assert.deepEqual(f.journal().finalized, original.finalized);
      if (savedBy === 'recovery') assert.deepEqual(f.journal().recovery, original.recovery);
    }
    assert.deepEqual(f.state.events, []);
    assert.equal(f.state.sends, 1);
  }
});

test('unverified fees cannot exceed the approved cap or enter the finality record', async t => {
  const f = fixture(t), connection = f.dependencies.connection;
  f.operation.maxFeeLamports = 5000;
  const details = connection.getTransaction.bind(connection);
  connection.getTransaction = (async (...args: Parameters<Connection['getTransaction']>) => {
    const result = await details(...args);
    return result ? { ...result, meta: { ...result.meta!, fee: 5001 } } : null;
  }) as Connection['getTransaction'];
  await assert.rejects(f.run(true), /incomplete or inconsistent/);
  const recovered = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  assert.equal(recovered.outcome.status, 'unknown');
  assert.equal(f.journal().finalized, undefined);
  assert.equal(f.state.events.includes('verify'), false);
  assert.equal(existsSync(f.receiptPath), false);
});

test('expired signed pending transaction is preserved without a fresh upload, blockhash, or send', async t => {
  const f = fixture(t);
  f.state.failBroadcast = true;
  await assert.rejects(f.run(true), WorkerSubmissionPending);
  assert.ok(f.journal().signed); assert.equal(f.journal().cleanup?.absent, true);
  const pending = readFileSync(f.journalPath, 'utf8');
  f.state.blockHeight = 201; f.state.failBroadcast = false; f.state.events.length = 0;
  await assert.rejects(f.run(true), /expired without confirmation/);
  assert.equal(readFileSync(f.journalPath, 'utf8'), pending);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 1); assert.equal(f.state.sends, 3);
  assert.deepEqual(f.state.events, []);
  assert.deepEqual(f.state.simulations, [false, true, true, true]);
});

test('recovery-only requires write authorization and never creates an absent operation', async t => {
  const f = fixture(t);
  await assert.rejects(runWorkerTransaction(f.operation, { root: f.root, recoverOnly: true }, f.dependencies), /write authorization/);
  const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  assert.equal(result.mode, 'recovered');
  assert.equal(result.outcome.status, 'absent');
  assert.equal(result.cleanupComplete, true);
  assert.deepEqual(f.state.events, []);
  assert.equal(existsSync(path.join(f.root, '.operations')), false);
  assert.equal(existsSync(path.join(f.root, '.cache')), false);
});

test('recovery-only cleans a finalized signer without requiring current domain state', async t => {
  const f = fixture(t);
  f.state.failVerify = true; f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  const signed = f.journal().signed;
  f.state.failCleanup = false; f.state.failPreflight = true; f.state.events.length = 0;
  const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  assert.equal(result.outcome.status, 'finalized');
  assert.equal(result.outcome.signature, signed!.signature);
  assert.equal(result.outcome.slot, 110);
  assert.equal(result.outcome.feeLamports, 5000);
  assert.equal(result.cleanupComplete, true);
  assert.deepEqual(f.state.events, ['remove', 'removed']);
  assert.deepEqual(f.journal().signed, signed);
  assert.equal(f.journal().finalized, undefined);
  assert.equal(f.journal().recovery?.status, 'finalized');
  assert.equal(existsSync(f.receiptPath), false);
  assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 1);
});

test('recovery-only cleans an unsigned upload without replacing its attempt', async t => {
  const f = fixture(t);
  f.state.uploadMode = 'unknown';
  await assert.rejects(f.run(true), /outcome is unresolved/);
  const attemptId = f.journal().attemptId;
  f.state.visible = true; f.state.failPreflight = true; f.state.failVerify = true; f.state.events.length = 0;
  const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  assert.equal(result.outcome.status, 'unsigned');
  assert.equal(result.cleanupComplete, true);
  assert.deepEqual(f.state.events, ['discover', 'remove', 'removed']);
  assert.equal(f.journal().attemptId, attemptId);
  assert.equal(f.journal().signed, undefined);
  assert.equal(existsSync(path.join(path.dirname(f.journalPath), `${attemptId}.json`)), false);
  assert.equal(f.state.sends, 0); assert.equal(f.state.uploads, 1); assert.equal(f.state.blockhashReads, 1);
});

test('recovery-only expires a retained preview even when its domain verification no longer succeeds', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, '.env'), 'CLOUDFLARE_API_TOKEN=preview-test-token\n');
  const snapshot = f.dependencies.client.snapshot;
  f.dependencies.client.snapshot = async () => ({ ...await snapshot(), durableObjects: { migrationTag: 'v1', bindings: [] } });
  const previewClient: NonNullable<NonNullable<Parameters<typeof runWorkerTransaction>[2]>['previewClient']> = ({ versionClient }) => ({
    ...versionClient,
    async upload(options) {
      const version = await versionClient.upload(options);
      const preview = { ...version, id: options.operationId,
        preview: { token: 'preview-capability', expiresAt: options.expiresAt, messageSha256: options.messageSha256 } };
      options.onVersionCreated?.(preview);
      return preview;
    },
    async remove() { f.state.events.push('expired'); },
    async verifyRemoved() { return { expired: true as const, previewStatus: 410, productionUnchanged: true }; },
  });
  Object.assign(f.dependencies, { previewClient });
  f.operation.verify = async () => { throw new SolanaRpcUnavailable('Final verification unavailable'); };
  await assert.rejects(f.run(true), WorkerSubmissionPending);
  assert.equal(f.journal().cleanup, undefined);
  assert(f.journal().workerVersion!.preview!.expiresAt > Date.now());
  f.state.failPreflight = true; f.state.events.length = 0;
  const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  assert.equal(result.outcome.status, 'finalized');
  assert.equal(result.cleanupComplete, true);
  assert.equal(f.journal().cleanup?.expired, true);
  assert.equal(f.journal().workerVersion?.preview?.token, '');
  assert.equal(f.journal().finalized, undefined);
  assert.deepEqual(f.state.events, ['expired']);
  assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
});

test('recovery-only preserves unknown chain outcomes while completing signer cleanup', async t => {
  for (const failure of ['genesis', 'status', 'details'] as const) {
    const f = fixture(t);
    f.state.failVerify = true; f.state.failCleanup = true;
    await assert.rejects(f.run(true), /Cleanup unavailable/);
    f.state.failCleanup = false; f.state.events.length = 0;
    if (failure === 'genesis') f.dependencies.connection.getGenesisHash = async () => { throw new Error('Provider unavailable'); };
    if (failure === 'status') f.dependencies.connection.getSignatureStatuses = async () => { throw new Error('Provider unavailable'); };
    if (failure === 'details') f.dependencies.connection.getTransaction = async () => null;
    const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
    assert.equal(result.outcome.status, 'unknown');
    assert.equal(result.cleanupComplete, true);
    assert.equal(f.journal().cleanup?.absent, true);
    assert.equal(f.journal().finalized, undefined);
    assert.equal(f.journal().recovery?.status, 'unknown');
    assert.deepEqual(f.state.events, ['remove', 'removed']);
    assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
  }
});

test('missing or malformed RPC history cannot downgrade recorded finality to expired', async t => {
  for (const finalized of ['operation', 'recovery', 'neither'] as const) {
    const f = fixture(t);
    const recover = () => runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
    if (finalized === 'operation') await f.run(true);
    else {
      f.state.failVerify = true;
      await assert.rejects(f.run(true), /Final verification unavailable/);
      if (finalized === 'recovery') assert.equal((await recover()).outcome.status, 'finalized');
    }
    const saved = f.journal();
    f.state.blockHeight = 201;
    for (const value of [[], [undefined], [{}], [null, null], [{ confirmationStatus: 'finalized', slot: -1, err: null }], [null]]) {
      f.dependencies.connection.getSignatureStatuses = async () => ({ context: { slot: 260 }, value } as Awaited<ReturnType<Connection['getSignatureStatuses']>>);
      const outcome = await recover();
      assert.equal(outcome.outcome.status, finalized === 'neither' && value.length === 1 && value[0] === null ? 'expired' : 'unknown');
      assert.deepEqual(f.journal().finalized, saved.finalized);
      if (finalized === 'recovery') assert.deepEqual(f.journal().recovery, saved.recovery);
    }
    assert.equal(f.state.sends, 1);
  }
});

test('expiry requires a missing status at or after the finalized block height observation', async t => {
  const f = fixture(t), connection = f.dependencies.connection;
  f.state.failBroadcast = true;
  await assert.rejects(f.run(true), WorkerSubmissionPending);
  f.state.blockHeight = 201;
  const recover = () => runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
  const saved = f.journal();
  writeFileSync(f.journalPath, JSON.stringify({ ...saved, prepared: { ...saved.prepared, lastValidBlockHeight: undefined } }));
  assert.equal((await recover()).outcome.status, 'unknown');
  writeFileSync(f.journalPath, JSON.stringify(saved));
  for (const [first, second, expected] of [[99, 260, 'unknown'], [201, 249, 'unknown'], [201, 250, 'expired']] as const) {
    let reads = 0;
    connection.getSignatureStatuses = async () => ({ context: { slot: reads++ === 0 ? first : second }, value: [null] });
    assert.equal((await recover()).outcome.status, expected);
  }
  let reads = 0;
  connection.getSignatureStatuses = async () => ++reads === 1 ? { context: { slot: 201 }, value: [null] } : {
    context: { slot: 250 }, value: [{ slot: 110, confirmationStatus: 'finalized', confirmations: null, err: null }],
  };
  assert.equal((await recover()).outcome.status, 'finalized');
  assert.equal(f.state.sends, 3);
});

test('recovery-only classifies pending, failed and expired messages without rebroadcast', async t => {
  for (const outcome of ['pending', 'failed', 'expired', 'unknown'] as const) {
    const f = fixture(t);
    f.state.failVerify = true; f.state.failCleanup = true;
    await assert.rejects(f.run(true), /Cleanup unavailable/);
    f.state.failCleanup = false; f.state.events.length = 0;
    const details = f.dependencies.connection.getTransaction.bind(f.dependencies.connection);
    const failed = { InstructionError: [0, { Custom: 9 }] };
    f.dependencies.connection.getSignatureStatuses = async () => ({ context: { slot: 260 }, value: [
      outcome === 'expired' || outcome === 'unknown' ? null : {
        slot: 110, confirmations: outcome === 'pending' ? 1 : null,
        confirmationStatus: outcome === 'pending' ? 'confirmed' as const : 'finalized' as const,
        err: outcome === 'failed' ? failed : null,
      },
    ] });
    if (outcome === 'failed') f.dependencies.connection.getTransaction = (async (...args: Parameters<Connection['getTransaction']>) => {
      const result = await details(...args);
      return result ? { ...result, meta: { ...result.meta!, err: failed } } : null;
    }) as Connection['getTransaction'];
    if (outcome === 'expired') f.state.blockHeight = 201;
    const result = await runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies);
    assert.equal(result.outcome.status, outcome);
    assert.equal(result.cleanupComplete, true);
    assert.equal(f.journal().finalized, undefined);
    assert.deepEqual(f.state.events, ['remove', 'removed']);
    assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
  }
});

test('recovery-only validates signed identity and still cleans up corrupted saved messages', async t => {
  const f = fixture(t);
  f.state.failVerify = true; f.state.failCleanup = true;
  await assert.rejects(f.run(true), /Cleanup unavailable/);
  const corrupted = f.journal();
  corrupted.signed!.signature = bs58.encode(Buffer.alloc(64, 1));
  writeFileSync(f.journalPath, JSON.stringify(corrupted));
  f.state.failCleanup = false; f.state.events.length = 0;
  await assert.rejects(runWorkerTransaction(f.operation, { root: f.root, write: true, recoverOnly: true }, f.dependencies), /identity mismatch/);
  assert.equal(f.journal().cleanup?.absent, true);
  assert.equal(f.journal().recovery, undefined);
  assert.deepEqual(f.state.events, ['remove', 'removed']);
  assert.equal(f.state.sends, 1); assert.equal(f.state.uploads, 1);
});
