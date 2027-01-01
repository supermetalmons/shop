import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Keypair } from '@solana/web3.js';
import {
  assignDeliveryBoxesWithClaimCodes,
  assignmentClaimCompatible,
  confirmedReceiptTransactions,
  markDeliveryProcessing,
  markDeliveryReady,
  pendingReceiptSubmission,
  persistPendingReceiptSubmission,
  recordDeliveryClose,
  settlePendingReceiptSubmission,
  type DeliveryReceiptCompletion,
} from '../src/deliveryReceiptStore.ts';
import { assignDudesForBoxes } from '../src/deliveryDudeAssignments.ts';
import { deliveryOrderKey, readDeliveryOrder, readDeliveryRecovery } from '../src/deliveryOrderStore.ts';
import { readCommerceRecord, requireCommerceKey } from '../src/commerceTransactions.ts';
import { DeliveryReceiptError, deriveDeliveryPda, runtimeForDrop } from '../src/deliveryReceiptOnchain.ts';
import { D1CommerceRepository, commerceKeys, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { publishReadyToShipNotifications } from '../src/readyToShipNotificationOutbox.ts';
import { claimRecoveryLease, readRecoveryDocument } from './deliveryRecoveryTestSupport.ts';
import { acquireDeliveryRecoveryLease } from '../src/deliveryRecoveryStore.ts';

import { IRL_CLAIM_CODE_DIGITS, IRL_CLAIM_CODE_NAMESPACE } from '../../../../shared/claimCodes.ts';
import {
  availableCommerceDudeIds, createCommerceD1Harness, initializeCommerceInventory,
  seedCommerceDocument, seedCommerceDocuments, type CommerceD1CallObservation,
} from './commerceD1Harness.ts';
import {
  OWNER, SIGNATURE, SECOND_SIGNATURE, READY_NOTIFICATION_NOW_MS,
  nativeDeliveryContext, notificationQueue, readyNotificationOrderFields, deliveryCleanupContext,
} from './deliveryStoreTestSupport.ts';

const deliveryPda = deriveDeliveryPda(runtimeForDrop('card_nft_2'), 7)[0].toBase58();

test('receipt mutation contracts require delivery keys and typed completion fields', () => {
  type CloseKey = Parameters<typeof recordDeliveryClose>[1];
  type PersistKey = Parameters<typeof persistPendingReceiptSubmission>[1];
  type CheckoutKey = ReturnType<typeof commerceKeys.stripeCheckout>;
  const boundaries: [
    CheckoutKey extends CloseKey ? false : true,
    string extends PersistKey ? false : true,
    'receiptMinted' extends keyof DeliveryReceiptCompletion ? false : true,
    string extends DeliveryReceiptCompletion['receiptsMinted'] ? false : true,
    number[] extends DeliveryReceiptCompletion['receiptTxs'] ? false : true,
  ] = [true, true, true, true, true];
  assert.deepEqual(boundaries, [true, true, true, true, true]);
});

test('delivery document adapters preserve sparse data, unknown fields, and repository metadata', async (context) => {
  const fixtures: CommerceDocumentData[] = [
    {},
    { status: 'future-status', receiptRecovery: 'legacy', processedAt: 1_600_000_000_000, custom: { flag: true, tags: [1, null] } },
  ];
  for (const fields of fixtures) {
    const native = await nativeDeliveryContext(fields);
    context.after(() => native.harness.database.close());
    const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
    const record = await native.context.repository.get(key);
    assert.ok(record);
    const document = await readDeliveryOrder({ ...native.context, repository: { get: async () => record } }, key);
    assert.ok(document);
    assert.deepEqual(document, record);
    assert.equal(document.data, record.data);
    assert.deepEqual(await readDeliveryOrder(native.context, key), record);
    const { receiptRecovery: _recovery, ...businessFields } = fields;
    assert.deepEqual(document.data, businessFields);
    assert.deepEqual((await readDeliveryRecovery(native.context, key))?.order.data, fields);
    await assert.rejects(readDeliveryOrder({
      ...native.context,
      repository: { get: async () => ({ ...record, key: commerceKeys.stripeCheckout('card_nft_2', 'session') }) },
    }, key), /Invalid delivery order document kind/);
  }
  assert.throws(() => deliveryOrderKey('drops/card_nft_2/stripeCheckouts/session'), /Invalid delivery order document path/);
});

test('receipt readers preserve legacy normalization and reject malformed pending submissions', () => {
  const pending = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };
  assert.deepEqual(confirmedReceiptTransactions({ receiptTxs: [SIGNATURE, null, 'invalid', SIGNATURE, SECOND_SIGNATURE] }), [SIGNATURE, SECOND_SIGNATURE]);
  for (const receiptRecovery of [undefined, null, [], 'legacy', { pendingSubmission: null }]) {
    assert.equal(pendingReceiptSubmission({ receiptRecovery }), undefined);
  }
  assert.deepEqual(pendingReceiptSubmission({
    receiptRecovery: {
      pendingSubmission: {
        ...pending,
        signature: ` ${SIGNATURE} `,
        lastValidBlockHeight: '123.9',
        assetIds: pending.assetIds.map((assetId) => ` ${assetId} `),
        futureField: true,
      }
    }
  }), pending);
  for (const malformed of [[], 'legacy', { ...pending, signature: 'invalid' }, { ...pending, assetIds: [...pending.assetIds, ...pending.assetIds] }]) {
    assert.throws(
      () => pendingReceiptSubmission({ receiptRecovery: { pendingSubmission: malformed } }),
      (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'failed-precondition',
    );
  }
});

test('receipt status writes retain unrelated fields and apply nested deletion and timestamp transforms', async (context) => {
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'prepared',
    custom: { nested: ['keep'] },
    receiptRecovery: {
      custom: { keep: true },
      preparedProbeCount: 2,
      lastPreparedProbeAt: 30,
      nextPreparedProbeAt: 40,
      status: 'legacy',
      leaseExpiresAt: 50,
      lastErrorCode: 'unavailable',
      lastErrorMessage: 'retry',
    },
  });
  context.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const lease = await claimRecoveryLease(native.context);
  const initial = await readDeliveryRecovery(native.context, key);
  assert.ok(initial);
  const runtime = runtimeForDrop('card_nft_2');
  await markDeliveryProcessing(native.context, initial, runtime, { deliveryPda, signature: SIGNATURE }, lease);
  const processing = await readRecoveryDocument(native.context, key);
  assert.ok(processing);
  assert.equal(processing.data.processingAt, Date.parse(processing.updateTime));
  assert.deepEqual(processing.data.receiptRecovery, {
    custom: { keep: true }, leaseExpiresAt: lease.leaseExpiresAtMs, lastErrorCode: 'unavailable', lastErrorMessage: 'retry',
    attemptCount: 1, lastAttemptAt: native.context.nowMs,
  });
  const ready = await markDeliveryReady(native.context, processing, runtime, {
    deliveryPda, signature: null, receiptsMinted: 0, receiptTxs: [], irlClaims: [],
  }, lease);
  assert.equal(ready.createTime, processing.createTime);
  assert.equal(ready.updateTime, processing.updateTime);
  assert.equal(ready.version, processing.version);
  assert.deepEqual(ready.processedAt, processing.processedAt);
  const readyStored = await readRecoveryDocument(native.context, key);
  assert.ok(readyStored);
  assert.equal(readyStored.data.deliveryPda, deliveryPda);
  assert.equal(readyStored.data.processedAt, Date.parse(readyStored.updateTime));
  await recordDeliveryClose(native.context, key, runtime.dropId, SECOND_SIGNATURE);
  const stored = await readRecoveryDocument(native.context, key);
  assert.ok(stored);
  assert.deepEqual(stored.data.custom, { nested: ['keep'] });
  assert.deepEqual(stored.data.receiptRecovery, { custom: { keep: true }, attemptCount: 1, lastAttemptAt: native.context.nowMs });
  assert.equal((await readDeliveryRecovery(native.context, key))?.state.leaseId, null);
  assert.equal(stored.data.processingAt, processing.data.processingAt);
  assert.equal(stored.data.processedAt, readyStored.data.processedAt);
  assert.equal(stored.data.deliveryClosedAt, Date.parse(stored.updateTime));
  assert.equal(stored.data.deliverySignature, SIGNATURE);
  assert.equal(stored.data.closeDeliveryTx, SECOND_SIGNATURE);
});

test('ready completion preserves a conflicting delivery PDA and leaves the order processing', async (context) => {
  const runtime = runtimeForDrop('card_nft_2');
  const native = await nativeDeliveryContext({ deliveryId: 7, owner: OWNER, status: 'processing', deliveryPda });
  context.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const lease = await claimRecoveryLease(native.context);
  const before = await readDeliveryRecovery(native.context, key);
  assert.ok(before);
  await assert.rejects(markDeliveryReady(native.context, before.order, runtime, {
    deliveryPda: deriveDeliveryPda(runtime, 8)[0].toBase58(),
    signature: null, receiptsMinted: 0, receiptTxs: [], irlClaims: [],
  }, lease), /Delivery PDA changed/);
  assert.deepEqual(await readDeliveryRecovery(native.context, key), before);
});

test('native ready-to-ship persistence includes notification and pack-status outboxes', async () => {
  for (const signal of [new AbortController().signal, AbortSignal.abort(new Error('request cancelled'))]) {
    const runtime = runtimeForDrop('card_nft_2');
    const native = await nativeDeliveryContext({
      deliveryId: 7,
      owner: OWNER,
      status: 'processing',
      addressSnapshot: { email: 'buyer@example.com' },
      items: [{ kind: 'box', refId: 3 }],
    });
    const document = await readDeliveryOrder(
      native.context,
      deliveryOrderKey('drops/card_nft_2/deliveryOrders/7'),
    );
    assert.ok(document);
    const lease = await claimRecoveryLease(native.context);
    native.context.signal = signal;
    await markDeliveryReady(
      native.context,
      document,
      runtime,
      {
        deliveryPda,
        signature: SIGNATURE,
        receiptsMinted: 1,
        receiptTxs: [SIGNATURE],
        irlClaims: [],
      },
      lease,
    );
    const ready = await readCommerceRecord(
      native.context,
      requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
    );
    assert.equal(ready?.data.status, 'ready_to_ship');
    const notification = await native.context.repository.notificationOutbox.get('drops/card_nft_2/deliveryOrders/7', 'ready');
    assert.deepEqual(notification?.entries.map((entry) => entry.state), ['pending', 'pending']);
    assert.equal(ready?.data.buyerOrderReceivedEmailState, undefined);
    const projection = await native.context.repository.packStatusOutbox.get('drops/card_nft_2/deliveryOrders/7');
    assert.equal(projection?.state, 'pending');
    assert.equal(projection?.nextAttemptAtMs, READY_NOTIFICATION_NOW_MS);
    assert.equal(ready?.data.packStatusProjectionState, undefined);
  }
});

test('native ready-notification publication claims, queues, and finalizes atomically', async () => {
  const native = await nativeDeliveryContext(readyNotificationOrderFields(7));
  const document = await readCommerceRecord(
    native.context,
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  assert.ok(document);
  const jobs: unknown[] = [];
  assert.equal(await publishReadyToShipNotifications({
    context: native.context,
    deliveryId: 7,
    key: deliveryOrderKey(document.key.path),
    dropId: 'card_nft_2',
    queue: notificationQueue({
      sendBatch: async (messages) => {
        jobs.push(...Array.from(messages, (message) => message.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      },
    }),
  }), true);
  const finalized = await readCommerceRecord(
    native.context,
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  assert.equal(jobs.length, 1);
  assert.equal((await native.context.repository.notificationOutbox.get('drops/card_nft_2/deliveryOrders/7', 'ready'))?.state, 'queued');
  assert.equal(finalized?.data.buyerOrderReceivedEmailState, undefined);
  assert.equal(finalized?.data.readyToShipNotificationPublishClaimId, undefined);
});

test('pre-enqueue cancellation releases the ready-notification claim and attempt', async () => {
  const native = await nativeDeliveryContext(readyNotificationOrderFields(7));
  const document = await readCommerceRecord(
    native.context,
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  assert.ok(document);
  const cancellation = new DOMException('request cancelled', 'AbortError');
  const controller = new AbortController();
  controller.abort(cancellation);
  native.context.signal = controller.signal;
  let queueCalls = 0;
  await assert.rejects(
    publishReadyToShipNotifications({
      context: native.context,
      deliveryId: 7,
      key: deliveryOrderKey(document.key.path),
      dropId: 'card_nft_2',
      queue: notificationQueue({
        sendBatch: async () => {
          queueCalls += 1;
          return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
        },
      }),
    }),
    (error: unknown) => error === cancellation,
  );
  const released = await readCommerceRecord(
    native.context,
    requireCommerceKey('drops/card_nft_2/deliveryOrders/7'),
  );
  assert.equal(queueCalls, 0);
  assert.equal((await native.context.repository.notificationOutbox.get('drops/card_nft_2/deliveryOrders/7', 'ready'))?.attemptCount, 0);
  assert.equal(released?.data.readyToShipNotificationPublishClaimId, undefined);
});

test('receipt submissions are persisted before broadcast and promoted idempotently', async () => {
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptTxs: [SIGNATURE],
  });
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const pending = {
    signature: SECOND_SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };

  await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));
  let stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.deepEqual(
    (stored?.data.receiptRecovery as Record<string, unknown>).pendingSubmission,
    pending,
  );
  assert.deepEqual(stored?.data.receiptTxs, [SIGNATURE]);

  await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context));
  await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context));

  stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.deepEqual(stored?.data.receiptTxs, [SIGNATURE, SECOND_SIGNATURE]);
  assert.deepEqual(
    confirmedReceiptTransactions(stored?.data || {}),
    [SIGNATURE, SECOND_SIGNATURE],
  );
  assert.equal((stored?.data.receiptRecovery as Record<string, unknown> | undefined)?.pendingSubmission, undefined);
});

test('an invalid new receipt submission cannot extend a lease or replace the journal', async t => {
  const native = await nativeDeliveryContext({ deliveryId: 7, owner: OWNER, status: 'processing' });
  t.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const lease = await claimRecoveryLease(native.context);
  const before = await readDeliveryRecovery(native.context, key);
  const pending = { signature: SIGNATURE, blockhash: OWNER, lastValidBlockHeight: 123, assetIds: [OWNER] };
  for (const invalid of [
    { ...pending, signature: 'bad' }, { ...pending, lastValidBlockHeight: 123.5 }, { ...pending, assetIds: [OWNER, OWNER] },
  ]) {
    await assert.rejects(persistPendingReceiptSubmission(native.context, key, invalid, lease,
      () => deliveryCleanupContext(native.context)), /Invalid delivery recovery journal/);
    assert.deepEqual(await readDeliveryRecovery(native.context, key), before);
  }
});

test('renewing an unresolved imported submission preserves its extra fields through settlement', async t => {
  const pending = {
    signature: SECOND_SIGNATURE, blockhash: OWNER, lastValidBlockHeight: 123, assetIds: [OWNER],
    future: { provider: 'original', retries: 7 },
  };
  const native = await nativeDeliveryContext({ deliveryId: 7, owner: OWNER, status: 'processing',
    receiptRecovery: { pendingSubmission: pending, attemptCount: { toString: 0 } } });
  t.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const lease = await claimRecoveryLease(native.context);
  const snapshot = await readDeliveryRecovery(native.context, key);
  assert.ok(snapshot);
  const normalized = pendingReceiptSubmission(snapshot.order.data);
  assert.ok(normalized);
  const cleanup = () => deliveryCleanupContext(native.context);
  await persistPendingReceiptSubmission(native.context, key, normalized, lease, cleanup);
  const renewed = await readDeliveryRecovery(native.context, key);
  assert.ok(renewed);
  assert.ok(renewed.state.leaseExpiresAtMs! > lease.leaseExpiresAtMs);
  assert.deepEqual((renewed.order.data.receiptRecovery as CommerceDocumentData).pendingSubmission, pending);
  assert.equal(renewed.state.journalPatchJson, null);
  await settlePendingReceiptSubmission(native.context, key, normalized, 'confirmed', lease, cleanup);
  const settled = await readDeliveryRecovery(native.context, key);
  assert.ok(settled);
  assert.equal(pendingReceiptSubmission(settled.order.data), undefined);
  assert.equal(settled.state.receiptRecoveryJson, snapshot.state.receiptRecoveryJson);
  assert.deepEqual(settled.order.data.receiptTxs, [SECOND_SIGNATURE]);
});

test('receipt submission intent recovers a lost D1 commit acknowledgement', async () => {
  let armed = false;
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
  }, {
    observeBatchAfterCommit: (observation) => {
      if (!armed || !observation.statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) return;
      armed = false;
      throw new Error('lost receipt intent acknowledgement');
    },
  });
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const pending = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };

  armed = true;
  await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));

  const stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.deepEqual(
    (stored?.data.receiptRecovery as Record<string, unknown>).pendingSubmission,
    pending,
  );
});

test('confirmed receipt settlement survives a lost D1 acknowledgement and replay', async () => {
  let armed = false;
  let lostAcknowledgement = false;
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
    receiptTxs: [SIGNATURE],
  }, {
    observeBatchAfterCommit: ({ statements }) => {
      if (!armed || !statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) return;
      armed = false;
      lostAcknowledgement = true;
      throw new Error('lost confirmed receipt settlement acknowledgement');
    },
  });
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const pending = {
    signature: SECOND_SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };
  await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));

  armed = true;
  await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context));
  assert.equal(lostAcknowledgement, true);
  const settled = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.deepEqual(settled?.data.receiptTxs, [SIGNATURE, SECOND_SIGNATURE]);
  assert.equal((settled?.data.receiptRecovery as Record<string, unknown>).pendingSubmission, undefined);

  await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context));
  const replayed = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.deepEqual(replayed, settled);
});

test('expired receipt submissions clear without being promoted', async () => {
  const native = await nativeDeliveryContext({
    deliveryId: 7,
    owner: OWNER,
    status: 'processing',
  });
  const path = 'drops/card_nft_2/deliveryOrders/7';
  const lease = await claimRecoveryLease(native.context, path);
  const pending = {
    signature: SIGNATURE,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };
  await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));
  await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'expired', lease, () => deliveryCleanupContext(native.context));
  const stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
  assert.equal((stored?.data.receiptRecovery as Record<string, unknown>).pendingSubmission, undefined);
  assert.deepEqual(stored?.data.receiptTxs, undefined);
});

test('receipt persistence and settlement each read their document once', async () => {
  for (const operation of ['persist', 'settle']) {
    const calls: CommerceD1CallObservation[] = [];
    const pending = {
      signature: SIGNATURE,
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 123,
      assetIds: [Keypair.generate().publicKey.toBase58()],
    };
    const native = await nativeDeliveryContext({
      deliveryId: 7,
      status: 'processing',
      receiptRecovery: {
        pendingSubmission: pending,
        attemptCount: 2,
        lastAttemptAt: 100,
        leaseExpiresAt: 200,
      },
    }, { observeCall: (call) => calls.push(call) });
    const path = 'drops/card_nft_2/deliveryOrders/7';
    const lease = await claimRecoveryLease(native.context, path);
    calls.length = 0;
    if (operation === 'persist') {
      await persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context));
    } else {
      await settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context));
    }
    const reads = calls.flatMap((call) => call.method === 'batch' ? call.statements : [call])
      .filter(({ sql }) => sql.includes('document_json') && /\b(?:FROM|JOIN) commerce_documents\b/.test(sql));
    assert.equal(reads.length, 1, operation);
  }
});

test('receipt retries preserve a competing submission and recovery lease', async () => {
  for (const operation of ['persist', 'settle']) {
    const pending = {
      signature: SIGNATURE,
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 123,
      assetIds: [Keypair.generate().publicKey.toBase58()],
    };
    const competing = { ...pending, signature: SECOND_SIGNATURE };
    const fields = {
      deliveryId: 7,
      status: 'processing',
      receiptRecovery: {
        pendingSubmission: pending,
        attemptCount: 2,
        lastAttemptAt: 100,
        leaseExpiresAt: 200,
      },
    };
    let armed = false;
    let changed = false;
    const native = await nativeDeliveryContext(fields, {
      observeBatchAfterCommit: ({ statements }) => {
        if (!armed || changed || !statements.some(({ sql }) =>
          sql.includes('document_json') && /\b(?:FROM|JOIN) commerce_documents\b/.test(sql))) return;
        changed = true;
        seedCommerceDocument(native.harness, {
          key: commerceKeys.deliveryOrder('card_nft_2', '7'),
          data: {
            ...fields,
            receiptRecovery: {
              pendingSubmission: competing,
              attemptCount: 3,
              lastAttemptAt: 300,
              leaseExpiresAt: 400,
            },
          },
          version: 2,
        });
      },
    });
    const path = 'drops/card_nft_2/deliveryOrders/7';
    const lease = await claimRecoveryLease(native.context, path);
    armed = true;
    await assert.rejects(
      operation === 'persist'
        ? persistPendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, lease, () => deliveryCleanupContext(native.context))
        : settlePendingReceiptSubmission(native.context, deliveryOrderKey(path), pending, 'confirmed', lease, () => deliveryCleanupContext(native.context)),
      (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'aborted',
    );
    assert.equal(changed, true, operation);
    const stored = await readRecoveryDocument(native.context, requireCommerceKey(path));
    assert.deepEqual(stored?.data.receiptRecovery, {
      pendingSubmission: competing,
      attemptCount: 3,
      lastAttemptAt: 300,
      leaseExpiresAt: 400,
    });
    assert.equal(stored?.data.receiptTxs, undefined);
  }
});

function boxClaimFixture(t: TestContext, count: number, dropId = 'clear_cards') {
  const runtime = runtimeForDrop(dropId);
  const harness = createCommerceD1Harness();
  t.after(() => harness.database.close());
  initializeCommerceInventory(harness, { ...runtime, dropFamily: runtime.config.dropFamily,
    available: Array.from({ length: count * runtime.itemsPerBox }, (_, i) => i + 1) });
  const repository = new D1CommerceRepository(harness.db);
  const context = { repository, nowMs: READY_NOTIFICATION_NOW_MS, signal: new AbortController().signal };
  const boxes = Array.from({ length: count }, (_, i) => ({ boxAssetId: `box-${i + 1}`, boxId: i + 1 }));
  const key = (index: number) => commerceKeys.boxAssignment(runtime.dropId, boxes[index].boxAssetId);
  const issue = (randomInt: (max: number) => number) => assignDeliveryBoxesWithClaimCodes(context, runtime,
    { boxes, deliveryId: 7, ownerWallet: OWNER }, randomInt);
  return { context, runtime, harness, repository, boxes, key, issue };
}

test('mixed shipments repair legacy and missing claims, reuse assignments, and skip occupied and repeated codes', async t => {
  const { context, runtime, harness, repository, boxes, key, issue } = boxClaimFixture(t, 5);
  const first = '0000000001', second = '0000000002', taken = '0000000003';
  await assignDudesForBoxes(context, runtime, boxes.slice(0, 3).map(box => box.boxAssetId), () => 0);
  await repository.run(context.nowMs, async transaction => {
    await transaction.getMany([key(0), key(1)]);
    await transaction.update(key(0), { irlClaimCode: first });
    await transaction.update(key(1), { irlClaimCode: second });
  });
  seedCommerceDocuments(harness, [
    { key: commerceKeys.claimCode(second), data: { ...boxes[1], dropId: runtime.dropId, dude_ids: [2], custom: 'keep' } },
    { key: commerceKeys.claimCode(taken), data: { custom: 'occupied' } },
  ]);
  const draws = [1, 2, 3, 4, 4, 5, 6];
  const claims = await issue(max => max === 10 ** IRL_CLAIM_CODE_DIGITS ? draws.shift() ?? assert.fail('too many draws') : 0);
  assert.deepEqual(claims.map(claim => claim.boxAssetId), boxes.map(box => box.boxAssetId));
  assert.deepEqual(claims.map(claim => claim.dudeIds), [[1], [2], [3], [4], [5]]);
  assert.deepEqual(claims.map(claim => claim.code).sort(), [first, second, '0000000004', '0000000005', '0000000006']);
  assert.equal(claims[0].code, first);
  assert.equal(claims[1].code, second);
  assert.equal((await repository.get(commerceKeys.claimCode(taken)))?.data.custom, 'occupied');
  assert.equal((await repository.get(commerceKeys.claimCode(second)))?.data.custom, 'keep');
  for (const [index, claim] of claims.entries()) {
    const expected = { ...claim, dropId: runtime.dropId, deliveryId: 7 };
    const stored = await repository.get(commerceKeys.claimCode(claim.code));
    const assignment = await repository.get(key(index));
    assert.ok(stored && assignment);
    assert.equal(stored.data.version, 2);
    assert.equal(stored.data.owner, OWNER);
    assert.equal(stored.data.boxAssetId, claim.boxAssetId);
    assert.deepEqual(stored.data.dudeIds, claim.dudeIds);
    assert.equal(assignment.data.irlClaimCode, claim.code);
    assert.ok(assignmentClaimCompatible(assignment.data.irlClaim as Record<string, unknown>, expected, OWNER));
  }
  assert.deepEqual(await issue(() => assert.fail('replay must not redraw')), claims);
});

test('a conflicting stored claim aborts the batch without consuming other boxes', async t => {
  const { context, runtime, harness, repository, boxes, key, issue } = boxClaimFixture(t, 2);
  await assignDudesForBoxes(context, runtime, [boxes[1].boxAssetId], () => 0);
  const code = '0000000007';
  await repository.run(context.nowMs, async transaction => transaction.update(key(1), { irlClaimCode: code }));
  seedCommerceDocument(harness, { key: commerceKeys.claimCode(code),
    data: { ...boxes[1], dropId: runtime.dropId, dudeIds: [1], deliveryId: 8 } });
  await assert.rejects(issue(() => 0), (error: unknown) =>
    error instanceof DeliveryReceiptError && error.code === 'failed-precondition' && /manual review/.test(error.message));
  assert.deepEqual(availableCommerceDudeIds(harness, runtime.dropId), [2]);
  assert.equal(await repository.get(key(0)), null);
  assert.equal((await repository.get(commerceKeys.claimCode(code)))?.data.deliveryId, 8);
});

test('the last claim failing rolls back all 32 boxes and their inventory', async t => {
  const { runtime, harness, repository, key, issue } = boxClaimFixture(t, 32, 'little_swag_boxes');
  const inventory = availableCommerceDudeIds(harness, runtime.dropId);
  assert.equal(inventory.length, 96);
  harness.database.exec(`CREATE TRIGGER fail_final_claim BEFORE INSERT ON commerce_documents
    WHEN NEW.document_kind='claim_code' AND json_extract(NEW.document_json, '$.boxId')=32
    BEGIN SELECT RAISE(ABORT, 'injected claim failure'); END;`);
  let code = 0;
  const randomInt = (max: number) => max === 10 ** IRL_CLAIM_CODE_DIGITS ? ++code : 0;
  await assert.rejects(issue(randomInt), (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'unavailable');
  assert.deepEqual(availableCommerceDudeIds(harness, runtime.dropId), inventory);
  assert.equal(await repository.get(key(0)), null);
  assert.equal(await repository.get(key(31)), null);
  assert.equal(await repository.get(commerceKeys.claimCode('0000000001')), null);
  harness.database.exec('DROP TRIGGER fail_final_claim');
  assert.deepEqual((await issue(randomInt)).flatMap(claim => claim.dudeIds), inventory);
});

test('existing assignment claim metadata is idempotently compatible without a box asset field', () => {
  const expected = {
    code: '0000000001',
    dropId: 'card_nft_2',
    boxAssetId: OWNER,
    boxId: 1,
    deliveryId: 7,
    dudeIds: [1, 2, 3],
  };
  assert.equal(assignmentClaimCompatible(
    {
      namespace: IRL_CLAIM_CODE_NAMESPACE,
      code: expected.code,
      dropId: expected.dropId,
      boxId: expected.boxId,
      deliveryId: expected.deliveryId,
      owner: OWNER,
      dudeIds: expected.dudeIds,
    },
    expected,
    OWNER,
  ), true);
});

test('ready completion rolls back order, recovery state, and outboxes together', async (context) => {
  const native = await nativeDeliveryContext({
    deliveryId: 7, owner: OWNER, status: 'processing',
    addressSnapshot: { email: 'buyer@example.com' }, items: [{ kind: 'box', refId: 3 }],
  });
  context.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const lease = await claimRecoveryLease(native.context);
  const before = await readDeliveryRecovery(native.context, key);
  assert.ok(before);
  native.harness.database.exec(`CREATE TRIGGER reject_ready_notification BEFORE INSERT ON commerce_notification_outbox
    BEGIN SELECT RAISE(ABORT, 'test notification failure'); END`);
  const completion = { deliveryPda, signature: SIGNATURE, receiptsMinted: 1, receiptTxs: [SIGNATURE], irlClaims: [] };
  await assert.rejects(markDeliveryReady(native.context, before.order, runtimeForDrop('card_nft_2'), completion, lease));
  assert.deepEqual(await readDeliveryRecovery(native.context, key), before);
  assert.equal(await native.context.repository.notificationOutbox.get(key.path, 'ready'), null);
  assert.equal(await native.context.repository.packStatusOutbox.get(key.path), null);
  native.harness.database.exec('DROP TRIGGER reject_ready_notification');
  await markDeliveryReady(native.context, before.order, runtimeForDrop('card_nft_2'), completion, lease);
  const after = await readDeliveryRecovery(native.context, key);
  assert.equal(after?.order.data.status, 'ready_to_ship');
  assert.equal(after?.state.leaseId, null);
  assert.equal(after?.state.leaseExpiresAtMs, null);
  assert.equal((await native.context.repository.notificationOutbox.get(key.path, 'ready'))?.state, 'pending');
  assert.equal((await native.context.repository.packStatusOutbox.get(key.path))?.state, 'pending');
});

test('stale attempts cannot extend the journal, settle a replacement claim, or complete the order', async (context) => {
  const native = await nativeDeliveryContext({ deliveryId: 7, owner: OWNER, status: 'processing' });
  context.after(() => native.harness.database.close());
  const key = deliveryOrderKey('drops/card_nft_2/deliveryOrders/7');
  const first = await claimRecoveryLease(native.context);
  const pending = {
    signature: SIGNATURE, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123,
    assetIds: [Keypair.generate().publicKey.toBase58()],
  };
  await persistPendingReceiptSubmission(native.context, key, pending, first, () => deliveryCleanupContext(native.context));
  const pendingSnapshot = await readDeliveryRecovery(native.context, key);
  assert.ok(pendingSnapshot);
  const reclaimed = await acquireDeliveryRecoveryLease(native.context, key, OWNER, pendingSnapshot.state.leaseExpiresAtMs! + 1, true);
  assert.ok(reclaimed.acquired);
  const before = await readDeliveryRecovery(native.context, key);
  assert.ok(before);
  const aborted = (error: unknown) => error instanceof DeliveryReceiptError && error.code === 'aborted';
  await assert.rejects(persistPendingReceiptSubmission(native.context, key, pending, first, () => deliveryCleanupContext(native.context)), aborted);
  await assert.rejects(settlePendingReceiptSubmission(native.context, key, pending, 'confirmed', first, () => deliveryCleanupContext(native.context)), aborted);
  await assert.rejects(markDeliveryProcessing(native.context, before, runtimeForDrop('card_nft_2'), {
    deliveryPda, signature: SIGNATURE,
  }, first), aborted);
  await assert.rejects(markDeliveryReady(native.context, before.order, runtimeForDrop('card_nft_2'), {
    deliveryPda, signature: SIGNATURE, receiptsMinted: 1, receiptTxs: [SIGNATURE], irlClaims: [],
  }, first), aborted);
  assert.deepEqual(await readDeliveryRecovery(native.context, key), before);
  await settlePendingReceiptSubmission(native.context, key, pending, 'confirmed', reclaimed.lease, () => deliveryCleanupContext(native.context));
  const after = await readDeliveryRecovery(native.context, key);
  assert.equal(pendingReceiptSubmission(after!.order.data), undefined);
  assert.deepEqual(after?.order.data.receiptTxs, [SIGNATURE]);
});
