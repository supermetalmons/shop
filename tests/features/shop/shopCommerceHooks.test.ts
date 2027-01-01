import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test, { afterEach, type TestContext } from 'node:test';
import bs58 from 'bs58';
import { PublicKey, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import { EventEmitter, type WalletAdapterEvents } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import type { ReceiptOperation } from '../../../src/lib/receiptTransfer.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { useDeliveryRecovery } from '../../../src/shop/account/useDeliveryRecovery.ts';
import { usePreparedTransactionState } from '../../../src/shop/commerce/usePreparedTransactionState.ts';
import { useReceiptOperationState } from '../../../src/shop/commerce/useReceiptOperationState.ts';
import { useCommerceModals } from '../../../src/shop/commerce/useCommerceModals.ts';
import { useCommerceSession } from '../../../src/shop/commerce/useCommerceSession.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { useClaimPresentation } from '../../../src/shop/commerce/useClaimPresentation.ts';
import { usePreparedTransactionRecovery } from '../../../src/shop/commerce/usePreparedTransactionRecovery.ts';
import { createPreparedTransactionCoordinator, runPreparedSubmission } from '../../../src/shop/preparedSubmission.ts';
import { sendPreparedTransaction, shortAddress } from '../../../src/lib/solana.ts';
import { PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS } from '../../../src/shop/commerce/transactionSupport.ts';
import {
  forgetPendingPreparedTransaction,
  loadPendingPreparedTransaction,
  pendingPreparedTransactionStorageKey,
  persistPendingPreparedTransaction,
  replacePendingPreparedTransaction,
  type PendingPreparingDeliveryTransaction,
  type PendingPreparingTransaction,
  type PendingSubmittedClaimTransaction,
  type PendingSubmittedDeliveryTransaction,
} from '../../../src/lib/pendingPreparedTransactions.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
afterEach(() => {
  cleanup();
  dom.window.localStorage.clear();
});

const address = (value: number) => bs58.encode(new Uint8Array(32).fill(value));
const walletA = address(1);
const walletB = address(2);
const receiptId = address(3);
const signature = bs58.encode(new Uint8Array(64).fill(4));
const blockhash = address(5);
const drop = getFrontendDrop('card_nft_2')!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function preparingDelivery(operation = 1): PendingPreparingDeliveryTransaction {
  return {
    kind: 'delivery', phase: 'preparing', wallet: walletA, dropId: 'card_nft_2',
    createdAt: Date.now(), operationId: operation.toString(16).padStart(32, '0'),
    blockhashContextSlot: 123, deliveryId: operation, itemIds: [receiptId],
  };
}

function submittedClaim(): PendingSubmittedClaimTransaction {
  return {
    kind: 'claim', phase: 'submitted', wallet: walletA, dropId: 'card_nft_2',
    createdAt: Date.now(), operationId: '01'.repeat(16), blockhashContextSlot: 123,
    certificateId: receiptId, certificates: [11], signature, recentBlockhash: blockhash,
  };
}

function walletContext(account = walletA): WalletContextState {
  const signTransaction = async (transaction: VersionedTransaction) => transaction;
  return {
    publicKey: new PublicKey(account),
    wallet: { adapter: { publicKey: new PublicKey(account), supportedTransactionVersions: new Set([0]), signTransaction } },
    signTransaction,
    sendTransaction: async () => signature,
  } as unknown as WalletContextState;
}

function requireKnownDropConfig() { return drop; }

test('prepared state shares reservations between delivery and claim and isolates wallet changes', () => {
  const connectedWalletRef = { current: walletA as string | null };
  const { result, rerender } = renderHook(
    ({ connectedWallet }) => usePreparedTransactionState(connectedWallet, connectedWalletRef),
    { initialProps: { connectedWallet: walletA } },
  );
  const coordinator = (kind: 'delivery' | 'claim') => createPreparedTransactionCoordinator(kind, {
    wallet: walletA,
    isCurrent: () => connectedWalletRef.current === walletA,
    readPending: result.current.readPendingPreparedTransaction,
    persistReservation: result.current.rememberPendingPreparedTransaction,
    persistSubmission: result.current.submitPendingPreparedTransaction,
    forget: result.current.forgetPendingPreparedTransaction,
  });
  const delivery = coordinator('delivery');
  act(() => delivery.reserve(preparingDelivery()));
  assert.throws(() => coordinator('claim').assertCurrent(), /already pending/);
  assert.deepEqual([...result.current.pendingDeliveryItemIds], [receiptId]);

  act(() => delivery.recordSubmitted(signature, { message: { recentBlockhash: blockhash } }));
  assert.equal(result.current.pendingPreparedTransaction?.phase, 'submitted');
  connectedWalletRef.current = walletB;
  rerender({ connectedWallet: walletB });
  assert.equal(result.current.pendingPreparedTransaction, null);
  assert.equal(result.current.pendingDeliveryItemIds.size, 0);
  assert.equal(loadPendingPreparedTransaction(walletA)?.phase, 'submitted');
  assert.throws(() => delivery.assertCurrent(), /Wallet changed/);
});

test('prepared storage events resync the active wallet without clearing another wallet reservation', () => {
  const { result } = renderHook(() => usePreparedTransactionState(walletA, { current: walletA }));
  const entry = preparingDelivery();
  persistPendingPreparedTransaction(entry);
  act(() => window.dispatchEvent(new dom.window.StorageEvent('storage', {
    key: pendingPreparedTransactionStorageKey(walletB),
  })));
  assert.equal(result.current.pendingPreparedTransaction, null);
  act(() => window.dispatchEvent(new dom.window.StorageEvent('storage', {
    key: pendingPreparedTransactionStorageKey(walletA),
  })));
  assert.deepEqual(result.current.pendingPreparedTransaction, entry);
});

test('receipt submissions retain their identity and clear retry metadata for normal and admin transfers', () => {
  for (const adminFinalizeRequestId of [undefined, 'admin-request']) {
    const { result } = renderHook(() => useReceiptOperationState(walletA));
    let operation!: ReceiptOperation;
    act(() => {
      operation = result.current.beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
    });
    const original = operation;
    assert.equal(result.current.isReceiptOperationCurrent(operation), true);
    assert.equal(result.current.isReceiptOperationCurrent(null), false);

    act(() => {
      const recorded = result.current.recordReceiptSubmission(operation, {
        phase: 'in-flight', signature, recentBlockhash: blockhash,
        ...(adminFinalizeRequestId ? { adminFinalizeRequestId } : {}),
      });
      assert.equal(recorded.applied, true);
      operation = recorded.operation;
    });
    assert.equal(result.current.receiptOperations.get(original.key), operation);
    assert.equal(operation.adminFinalizeRequestId, adminFinalizeRequestId);
    assert.equal(result.current.receiptOperationHiddenAssets.has(receiptId), false);

    act(() => {
      const reset = result.current.resetReceiptSubmissionForRetry(operation);
      assert.ok(reset);
      operation = reset;
    });
    assert.equal(operation.phase, 'in-flight');
    assert.equal(operation.signature, undefined);
    assert.equal(operation.recentBlockhash, undefined);
    assert.equal(operation.adminFinalizeRequestId, undefined);

    act(() => {
      const recorded = result.current.recordReceiptSubmission(operation, {
        phase: 'hidden', signature: 'retry-signature', recentBlockhash: 'retry-blockhash',
        ...(adminFinalizeRequestId ? { adminFinalizeRequestId: 'retry-admin-request' } : {}),
      });
      assert.equal(recorded.applied, true);
      operation = recorded.operation;
    });
    assert.equal(result.current.receiptOperations.get(original.key), operation);
    assert.equal(operation.wallet, original.wallet);
    assert.equal(operation.assetId, original.assetId);
    assert.equal(operation.dropId, original.dropId);
    assert.equal(operation.generation, original.generation);
    assert.equal(operation.createdGeneration, original.createdGeneration);
    assert.equal(operation.adminFinalizeRequestId, adminFinalizeRequestId ? 'retry-admin-request' : undefined);
    assert.equal(result.current.receiptOperationGenerationRef.current, original.generation);
    assert.equal(result.current.receiptOperationHiddenAssets.has(receiptId), true);
  }
});

function renderNativeSession(wallet = walletContext()) {
  const adapter = Object.assign(new EventEmitter<WalletAdapterEvents>(), wallet.wallet!.adapter);
  const view = renderHook((connectedWallet: string) => {
    const context = { ...wallet, publicKey: new PublicKey(connectedWallet), wallet: { ...wallet.wallet!, adapter } };
    const session = useCommerceSession({ wallet: context, connectedWallet, claimDeepLinkCode: null, navigate: () => {} });
    const { signAndSendPreparedViaConnection } = useWalletTransactions(context, () => {});
    return { ...session, signAndSendPreparedViaConnection };
  }, { initialProps: walletA });
  function connect(address: string) {
    adapter.publicKey = new PublicKey(address);
    adapter.emit('connect', adapter.publicKey);
  }
  return { ...view, connect };
}

for (const switched of [false, true]) {
  test(`native wallet approval ${switched ? 'expires on a batched account round trip' : 'survives a repeated connect'}`, async () => {
    const approval = deferred<void>();
    const wallet = walletContext();
    let approvals = 0;
    wallet.signTransaction = async tx => { approvals++; await approval.promise; return tx; };
    const { result, connect } = renderNativeSession(wallet);
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: new PublicKey(walletA), recentBlockhash: blockhash, instructions: [],
    }).compileToV0Message());
    tx.signatures[0] = bs58.decode(signature);
    let broadcasts = 0;
    const connection = { sendRawTransaction: async () => { broadcasts++; return signature; } } as unknown as Connection;
    const submit = () => result.current.signAndSendPreparedViaConnection(
      tx, connection, result.current.signer.captureSigner(walletA, 'receipt'),
    );
    const pending = submit();
    assert.equal(approvals, 1);
    act(() => {
      if (switched) connect(walletB);
      connect(walletA);
    });
    approval.resolve();
    if (switched) {
      await assert.rejects(pending, /wallet changed/i);
      assert.equal(broadcasts, 0);
      await submit();
    } else await pending;
    assert.equal(approvals, switched ? 2 : 1);
    assert.equal(broadcasts, 1);
  });
}

test('a native account change rebases a signed receipt only once when the provider catches up', () => {
  const { result, rerender, connect } = renderNativeSession();
  const { beginReceiptOperation, recordReceiptSubmission } = result.current.receiptState;
  let original!: ReceiptOperation;
  act(() => {
    original = beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
    recordReceiptSubmission(original, { phase: 'in-flight', signature, recentBlockhash: blockhash });
  });
  act(() => connect(walletB));
  rerender(walletB);
  const rebased = result.current.receiptState.receiptOperations.get(original.key);
  assert.equal(rebased?.phase, 'unverified');
  assert.equal(rebased.generation, original.generation + 1);
  assert.equal(rebased.signature, signature);
  assert.doesNotThrow(result.current.signer.captureSigner(walletB, 'receipt').assertWalletCurrent);
});

test('receipt adapter changes close transfer UI and invalidate pending operation callbacks', () => {
  const initialWallet = walletContext();
  const { result, rerender } = renderHook(({ wallet }) => useCommerceSession({
    wallet, connectedWallet: walletA, claimDeepLinkCode: null, navigate: () => undefined,
  }), { initialProps: { wallet: initialWallet } });
  let operation!: ReturnType<typeof result.current.receiptState.beginReceiptOperation>;
  const receipt: InventoryItem = { id: receiptId, dropId: drop.dropId, kind: 'certificate', name: 'Receipt' };
  act(() => {
    operation = result.current.receiptState.beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
    operation = result.current.receiptState.recordReceiptSubmission(operation, {
      phase: 'in-flight', signature, recentBlockhash: blockhash,
    }).operation;
    result.current.modals.openReceiptTransfer(receipt, document.createElement('button'));
  });
  const previous = result.current.signer.captureSigner(walletA, 'receipt');
  assert.ok(previous.isWalletCurrent());
  rerender({ wallet: walletContext() });
  assert.equal(result.current.modals.receiptTransferTarget, null);
  assert.equal(result.current.modals.receiptTransferReturnFocusRef.current, null);
  assert.equal(previous.isWalletCurrent(), false);
  assert.ok(result.current.signer.captureSigner(walletA, 'receipt').isWalletCurrent());
  assert.equal(result.current.receiptState.receiptOperations.get(operation.key)?.phase, 'unverified');
  const rebasedRegistry = result.current.receiptState.receiptOperations;
  assert.equal(result.current.receiptState.isReceiptOperationCurrent(operation), false);
  act(() => {
    const stale = result.current.receiptState.recordReceiptSubmission(operation, {
      phase: 'hidden', signature: 'late-signature', recentBlockhash: 'late-blockhash',
      adminFinalizeRequestId: 'late-admin-request',
    });
    assert.equal(stale.applied, false);
    assert.equal(stale.operation.signature, 'late-signature');
    assert.equal(stale.operation.recentBlockhash, 'late-blockhash');
    assert.equal(stale.operation.adminFinalizeRequestId, 'late-admin-request');
    assert.equal(stale.operation.generation, operation.generation);
    assert.equal(result.current.receiptState.resetReceiptSubmissionForRetry(stale.operation), null);
  });
  assert.equal(result.current.receiptState.receiptOperations, rebasedRegistry);
  assert.equal(rebasedRegistry.get(operation.key)?.signature, signature);
  assert.equal(rebasedRegistry.get(operation.key)?.createdGeneration, operation.createdGeneration);
  let applied = true;
  act(() => { applied = result.current.receiptState.updateReceiptOperation(operation, () => null); });
  assert.equal(applied, false);
});

test('receipt submission helpers reject replaced operations without touching other wallets or assets', () => {
  const { result } = renderHook(() => useReceiptOperationState(walletA));
  let first!: ReceiptOperation;
  let replacement!: ReceiptOperation;
  let otherAsset!: ReceiptOperation;
  let otherWallet!: ReceiptOperation;
  act(() => {
    first = result.current.beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
    otherAsset = result.current.beginReceiptOperation({ wallet: walletA, assetId: address(6), dropId: drop.dropId });
    otherWallet = result.current.beginReceiptOperation({ wallet: walletB, assetId: receiptId, dropId: drop.dropId });
    replacement = result.current.beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
  });
  const registry = result.current.receiptOperations;
  act(() => {
    const stale = result.current.recordReceiptSubmission(first, {
      phase: 'hidden', signature, recentBlockhash: blockhash,
    });
    assert.equal(stale.applied, false);
    assert.equal(result.current.resetReceiptSubmissionForRetry(first), null);
  });
  assert.equal(result.current.receiptOperations, registry);
  assert.equal(result.current.isReceiptOperationCurrent(first), false);
  assert.equal(result.current.isReceiptOperationCurrent(replacement), true);
  assert.equal(registry.get(otherAsset.key), otherAsset);
  assert.equal(registry.get(otherWallet.key), otherWallet);
  assert.equal(result.current.receiptOperationGenerationRef.current, replacement.generation);
});

test('receipt cleanup uses creation generations after wallet changes and preserves newer transfers', () => {
  const { result, rerender } = renderHook(({ wallet }) => useCommerceSession({
    wallet, connectedWallet: wallet.publicKey!.toBase58(), claimDeepLinkCode: null, navigate: () => undefined,
  }).receiptState, { initialProps: { wallet: walletContext() } });
  let returned!: ReceiptOperation;
  let newer!: ReceiptOperation;
  let claimStartedGeneration = 0;
  act(() => {
    returned = result.current.beginReceiptOperation({ wallet: walletA, assetId: receiptId, dropId: drop.dropId });
    returned = result.current.recordReceiptSubmission(returned, {
      phase: 'hidden', signature, recentBlockhash: blockhash,
    }).operation;
    claimStartedGeneration = result.current.receiptOperationGenerationRef.current;
    newer = result.current.beginReceiptOperation({ wallet: walletA, assetId: address(6), dropId: drop.dropId });
    newer = result.current.recordReceiptSubmission(newer, {
      phase: 'hidden', signature, recentBlockhash: blockhash,
    }).operation;
  });
  rerender({ wallet: walletContext(walletB) });
  const rebasedReturned = result.current.receiptOperations.get(returned.key)!;
  const rebasedNewer = result.current.receiptOperations.get(newer.key)!;
  assert.equal(result.current.isReceiptOperationCurrent(returned), false);
  assert.equal(result.current.isReceiptOperationCurrent(rebasedReturned), true);
  assert.equal(rebasedReturned.phase, 'unverified');
  assert.ok(rebasedReturned.generation > claimStartedGeneration);
  assert.equal(rebasedReturned.createdGeneration, returned.createdGeneration);
  act(() => {
    result.current.clearAuthoritativelyReturnedReceiptOperations(
      walletA, [returned.assetId, newer.assetId], claimStartedGeneration,
    );
  });
  assert.equal(result.current.receiptOperations.has(returned.key), false);
  assert.equal(result.current.receiptOperations.get(newer.key), rebasedNewer);
});

test('wallet signing checks the current wallet again before broadcasting', async () => {
  const signing = deferred<VersionedTransaction>();
  const wallet = { ...walletContext(), signTransaction: () => signing.promise } as WalletContextState;
  const { result } = renderHook(() => useWalletTransactions(wallet, () => undefined));
  let current = true;
  let broadcasts = 0;
  const connection = { sendRawTransaction: async () => { broadcasts += 1; return signature; } } as unknown as Connection;
  const transaction = {} as VersionedTransaction;
  const submission = result.current.signAndSendPreparedViaConnection(transaction, connection, {
    assertWalletCurrent: () => { if (!current) throw new Error('wallet changed'); },
  });
  current = false;
  signing.resolve(transaction);
  await assert.rejects(submission, /wallet changed/);
  assert.equal(broadcasts, 0);
});

for (const change of ['wallet', 'claim modal'] as const) {
  test(`prepared submission never signs when the ${change} changes after preparation`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    let currentWallet = walletA;
    let claimGeneration = 1;
    let signatures = 0;
    let broadcasts = 0;
    const wallet = {
      ...walletContext(),
      signTransaction: async (transaction: VersionedTransaction) => {
        signatures += 1;
        return transaction;
      },
    } as WalletContextState;
    const { result } = renderHook(() => useWalletTransactions(wallet, () => undefined));
    const connection = {
      sendRawTransaction: async () => { broadcasts += 1; return signature; },
    } as unknown as Connection;
    const transaction = new VersionedTransaction(new TransactionMessage({
      payerKey: new PublicKey(walletA), recentBlockhash: blockhash, instructions: [],
    }).compileToV0Message());
    const encodedTx = Buffer.from(transaction.serialize()).toString('base64');
    const reservation: PendingPreparingTransaction = change === 'wallet'
      ? preparingDelivery()
      : {
          kind: 'claim', phase: 'preparing', wallet: walletA, dropId: drop.dropId,
          createdAt: Date.now(), operationId: '01'.repeat(16), blockhashContextSlot: 123,
          certificateId: receiptId, certificates: [11],
        };
    const otherWalletReservation = { ...reservation, wallet: walletB };
    assert.equal(persistPendingPreparedTransaction(otherWalletReservation), true);
    const coordinator = createPreparedTransactionCoordinator(reservation.kind, {
      wallet: walletA,
      isCurrent: () => currentWallet === walletA && claimGeneration === 1,
      readPending: (wallet) => loadPendingPreparedTransaction(wallet),
      persistReservation: persistPendingPreparedTransaction,
      persistSubmission: replacePendingPreparedTransaction,
      forget: forgetPendingPreparedTransaction,
    });
    const pendingSubmissionKeys = new Set<string>();
    await assert.rejects(runPreparedSubmission({
      wallet: walletA, coordinator, pendingSubmissionKeys,
      forgetSubmission: forgetPendingPreparedTransaction,
      prepare: async () => {
        coordinator.assertCurrent();
        queueMicrotask(() => {
          if (change === 'wallet') currentWallet = walletB;
          else claimGeneration += 1;
        });
        return { context: encodedTx, reservation };
      },
      send: (encoded: string) => sendPreparedTransaction(
        encoded,
        connection,
        (prepared) => result.current.signAndSendPreparedViaConnection(prepared, connection, {
          assertWalletCurrent: coordinator.assertCurrent,
          signedSendTimeoutMs: PREPARED_TRANSACTION_SIGNED_SEND_TIMEOUT_MS,
          onBroadcastAttempt: coordinator.recordSubmitted,
        }),
        { onSubmitted: coordinator.recordSubmitted },
      ),
      onConfirmed: () => assert.fail('Stale submission cannot confirm'),
      onPending: () => assert.fail('Unsigned transaction cannot need recovery'),
      beforeRetry: () => assert.fail('Stale submission cannot retry'),
    }, { request: async (_name, _options, callback) => callback({}) }), /Wallet changed while preparing/);
    assert.equal(signatures, 0);
    assert.equal(broadcasts, 0);
    assert.equal(pendingSubmissionKeys.size, 0);
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.deepEqual(loadPendingPreparedTransaction(walletB), otherWalletReservation);
  });
}

test('numeric claim preview abandons queued work after reopening the dialog', async () => {
  const inventory: InventoryItem[] = [{
    id: address(6), dropId: drop.dropId, kind: 'certificate', name: 'Claimed receipt', dudeId: 11, image: 'receipt.png',
  }];
  const refreshed = deferred<{ data: InventoryItem[] }>();
  const queued: (() => void)[] = [];
  const opened: unknown[] = [];
  const wallet = walletContext();
  const { result } = renderHook(() => {
    const { connectedWalletRef, modals, captureClaimPresentation } = useCommerceSession({
      wallet, connectedWallet: walletA, claimDeepLinkCode: null, navigate: () => undefined,
    });
    const present = useClaimPresentation({
      requireKnownDropConfig, connectedWalletRef, ownerRef: { current: walletA },
      claimOpen: modals.claimOpen, captureClaimPresentation, closeClaimModal: modals.closeClaimModal,
      inventory, refetchInventory: () => refreshed.promise,
      queueOverlayAction: (run) => { queued.push(run); },
      openReceiptImageViewerGroup: (...args) => { opened.push(args); return true; },
    });
    return { present, modals };
  });
  act(() => result.current.modals.openClaim());
  act(() => { result.current.present(submittedClaim()); });
  assert.equal(result.current.modals.claimOpen, false);
  assert.equal(queued.length, 1);
  act(() => result.current.modals.openClaim());
  queued.shift()?.();
  await act(async () => refreshed.resolve({ data: inventory }));
  queued.forEach((run) => run());
  assert.equal(opened.length, 0);
});

test('numeric claim preview uses the captured inventory and opens once when refresh also succeeds', async () => {
  const inventory: InventoryItem[] = [{
    id: address(6), dropId: drop.dropId, kind: 'certificate', name: 'Claimed receipt', dudeId: 11, image: 'receipt.png',
  }];
  const queued: (() => void)[] = [];
  const snapshots: InventoryItem[][] = [];
  const { result } = renderHook(() => useClaimPresentation({
    requireKnownDropConfig,
    connectedWalletRef: { current: walletA }, ownerRef: { current: walletA },
    claimOpen: false, captureClaimPresentation: () => () => true, closeClaimModal: () => undefined,
    inventory, refetchInventory: async () => ({ data: [...inventory] }),
    queueOverlayAction: (run) => { queued.push(run); },
    openReceiptImageViewerGroup: (_items, _rect, options) => {
      snapshots.push(options!.inventorySnapshot!);
      return true;
    },
  }));
  await act(async () => { result.current(submittedClaim()); });
  assert.equal(queued.length, 2);
  queued.forEach((run) => run());
  assert.deepEqual(snapshots, [inventory]);
  assert.equal(snapshots[0], inventory);
});

function mockShipmentPresence(context: TestContext, delivery: { dropId: string; deliveryId: number }, respond: () => Response) {
  mockMethod(context, globalThis, 'fetch', async (input, init) => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({
        subject: 'anon:00000000-0000-4000-8000-000000000001',
        refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000,
      });
    }
    assert.equal(String(input), '/api/profile/shipment-presence');
    assert.deepEqual(JSON.parse(String(init?.body)), { scope: 'wallet', expectedWallet: walletA, stripeSessionIds: [], deliveries: [delivery] });
    return respond();
  });
}

function renderRecovery(overrides: Partial<Parameters<typeof usePreparedTransactionRecovery>[0]>) {
  const connectedWalletRef = { current: walletA as string | null };
  const ownerRef = { current: walletA as string | undefined };
  const { signal: sessionSignal } = new AbortController();
  const hook = renderHook((connectedWallet: string) => {
    const prepared = usePreparedTransactionState(connectedWallet, connectedWalletRef);
    const recovery = usePreparedTransactionRecovery({
      prepared, connectedWallet, connectedWalletRef, ownerRef,
      captureClaimPresentation: () => () => true, isViewerMode: connectedWallet !== ownerRef.current, suspended: false,
      isSignedInWallet: true, sessionSignal, requireKnownDropConfig,
      getDropConnection: () => assert.fail('unexpected transaction reconciliation'),
      hasAuthenticatedWalletSession: wallet => wallet === connectedWalletRef.current,
      hideAssetsForWallet: () => undefined, runDeliveryRecovery: async () => undefined,
      refetchInventory: async () => ({ data: [] }), refreshProfileState: async () => true,
      showToast: () => undefined,
      presentConfirmedNumericClaim: () => ({ itemsPerBox: 1, boxNamePrefix: '', figureNamePrefix: '', deferred: true }),
      ...overrides,
    });
    return { prepared, ...recovery };
  }, { initialProps: walletA, reactStrictMode: true });
  return {
    ...hook,
    viewOwner(owner: string) {
      ownerRef.current = owner;
      hook.rerender(connectedWalletRef.current!);
    },
    switchWallet(wallet = walletB) {
      connectedWalletRef.current = wallet;
      ownerRef.current = wallet;
      hook.rerender(wallet);
    },
  };
}

for (const resume of ['own profile', 'different wallet'] as const) {
  test(`a confirmed shipment while viewing another profile resumes only for its wallet · ${resume}`, async context => {
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    mockShipmentPresence(context, delivery, () => Response.json({ stripeSessionIds: [], deliveries: [delivery] }));
    const status = deferred<unknown>();
    const connection = { getSignatureStatus: () => status.promise } as unknown as Connection;
    const orders: unknown[] = [];
    const toasts: string[] = [];
    let inventoryReads = 0;
    const { result, viewOwner, switchWallet } = renderRecovery({
      getDropConnection: () => connection,
      runDeliveryRecovery: async request => { orders.push(request); },
      refetchInventory: async () => { inventoryReads++; return { data: [] }; },
      showToast: message => { toasts.push(message); },
    });
    act(() => { result.current.prepared.rememberPendingPreparedTransaction(entry); });
    const check = result.current.reconcilePendingPreparedTransaction(entry);
    viewOwner(walletB);
    await act(async () => {
      status.resolve({ context: { slot: 123 }, value: { slot: 123, err: null, confirmations: 1, confirmationStatus: 'confirmed' } });
      assert.equal(await check, 'confirmed');
    });
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.deepEqual(orders, []);
    assert.equal(inventoryReads, 0);
    if (resume === 'different wallet') switchWallet();
    else viewOwner(walletA);
    await act(async () => {});
    assert.deepEqual(orders, resume === 'own profile' ? [{ ...delivery, force: true }] : []);
    assert.deepEqual(toasts, []);
  });
}

for (const finish of [
  'no change', 'wallet change before confirmation', 'wallet reconnect', 'wallet change during refresh', 'unmount during refresh',
] as const) {
  test(`confirmed prepared recovery settles once for the original wallet with ${finish}`, async (context) => {
    const status = deferred<{ context: { slot: number }; value: { slot: number; err: null; confirmations: number; confirmationStatus: 'confirmed' } }>();
    const inventory = deferred<{ data: InventoryItem[] }>();
    let refreshes = 0;
    let checks = 0;
    const connection = { getSignatureStatus: () => { checks += 1; return status.promise; } } as unknown as Connection;
    const hidden: { wallet: string; ids: readonly string[] }[] = [];
    const toasts: string[] = [];
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    mockShipmentPresence(context, delivery, () => Response.json({ stripeSessionIds: [], deliveries: [delivery] }));
    const orders: unknown[] = [];
    const { result, unmount, switchWallet } = renderRecovery({
      getDropConnection: () => connection,
      hideAssetsForWallet: (wallet, ids) => { hidden.push({ wallet, ids }); },
      runDeliveryRecovery: async request => { orders.push(request); },
      refetchInventory: () => { refreshes += 1; return inventory.promise; },
      showToast: message => { toasts.push(message); },
    });
    act(() => { result.current.prepared.rememberPendingPreparedTransaction(entry); });
    const first = result.current.reconcilePendingPreparedTransaction(entry);
    const second = result.current.reconcilePendingPreparedTransaction(entry);
    assert.equal(first, second);
    assert.equal(checks, 1);
    if (finish === 'wallet change before confirmation' || finish === 'wallet reconnect') switchWallet();
    if (finish === 'wallet reconnect') {
      switchWallet(walletA);
      await act(async () => {});
    }
    await act(async () => {
      status.resolve({ context: { slot: 123 }, value: { slot: 123, err: null, confirmations: 1, confirmationStatus: 'confirmed' } });
    });
    assert.equal(checks, 1);
    assert.equal(refreshes, finish === 'wallet change before confirmation' ? 0 : 1);
    assert.deepEqual(orders, finish === 'wallet change before confirmation' ? [] : [{ ...delivery, force: true }]);
    assert.deepEqual(toasts, []);
    if (finish === 'wallet change during refresh') switchWallet();
    if (finish === 'unmount during refresh') unmount();
    await act(async () => {
      inventory.resolve({ data: [] });
      assert.equal(await first, 'confirmed');
    });
    assert.deepEqual(hidden, [{ wallet: walletA, ids: [receiptId] }]);
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.deepEqual(toasts, finish === 'no change' || finish === 'wallet reconnect' ? [`Shipment confirmed · id ${entry.deliveryId} · ${shortAddress(signature)}`] : []);
  });
}

for (const outcome of ['failed', 'slow', 'retry'] as const) {
  test(`restored shipment shares one watcher across signature checks · ${outcome}`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    context.mock.method(console, 'warn', () => undefined);
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    assert.ok(persistPendingPreparedTransaction(entry));
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    const orders: unknown[] = [];
    const messages: string[] = [];
    let polls = 0;
    let attempts = 0;
    let reads = 0;
    mockShipmentPresence(context, delivery, () => {
      polls++;
      return Response.json({ stripeSessionIds: [], deliveries: outcome === 'failed' ? [] : [delivery] });
    });
    const connection = {
      getSignatureStatus: async () => {
        const processing = ++reads === 1 && outcome === 'slow';
        return { context: { slot: 123 }, value: {
          slot: 123, err: outcome === 'failed' ? { InstructionError: [0, 'Custom'] } : null,
          confirmations: processing ? 0 : 1, confirmationStatus: processing ? 'processed' : 'confirmed',
        } };
      },
    } as unknown as Connection;
    const { result } = renderRecovery({
      getDropConnection: () => {
        if (++attempts === 1 && outcome === 'retry') throw new Error('Temporarily offline');
        return connection;
      },
      runDeliveryRecovery: async request => { orders.push(request); },
      showToast: message => { messages.push(message); },
    });
    await act(async () => {});
    if (outcome === 'slow') {
      assert.deepEqual(orders, []);
      await act(async () => { context.mock.timers.tick(2_000); });
      assert.deepEqual(orders, [{ ...delivery, force: true }]);
      assert.deepEqual(loadPendingPreparedTransaction(walletA), entry);
      await act(async () => { context.mock.timers.tick(1_000); });
      assert.equal(reads, 2);
    }
    if (outcome === 'retry') {
      assert.deepEqual(loadPendingPreparedTransaction(walletA), entry);
      await act(async () => { context.mock.timers.tick(29_999); });
      assert.equal(attempts, 1);
      await act(async () => { context.mock.timers.tick(1); });
      assert.equal(attempts, 2);
    }
    await act(async () => { context.mock.timers.tick(60_000); });
    assert.equal(result.current.prepared.pendingPreparedTransaction, null);
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.equal(polls, 1);
    assert.deepEqual(orders, outcome === 'failed' ? [] : [{ ...delivery, force: true }, { ...delivery, force: true }]);
    assert.equal(messages.length, 1);
    assert.match(messages[0], outcome === 'failed' ? /transaction failed/ : outcome === 'retry' ? /still pending/ : /Shipment confirmed/);
  });
}

for (const outcome of ['failed', 'confirmed'] as const) {
  test(`queued early shipment recovery is superseded by a ${outcome} signature`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    assert.ok(persistPendingPreparedTransaction(entry));
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    mockShipmentPresence(context, delivery, () => Response.json({ stripeSessionIds: [], deliveries: [] }));
    const orders: unknown[] = [];
    const gate = deferred<void>();
    const queue = renderHook(() => useDeliveryRecovery({
      auth: {
        hasAuthenticatedWalletSession: (wallet: string) => wallet === walletA,
        beginDeliveryRecoveryScheduleUpdate: () => () => true,
        refreshProfileState: async () => true,
      } as unknown as Parameters<typeof useDeliveryRecovery>[0]['auth'],
      authenticatedWallet: walletA, hasAuthenticatedAccount: true, isViewerMode: false,
      currentOwnerDeliveryRecoveryNextCheckAt: null, refetchInventory: async () => undefined,
    }, async request => {
      orders.push(request);
      if (orders.length === 1) await gate.promise;
      return { attempted: 0, recovered: 0, remainingProcessing: 0, walletRecovery: { remainingProcessing: 0, nextCheckAt: null }, results: [] };
    }));
    const running = queue.result.current();
    let settled = false;
    const connection = {
      getSignatureStatus: async () => ({ context: { slot: 123 }, value: {
        slot: 123, err: settled && outcome === 'failed' ? { InstructionError: [0, 'Custom'] } : null,
        confirmations: settled ? 1 : 0, confirmationStatus: settled ? 'confirmed' : 'processed',
      } }),
    } as unknown as Connection;
    renderRecovery({ getDropConnection: () => connection, runDeliveryRecovery: queue.result.current });
    await act(async () => {});
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.deepEqual(loadPendingPreparedTransaction(walletA), entry);
    settled = true;
    await act(async () => { context.mock.timers.tick(1_000); });
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.deepEqual(orders, [{ cursor: null }]);
    await act(async () => { gate.resolve(); await running; });
    assert.deepEqual(orders, outcome === 'failed' ? [{ cursor: null }] : [{ cursor: null }, { ...delivery, force: true }]);
  });
}

for (const outcome of ['owner returns', 'signature confirms', 'signature fails', 'wallet changes'] as const) {
  test(`early shipment recovery comes due while viewing another profile · ${outcome}`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    assert.ok(persistPendingPreparedTransaction(entry));
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    const target = { ...delivery, force: true };
    const orders: unknown[] = [];
    let settled = false;
    const connection = {
      getSignatureStatus: async () => ({ context: { slot: 123 }, value: {
        slot: 123, err: settled && outcome === 'signature fails' ? { InstructionError: [0, 'Custom'] } : null,
        confirmations: settled ? 1 : 0, confirmationStatus: settled ? 'confirmed' : 'processed',
      } }),
    } as unknown as Connection;
    mockShipmentPresence(context, delivery, () => Response.json({ stripeSessionIds: [], deliveries: [] }));
    const { viewOwner, switchWallet } = renderRecovery({
      getDropConnection: () => connection,
      runDeliveryRecovery: async request => { orders.push(request); },
    });
    await act(async () => {});
    await act(async () => { context.mock.timers.tick(1_999); });
    viewOwner(walletB);
    await act(async () => { context.mock.timers.tick(1); });
    assert.deepEqual(orders, []);

    if (outcome === 'owner returns') {
      await act(async () => { viewOwner(walletA); });
      assert.deepEqual(orders, [target]);
      viewOwner(walletB);
      await act(async () => { viewOwner(walletA); });
      await act(async () => { context.mock.timers.tick(2_000); });
      assert.deepEqual(orders, [target]);
    } else if (outcome === 'wallet changes') {
      switchWallet(walletB);
    }
    settled = true;
    await act(async () => { context.mock.timers.tick(3_000); });
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    if (outcome === 'signature confirms' || outcome === 'signature fails') viewOwner(walletA);
    if (outcome === 'wallet changes') switchWallet(walletA);
    await act(async () => { context.mock.timers.tick(2_000); });
    const expected = outcome === 'owner returns' ? [target, target] : outcome === 'signature confirms' ? [target] : [];
    assert.deepEqual(orders, expected);
  });
}

for (const { scenario, foundOnPoll, timeAway, expectedPolls } of [
  { scenario: 'shipment already found', foundOnPoll: 1, timeAway: 1_000, expectedPolls: 1 },
  { scenario: 'shipment found on return', foundOnPoll: 3, timeAway: 1_000, expectedPolls: 3 },
  { scenario: 'deadline reached while away', foundOnPoll: Infinity, timeAway: 300_000, expectedPolls: 2 },
]) {
  test(`returning to a pending signature preserves shipment polling state · ${scenario}`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const entry: PendingSubmittedDeliveryTransaction = { ...preparingDelivery(), phase: 'submitted', signature, recentBlockhash: blockhash };
    assert.ok(persistPendingPreparedTransaction(entry));
    const delivery = { dropId: entry.dropId, deliveryId: entry.deliveryId };
    const target = { ...delivery, force: true };
    const orders: unknown[] = [];
    let polls = 0;
    let confirmed = false;
    mockShipmentPresence(context, delivery, () => {
      polls++;
      return Response.json({ stripeSessionIds: [], deliveries: polls >= foundOnPoll ? [delivery] : [] });
    });
    const connection = {
      getSignatureStatus: async () => ({ context: { slot: 123 }, value: {
        slot: 123, err: null, confirmations: confirmed ? 1 : 0, confirmationStatus: confirmed ? 'confirmed' : 'processed',
      } }),
    } as unknown as Connection;
    const { viewOwner } = renderRecovery({
      getDropConnection: () => connection,
      runDeliveryRecovery: async request => { orders.push(request); },
    });
    await act(async () => {});
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.equal(polls, Math.min(2, foundOnPoll));
    assert.deepEqual(orders, [target]);

    viewOwner(walletB);
    await act(async () => { context.mock.timers.tick(timeAway); });
    await act(async () => { viewOwner(walletA); });
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.deepEqual(loadPendingPreparedTransaction(walletA), entry);
    assert.deepEqual({ polls, orders }, { polls: expectedPolls, orders: [target] });

    confirmed = true;
    await act(async () => { context.mock.timers.tick(3_000); });
    assert.equal(loadPendingPreparedTransaction(walletA), null);
    assert.equal(polls, expectedPolls);
    assert.deepEqual(orders, [target, target]);
  });
}

for (const finish of ['present', 'wallet-change', 'unmount'] as const) {
  test(`pending shipment refresh uses exact presence and stops on ${finish}`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    context.mock.method(console, 'warn', () => undefined);
    context.mock.method(console, 'error', () => undefined);
    let presenceCalls = 0;
    let refreshCalls = 0;
    const delivery = { dropId: drop.dropId, deliveryId: 77 };
    mockShipmentPresence(context, delivery, () => {
      presenceCalls += 1;
      if (presenceCalls === 1) {
        return Response.json({ error: { code: 'unavailable', message: 'Presence temporarily unavailable.' } }, { status: 503 });
      }
      return Response.json({ stripeSessionIds: [], deliveries: presenceCalls === 2 ? [] : [delivery] });
    });
    const { result, unmount, switchWallet } = renderRecovery({
      refreshProfileState: async () => { refreshCalls += 1; return true; },
    });
    await act(async () => {
      result.current.startShipmentRefresh(walletA, delivery.dropId, delivery.deliveryId);
      result.current.startShipmentRefresh(walletA, delivery.dropId, delivery.deliveryId);
    });
    assert.equal(presenceCalls, 1);
    if (finish === 'present') {
      await act(async () => { context.mock.timers.tick(2_000); });
      assert.equal(presenceCalls, 2);
      await act(async () => { context.mock.timers.tick(4_000); });
      assert.equal(presenceCalls, 3);
    } else if (finish === 'wallet-change') {
      switchWallet();
    } else {
      unmount();
    }
    await act(async () => { context.mock.timers.tick(60_000); });
    assert.equal(presenceCalls, finish === 'present' ? 3 : 1);
    assert.equal(refreshCalls, presenceCalls - 1);
  });
}

for (const [finish, expectedPolls] of [['resume', 3], ['deadline', 2], ['wallet change', 1]] as const) {
  test(`an unfinished shipment watch survives only a temporary viewer switch · ${finish}`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const delivery = { dropId: drop.dropId, deliveryId: 77 };
    let polls = 0;
    mockShipmentPresence(context, delivery, () => {
      polls++;
      return Response.json({ stripeSessionIds: [], deliveries: polls >= 3 ? [delivery] : [] });
    });
    const { result, viewOwner, switchWallet } = renderRecovery({});
    await act(async () => { result.current.startShipmentRefresh(walletA, delivery.dropId, delivery.deliveryId); });
    viewOwner(walletB);
    await act(async () => { context.mock.timers.tick(finish === 'deadline' ? 299_000 : 10_000); });
    assert.equal(polls, 1);
    if (finish === 'wallet change') {
      switchWallet();
      switchWallet(walletA);
    } else {
      await act(async () => { viewOwner(walletA); });
      assert.equal(polls, 2);
    }
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.equal(polls, expectedPolls);
  });
}

test('a late profile refresh from before a viewer switch cannot stop the resumed shipment watch', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const delivery = { dropId: drop.dropId, deliveryId: 77 };
  const first = deferred<boolean>();
  let refreshes = 0;
  mockShipmentPresence(context, delivery, () => Response.json({ stripeSessionIds: [], deliveries: [delivery] }));
  const { result, viewOwner } = renderRecovery({
    refreshProfileState: async () => ++refreshes === 1 ? first.promise : refreshes > 2,
  });
  await act(async () => { result.current.startShipmentRefresh(walletA, delivery.dropId, delivery.deliveryId); });
  assert.equal(refreshes, 1);
  viewOwner(walletB);
  await act(async () => { viewOwner(walletA); });
  assert.equal(refreshes, 2);
  await act(async () => { first.resolve(true); });
  await act(async () => { context.mock.timers.tick(2_000); });
  assert.equal(refreshes, 3);
  await act(async () => { context.mock.timers.tick(30_000); });
  assert.equal(refreshes, 3);
});

for (const failure of ['incomplete', 'rejected'] as const) {
  test(`present shipments keep refreshing when the profile refresh is ${failure}`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    context.mock.method(console, 'warn', () => undefined);
    const calls: string[] = [];
    let refreshCalls = 0;
    const delivery = { dropId: drop.dropId, deliveryId: 77 };
    mockShipmentPresence(context, delivery, () => {
      calls.push('presence');
      return Response.json({ stripeSessionIds: [], deliveries: [delivery] });
    });
    const { result } = renderRecovery({
      refreshProfileState: async () => {
        calls.push('refresh');
        refreshCalls += 1;
        if (refreshCalls === 1 && failure === 'rejected') throw new Error('Profile refresh failed');
        return refreshCalls > 1;
      },
    });
    await act(async () => { result.current.startShipmentRefresh(walletA, delivery.dropId, delivery.deliveryId); });
    assert.deepEqual(calls, ['presence', 'refresh']);
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.deepEqual(calls, ['presence', 'refresh', 'presence', 'refresh']);
    await act(async () => { context.mock.timers.tick(30_000); });
    assert.equal(refreshCalls, 2);
  });
}

test('claim deep links replace the previous intent and closing navigates home', () => {
  const navigations: unknown[] = [];
  const { result, rerender } = renderHook(({ code }) => useCommerceModals({
    claimDeepLinkCode: code,
    navigate: (...args) => { navigations.push(args); },
  }), { initialProps: { code: '123' as string | null } });
  assert.equal(result.current.claimOpen, true);
  assert.equal(result.current.claimInitialCode, '123');
  const sameIntent = result.current.captureClaimIntent();
  rerender({ code: '456' });
  assert.equal(sameIntent(), false);
  assert.equal(result.current.claimInitialCode, '456');
  act(() => result.current.closeClaimModal());
  assert.equal(result.current.claimOpen, false);
  assert.equal(result.current.claimInitialCode, '');
  assert.deepEqual(navigations, [['/', { replace: true }]]);
});
