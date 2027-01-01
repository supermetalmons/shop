import { parseDeliveryOrderReceiptView } from '../src/deliveryOrderReceiptView.js';
import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  availableCommerceDudeIds,
  createCommerceD1,
  createCommerceD1Harness,
  d1Database,
  initializeCommerceInventory,
  seedCommerceDocument,
  seedCommerceDocuments,
  seedNotificationOutbox,
} from './commerceD1Harness.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import {
  createDeferredWorkCollector,
  failOnDeferredWork,
  isDeferredWorkRegistrationError,
} from './deferredWork.ts';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, type VersionedTransaction, type VersionedTransactionResponse } from '@solana/web3.js';
import {
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED,
  BOX_MINTER_CONFIG_DISCRIMINATOR,
} from '../../../../shared/boxMinterConfigCodec.ts';
import { IRL_CLAIM_CODE_DIGITS } from '../../../../shared/claimCodes.ts';
import type { RecoverDeliveryOrdersRequest } from '../../../../shared/contracts.ts';
import { readCommerceRecord, requireCommerceKey } from '../src/commerceTransactions.ts';
import {
  persistPendingReceiptSubmission,
  settlePendingReceiptSubmission,
} from '../src/deliveryReceiptStore.ts';
import { deliveryOrderKey, readDeliveryRecovery } from '../src/deliveryOrderStore.ts';
import { claimRecoveryLease, readRecoveryDocument } from './deliveryRecoveryTestSupport.ts';
import { advanceDeliveryRecovery } from '../../../../shared/deliveryRecoveryState.ts';
import { assignDudesForBoxes } from '../src/deliveryDudeAssignments.ts';
import { secureRandomInt } from '../src/deliveryRandom.ts';
import {
  DELIVERY_RECEIPTS_ISSUE_PATH,
  DELIVERY_RECEIPTS_RECOVER_PATH,
  deliveryReceiptTestHooks,
  handleDeliveryReceiptRequest,
} from '../src/deliveryReceipts.ts';
import {
  DeliveryReceiptError,
  createConnection,
  decodeCosigner,
  deriveDeliveryPda,
  fetchOnchainConfig,
  waitForSignature,
} from '../src/deliveryReceiptOnchain.ts';
import { SOLANA_RETIRED_PROGRAMS } from '../../../../shared/solanaProgramLineage.ts';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../../shared/solanaProgramAddresses.ts';
import { RequestIdentityError } from '../src/requestIdentity.ts';
import { registerDeferredWork } from '../src/deferredWork.ts';
import { publishReadyToShipNotifications } from '../src/readyToShipNotificationOutbox.ts';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';
import { decodeDeliveryRecoveryCursor, encodeDeliveryRecoveryCursor } from '../../../../shared/deliveryRecoveryPagination.ts';
import {
  OWNER, SIGNATURE, READY_NOTIFICATION_NOW_MS,
  nativeDeliveryContext, notificationQueue, readyNotificationOrderFields, deliveryCleanupContext,
  withoutNotificationFields, seedReadyNotificationOutbox,
} from './deliveryStoreTestSupport.ts';

function receiptAuthDatabase(): D1Database {
  const database = createOpsTestDatabase();
  after(() => database.close());
  database.prepare(`INSERT INTO auth_wallet_bindings (
    auth_subject, wallet, updated_at_ms, revision
  ) VALUES (?, ?, ?, 1)`).run('auth-uid', OWNER, READY_NOTIFICATION_NOW_MS);
  return d1Database(database);
}

function request(path: string, body: unknown, init: RequestInit = {}): Request {
  return new Request(`https://api.mons.shop${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://mons.shop',
      ...init.headers,
    },
    body: JSON.stringify(body),
    ...init,
  });
}

function env(overrides: Partial<Pick<Env,
  'COMMERCE_DB' | 'COSIGNER_SECRET' | 'DATA_DB' | 'HELIUS_API_KEY' | 'NOTIFICATION_EMAIL_QUEUE' | 'OPS_DB'
>> = {}) {
  return {
    COMMERCE_DB: createCommerceD1(),
    COSIGNER_SECRET: bs58.encode(Keypair.generate().secretKey),
    HELIUS_API_KEY: 'helius-test-key',
    NOTIFICATION_EMAIL_QUEUE: notificationQueue(),
    OPS_DB: receiptAuthDatabase(),
    ...overrides,
  };
}

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: 'auth-uid' }),
    issue: async () => ({
      processed: true as const,
      deliveryId: 7,
      receiptsMinted: 3,
      receiptTxs: [SIGNATURE],
      closeDeliveryTx: null,
    }),
    recover: async ({ cursor }: RecoverDeliveryOrdersRequest) => ({
      attempted: 1,
      recovered: 1,
      remainingProcessing: 0,
      ...(cursor === undefined ? {} : { nextCursor: null }),
      walletRecovery: { remainingProcessing: 0, nextCheckAt: null },
      results: [{
        dropId: 'card_nft_2',
        deliveryId: 7,
        statusBefore: 'processing',
        outcome: 'recovered' as const,
        verification: 'delivery_pda' as const,
        message: 'receipts issued',
      }],
    }),
    ...overrides,
  };
}

function u32LE(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);
  return buffer;
}

function u64LE(value: bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value, 0);
  return buffer;
}

function borshString(value: string): Buffer {
  const encoded = Buffer.from(value);
  return Buffer.concat([u32LE(encoded.length), encoded]);
}

function configData(admin: Keypair, dropId: string, maxSupply?: number): Buffer {
  const runtime = deliveryReceiptTestHooks.runtimeForDrop(dropId);
  const treasury = new PublicKey(runtime.config.treasury);
  const payload = Buffer.concat([
    Buffer.from(BOX_MINTER_CONFIG_DISCRIMINATOR),
    admin.publicKey.toBuffer(),
    treasury.toBuffer(),
    runtime.collectionMint.toBuffer(),
    u64LE(1n),
    u64LE(1n),
    Buffer.alloc(32),
    u32LE(maxSupply ?? runtime.maxSupply),
    Buffer.from([runtime.config.maxPerTx, runtime.itemsPerBox]),
    u32LE(0),
    borshString(runtime.config.namePrefix),
    borshString(runtime.config.symbol),
    borshString(runtime.config.metadataBase),
    Buffer.from([1, 1, runtime.config.discountMintsPerWallet]),
    borshString(runtime.config.figureNamePrefix),
    Buffer.alloc(37),
  ]);
  assert.equal(payload.length <= BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED, true);
  return Buffer.concat([
    payload,
    Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED - payload.length),
  ]);
}

test('issue route preserves the authenticated request and response contract', async () => {
  let observed: unknown;
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_ISSUE_PATH, {
      owner: OWNER,
      deliveryId: 7,
      signature: SIGNATURE,
      dropId: 'card_nft_2',
    }),
    env(),
    DELIVERY_RECEIPTS_ISSUE_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      issue: async (body: unknown) => {
        observed = body;
        return {
          processed: true,
          deliveryId: 7,
          receiptsMinted: 3,
          receiptTxs: [SIGNATURE],
          closeDeliveryTx: null,
        };
      },
    }),
  );
  assert.equal(result.response.status, 200);
  assert.equal(result.authOutcome, 'accepted');
  assert.equal(result.dropId, 'card_nft_2');
  assert.equal(result.deliveryId, 7);
  assert.equal(result.verification, 'signature');
  assert.deepEqual(observed, {
    owner: OWNER,
    deliveryId: 7,
    signature: SIGNATURE,
    dropId: 'card_nft_2',
  });
  assert.deepEqual(await result.response.json(), {
    processed: true,
    deliveryId: 7,
    receiptsMinted: 3,
    receiptTxs: [SIGNATURE],
    closeDeliveryTx: null,
  });
});

test('receipt handler propagates deferred-work registration failures', async () => {
  const cause = new Error('waitUntil rejected receipt work');
  await assert.rejects(
    handleDeliveryReceiptRequest(
      request(DELIVERY_RECEIPTS_ISSUE_PATH, {
        owner: OWNER,
        deliveryId: 7,
        signature: SIGNATURE,
        dropId: 'card_nft_2',
      }),
      env(),
      DELIVERY_RECEIPTS_ISSUE_PATH,
      () => { throw cause; },
      {},
      dependencies({
        issue: async (...args: Parameters<typeof deliveryReceiptTestHooks.issueReceiptsRequest>) => {
          registerDeferredWork(args[5], Promise.resolve());
          assert.fail('registration failure must stop receipt processing');
        },
      }),
    ),
    (error: unknown) =>
      isDeferredWorkRegistrationError(error, cause),
  );
});

test('recovery failure normalization propagates deferred-work registration failures', () => {
  const cause = new Error('waitUntil rejected recovered receipt work');
  let registrationError: unknown;
  try {
    registerDeferredWork(() => { throw cause; }, Promise.resolve());
  } catch (error) {
    registrationError = error;
  }
  assert.throws(
    () => deliveryReceiptTestHooks.deliveryRecoveryFailure(registrationError),
    (error: unknown) => isDeferredWorkRegistrationError(error, cause),
  );
});

test('recovery route accepts the first page and reports recovery metrics', async () => {
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies(),
  );
  assert.equal(result.response.status, 200);
  assert.equal(result.verification, 'delivery_pda');
  assert.equal(result.recoveryMode, 'page');
  assert.equal(result.attempted, 1);
  assert.equal(result.recovered, 1);
  const payload = await result.response.json() as { walletRecovery: { nextCheckAt: null }; nextCursor: null };
  assert.equal(payload.walletRecovery.nextCheckAt, null);
  assert.equal(payload.nextCursor, null);
});

test('legacy broad recovery is rejected before commerce reads or external work', async () => {
  for (const body of [{}, { dropId: 'card_nft_2' }, { force: true }]) {
    const result = await handleDeliveryReceiptRequest(
      request(DELIVERY_RECEIPTS_RECOVER_PATH, body),
      env({ COMMERCE_DB: { prepare: () => assert.fail('legacy recovery read commerce') } as unknown as D1Database }),
      DELIVERY_RECEIPTS_RECOVER_PATH, failOnDeferredWork, {},
      dependencies({ recover: async () => assert.fail('legacy recovery started external work') }),
    );
    assert.equal(result.response.status, 409);
    assert.equal(result.recoveryMode, 'legacy-rejected');
    assert.deepEqual(await result.response.json(), {
      error: { code: 'failed-precondition', message: 'Refresh the page to continue delivery recovery.' },
    });
  }
});

test('targeted recovery requires a drop, forbids cursors, and keeps its response mode', async () => {
  for (const body of [{ deliveryId: 7 }, { deliveryId: 7, dropId: 'card_nft_2', cursor: null }]) {
    const result = await handleDeliveryReceiptRequest(
      request(DELIVERY_RECEIPTS_RECOVER_PATH, body), env(), DELIVERY_RECEIPTS_RECOVER_PATH,
      failOnDeferredWork, {}, dependencies({ recover: async () => assert.fail('invalid target reached recovery') }),
    );
    assert.equal(result.response.status, 400);
    assert.equal(result.recoveryMode, 'targeted');
  }
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { deliveryId: 7, dropId: 'card_nft_2' }), env(),
    DELIVERY_RECEIPTS_RECOVER_PATH, failOnDeferredWork, {}, dependencies(),
  );
  assert.equal(result.response.status, 200);
  assert.equal(result.recoveryMode, 'targeted');
});

function recoveryPageHarness() {
  const harness = createCommerceD1Harness();
  const queries: Parameters<D1CommerceRepository['queryDeliveryRecoveryPage']>[0][] = [];
  const repository = new class extends D1CommerceRepository {
    override async queryDeliveryRecoveryPage(args: Parameters<D1CommerceRepository['queryDeliveryRecoveryPage']>[0]) {
      queries.push(args);
      return super.queryDeliveryRecoveryPage(args);
    }
  }(harness.db);
  const signal = new AbortController().signal;
  const context = { repository, signal, nowMs: Date.now(), providerFetch: async () => assert.fail('unexpected provider fetch'), dataDb: undefined };
  const environment = env({ COMMERCE_DB: harness.db });
  const retried: number[] = [];
  return {
    harness, queries, retried,
    recover: (
      body: Parameters<typeof deliveryReceiptTestHooks.recoverReceiptsRequest>[0],
      overrides: Parameters<typeof deliveryReceiptTestHooks.recoverReceiptsRequest>[6] = {},
    ) => deliveryReceiptTestHooks.recoverReceiptsRequest(
      body, { kind: 'staff-wallet', wallet: OWNER }, environment, context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected provider fetch'), signal }, failOnDeferredWork,
      {
        hasConfirmedDeliveryRecord: async () => true,
        retryIssueReceipts: async ({ request: retry }) => {
          retried.push(retry.deliveryId);
          return { processed: true, deliveryId: retry.deliveryId, receiptsMinted: 1, receiptTxs: [], closeDeliveryTx: null };
        },
        ...overrides,
      },
    ),
  };
}

test('prepared recovery uses the captured clock after page reads and persists its retry schedule', async (context) => {
  let nowMs = READY_NOTIFICATION_NOW_MS + 1000;
  context.mock.method(Date, 'now', () => nowMs);
  for (const createdAt of [undefined, 0, -1, 'legacy']) {
    const native = await nativeDeliveryContext({
      deliveryId: 7, owner: OWNER, status: 'prepared', receiptRecovery: { preparedProbeCount: 0 },
      ...(createdAt === undefined ? {} : { createdAt }),
    });
    context.after(() => native.harness.database.close());
    const repository = native.context.repository;
    const readPage = repository.queryDeliveryRecoveryPage.bind(repository);
    context.mock.method(repository, 'queryDeliveryRecoveryPage', async (args: Parameters<typeof readPage>[0]) => {
      nowMs += 10;
      return readPage(args);
    });
    let probes = 0;
    const recover = () => deliveryReceiptTestHooks.recoverReceiptsRequest(
      { cursor: null }, { kind: 'staff-wallet', wallet: OWNER }, env({ COMMERCE_DB: native.harness.db }), native.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected provider fetch'), signal: native.context.signal },
      failOnDeferredWork, { hasConfirmedDeliveryRecord: async () => { probes += 1; return false; } },
    );
    const result = await recover();
    const stored = (await repository.getRecoverySnapshot(commerceKeys.deliveryOrder('card_nft_2', '7')))!.order.data;
    assert.equal(probes, 1);
    assert.equal((stored.receiptRecovery as { preparedProbeCount: number }).preparedProbeCount, 1);
    assert.ok(result.walletRecovery.nextCheckAt! > nowMs);
    assert.equal(result.nextCursor, null);
    const deferred = await recover();
    assert.equal(probes, 1);
    assert.equal(deferred.walletRecovery.nextCheckAt, result.walletRecovery.nextCheckAt);
  }
});

test('recovery pages bound attempts and continue by immutable path despite changing retry timestamps', async () => {
  const h = recoveryPageHarness();
  seedCommerceDocuments(h.harness, Array.from({ length: 11 }, (_, index) => ({
    key: commerceKeys.deliveryOrder('card_nft_2', String(index + 1)),
    data: { deliveryId: index + 1, owner: OWNER, status: 'processing', createdAt: 100 - index },
  })));
  let cursor: string | null = null;
  let pages = 0;
  do {
    const result = await h.recover({ force: true, cursor });
    assert.ok(result.attempted <= 2);
    assert.equal(result.remainingProcessing, 11);
    assert.equal(result.walletRecovery.remainingProcessing, 11);
    assert.notEqual(result.nextCursor, undefined);
    cursor = result.nextCursor ?? null;
    pages += 1;
    assert.ok(pages <= 6);
  } while (cursor);
  assert.equal(pages, 6);
  assert.deepEqual(h.retried, [1, 10, 11, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(h.queries.every((query) => query.limit <= 9));
});

test('recovery pages advance past eight malformed identities while preserving the lookahead', async () => {
  const h = recoveryPageHarness();
  seedCommerceDocuments(h.harness, [
    ...Array.from({ length: 8 }, (_, index) => ({
      key: commerceKeys.deliveryOrder('card_nft_2', `!invalid-${index}`),
      data: { owner: OWNER, status: 'processing' },
    })),
    { key: commerceKeys.deliveryOrder('card_nft_2', '1'), data: { deliveryId: 1, owner: OWNER, status: 'processing' } },
  ]);
  const first = await h.recover({ cursor: null });
  assert.deepEqual(first.results, []);
  assert.equal(first.attempted, 0);
  assert.equal(h.queries.length, 1);
  assert.equal(h.queries[0].limit, 9);
  assert.equal(decodeDeliveryRecoveryCursor(first.nextCursor)?.path, 'drops/card_nft_2/deliveryOrders/!invalid-7');
  const second = await h.recover({ cursor: first.nextCursor });
  assert.deepEqual(h.retried, [1]);
  assert.equal(second.nextCursor, null);
});

test('skipped delivery identities cannot cause immediate recovery retries or hide a valid deadline', async context => {
  const h = recoveryPageHarness();
  context.after(() => h.harness.database.close());
  let now = READY_NOTIFICATION_NOW_MS;
  context.mock.method(Date, 'now', () => now);
  const key = (id: number) => commerceKeys.deliveryOrder('card_nft_2', String(id));
  seedCommerceDocuments(h.harness, [
    { key: key(1), data: { owner: OWNER, status: 'processing', deliveryId: 1, dropId: ' ' } },
    { key: key(2), data: { owner: OWNER, status: 'prepared', deliveryId: '02', createdAt: 1 } },
  ]);
  for (let pass = 0; pass < 2; pass++) {
    const result = await h.recover({ cursor: null });
    assert.deepEqual(result.results, []);
    assert.equal(result.nextCursor, null);
    assert.deepEqual(result.walletRecovery, { remainingProcessing: 1, nextCheckAt: null });
    now += 100;
  }
  const deadline = now + 60_000;
  seedCommerceDocuments(h.harness, [
    { key: key(3), data: { owner: OWNER, status: 'processing', receiptRecovery: { leaseExpiresAt: deadline } } },
  ]);
  const mixed = await h.recover({ cursor: null });
  assert.deepEqual(mixed.walletRecovery, { remainingProcessing: 2, nextCheckAt: deadline });
  assert.deepEqual(h.retried, []);
  now = deadline;
  await h.recover({ cursor: null });
  assert.deepEqual(h.retried, [3]);
});

for (const dropId of ['Card_Nft_2', 'a_retired_drop']) {
  test(`wallet recovery skips ${dropId} paths without consuming attempts or scheduling retries`, async context => {
    const h = recoveryPageHarness();
    context.after(() => h.harness.database.close());
    seedCommerceDocuments(h.harness, [
      { key: commerceKeys.deliveryOrder(dropId, '1'), data: { owner: OWNER, status: 'processing', deliveryId: null } },
      { key: commerceKeys.deliveryOrder(dropId, '2'), data: { owner: OWNER, status: 'prepared', deliveryId: ' 2 ', createdAt: 1 } },
    ]);
    let probes = 0;
    const skipped = await h.recover({ cursor: null }, { hasConfirmedDeliveryRecord: async () => { probes += 1; return true; } });
    assert.equal(probes, 0);
    assert.deepEqual(skipped.results, []);
    assert.deepEqual(skipped.walletRecovery, { remainingProcessing: 1, nextCheckAt: null });

    seedCommerceDocuments(h.harness, [
      { key: commerceKeys.deliveryOrder('card_nft_2', '3'), data: { owner: OWNER, status: 'processing', deliveryId: null } },
      { key: commerceKeys.deliveryOrder('card_nft_2', '4'), data: { owner: OWNER, status: 'processing', deliveryId: ' 4 ' } },
    ]);
    const mixed = await h.recover({ cursor: null });
    assert.deepEqual(h.retried, [3, 4]);
    assert.equal(mixed.nextCursor, null);
  });
}

test('unsupported ready notifications leave both recovery attempts for supported orders', async context => {
  const h = recoveryPageHarness();
  context.after(() => h.harness.database.close());
  const dropId = 'a_retired_drop';
  const key = commerceKeys.deliveryOrder(dropId, '1');
  seedCommerceDocuments(h.harness, [
    { key, data: { owner: OWNER, status: 'ready_to_ship', deliveryId: null } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '2'), data: { owner: OWNER, status: 'processing' } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '3'), data: withoutNotificationFields(readyNotificationOrderFields(3)) },
  ]);
  seedReadyNotificationOutbox(h.harness, 3, readyNotificationOrderFields(3));
  seedNotificationOutbox(h.harness, {
    parentPath: key.path, family: 'ready', dropId, generation: crypto.randomUUID(),
    outcome: null, state: 'pending', revision: 1, attemptCount: 0,
    entries: [{ kind: 'buyer_order_received', jobId: crypto.randomUUID(), idempotencyKey: `${dropId}:1:order_received`, state: 'pending' }],
    nextAttemptAtMs: 0, claimId: null, claimExpiresAtMs: null,
    retryUntilMs: Date.now() + 60_000, createdAtMs: 0, updatedAtMs: 0, lastErrorCode: null,
  });
  const page = await h.recover({ cursor: null });
  assert.deepEqual(h.retried, [2, 3]);
  assert.equal(page.nextCursor, null);
});

test('recovery page budget includes prepared probes and ready notification resumes across phases', async () => {
  const h = recoveryPageHarness();
  seedCommerceDocuments(h.harness, [
    { key: commerceKeys.deliveryOrder('card_nft_2', '1'), data: { deliveryId: 1, owner: OWNER, status: 'processing' } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '2'), data: { deliveryId: 2, owner: OWNER, status: 'prepared', createdAt: 1 } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '3'), data: withoutNotificationFields(readyNotificationOrderFields(3, true)) },
  ]);
  seedReadyNotificationOutbox(h.harness, 3, readyNotificationOrderFields(3, true));
  let probes = 0;
  const first = await h.recover({ cursor: null }, {
    hasConfirmedDeliveryRecord: async () => { probes += 1; return false; },
    recordPreparedDeliveryRecoveryMiss: async () => Date.now() + 30_000,
  });
  assert.equal(first.attempted, 1);
  assert.equal(probes, 1);
  assert.deepEqual(h.retried, [1]);
  assert.equal(decodeDeliveryRecoveryCursor(first.nextCursor)?.phase, 'prepared');
  assert.deepEqual(h.queries.map(({ phase, limit }) => ({ phase, limit })), [
    { phase: 'processing', limit: 9 }, { phase: 'prepared', limit: 8 }, { phase: 'ready', limit: 7 },
  ]);
  const second = await h.recover({ cursor: first.nextCursor });
  assert.deepEqual(h.retried, [1, 3]);
  assert.equal(second.nextCursor, null);
});

test('recovery pages skip backoff and leases before probes and reject cursor scope changes', async () => {
  const h = recoveryPageHarness();
  seedCommerceDocuments(h.harness, [
    { key: commerceKeys.deliveryOrder('card_nft_2', '1'), data: {
      deliveryId: 1, owner: OWNER, status: 'prepared', createdAt: Date.now() + 60_000,
    } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '2'), data: {
      deliveryId: 2, owner: OWNER, status: 'processing', receiptRecovery: { leaseExpiresAt: Date.now() + 60_000 },
    } },
  ]);
  const result = await h.recover({ cursor: null }, { hasConfirmedDeliveryRecord: async () => assert.fail('ineligible order was probed') });
  assert.equal(result.attempted, 0);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.results.map((entry) => entry.outcome), ['lease_active', 'not_eligible']);
  const valid = { version: 1 as const, owner: OWNER, dropId: null, force: false, phase: 'processing' as const, path: 'drops/card_nft_2/deliveryOrders/2' };
  for (const body of [
    { cursor: 'invalid' },
    { cursor: encodeDeliveryRecoveryCursor({ ...valid, owner: Keypair.generate().publicKey.toBase58() }) },
    { cursor: encodeDeliveryRecoveryCursor(valid), force: true },
    { cursor: encodeDeliveryRecoveryCursor(valid), dropId: 'card_nft_2' },
    { cursor: null, dropId: 'card_nft_2', deliveryId: 1 },
  ]) {
    await assert.rejects(h.recover(body), (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'invalid-argument');
  }
});

test('receipt API reports notification claim read failures as unavailable without enqueueing', async (context) => {
  let failClaimReads = false;
  let failedReads = 0;
  let queueCalls = 0;
  const native = await nativeDeliveryContext(readyNotificationOrderFields(7), {
    observeCall: (call) => {
      if (failClaimReads && call.method === 'batch' && call.statements.some(({ sql }) =>
        /FROM commerce_notification_outbox/.test(sql))) {
        failedReads += 1;
        throw new Error('D1_ERROR: network connection lost');
      }
    },
  });
  context.after(() => native.harness.database.close());
  failClaimReads = true;
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_ISSUE_PATH, {
      owner: OWNER,
      deliveryId: 7,
      signature: SIGNATURE,
      dropId: 'card_nft_2',
    }),
    env({
      COMMERCE_DB: native.harness.db,
      NOTIFICATION_EMAIL_QUEUE: notificationQueue({
        sendBatch: async () => {
          queueCalls += 1;
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
    }),
    DELIVERY_RECEIPTS_ISSUE_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      issue: async (...args: Parameters<typeof deliveryReceiptTestHooks.issueReceiptsRequest>) => {
        const [body, , requestEnv, commerce] = args;
        const document = await readCommerceRecord(commerce, requireCommerceKey('drops/card_nft_2/deliveryOrders/7'));
        assert.ok(document);
        await publishReadyToShipNotifications({
          context: commerce,
          deliveryId: body.deliveryId,
          key: deliveryOrderKey(document.key.path),
          dropId: body.dropId,
          queue: requestEnv.NOTIFICATION_EMAIL_QUEUE,
        });
        assert.fail('failed notification publication must reject receipt issuance');
      },
    }),
  );
  assert.equal(failedReads, 1);
  assert.equal(queueCalls, 0);
  assert.equal(result.response.status, 503);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'unavailable');
});

test('receipt routes reject methods and strict invalid payloads before service execution', async () => {
  let called = false;
  const method = await handleDeliveryReceiptRequest(
    new Request(`https://api.mons.shop${DELIVERY_RECEIPTS_ISSUE_PATH}`),
    env(),
    DELIVERY_RECEIPTS_ISSUE_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      timeoutMs: Number.NaN,
      nowMs: () => assert.fail('Rejected methods must not read the clock'),
      verifyIdentity: async () => assert.fail('Rejected methods must not authenticate'),
      issue: async () => { called = true; throw new Error('unexpected'); },
    }),
  );
  assert.equal(method.response.status, 405);
  assert.equal(method.response.headers.get('allow'), 'POST, OPTIONS');
  assert.deepEqual(method.metrics, { upstreamCalls: 0, providerDurationMs: 0 });

  const invalid = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_ISSUE_PATH, {
      owner: OWNER,
      deliveryId: 7,
      signature: SIGNATURE,
      dropId: 'card_nft_2',
      extra: true,
    }),
    env(),
    DELIVERY_RECEIPTS_ISSUE_PATH,
    failOnDeferredWork,
    {},
    dependencies({ issue: async () => { called = true; throw new Error('unexpected'); } }),
  );
  assert.equal(invalid.response.status, 400);
  assert.equal((await invalid.response.json() as { error: { code: string } }).error.code, 'invalid-argument');
  assert.equal(called, false);

  for (const body of [
    {
      owner: OWNER,
      deliveryId: 7,
      signature: SIGNATURE,
      dropId: ' CARD_NFT_2 ',
    },
    {
      owner: OWNER,
      deliveryId: 0x1_0000_0000,
      signature: SIGNATURE,
      dropId: 'card_nft_2',
    },
  ]) {
    const noncanonical = await handleDeliveryReceiptRequest(
      request(DELIVERY_RECEIPTS_ISSUE_PATH, body),
      env(),
      DELIVERY_RECEIPTS_ISSUE_PATH,
      failOnDeferredWork,
      {},
      dependencies({ issue: async () => { called = true; throw new Error('unexpected'); } }),
    );
    assert.equal(noncanonical.response.status, 400);
  }
  assert.equal(called, false);
});

test('receipt errors omit internal details from the public envelope', async () => {
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_ISSUE_PATH, {
      owner: OWNER,
      deliveryId: 7,
      signature: SIGNATURE,
      dropId: 'card_nft_2',
    }),
    env(),
    DELIVERY_RECEIPTS_ISSUE_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      issue: async () => {
        throw new DeliveryReceiptError(
          'failed-precondition',
          'Receipt validation failed.',
          { assetId: OWNER, lastLogs: ['sensitive'] },
        );
      },
    }),
  );
  assert.equal(result.response.status, 409);
  assert.deepEqual(await result.response.json(), {
    error: { code: 'failed-precondition', message: 'Receipt validation failed.' },
  });
});

test('malformed 64-byte cosigner secrets remain availability failures', () => {
  const malformed = bs58.encode(new Uint8Array(64).fill(1));
  assert.throws(
    () => decodeCosigner(malformed),
    (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'unavailable',
  );
});

test('read-only commerce rollback is best effort', async () => {
  let authorityReads = 0;
  const harness = createCommerceD1Harness({
    observeStatement: ({ method, sql }) => {
      if (method === 'first' && sql.includes('FROM commerce_runtime_authority')) authorityReads += 1;
    },
  });
  const context = {
    repository: new D1CommerceRepository(harness.db),
    nowMs: Date.now(),
    providerFetch: async () => Response.json({}),
    signal: new AbortController().signal,
  };
  const transaction = await context.repository.begin(context.nowMs);
  authorityReads = 0;
  assert.doesNotThrow(() => transaction.rollback());
  assert.equal(authorityReads, 0);
});

test('existing assignment revalidates paused authority before returning', async () => {
  let harness: ReturnType<typeof createCommerceD1Harness>;
  let armed = false;
  harness = createCommerceD1Harness({
    observeBatchAfterCommit: ({ statements }) => {
      if (
        armed &&
        statements.length === 3 &&
        statements[0].sql.includes('FROM commerce_runtime_authority') &&
        statements.some(({ sql }) => sql.includes('commerce_document_path_revisions')) &&
        statements.some(({ sql }) => sql.includes('FROM commerce_documents'))
      ) {
        armed = false;
        const nowMsSql = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
        harness.database.exec(`INSERT INTO commerce_authority_control_lease VALUES (
          1, '123e4567-e89b-42d3-a456-426614174000', ${nowMsSql}, ${nowMsSql} + 60000
        )`);
        harness.database.exec(`UPDATE commerce_authority_control SET
          authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
          updated_at_ms = ${nowMsSql} WHERE singleton = 1`);
        harness.database.exec('DELETE FROM commerce_authority_control_lease');
      }
    },
  });
  seedCommerceDocument(harness, {
    key: commerceKeys.boxAssignment('drop', 'box'),
    data: { dudeIds: [1] },
  });
  armed = true;
  const assign = assignDudesForBoxes;
  const context = {

    repository: new D1CommerceRepository(harness.db),
    nowMs: 1_700_000_000_000,
    providerFetch: fetch,
    signal: new AbortController().signal,
  } as Parameters<typeof assign>[0];
  const runtime = {
    config: { dropFamily: 'poncho_drifella' },
    dropId: 'drop',
    itemsPerBox: 1,
    maxDudeId: 2,
  } as Parameters<typeof assign>[1];
  await assert.rejects(
    assign(context, runtime, ['box'], () => 0),
    (error: unknown) =>
      error instanceof DeliveryReceiptError && error.code === 'unavailable',
  );
});

test('receipt routes enforce bounded JSON and required runtime configuration', async () => {
  const oversized = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { dropId: 'x'.repeat(5000) }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies(),
  );
  assert.equal(oversized.response.status, 400);

  const unavailable = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env({ HELIUS_API_KEY: '' }),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies(),
  );
  assert.equal(unavailable.response.status, 503);
  assert.equal((await unavailable.response.json() as { error: { code: string } }).error.code, 'unavailable');
});

test('receipt routes map invalid authentication and provider authentication failures', async () => {
  const invalid = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies({ verifyIdentity: async () => { throw new RequestIdentityError('invalid-token'); } }),
  );
  assert.equal(invalid.response.status, 401);
  assert.equal(invalid.authOutcome, 'rejected');

  const provider = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies({ verifyIdentity: async () => { throw new RequestIdentityError('provider-unavailable'); } }),
  );
  assert.equal(provider.response.status, 503);
  assert.equal(provider.authOutcome, 'provider-failure');
});

test('receipt routes authenticate before parsing malformed JSON', async () => {
  let authenticationCalls = 0;
  let clockReads = 0;
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, {}, { body: '{' }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      nowMs: () => {
        clockReads += 1;
        return READY_NOTIFICATION_NOW_MS;
      },
      verifyIdentity: async () => {
        authenticationCalls += 1;
        throw new RequestIdentityError('invalid-token');
      },
    }),
  );
  assert.equal(authenticationCalls, 1);
  assert.equal(clockReads, 1);
  assert.equal(result.response.status, 401);
  assert.equal(result.authOutcome, 'rejected');
  assert.equal(result.response.headers.get('Timing-Allow-Origin'), '*');
  assert.deepEqual(await result.response.json(), {
    error: { code: 'unauthenticated', message: 'Authentication is required.' },
  });
});

test('receipt routes preserve authentication provider timeout responses', async () => {
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies({ verifyIdentity: async () => { throw new RequestIdentityError('provider-timeout'); } }),
  );
  assert.equal(result.response.status, 503);
  assert.equal(result.authOutcome, 'provider-failure');
  assert.equal(result.response.headers.get('Timing-Allow-Origin'), '*');
  assert.deepEqual(await result.response.json(), {
    error: { code: 'unavailable', message: 'Authentication is temporarily unavailable.' },
  });
});

test('receipt route deadline is stable and retryable', async () => {
  const result = await handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    failOnDeferredWork,
    {},
    dependencies({
      timeoutMs: 5,
      verifyIdentity: async (_authorization: unknown, _fetch: unknown, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    }),
  );
  assert.equal(result.response.status, 504);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'deadline-exceeded');
});

test('receipt route deadlines retain exactly one stalled issue or recovery operation', async () => {
  for (const path of [DELIVERY_RECEIPTS_ISSUE_PATH, DELIVERY_RECEIPTS_RECOVER_PATH] as const) {
    const deferred = createDeferredWorkCollector();
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const issueResult = {
      processed: true as const,
      deliveryId: 7,
      receiptsMinted: 3,
      receiptTxs: [SIGNATURE],
      closeDeliveryTx: null,
    };
    const recoverResult = {
      attempted: 0,
      recovered: 0,
      remainingProcessing: 0,
      walletRecovery: { remainingProcessing: 0, nextCheckAt: null },
      results: [],
    };
    const stalled = new Promise<typeof issueResult | typeof recoverResult>((resolve) => {
      release = () => resolve(path === DELIVERY_RECEIPTS_ISSUE_PATH ? issueResult : recoverResult);
    });
    const pending = handleDeliveryReceiptRequest(
      request(path, path === DELIVERY_RECEIPTS_ISSUE_PATH ? {
        owner: OWNER,
        deliveryId: 7,
        signature: SIGNATURE,
        dropId: 'card_nft_2',
      } : { cursor: null }),
      env(),
      path,
      deferred.defer,
      {},
      dependencies({
        timeoutMs: 5,
        issue: async () => {
          markStarted();
          return stalled as Promise<typeof issueResult>;
        },
        recover: async () => {
          markStarted();
          return stalled as Promise<typeof recoverResult>;
        },
      }),
    );

    await started;
    const result = await pending;
    assert.equal(result.response.status, 504);
    assert.equal(deferred.promises.length, 1);
    release();
    await deferred.drain();
    assert.equal(deferred.promises.length, 1);
  }
});

test('receipt route deadlines preserve deferred operation failures', async () => {
  const deferred = createDeferredWorkCollector();
  let rejectOperation!: (error: Error) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pending = handleDeliveryReceiptRequest(
    request(DELIVERY_RECEIPTS_RECOVER_PATH, { cursor: null }),
    env(),
    DELIVERY_RECEIPTS_RECOVER_PATH,
    deferred.defer,
    {},
    dependencies({
      timeoutMs: 5,
      recover: () => new Promise((_resolve, reject) => {
        rejectOperation = reject;
        markStarted();
      }),
    }),
  );
  await started;
  const result = await pending;
  assert.equal(result.response.status, 504);
  assert.equal(deferred.promises.length, 1);
  const failure = new Error('Deferred recovery failed');
  const drained = assert.rejects(deferred.drain(), (error) => error === failure);
  rejectOperation(failure);
  await drained;
});

test('receipt provider body cancellation wins a reader cancellation result', async () => {
  const controller = new AbortController();
  const reason = new Error('client disconnected during provider body');
  let markReading!: () => void;
  const bodyStarted = new Promise<void>((resolve) => { markReading = resolve; });
  const connection = createConnection({
    apiKey: 'test-key',
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        markReading();
        return new Promise(() => {});
      },
    }, { highWaterMark: 0 })),
    signal: controller.signal,
  }, deliveryReceiptTestHooks.runtimeForDrop('card_nft_2'));
  const reading = connection.getSlot();

  await bodyStarted;
  controller.abort(reason);

  await assert.rejects(reading, (error: unknown) => error === reason);
});

test('receipt provider stream failures retain the temporary unavailable message', async () => {
  const streamFailure = new Error('provider stream failed');
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(streamFailure);
    },
  }));
  const connection = createConnection({
    apiKey: 'test-key',
    fetch: async () => response,
    signal: new AbortController().signal,
  }, deliveryReceiptTestHooks.runtimeForDrop('card_nft_2'));

  await assert.rejects(
    connection.getSlot(),
    (error: unknown) =>
      error instanceof DeliveryReceiptError &&
      error.code === 'unavailable' &&
      error.message === 'Receipt provider is temporarily unavailable.',
  );
});

for (const method of ['getAccountInfoAndContext', 'getLatestBlockhashAndContext'] as const) {
  test(`receipt ${method} preserves the domain timeout error`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const connection = createConnection({
      apiKey: 'test-key',
      fetch: async () => new Promise<Response>(() => undefined),
      signal: new AbortController().signal,
    }, deliveryReceiptTestHooks.runtimeForDrop('card_nft_2'));
    const pending = method === 'getAccountInfoAndContext'
      ? connection.getAccountInfoAndContext(PublicKey.default)
      : connection.getLatestBlockhashAndContext('confirmed');
    const rejected = assert.rejects(pending, (error: unknown) =>
      error instanceof DeliveryReceiptError &&
      error.code === 'deadline-exceeded' &&
      error.message === 'Receipt provider request timed out.');
    context.mock.timers.tick(8_000);
    await rejected;
  });

  test(`receipt ${method} preserves exact caller cancellation`, async () => {
    const controller = new AbortController();
    const reason = new Error('receipt caller disconnected');
    const connection = createConnection({
      apiKey: 'test-key',
      fetch: async () => new Promise<Response>(() => undefined),
      signal: controller.signal,
    }, deliveryReceiptTestHooks.runtimeForDrop('card_nft_2'));
    const pending = method === 'getAccountInfoAndContext'
      ? connection.getAccountInfoAndContext(PublicKey.default)
      : connection.getLatestBlockhashAndContext('confirmed');
    const rejected = assert.rejects(pending, (error: unknown) => error === reason);
    controller.abort(reason);
    await rejected;
  });
}

test('receipt wallet binding preserves the error that wins an abort race', async () => {
  const controller = new AbortController();
  const d1Failure = new Error('D1 wallet binding failed first');
  const clientReason = new Error('late client disconnect');
  const statement = {
    bind() {
      return this;
    },
    first() {
      return new Promise((_resolve, reject) => {
        reject(d1Failure);
        controller.abort(clientReason);
      });
    },
  } as unknown as D1PreparedStatement;
  const context = {
    repository: new D1CommerceRepository(createCommerceD1()),
    nowMs: READY_NOTIFICATION_NOW_MS,
    providerFetch: fetch,
    signal: controller.signal,
  } as Parameters<typeof deliveryReceiptTestHooks.loadBoundWallet>[0];

  await assert.rejects(
    deliveryReceiptTestHooks.loadBoundWallet(
      context,
      { prepare: () => statement } as unknown as D1Database,
      'auth-user',
    ),
    (error: unknown) =>
      error instanceof DeliveryReceiptError && error.code === 'unavailable',
  );

  const cancelledController = new AbortController();
  const cancellation = new Error('client disconnected during wallet binding');
  const cancelledStatement = {
    bind() {
      return this;
    },
    first() {
      cancelledController.abort(cancellation);
      return Promise.reject(cancellation);
    },
  } as unknown as D1PreparedStatement;
  await assert.rejects(
    deliveryReceiptTestHooks.loadBoundWallet(
      { ...context, signal: cancelledController.signal },
      { prepare: () => cancelledStatement } as unknown as D1Database,
      'auth-user',
    ),
    (error: unknown) => error === cancellation,
  );
});

test('receipt submission recovery accepts only complete consumed-asset evidence', async () => {
  const pending = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()],
  };
  const account = { owner: PublicKey.default, executable: false, lamports: 1, data: Buffer.alloc(0) };
  const tombstone = { ...account, owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS), data: Buffer.from([0]) };
  for (const { accounts, expected } of [
    { accounts: [null, null], expected: 'confirmed' },
    { accounts: [tombstone, tombstone], expected: 'confirmed' },
    { accounts: [null, tombstone], expected: 'confirmed' },
    { accounts: [null, account], expected: 'unresolved' },
    { accounts: [null, { ...account, data: Buffer.alloc(1) }], expected: 'unresolved' },
    { accounts: [null, { ...tombstone, executable: true }], expected: 'unresolved' },
    { accounts: [null, { ...tombstone, data: Buffer.from([0, 0]) }], expected: 'unresolved' },
    { accounts: [null, { ...tombstone, data: Buffer.from([1]) }], expected: 'unresolved' },
    { accounts: [null, { ...tombstone, data: Buffer.alloc(0) }], expected: 'unresolved' },
  ]) {
    const connection = {
      getMultipleAccountsInfo: async (addresses, config) => {
        assert.deepEqual(addresses.map((address) => address.toBase58()), pending.assetIds);
        assert.deepEqual(config, { commitment: 'confirmed', dataSlice: { offset: 0, length: 2 } });
        return accounts;
      },
      getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [null] }),
      isBlockhashValid: async () => ({ context: { slot: 1 }, value: true }),
    } satisfies Pick<Connection, 'getMultipleAccountsInfo' | 'getSignatureStatuses' | 'isBlockhashValid'>;
    assert.equal(await deliveryReceiptTestHooks.probePendingReceiptSubmission(connection, pending), expected);
  }
  for (const accounts of [[], [null], [null, null, null], Array(2)]) {
    await assert.rejects(deliveryReceiptTestHooks.probePendingReceiptSubmission({
      getMultipleAccountsInfo: async () => accounts,
      getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [null] }),
      isBlockhashValid: async () => assert.fail('incomplete response reached blockhash probe'),
    }, pending), /incomplete asset accounts/);
  }
  assert.equal(await deliveryReceiptTestHooks.probePendingReceiptSubmission({
    getMultipleAccountsInfo: async () => assert.fail('failed signature reached account evidence'),
    getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [{
      slot: 1, confirmations: null, err: { InstructionError: [0, { Custom: 6 }] }, confirmationStatus: 'finalized',
    }] }),
    isBlockhashValid: async () => assert.fail('failed signature reached blockhash probe'),
  }, pending), 'expired');
});

test('receipt confirmation polling accepts rooted legacy signature statuses', async () => {
  for (const confirmations of [null, 2]) {
    let transactionLookups = 0;
    const result = await waitForSignature({
      getSignatureStatuses: async () => ({
        context: { apiVersion: 'test', slot: 1 },
        value: [{ confirmations, err: null, slot: 1 }],
      }),
      getTransaction: async () => {
        transactionLookups += 1;
        return null;
      },
    } as unknown as Connection, SIGNATURE, new AbortController().signal, 100);
    assert.deepEqual(result, { ok: true });
    assert.equal(transactionLookups, 0);
  }
});

test('delivery recovery cancellation stops probes and restores its lease attempt', async () => {
  const recover = deliveryReceiptTestHooks.recoverReceiptsRequest;
  const identity = { kind: 'staff-wallet' as const, wallet: OWNER };

  for (const stage of ['eligibility', 'probe'] as const) {
    const native = await nativeDeliveryContext({
      deliveryId: 7,
      owner: OWNER,
      status: 'prepared',
      receiptRecovery: { preparedProbeCount: 0 },
    });
    const controller = new AbortController();
    const reason = new Error(`${stage} cancelled`);
    native.context.signal = controller.signal;
    await assert.rejects(
      recover(
        { dropId: 'card_nft_2', deliveryId: 7 },
        identity,
        env({ COMMERCE_DB: native.harness.db }),
        native.context,
        { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: controller.signal },
        failOnDeferredWork,
        stage === 'eligibility'
          ? {
              hasConfirmedDeliveryRecord: async () => {
                controller.abort(reason);
                throw reason;
              },
            }
          : {
              hasConfirmedDeliveryRecord: async () => false,
              recordPreparedDeliveryRecoveryMiss: async () => {
                controller.abort(reason);
                throw reason;
              },
            },
      ),
      (error: unknown) => error === reason,
    );
    const stored = await readRecoveryDocument(
      { ...native.context, signal: new AbortController().signal },
      requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
    );
    assert.equal((stored?.data.receiptRecovery as Record<string, unknown>).preparedProbeCount, 0);
  }

  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptRecovery: { attemptCount: 2, lastAttemptAt: 1 },
  });
  const controller = new AbortController();
  const reason = new Error('receipt issue cancelled');
  native.context.signal = controller.signal;
  await assert.rejects(
    recover(
      { dropId: 'card_nft_2', deliveryId: 7 },
      identity,
      env({ COMMERCE_DB: native.harness.db }),
      native.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: controller.signal },
      failOnDeferredWork,
      {
        retryIssueReceipts: async () => {
          controller.abort(reason);
          throw reason;
        },
      },
    ),
    (error: unknown) => error === reason,
  );
  const stored = await readRecoveryDocument(
    { ...native.context, signal: new AbortController().signal },
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  const recovery = stored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal(recovery.leaseExpiresAt, undefined);
  assert.equal(recovery.lastAttemptAt, 1);
  assert.equal(recovery.attemptCount, 2);
  assert.equal(recovery.lastErrorCode, undefined);
  assert.equal(recovery.nextPreparedProbeAt, undefined);

  const issueNative = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptRecovery: { attemptCount: 4, lastAttemptAt: 2 },
  });
  const issueController = new AbortController();
  const issueReason = new Error('direct issue cancelled');
  issueNative.context.signal = issueController.signal;
  await assert.rejects(
    deliveryReceiptTestHooks.issueReceiptsRequest(
      { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: 'card_nft_2' },
      identity,
      env({ COMMERCE_DB: issueNative.harness.db }),
      issueNative.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: issueController.signal },
      failOnDeferredWork,
      {
        retryIssueReceipts: async () => {
          issueController.abort(issueReason);
          throw issueReason;
        },
      },
    ),
    (error: unknown) => error === issueReason,
  );
  const issueStored = await readRecoveryDocument(
    { ...issueNative.context, signal: new AbortController().signal },
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  const issueRecovery = issueStored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal(issueRecovery.leaseExpiresAt, undefined);
  assert.equal(issueRecovery.lastAttemptAt, 2);
  assert.equal(issueRecovery.attemptCount, 4);
  assert.equal(issueRecovery.lastErrorCode, undefined);
});

test('receipt batch cancellation after send preserves its deterministic submission', async () => {
  const controller = new AbortController();
  const reason = new Error('client disconnected after receipt send');
  const signer = Keypair.generate();
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  let preparedSignature = '';
  let submittedSignature = '';

  await assert.rejects(
    deliveryReceiptTestHooks.sendReceiptBatch({
      connection: {
        getLatestBlockhashAndContext: async () => ({
          context: { slot: 1 },
          value: {
            blockhash: Keypair.generate().publicKey.toBase58(),
            lastValidBlockHeight: 123,
          },
        }),
        sendTransaction: async (transaction: { signatures: Uint8Array[] }) => {
          submittedSignature = bs58.encode(transaction.signatures[0]);
          assert.equal(preparedSignature, submittedSignature);
          controller.abort(reason);
          return submittedSignature;
        },
      } as unknown as Parameters<typeof deliveryReceiptTestHooks.sendReceiptBatch>[0]['connection'],
      runtime,
      signer,
      owner: signer.publicKey,
      coreCollection: Keypair.generate().publicKey,
      batch: [{
        asset: Keypair.generate().publicKey,
        kind: 'box',
        refId: 1,
      }],
      signal: controller.signal,
      lifecycle: {
        prepare: async (pending) => { preparedSignature = pending.signature; },
        reconcile: async () => assert.fail('cancelled submission reached reconciliation'),
        settle: async () => assert.fail('cancelled submission was settled'),
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof DeliveryReceiptError);
      assert.equal(error.cause, reason);
      assert.equal((error.details as Record<string, unknown>).signature, submittedSignature);
      assert.equal((error.details as Record<string, unknown>).maybeSubmitted, true);
      return true;
    },
  );
});

test('receipt batch cancellation before broadcast survives a lost settlement acknowledgement', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled before receipt broadcast');
  let armed = false;
  let lostAcknowledgement = false;
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
  }, {
    observeBatchAfterCommit: (observation) => {
      if (!armed || !observation.statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) return;
      armed = false;
      lostAcknowledgement = true;
      throw new Error('lost receipt settlement acknowledgement');
    },
  });
  native.context.signal = controller.signal;
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const signer = Keypair.generate();
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');

  await assert.rejects(
    deliveryReceiptTestHooks.sendReceiptBatch({
      connection: {
        getLatestBlockhashAndContext: async () => ({
          context: { slot: 1 },
          value: {
            blockhash: Keypair.generate().publicKey.toBase58(),
            lastValidBlockHeight: 123,
          },
        }),
        sendTransaction: async () => assert.fail('cancelled receipt reached broadcast'),
      } as unknown as Parameters<typeof deliveryReceiptTestHooks.sendReceiptBatch>[0]['connection'],
      runtime,
      signer,
      owner: signer.publicKey,
      coreCollection: Keypair.generate().publicKey,
      batch: [{
        asset: Keypair.generate().publicKey,
        kind: 'box',
        refId: 1,
      }],
      signal: controller.signal,
      lifecycle: {
        prepare: async (pending) => {
          await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));
          armed = true;
          controller.abort(reason);
        },
        reconcile: async () => assert.fail('cancelled receipt reached reconciliation'),
        settle: (pending, outcome) => settlePendingReceiptSubmission(
          { ...native.context, signal: new AbortController().signal },
          deliveryOrderKey(path),
          pending,
          outcome,
          lease,
          () => deliveryCleanupContext({ ...native.context, signal: new AbortController().signal }),
        ),
      },
    }),
    (error) => error === reason,
  );

  const stored = await readRecoveryDocument(
    { ...native.context, signal: new AbortController().signal },
    requireCommerceKey(path),
  );
  assert.equal(lostAcknowledgement, true);
  assert.equal((stored?.data.receiptRecovery as Record<string, unknown>).pendingSubmission, undefined);
  assert.equal(stored?.data.receiptTxs, undefined);
});

test('receipt batch keeps write-ahead state when D1 promotion fails after confirmation', async () => {
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
  });
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const signer = Keypair.generate();
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  const persistenceError = new Error('D1 promotion failed');
  let submittedSignature = '';

  await assert.rejects(
    deliveryReceiptTestHooks.sendReceiptBatch({
      connection: {
        getLatestBlockhashAndContext: async () => ({
          context: { slot: 1 },
          value: {
            blockhash: Keypair.generate().publicKey.toBase58(),
            lastValidBlockHeight: 123,
          },
        }),
        sendTransaction: async (transaction: { signatures: Uint8Array[] }) => {
          submittedSignature = bs58.encode(transaction.signatures[0]);
          return submittedSignature;
        },
        getSignatureStatuses: async () => ({
          context: { apiVersion: 'test', slot: 1 },
          value: [{ confirmationStatus: 'confirmed', confirmations: 1, err: null, slot: 1 }],
        }),
      } as unknown as Parameters<typeof deliveryReceiptTestHooks.sendReceiptBatch>[0]['connection'],
      runtime,
      signer,
      owner: signer.publicKey,
      coreCollection: Keypair.generate().publicKey,
      batch: [{
        asset: Keypair.generate().publicKey,
        kind: 'box',
        refId: 1,
      }],
      signal: native.context.signal,
      lifecycle: {
        prepare: (pending) => persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context)),
        reconcile: async () => assert.fail('confirmed submission reached reconciliation'),
        settle: async (_pending, outcome) => {
          assert.equal(outcome, 'confirmed');
          throw persistenceError;
        },
      },
    }),
    (error) => error === persistenceError,
  );

  const stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
  const recovery = stored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal((recovery.pendingSubmission as Record<string, unknown>).signature, submittedSignature);
  assert.equal(stored?.data.receiptTxs, undefined);
});

test('receipt batch never promotes a failed signature from missing account evidence', async () => {
  const controller = new AbortController();
  const stop = new Error('stop after definitive settlement');
  const signer = Keypair.generate();
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  const settled: string[] = [];

  await assert.rejects(
    deliveryReceiptTestHooks.sendReceiptBatch({
      connection: {
        getLatestBlockhashAndContext: async () => ({
          context: { slot: 1 },
          value: {
            blockhash: Keypair.generate().publicKey.toBase58(),
            lastValidBlockHeight: 123,
          },
        }),
        sendTransaction: async () => SIGNATURE,
        getSignatureStatuses: async () => ({
          context: { apiVersion: 'test', slot: 1 },
          value: [{ confirmationStatus: null, confirmations: null, err: { InstructionError: [0, 'Custom'] }, slot: 1 }],
        }),
        getTransaction: async () => ({ meta: { err: { InstructionError: [0, 'Custom'] }, logMessages: [] } }),
        getMultipleAccountsInfo: async () => assert.fail('failed signature reached account evidence'),
      } as unknown as Parameters<typeof deliveryReceiptTestHooks.sendReceiptBatch>[0]['connection'],
      runtime,
      signer,
      owner: signer.publicKey,
      coreCollection: Keypair.generate().publicKey,
      batch: [{
        asset: Keypair.generate().publicKey,
        kind: 'box',
        refId: 1,
      }],
      signal: controller.signal,
      lifecycle: {
        prepare: async () => undefined,
        reconcile: async () => assert.fail('failed signature reached reconciliation'),
        settle: async (_pending, outcome) => {
          settled.push(outcome);
          controller.abort(stop);
        },
      },
    }),
    (error) => error === stop,
  );
  assert.deepEqual(settled, ['expired']);
});

test('ambiguous receipt cancellation keeps its lease and unrelated errors win abort races', async () => {
  const identity = { kind: 'staff-wallet' as const, wallet: OWNER };
  const ambiguousNative = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptRecovery: { attemptCount: 2, lastAttemptAt: 1 },
  });
  const ambiguousController = new AbortController();
  const ambiguousReason = new Error('receipt submission disconnected');
  ambiguousNative.context.signal = ambiguousController.signal;
  ambiguousNative.context.nowMs = Date.now();
  const ambiguousError = new DeliveryReceiptError(
    'aborted',
    'Receipt submission status is unknown.',
    { signature: SIGNATURE, maybeSubmitted: true },
  );
  Object.defineProperty(ambiguousError, 'cause', { value: ambiguousReason });
  const pendingSubmission = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };

  await assert.rejects(
    deliveryReceiptTestHooks.issueReceiptsRequest(
      { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: 'card_nft_2' },
      identity,
      env({ COMMERCE_DB: ambiguousNative.harness.db }),
      ambiguousNative.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: ambiguousController.signal },
      failOnDeferredWork,
      {
        retryIssueReceipts: async ({ access }) => {
          if (access.kind !== 'leased') assert.fail('expected leased receipt issuance');
          await persistPendingReceiptSubmission(
            ambiguousNative.context,
            deliveryOrderKey('drops/card_nft_2/deliveryOrders/7'),
            pendingSubmission,
            access.lease,
            () => deliveryCleanupContext(ambiguousNative.context),
          );
          ambiguousController.abort(ambiguousReason);
          throw ambiguousError;
        },
      },
    ),
    (error) => error === ambiguousReason,
  );
  const ambiguousStored = await readRecoveryDocument(
    { ...ambiguousNative.context, signal: new AbortController().signal },
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  const ambiguousRecovery = ambiguousStored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal(Number(ambiguousRecovery.leaseExpiresAt) > Date.now() + 3 * 60_000, true);
  assert.equal(ambiguousRecovery.attemptCount, 3);
  assert.deepEqual(ambiguousRecovery.pendingSubmission, pendingSubmission);

  const domainNative = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptRecovery: { attemptCount: 4, lastAttemptAt: 2 },
  });
  const domainController = new AbortController();
  const domainReason = new Error('late disconnect');
  const domainError = new DeliveryReceiptError(
    'deadline-exceeded',
    'Provider deadline won.',
  );
  domainNative.context.signal = domainController.signal;
  await assert.rejects(
    deliveryReceiptTestHooks.issueReceiptsRequest(
      { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: 'card_nft_2' },
      identity,
      env({ COMMERCE_DB: domainNative.harness.db }),
      domainNative.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: domainController.signal },
      failOnDeferredWork,
      {
        retryIssueReceipts: async () => {
          domainController.abort(domainReason);
          throw domainError;
        },
      },
    ),
    (error) => error === domainError,
  );
  const domainStored = await readRecoveryDocument(
    { ...domainNative.context, signal: new AbortController().signal },
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  const domainRecovery = domainStored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal(domainRecovery.leaseExpiresAt, undefined);
  assert.equal(domainRecovery.attemptCount, 5);
  assert.equal(domainRecovery.lastErrorCode, 'deadline-exceeded');
});

test('settled receipt submission cancellation restores the owning recovery lease', async () => {
  const identity = { kind: 'staff-wallet' as const, wallet: OWNER };
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptRecovery: { attemptCount: 2, lastAttemptAt: 1 },
  });
  const controller = new AbortController();
  const reason = new Error('cancelled after receipt settlement');
  native.context.signal = controller.signal;
  native.context.nowMs = Date.now();
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const pending = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };

  await assert.rejects(
    deliveryReceiptTestHooks.issueReceiptsRequest(
      { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: 'card_nft_2' },
      identity,
      env({ COMMERCE_DB: native.harness.db }),
      native.context,
      { apiKey: 'helius', fetch: async () => assert.fail('unexpected fetch'), signal: controller.signal },
      failOnDeferredWork,
      {
        retryIssueReceipts: async ({ access }) => {
          if (access.kind !== 'leased') assert.fail('expected leased receipt issuance');
          await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, access.lease, () => deliveryCleanupContext(native.context));
          await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', access.lease, () => deliveryCleanupContext(native.context));
          controller.abort(reason);
          throw reason;
        },
      },
    ),
    (error) => error === reason,
  );

  const stored = await readRecoveryDocument(
    { ...native.context, signal: new AbortController().signal },
    requireCommerceKey(path),
  );
  const recovery = stored?.data.receiptRecovery as Record<string, unknown>;
  assert.equal(recovery.leaseExpiresAt, undefined);
  assert.equal(recovery.lastAttemptAt, 1);
  assert.equal(recovery.attemptCount, 2);
  assert.deepEqual(stored?.data.receiptTxs, [SIGNATURE]);
  assert.equal(recovery.pendingSubmission, undefined);
});

test('native assignment consumes explicitly initialized default inventory', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const assign = assignDudesForBoxes;
  const context = {

    repository,
    nowMs: 1_700_000_000_000,
    providerFetch: fetch,
    signal: new AbortController().signal,
  } as Parameters<typeof assign>[0];
  const runtime = {
    config: { dropFamily: 'poncho_drifella' },
    dropId: 'drop',
    itemsPerBox: 1,
    maxDudeId: 2,
  } as Parameters<typeof assign>[1];
  initializeCommerceInventory(harness, { ...runtime, dropFamily: runtime.config.dropFamily });

  assert.deepEqual(await assign(context, runtime, ['box'], () => 0), [[1]]);
  assert.deepEqual(availableCommerceDudeIds(harness, 'drop'), [2]);
  assert.equal(await repository.get(commerceKeys.dudePool('drop')), null);
  assert.deepEqual((await repository.get(commerceKeys.boxAssignment('drop', 'box')))?.data.dudeIds, [1]);
});

test('native assignment preserves exact cancellation reasons', async () => {
  const assign = assignDudesForBoxes;
  const controller = new AbortController();
  const reason = new Error('assignment cancelled');
  controller.abort(reason);
  const context = {
    repository: new D1CommerceRepository({} as D1Database),
    nowMs: 1_700_000_000_000,
    providerFetch: fetch,
    signal: controller.signal,
  } as Parameters<typeof assign>[0];
  const runtime = {
    config: { dropFamily: 'poncho_drifella' },
    dropId: 'drop',
    itemsPerBox: 1,
    maxDudeId: 2,
  } as Parameters<typeof assign>[1];

  await assert.rejects(
    assign(context, runtime, ['box'], () => 0),
    (error) => error === reason,
  );
});

test('stored assignment validation rejects malformed or duplicate ids', () => {
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  assert.throws(
    () => deliveryReceiptTestHooks.normalizeAssignedDudeIds([1, 1, 2], runtime, OWNER),
    /Stored figure assignment is invalid/,
  );
  const valid = Array.from({ length: runtime.itemsPerBox }, (_, index) => index + 1);
  assert.deepEqual(deliveryReceiptTestHooks.normalizeAssignedDudeIds(valid, runtime, OWNER), valid);
});

test('stored delivery item ids reject malformed subsets and duplicates', () => {
  const first = Keypair.generate().publicKey.toBase58();
  const second = Keypair.generate().publicKey.toBase58();
  assert.deepEqual(parseDeliveryOrderReceiptView({ itemIds: [first, second] }).itemIds, [first, second]);
  assert.throws(
    () => parseDeliveryOrderReceiptView({ itemIds: [first, 'invalid'] }).itemIds,
    /invalid itemIds/,
  );
  assert.throws(
    () => parseDeliveryOrderReceiptView({ itemIds: [first, first] }).itemIds,
    /duplicate itemIds/,
  );
});

test('receipt issuance rejects committed on-chain configuration drift', async () => {
  const signer = Keypair.generate();
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  let maxSupply = runtime.maxSupply;
  const connection = {
    async getMultipleAccountsInfo() {
      return [
        {
          data: Buffer.concat([Buffer.from([5]), Buffer.alloc(48)]),
          owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS),
        },
        {
          data: configData(signer, runtime.dropId, maxSupply),
          owner: runtime.boxMinterProgramId,
        },
      ];
    },
  } as unknown as Connection;
  await assert.doesNotReject(fetchOnchainConfig(connection, runtime));
  maxSupply += 1;
  await assert.rejects(fetchOnchainConfig(connection, runtime), /does not match/);
});

test('secure random assignment indices stay within the requested range', () => {
  for (let index = 0; index < 100; index += 1) {
    const value = secureRandomInt(7);
    assert.equal(Number.isInteger(value), true);
    assert.equal(value >= 0 && value < 7, true);
  }
  const claimCodeRange = 10 ** IRL_CLAIM_CODE_DIGITS;
  for (let index = 0; index < 100; index += 1) {
    const value = secureRandomInt(claimCodeRange);
    assert.equal(Number.isInteger(value), true);
    assert.equal(value >= 0 && value < claimCodeRange, true);
  }
  assert.throws(() => secureRandomInt(0), /range is invalid/);
});

test('receipt batches shrink after transient retries are exhausted', () => {
  const error = new deliveryReceiptTestHooks.ReceiptBatchRetryExhaustedError(new Error('account in use'));
  assert.equal(deliveryReceiptTestHooks.shouldShrinkReceiptBatch(error), true);
});

test('delivery record decoding validates discriminator, payer, fee, and item count', () => {
  const payer = Keypair.generate().publicKey;
  const data = Buffer.alloc(50);
  Buffer.from('2b0f869afad50393', 'hex').copy(data, 0);
  payer.toBuffer().copy(data, 8);
  data.writeBigUInt64LE(1234n, 40);
  data.writeUInt16LE(3, 48);
  const decoded = deliveryReceiptTestHooks.decodeDeliveryRecord(data);
  assert.equal(decoded.payer.toBase58(), payer.toBase58());
  assert.equal(decoded.deliveryFeeLamports, 1234);
  assert.equal(decoded.itemCount, 3);
  assert.throws(() => deliveryReceiptTestHooks.decodeDeliveryRecord(Buffer.alloc(50)), /invalid/);

  const owner = new PublicKey(OWNER);
  const other = Keypair.generate().publicKey;
  assert.doesNotThrow(() => deliveryReceiptTestHooks.assertDeliveryPayers(OWNER, owner, owner));
  assert.throws(() => deliveryReceiptTestHooks.assertDeliveryPayers(OWNER, other, owner), /fee payer/);
  assert.throws(() => deliveryReceiptTestHooks.assertDeliveryPayers(OWNER, owner, other), /Delivery payer/);

  assert.doesNotThrow(() => deliveryReceiptTestHooks.assertDeliverArgsMatchOrder({
    decoded: { deliveryId: 7, feeLamports: 1234, deliveryBump: 255 },
    deliveryId: 7,
    expectedDeliveryBump: 255,
    order: parseDeliveryOrderReceiptView({ deliveryLamports: 1234 }),
  }));
  assert.doesNotThrow(() => deliveryReceiptTestHooks.assertDeliverArgsMatchOrder({
    decoded: { deliveryId: 7, feeLamports: 1234, deliveryBump: 255 },
    deliveryId: 7,
    expectedDeliveryBump: 255,
    order: parseDeliveryOrderReceiptView({ shippingLamports: 1234 }),
  }));
  assert.throws(() => deliveryReceiptTestHooks.assertDeliverArgsMatchOrder({
    decoded: { deliveryId: 7, feeLamports: 1, deliveryBump: 255 },
    deliveryId: 7,
    expectedDeliveryBump: 255,
    order: parseDeliveryOrderReceiptView({ deliveryLamports: 1234 }),
  }), /Delivery fee mismatch/);
  assert.throws(() => deliveryReceiptTestHooks.assertDeliverArgsMatchOrder({
    decoded: { deliveryId: 7, feeLamports: 1234, deliveryBump: 1 },
    deliveryId: 7,
    expectedDeliveryBump: 255,
    order: parseDeliveryOrderReceiptView({ deliveryLamports: 1234 }),
  }), /Delivery PDA bump mismatch/);
});

function mockDeliveryTransaction(
  context: TestContext,
  runtime: ReturnType<typeof deliveryReceiptTestHooks.runtimeForDrop>,
  signer: Keypair,
  asset: PublicKey | PublicKey[],
  beforeVerification: () => Promise<'valid' | 'missing'> = async () => 'valid',
) {
  const owner = new PublicKey(OWNER);
  const [deliveryPda, deliveryBump] = deriveDeliveryPda(runtime, 7);
  const message = new TransactionMessage({
    payerKey: owner,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [new TransactionInstruction({
      programId: runtime.boxMinterProgramId,
      keys: [runtime.boxMinterConfigPda, signer.publicKey, owner, PublicKey.default,
        runtime.collectionMint, PublicKey.default, PublicKey.default, PublicKey.default, deliveryPda,
        ...(Array.isArray(asset) ? asset : [asset])]
        .map((pubkey) => ({ pubkey, isSigner: pubkey.equals(owner), isWritable: true })),
      data: Buffer.concat([Buffer.from('fa83de39d3e5d193', 'hex'), u32LE(7), u64LE(10n), Buffer.from([deliveryBump])]),
    })],
  }).compileToV0Message();
  const transaction: VersionedTransactionResponse = {
    slot: 1, blockTime: null, version: 0,
    meta: { err: null, fee: 0, preBalances: [], postBalances: [], innerInstructions: [], loadedAddresses: { readonly: [], writable: [] } },
    transaction: { message, signatures: [SIGNATURE] },
  };
  context.mock.method(Connection.prototype, 'getTransaction', async () =>
    await beforeVerification() === 'valid' ? transaction : null);
  return deliveryPda;
}

function mockVerifiedReceiptProvider(
  context: TestContext,
  signer: Keypair,
  asset: PublicKey | PublicKey[],
  beforeVerification: () => Promise<'valid' | 'missing'>,
) {
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  mockDeliveryTransaction(context, runtime, signer, asset, beforeVerification);
  context.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async (keys: PublicKey[]) => {
    if (!keys[0].equals(runtime.collectionMint)) return keys.map(() => null);
    assert.equal(keys[0].toBase58(), runtime.collectionMint.toBase58());
    return [
      { data: Buffer.concat([Buffer.from([5]), Buffer.alloc(48)]), owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS), executable: false, lamports: 1, rentEpoch: 0 },
      { data: configData(signer, runtime.dropId), owner: runtime.boxMinterProgramId, executable: false, lamports: 1, rentEpoch: 0 },
    ];
  });
  context.mock.method(Connection.prototype, 'getAccountInfoAndContext', async () => ({ context: { slot: 1 }, value: null }));
  context.mock.method(Connection.prototype, 'sendTransaction', async () => assert.fail('already-burned receipt assets must not be submitted again'));
}

async function legacyReceiptHarness(status: unknown = 'legacy-complete') {
  const asset = Keypair.generate().publicKey;
  const signer = Keypair.generate();
  const native = await nativeDeliveryContext({
    deliveryId: 7, owner: OWNER, status: status as string, deliveryLamports: 10,
    itemIds: [asset.toBase58()], items: [], source: 'admin_irl_redeem', adminTargetKind: 'card_receipt',
  });
  native.context.nowMs = Date.now();
  const deferred = createDeferredWorkCollector();
  const provider = { apiKey: 'test-key', fetch: async () => assert.fail('unexpected provider HTTP'), signal: native.context.signal };
  const environment = env({ COMMERCE_DB: native.harness.db, COSIGNER_SECRET: bs58.encode(signer.secretKey) });
  return {
    ...native, asset, signer, deferred,
    issue: () => deliveryReceiptTestHooks.issueReceiptsRequest(
      { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: 'card_nft_2' },
      { kind: 'staff-wallet', wallet: OWNER }, environment, native.context, provider, deferred.defer,
    ),
  };
}

test('verified receipt issuance publishes claims in shipment order for boxes only', async t => {
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  const signer = Keypair.generate();
  const assets = Array.from({ length: 3 }, () => Keypair.generate().publicKey);
  const itemIds = assets.map(asset => asset.toBase58());
  const { context, harness } = await nativeDeliveryContext({
    deliveryId: 7, owner: OWNER, status: 'prepared', deliveryLamports: 10, itemIds,
    items: [
      { kind: 'box', assetId: itemIds[0], refId: 9 },
      { kind: 'dude', assetId: itemIds[1], refId: 1 },
      { kind: 'box', assetId: itemIds[2], refId: 3 },
    ],
  });
  t.after(() => harness.database.close());
  context.nowMs = Date.now();
  initializeCommerceInventory(harness, { ...runtime, dropFamily: runtime.config.dropFamily, available: [2, 3, 4, 5, 6, 7] });
  mockVerifiedReceiptProvider(t, signer, assets, async () => 'valid');
  const deferred = createDeferredWorkCollector();
  const result = await deliveryReceiptTestHooks.issueReceiptsRequest(
    { owner: OWNER, deliveryId: 7, signature: SIGNATURE, dropId: runtime.dropId },
    { kind: 'staff-wallet', wallet: OWNER }, env({ COMMERCE_DB: harness.db, COSIGNER_SECRET: bs58.encode(signer.secretKey) }),
    context, { apiKey: 'test-key', fetch: context.providerFetch, signal: context.signal }, deferred.defer,
  );
  await deferred.drain();
  assert.equal(result.receiptsMinted, 3);
  const order = await context.repository.get(commerceKeys.deliveryOrder(runtime.dropId, '7'));
  assert.equal(order?.data.status, 'ready_to_ship');
  const stored = order?.data.irlClaims;
  assert.ok(Array.isArray(stored));
  const claims = stored.map(claim => {
    assert.ok(claim && typeof claim === 'object' && !Array.isArray(claim) && Array.isArray(claim.dudeIds));
    return { boxId: claim.boxId, boxAssetId: claim.boxAssetId, dudeIds: claim.dudeIds };
  });
  assert.deepEqual(claims.map(claim => [claim.boxId, claim.boxAssetId]), [[9, itemIds[0]], [3, itemIds[2]]]);
  assert.deepEqual(claims.flatMap(claim => claim.dudeIds).sort(), [2, 3, 4, 5, 6, 7]);
  assert.equal(await context.repository.get(commerceKeys.boxAssignment(runtime.dropId, itemIds[1])), null);
});

test('legacy direct issuance verifies before claiming and rejects stale verification snapshots', async (context) => {
  for (const mutation of ['missing-signature', 'parent', 'recovery'] as const) {
    await context.test(mutation, async (t) => {
      const h = await legacyReceiptHarness();
      t.after(() => h.harness.database.close());
      const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
      const before = await readDeliveryRecovery(h.context, key);
      mockVerifiedReceiptProvider(t, h.signer, h.asset, async () => {
        if (mutation === 'missing-signature') return 'missing';
        await h.context.repository.run(h.context.nowMs, async (unit) => {
          const snapshot = await unit.getRecoverySnapshot(key);
          assert.ok(snapshot);
          if (mutation === 'parent') await unit.update(key, { deliveryLamports: 11 });
          else unit.stageRecovery(advanceDeliveryRecovery(snapshot.state, { journal: { lastErrorMessage: 'changed while verifying' } }, h.context.nowMs));
        });
        return 'valid';
      });
      await assert.rejects(h.issue(), (error: unknown) => error instanceof DeliveryReceiptError &&
        error.code === (mutation === 'missing-signature' ? 'failed-precondition' : 'aborted'));
      const after = await readDeliveryRecovery(h.context, key);
      assert.equal(after?.state.leaseId, null);
      assert.equal(after?.order.data.status, 'legacy-complete');
      if (mutation === 'missing-signature') assert.deepEqual(after, before);
      await h.deferred.drain();
    });
  }
});

test('concurrent verified legacy issuance admits one owned attempt', async (t) => {
  const h = await legacyReceiptHarness();
  t.after(() => h.harness.database.close());
  let waiting = 0;
  let release!: () => void;
  const verified = new Promise<void>((resolve) => { release = resolve; });
  mockVerifiedReceiptProvider(t, h.signer, h.asset, async () => {
    waiting += 1;
    if (waiting === 2) release();
    await verified;
    return 'valid';
  });
  const results = await Promise.allSettled([h.issue(), h.issue()]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected');
  assert.ok(rejected.reason instanceof DeliveryReceiptError && rejected.reason.code === 'aborted');
  const after = await readDeliveryRecovery(h.context, deliveryOrderKey('drops/card_nft_2/deliveryOrders/7'));
  assert.equal(after?.order.data.status, 'ready_to_ship');
  assert.equal(after?.state.leaseId, null);
  assert.equal((after?.order.data.receiptRecovery as Record<string, unknown>).attemptCount, 1);
  await h.deferred.drain();
});

test('ready direct issuance resumes without acquiring or starting a new receipt attempt', async (t) => {
  const h = await legacyReceiptHarness('ready_to_ship');
  t.after(() => h.harness.database.close());
  mockVerifiedReceiptProvider(t, h.signer, h.asset, async () => assert.fail('ready order must not verify a new receipt issuance'));
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const before = await readDeliveryRecovery(h.context, key);
  assert.equal((await h.issue()).processed, true);
  assert.deepEqual(await readDeliveryRecovery(h.context, key), before);
  await h.deferred.drain();
});

for (const spec of SOLANA_RETIRED_PROGRAMS) {
  const { dropId } = spec;
  const runtime = deliveryReceiptTestHooks.runtimeForDrop(dropId);
  const legacy = {
    ...runtime,
    boxMinterProgramId: new PublicKey(spec.legacyProgramId),
    boxMinterConfigPda: new PublicKey(spec.legacyConfig),
  };
  const data = Buffer.concat([Buffer.from('2b0f869afad50393', 'hex'), new PublicKey(OWNER).toBuffer(), u64LE(10n), Buffer.from([1, 0])]);
  const historicalRecord = { data, owner: legacy.boxMinterProgramId };
  const currentRecord = { data, owner: runtime.boxMinterProgramId };

  function lineageHarness(t: TestContext, status: 'prepared' | 'ready_to_ship') {
    const harness = createCommerceD1Harness();
    t.after(() => harness.database.close());
    const signer = Keypair.generate();
    const asset = Keypair.generate().publicKey;
    const key = commerceKeys.deliveryOrder(dropId, '7');
    seedCommerceDocument(harness, {
      key,
      data: {
        dropId, deliveryId: 7, owner: OWNER, status, deliveryLamports: 10,
        itemIds: [asset.toBase58()], items: [], source: 'admin_irl_redeem',
      },
    });
    const deferred = createDeferredWorkCollector();
    const signal = new AbortController().signal;
    const providerFetch = async () => assert.fail('unexpected provider fetch');
    const repository = new D1CommerceRepository(harness.db);
    const args = [
      { kind: 'staff-wallet', wallet: OWNER }, env({ COMMERCE_DB: harness.db, COSIGNER_SECRET: bs58.encode(signer.secretKey) }),
      { repository, signal, nowMs: Date.now(), providerFetch }, { apiKey: 'test-key', fetch: providerFetch, signal }, deferred.defer,
    ] as const;
    const configAccounts = [
      { data: Buffer.concat([Buffer.from([5]), Buffer.alloc(48)]), owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS) },
      { data: configData(signer, dropId), owner: runtime.boxMinterProgramId },
    ];
    return {
      signer, asset, configAccounts, deferred,
      order: async () => (await repository.get(key))?.data,
      issue: () => deliveryReceiptTestHooks.issueReceiptsRequest({ dropId, deliveryId: 7, owner: OWNER, signature: SIGNATURE }, ...args),
      recover: (force = false) => deliveryReceiptTestHooks.recoverReceiptsRequest({ dropId, deliveryId: 7, force }, ...args),
    };
  }

  test(`${dropId} interrupted issuance retries only the delivery PDA proved by signature`, async (t) => {
    const { signer, asset, configAccounts, issue, recover, order, deferred } = lineageHarness(t, 'prepared');
    const historicalPda = mockDeliveryTransaction(t, legacy, signer, asset);
    let interrupted = false;
    t.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async (keys: PublicKey[]) => {
      if (keys[0].equals(runtime.collectionMint)) return configAccounts;
      if (!keys[0].equals(asset)) return [currentRecord, historicalRecord];
      if (interrupted) return [null];
      interrupted = true;
      throw new Error('interrupted asset read');
    });
    const probes: PublicKey[] = [];
    t.mock.method(Connection.prototype, 'getAccountInfoAndContext', async (pda: PublicKey) => {
      probes.push(pda);
      return { context: { slot: 1 }, value: historicalRecord };
    });
    await assert.rejects(issue(), /interrupted asset read/);
    const processing = await order();
    assert.equal(processing?.status, 'processing');
    assert.equal(processing.deliverySignature, SIGNATURE);
    assert.equal(processing.deliveryPda, historicalPda.toBase58());
    assert.equal((await recover(true)).recovered, 1);
    assert.deepEqual(probes, [historicalPda]);
    assert.equal((await order())?.status, 'ready_to_ship');
    await deferred.drain();
  });

  for (const lineage of ['current', 'historical', 'unknown'] as const) {
    test(`${dropId} ready retry with ${lineage} lineage only closes a verified current PDA`, async (t) => {
      const { asset, configAccounts, recover, order, deferred } = lineageHarness(t, lineage === 'unknown' ? 'ready_to_ship' : 'prepared');
      const reads: unknown[] = [];
      const closeProbes: string[] = [];
      t.mock.method(Connection.prototype, 'getAccountInfoAndContext', async (pda: PublicKey) => {
        closeProbes.push(pda.toBase58());
        if (closeProbes.length === 1) throw new Error('interrupted close');
        return { context: { slot: 1 }, value: null };
      });
      let verifiedPda: string | undefined;
      t.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async (keys: PublicKey[], config: unknown) => {
        if (keys[0].equals(runtime.collectionMint)) return configAccounts;
        if (keys[0].equals(asset)) return [null];
        reads.push(config);
        verifiedPda = keys[lineage === 'current' ? 0 : 1].toBase58();
        return lineage === 'current' ? [currentRecord, null] : [null, historicalRecord];
      });
      assert.equal((await recover()).recovered, 1);
      assert.equal((await order())?.deliveryPda, verifiedPda);
      assert.deepEqual(closeProbes, lineage === 'current' ? [verifiedPda] : []);
      assert.equal((await recover()).results[0].statusBefore, 'ready_to_ship');
      assert.deepEqual(reads, lineage === 'unknown' ? [] : [{ commitment: 'confirmed', dataSlice: { offset: 0, length: 0 } }, { commitment: 'confirmed' }]);
      assert.deepEqual(closeProbes, lineage === 'current' ? [verifiedPda, verifiedPda] : []);
      await deferred.drain();
    });
  }
}

test('leased receipt issuance rejects a parent changed during signature verification', async (t) => {
  const h = await legacyReceiptHarness('processing');
  t.after(() => h.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  mockVerifiedReceiptProvider(t, h.signer, h.asset, async () => {
    await h.context.repository.run(h.context.nowMs, async (unit) => {
      await unit.get(key);
      await unit.update(key, { deliveryLamports: 11 });
    });
    return 'valid';
  });
  await assert.rejects(h.issue(), (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'aborted');
  const after = await readDeliveryRecovery(h.context, key);
  assert.equal(after?.order.data.deliveryLamports, 11);
  assert.equal(after?.order.data.status, 'processing');
  assert.equal(after?.state.leaseId, null);
  assert.equal((after?.order.data.receiptRecovery as Record<string, unknown>).lastErrorCode, 'aborted');
  await h.deferred.drain();
});

test('receipt item selection skips only absent assets and exact Core tombstones', () => {
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  const asset = Keypair.generate().publicKey.toBase58();
  const order = parseDeliveryOrderReceiptView({ items: [{ assetId: asset, kind: 'dude', refId: 9649 }] });
  const tombstone = {
    owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS), executable: false, lamports: 1, data: Buffer.from([0]),
  };
  for (const consumed of [null, tombstone]) {
    assert.deepEqual(deliveryReceiptTestHooks.pendingReceiptItems(order, [asset], [consumed], runtime), []);
  }
  for (const present of [
    { ...tombstone, owner: PublicKey.default },
    { ...tombstone, executable: true },
    { ...tombstone, data: Buffer.alloc(0) },
    { ...tombstone, data: Buffer.from([0, 0]) },
    { ...tombstone, data: Buffer.from([1]) },
    { ...tombstone, data: Buffer.from([1, 0]) },
  ]) {
    assert.deepEqual(deliveryReceiptTestHooks.pendingReceiptItems(order, [asset], [present], runtime).map(item => item.assetId), [asset]);
  }
  assert.throws(() => deliveryReceiptTestHooks.pendingReceiptItems(order, [asset], [], runtime), /incomplete asset accounts/);
});

async function partialReceiptRecoveryHarness(t: TestContext) {
  const signer = Keypair.generate();
  const assets = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
  const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
  const [deliveryPda] = deriveDeliveryPda(runtime, 7);
  const native = await nativeDeliveryContext({
    dropId: runtime.dropId, deliveryId: 7, owner: OWNER, status: 'processing', deliveryLamports: 10,
    deliveryPda: deliveryPda.toBase58(), receiptTxs: [SIGNATURE],
    itemIds: assets.map(asset => asset.toBase58()),
    items: assets.map((asset, index) => ({ assetId: asset.toBase58(), kind: 'dude', refId: 9646 + index })),
  });
  t.after(() => native.harness.database.close());
  native.context.nowMs = Date.now();
  const deferred = createDeferredWorkCollector();
  const environment = env({ COMMERCE_DB: native.harness.db, COSIGNER_SECRET: bs58.encode(signer.secretKey) });
  const provider = { apiKey: 'test-key', fetch: async () => assert.fail('unexpected provider HTTP'), signal: native.context.signal };
  const coreOwner = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
  const account = (data: Buffer, owner = coreOwner) => ({ data, owner, executable: false, lamports: 1, rentEpoch: 0 });
  const sent: VersionedTransaction[] = [];
  let fourthBurned = false;
  let closed = false;
  let beforeAssetRead: (() => Promise<void>) | undefined;
  t.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async (keys: PublicKey[], config: unknown) => {
    if (keys[0].equals(runtime.collectionMint)) {
      return [account(Buffer.concat([Buffer.from([5]), Buffer.alloc(48)])), account(configData(signer, runtime.dropId), runtime.boxMinterProgramId)];
    }
    assert.deepEqual(config, { commitment: 'confirmed', dataSlice: { offset: 0, length: 2 } });
    await beforeAssetRead?.();
    return keys.map(key => {
      const index = assets.findIndex(asset => asset.equals(key));
      assert.notEqual(index, -1);
      return account(index < 3 || fourthBurned ? Buffer.from([0]) : Buffer.from([1, 0]));
    });
  });
  t.mock.method(Connection.prototype, 'getAccountInfoAndContext', async (key: PublicKey) => {
    assert.equal(key.toBase58(), deliveryPda.toBase58());
    if (closed) return { context: { slot: 1 }, value: null };
    const data = Buffer.alloc(50);
    Buffer.from('2b0f869afad50393', 'hex').copy(data, 0);
    new PublicKey(OWNER).toBuffer().copy(data, 8);
    data.writeBigUInt64LE(10n, 40);
    data.writeUInt16LE(4, 48);
    return { context: { slot: 1 }, value: account(data, runtime.boxMinterProgramId) };
  });
  t.mock.method(Connection.prototype, 'getLatestBlockhashAndContext', async () => ({
    context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123 },
  }));
  t.mock.method(Connection.prototype, 'getSignatureStatuses', async () => ({ context: { slot: 1 }, value: [{
    slot: 1, confirmations: null, err: null, confirmationStatus: 'finalized',
  }] }));
  t.mock.method(Connection.prototype, 'sendTransaction', async (transaction: VersionedTransaction) => {
    const message = transaction.message;
    const burns = message.compiledInstructions.filter(ix => message.staticAccountKeys[ix.programIdIndex].equals(coreOwner));
    if (burns.length) {
      assert.equal(fourthBurned, false);
      assert.equal(burns.length, 1);
      assert.equal(message.staticAccountKeys[burns[0].accountKeyIndexes[0]].toBase58(), assets[3].toBase58());
      const mint = message.compiledInstructions.find(ix => Buffer.from(ix.data).subarray(0, 8).equals(Buffer.from('c7c2556f92996a77', 'hex')));
      assert.ok(mint);
      assert.equal(message.staticAccountKeys[mint.accountKeyIndexes[2]].toBase58(), OWNER);
      assert.deepEqual(Buffer.from(mint.data).subarray(8), Buffer.concat([u32LE(0), u32LE(1), Buffer.from([0xb1, 0x25])]));
      fourthBurned = true;
    } else {
      assert.equal(fourthBurned, true);
      assert.equal(closed, false);
      assert.ok(message.compiledInstructions.some(ix => Buffer.from(ix.data).subarray(0, 8).equals(Buffer.from('ae641ab98ea5f208', 'hex'))));
      closed = true;
    }
    sent.push(transaction);
    return bs58.encode(transaction.signatures[0]);
  });
  return {
    ...native, deferred, sent, environment, provider,
    setBeforeAssetRead: (callback: () => Promise<void>) => { beforeAssetRead = callback; },
    recover: (body: Parameters<typeof deliveryReceiptTestHooks.recoverReceiptsRequest>[0] = { cursor: null }) =>
      deliveryReceiptTestHooks.recoverReceiptsRequest(body, { kind: 'anonymous', authSubject: 'auth-uid' },
        environment, native.context, provider, deferred.defer),
  };
}

test('owner recovery pages complete only the remaining fourth receipt and repeat safely', async (t) => {
  const h = await partialReceiptRecoveryHarness(t);
  const recovered = await h.recover();
  assert.equal(recovered.attempted, 1);
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.results[0].outcome, 'recovered');
  assert.equal(recovered.walletRecovery.remainingProcessing, 0);
  const stored = await readRecoveryDocument(h.context, requireCommerceKey('drops/card_nft_2/deliveryOrders/7'));
  assert.equal(stored?.data.status, 'ready_to_ship');
  assert.equal(stored?.data.receiptsMinted, 4);
  assert.deepEqual(stored?.data.receiptTxs, [SIGNATURE, bs58.encode(h.sent[0].signatures[0])]);
  assert.equal(stored?.data.closeDeliveryTx, bs58.encode(h.sent[1].signatures[0]));
  assert.equal(h.sent.length, 2);
  assert.equal((await h.recover()).attempted, 0);
  const readyRetry = await h.recover({ dropId: 'card_nft_2', deliveryId: 7 });
  assert.equal(readyRetry.attempted, 0);
  assert.equal(readyRetry.results[0].outcome, 'recovered');
  assert.equal(h.sent.length, 2);
  await h.deferred.drain();
});

test('concurrent owner recovery pages and targeted retries share the same receipt lease', async (t) => {
  const h = await partialReceiptRecoveryHarness(t);
  let entered!: () => void;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  h.setBeforeAssetRead(async () => { entered(); await resume; });
  const first = h.recover();
  await blocked;
  const duplicatePage = await h.recover();
  assert.equal(duplicatePage.attempted, 0);
  assert.equal(duplicatePage.results[0].outcome, 'not_eligible');
  const ownerRetry = await h.recover({ dropId: 'card_nft_2', deliveryId: 7, force: true });
  assert.equal(ownerRetry.attempted, 0);
  assert.equal(ownerRetry.results[0].outcome, 'lease_active');
  release();
  assert.equal((await first).results[0].outcome, 'recovered');
  assert.equal(h.sent.length, 2);
  await h.deferred.drain();
});

for (const phase of ['send', 'confirmation'] as const) {
  for (const evidence of ['consumed', 'confirmed', 'unresolved', 'expired', 'compute limit'] as const) {
    test(`receipt ${phase} timeout handles ${evidence} evidence`, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
      const signer = Keypair.generate();
      const asset = Keypair.generate().publicKey;
      const runtime = deliveryReceiptTestHooks.runtimeForDrop('card_nft_2');
      const settled: string[] = [];
      const signatures: string[] = [];
      let lookups = 0;
      let reconciled = 0;
      const connection = {
        getLatestBlockhashAndContext: async () => ({ context: { slot: 1 }, value: {
          blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123,
        } }),
        sendTransaction: async (transaction: VersionedTransaction) => {
          const signature = bs58.encode(transaction.signatures[0]);
          signatures.push(signature);
          if (phase === 'send' && signatures.length === 1) throw new Error('connection interrupted');
          return signature;
        },
        getSignatureStatuses: async () => ({ value: [signatures.length === 1 ? null : { confirmationStatus: 'confirmed' }] }),
        getTransaction: async () => {
          lookups++;
          return evidence === 'compute limit' ? { meta: { err: 'computational budget exceeded' } } : null;
        },
        getMultipleAccountsInfo: async (keys: PublicKey[], config: unknown) => {
          assert.deepEqual(keys.map(key => key.toBase58()), [asset.toBase58()]);
          assert.deepEqual(config, { commitment: 'confirmed', dataSlice: { offset: 0, length: 2 } });
          const data = Buffer.from([evidence === 'consumed' ? 0 : 1]);
          return [{ owner: new PublicKey(MPL_CORE_PROGRAM_ADDRESS), data, executable: false, lamports: 1 }];
        },
      } as unknown as Connection;
      const submission = deliveryReceiptTestHooks.sendReceiptBatch({
        connection, runtime, signer, owner: new PublicKey(OWNER), coreCollection: runtime.collectionMint,
        batch: [{ asset, kind: 'dude', refId: 9649 }], signal: new AbortController().signal,
        lifecycle: {
          prepare: async () => undefined,
          reconcile: async pending => {
            assert.equal(pending.signature, signatures[0]);
            reconciled++;
            if (evidence === 'consumed' || evidence === 'compute limit') assert.fail('unexpected reconciliation');
            return evidence;
          },
          settle: async (_pending, outcome) => { settled.push(outcome); },
        },
      });
      const retry = evidence === 'expired' || (evidence === 'compute limit' && phase === 'send');
      const result = submission.catch((error: unknown) => error);
      await setImmediate();
      t.mock.timers.tick(12_000);
      await setImmediate();
      assert.equal(lookups, phase === 'send' ? 1 : 0);
      if (phase === 'confirmation') {
        t.mock.timers.tick(13_000);
        await setImmediate();
      }
      assert.equal(lookups, 1);
      if (retry) t.mock.timers.tick(600);
      const outcome = await result;
      assert.equal(signatures.length, retry ? 2 : 1);
      assert.equal(reconciled, evidence === 'consumed' || evidence === 'compute limit' ? 0 : 1);
      if (evidence === 'unresolved') {
        assert.ok(outcome instanceof DeliveryReceiptError);
        assert.equal(outcome.code, 'unavailable');
        assert.deepEqual(outcome.details, { signature: signatures[0], maybeSubmitted: true });
        assert.equal(deliveryReceiptTestHooks.shouldShrinkReceiptBatch(outcome), false);
      } else if (evidence === 'compute limit' && !retry) {
        assert.ok(outcome instanceof DeliveryReceiptError);
        assert.equal(outcome.code, 'resource-exhausted');
      } else {
        assert.equal(outcome, signatures.at(-1));
      }
      const expected = evidence === 'compute limit' ? ['expired'] : [];
      if (retry || evidence === 'consumed') expected.push('confirmed');
      assert.deepEqual(settled, expected);
    });
  }
}
