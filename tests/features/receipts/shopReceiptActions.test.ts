import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { transactionFailure } from '../../../src/lib/solanaTransaction.ts';
import { useRef } from 'react';
import bs58 from 'bs58';
import {
  PublicKey,
  sendAndConfirmRawTransaction,
  SendTransactionError,
  TransactionExpiredBlockheightExceededError,
  TransactionExpiredTimeoutError,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from '@solana/web3.js';
import { WalletSendTransactionError, WalletSignTransactionError } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { FULFILLMENT_ADMIN_WALLET_ADDRESSES } from '../../../shared/fulfillmentAccess.ts';
import { createCommerceApiClient } from '../../../src/api/commerce.ts';
import { requestProfileApi } from '../../../src/api/transport.ts';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import { PotentiallySubmittedTransactionError, SubmittedTransactionFailureError } from '../../../src/lib/solana.ts';
import { receiptOperationKey } from '../../../src/lib/receiptTransfer.ts';
import { createSolanaAuthController } from '../../../src/lib/solanaAuthController.ts';
import { sendReceiptSubmission } from '../../../src/shop/commerce/receiptSubmission.ts';
import { useCommerceSession } from '../../../src/shop/commerce/useCommerceSession.ts';
import { useReceiptActions } from '../../../src/shop/commerce/useReceiptActions.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import type { RevealOverlayState } from '../../../src/shop/reveal/types.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { RuntimeHarness, emptyState, readyState, walletState } from '../../helpers/solanaAuth.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
afterEach(() => {
  cleanup();
  dom.window.localStorage.clear();
});
after(() => dom.window.close());

const address = (value: number) => bs58.encode(new Uint8Array(32).fill(value));
const owner = FULFILLMENT_ADMIN_WALLET_ADDRESSES[0];
const destination = address(2);
const signature = bs58.encode(new Uint8Array(64).fill(3));
const drop = getFrontendDrop('card_nft_2')!;
const receipt: InventoryItem = { id: address(4), dropId: drop.dropId, kind: 'certificate', name: 'Receipt', dudeId: 1 };
const pack: InventoryItem = { id: address(5), dropId: drop.dropId, kind: 'box', name: 'Pack', boxId: '1' };
const transaction = new VersionedTransaction(new TransactionMessage({
  payerKey: new PublicKey(owner), recentBlockhash: address(6), instructions: [],
}).compileToV0Message());
const encodedTx = Buffer.from(transaction.serialize()).toString('base64');
const operationKey = receiptOperationKey(owner, receipt.id);
type Mode = 'direct' | 'admin receipt' | 'admin pack';
type Runtime = NonNullable<Parameters<typeof useReceiptActions>[1]>;
type SendOptions = Parameters<NonNullable<Runtime['sendReceiptSubmission']>>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function walletContext(account: string): WalletContextState {
  const signTransaction = async (tx: VersionedTransaction) => tx;
  return {
    publicKey: new PublicKey(account),
    wallet: { adapter: { publicKey: new PublicKey(account), supportedTransactionVersions: new Set([0]), signTransaction } },
    signTransaction,
  } as unknown as WalletContextState;
}

function recordBroadcast(options: SendOptions) {
  options.assertWalletCurrent();
  options.onBroadcastAttempt?.(signature, transaction);
}

function recordSubmission(options: SendOptions) {
  recordBroadcast(options);
  options.onSubmitted(signature, transaction);
  return signature;
}

function receiptHarness(
  mode: Mode,
  initialWallet = walletContext(owner),
  captureStaffSession?: Parameters<typeof useReceiptActions>[0]['captureStaffSession'],
) {
  const session = new AbortController();
  const calls = { prepared: 0, sent: [] as SendOptions[], finalized: [] as unknown[], reconciled: 0, refreshed: 0, cleared: 0, closed: 0, hidden: 0 };
  const selected = new Set([pack.id]);
  const toasts: string[] = [];
  const warnings: string[] = [];
  const showToast = (message: string) => { toasts.push(message); };
  const behavior: {
    prepare?: () => Promise<void>;
    adminPrepare?: Runtime['prepareAdminIrlRedeemTx'];
    send?: (options: SendOptions, attempt: number) => Promise<string>;
    finalize?: () => Promise<void>;
  } = {};
  let overlay: RevealOverlayState | null = {
    id: receipt.id, dropId: drop.dropId, name: receipt.name,
    originRect: { left: 0, top: 0, width: 100, height: 100 },
    targetRect: { left: 0, top: 0, width: 100, height: 100 },
    phase: 'revealed', frame: 0, advanceClicks: 0,
    viewerMode: 'receipt-image', imageViewerSize: 'receipt',
    receiptImages: [{ key: receipt.id, name: receipt.name }], adminIrlRedeemReceipt: receipt,
  };
  const runtime: Runtime = {
    prepareReceiptTransferTx: async () => {
      calls.prepared += 1;
      await behavior.prepare?.();
      return { encodedTx, dropId: drop.dropId, certificateId: receipt.id };
    },
    prepareAdminIrlRedeemTx: async (...args) => {
      calls.prepared += 1;
      if (behavior.adminPrepare) return behavior.adminPrepare(...args);
      await behavior.prepare?.();
      return {
        encodedTx, requestId: `request-${calls.prepared}`, dropId: drop.dropId,
        adminWallet: owner, itemCount: 1, targetKind: mode === 'admin pack' ? 'pack' : 'card_receipt',
        blockhashContextSlot: 1,
      };
    },
    sendReceiptSubmission: async (options) => {
      calls.sent.push(options);
      return behavior.send ? behavior.send(options, calls.sent.length) : recordSubmission(options);
    },
    finalizeAdminIrlRedeem: async (request) => {
      calls.finalized.push(request);
      await behavior.finalize?.();
      return { processed: true, dropId: request.dropId, requestId: request.requestId,
        deliveryId: 7, claimCodes: ['code'], receiptTxs: [], boxes: [], cards: [] };
    },
    reconcileSubmittedTransaction: async () => {
      calls.reconciled += 1;
      return 'unknown';
    },
  };
  const initialProps: { connectedWallet: string; wallet: WalletContextState; viewedOwner?: string } = {
    connectedWallet: owner, wallet: initialWallet,
  };
  const view = renderHook(({ connectedWallet, wallet, viewedOwner = connectedWallet }) => {
    const ownerRef = useRef(viewedOwner);
    ownerRef.current = viewedOwner;
    const { signAndSendPreparedViaConnection } = useWalletTransactions(wallet, showToast);
    const { connectedWalletRef, receiptState, signer, modals } = useCommerceSession({
      wallet, connectedWallet, claimDeepLinkCode: null, navigate: () => undefined,
    });
    const actions = useReceiptActions({
      signer, modals, receiptState, connectedWallet, connectedWalletRef,
      captureStaffSession: captureStaffSession ?? (() => session.signal.aborted ? null : () => !session.signal.aborted),
      publicKey: wallet.publicKey, owner: viewedOwner, ownerRef,
      ensureSignedIn: async () => true, blockViewerModeAction: () => viewedOwner !== connectedWallet,
      getDropConfig: () => drop, requireKnownDropConfig: () => drop,
      getDropConnection: () => ({} as Connection), selectedDropId: drop.dropId,
      adminIrlRedeemSelection: {
        selectedCount: 1, selectedDropIds: [drop.dropId], selectedItems: [pack],
        deliverableItems: [pack], selectionOwner: viewedOwner, selectedDropFamily: drop.dropFamily,
      },
      deliverableItems: [pack], removeSelected: ids => {
        calls.cleared += 1;
        for (const id of ids) selected.delete(id);
      },
      getCurrentOverlay: () => overlay,
      closeRevealOverlay: () => { calls.closed += 1; overlay = null; },
      setVisible: () => undefined, showToast,
      showSubmissionWarning: message => { warnings.push(message); showToast(message); },
      markAssetsHidden: () => { calls.hidden += 1; },
      refetchInventory: async () => { calls.refreshed += 1; return { data: [] }; },
      signAndSendPreparedViaConnection,
    }, runtime);
    return { actions, receiptState, modals };
  }, { initialProps });
  if (mode === 'direct') act(() => view.result.current.modals.setReceiptTransferTarget(receipt));
  if (mode === 'admin pack') act(() => view.result.current.modals.openDelivery());
  return {
    ...view, calls, toasts, warnings, behavior, selected, session,
    run: () => mode === 'direct'
      ? view.result.current.actions.handleReceiptTransfer(destination)
      : view.result.current.actions.handleAdminIrlRedeem(mode === 'admin receipt' ? receipt : undefined),
    pendingRecords: () => JSON.parse(window.localStorage.getItem(`monsPendingAdminIrlRedeems:${owner}`) || '[]') as Array<{ requestId: string; transferSignature: string }>,
    operation: () => view.result.current.receiptState.receiptOperations.get(operationKey),
  };
}

async function runReceiptSubmission(mode: Mode, wallet: WalletContextState, expectedPreparations = 1) {
  const rig = receiptHarness(mode, wallet);
  const events: string[] = [];
  const connection = {
    async simulateTransaction() { return { value: { err: null } }; },
    async sendRawTransaction() { events.push('send'); return signature; },
    async getSignatureStatus(polled: string) {
      events.push(`poll:${polled}`);
      return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
    },
  } as unknown as Connection;
  rig.behavior.send = options => {
    const { onBroadcastAttempt, onSubmitted } = options;
    return sendReceiptSubmission({
      ...options, connection,
      onBroadcastAttempt: onBroadcastAttempt && ((...args) => { events.push('broadcast'); onBroadcastAttempt(...args); }),
      onSubmitted(...args) { events.push(`submitted:${args[0]}`); onSubmitted(...args); },
    });
  };
  await act(async () => {
    if (mode === 'direct') await assert.rejects(rig.run());
    else await rig.run();
  });
  assert.equal(rig.calls.prepared, expectedPreparations);
  assert.equal(rig.calls.reconciled, 0);
  assert.equal(rig.operation(), undefined);
  assert.deepEqual(rig.pendingRecords(), []);
  return { calls: rig.calls, events, toasts: rig.toasts };
}

async function assertNoReceiptSubmission(mode: Mode, wallet: WalletContextState) {
  const { calls, events, toasts } = await runReceiptSubmission(mode, wallet);
  assert.deepEqual(events, []);
  assert.equal(calls.finalized.length, 0);
  assert.equal(calls.hidden, 0);
  assert.equal(calls.cleared, 0);
  return toasts;
}

for (const mode of ['direct', 'admin receipt', 'admin pack'] as const) {
  test(`${mode} stops before broadcast if v0 support disappears during approval without a render`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const wallet = walletContext(owner);
    let approvals = 0;
    wallet.signTransaction = async tx => {
      assert.ok(tx instanceof VersionedTransaction);
      tx.signatures[0] = bs58.decode(signature);
      Object.assign(wallet.wallet!.adapter, { supportedTransactionVersions: null });
      approvals++;
      return tx;
    };
    await assertNoReceiptSubmission(mode, wallet);
    assert.equal(approvals, 1);
  });

  test(`${mode} ignores a confirmed signature from an unrelated signing error`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const unrelatedSignature = bs58.encode(new Uint8Array(64).fill(7));
    const timeout = new TransactionExpiredTimeoutError(unrelatedSignature, 30);
    const signTransaction = t.mock.fn(async () => { throw new WalletSignTransactionError('Wallet failed', timeout); });
    await assertNoReceiptSubmission(mode, { ...walletContext(owner), signTransaction });
    assert.equal(signTransaction.mock.callCount(), 1);
  });

  test(`${mode} action preserves submission policy and success cleanup`, async () => {
    const rig = receiptHarness(mode);
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.sent[0].simulateBeforeSigning, mode === 'direct' ? true : undefined);
    assert.equal(Boolean(rig.calls.sent[0].onBroadcastAttempt), mode !== 'admin pack');
    assert.equal(rig.calls.finalized.length, mode === 'direct' ? 0 : 1);
    assert.equal(rig.calls.reconciled, 0);
    assert.equal(rig.calls.refreshed, 1);
    assert.equal(rig.operation()?.phase, mode === 'admin pack' ? undefined : 'hidden');
    assert.equal(rig.calls.cleared, mode === 'admin pack' ? 1 : 0);
    assert.equal(rig.calls.closed, mode === 'admin pack' ? 0 : 1);
    assert.deepEqual(rig.pendingRecords(), []);
    assert.equal(rig.result.current.modals.receiptTransferInFlight, false);
    assert.equal(rig.result.current.modals.adminIrlRedeeming, false);
  });

  test(`${mode} action retries an expired pre-submission transaction exactly once`, async () => {
    const rig = receiptHarness(mode);
    rig.behavior.send = async (options, attempt) => {
      if (attempt === 1) {
        recordBroadcast(options);
        throw transactionFailure({ stage: 'preflight' }, new Error('Blockhash expired'));
      }
      assert.deepEqual(rig.pendingRecords(), []);
      assert.equal(rig.operation()?.signature, undefined);
      assert.equal(rig.operation()?.recentBlockhash, undefined);
      assert.equal(rig.operation()?.adminFinalizeRequestId, undefined);
      return recordSubmission(options);
    };
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.prepared, 2);
    assert.equal(rig.calls.sent.length, 2);
    assert.equal(rig.calls.reconciled, 0);
    assert.deepEqual(rig.pendingRecords(), []);
  });

  test(`${mode} action stops after the second expiry`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const rig = receiptHarness(mode);
    rig.behavior.send = async () => { throw transactionFailure({ stage: 'preflight' }, new Error('Blockhash expired')); };
    await act(async () => {
      if (mode === 'direct') await assert.rejects(rig.run(), /Blockhash expired/);
      else await rig.run();
    });
    assert.equal(rig.calls.prepared, 2);
    assert.equal(rig.calls.sent.length, 2);
    assert.equal(rig.calls.finalized.length, 0);
    assert.equal(rig.operation(), undefined);
    assert.deepEqual(rig.pendingRecords(), []);
  });

  test(`${mode} action retains an uncertain submission without resending`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const rig = receiptHarness(mode);
    rig.behavior.send = async (options) => {
      recordSubmission(options);
      throw new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
    };
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.finalized.length, 0);
    assert.equal(rig.calls.reconciled, mode === 'admin pack' ? 0 : 1);
    assert.equal(rig.operation()?.phase, mode === 'admin pack' ? undefined : 'unverified');
    assert.deepEqual(rig.pendingRecords().map(({ requestId }) => requestId), mode === 'direct' ? [] : ['request-1']);
  });

  test(`${mode} action removes a definitively failed submission`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const rig = receiptHarness(mode);
    rig.behavior.send = async (options) => {
      recordSubmission(options);
      throw new SubmittedTransactionFailureError(signature, { InstructionError: [0, 'Custom'] });
    };
    await act(async () => {
      if (mode === 'direct') await assert.rejects(rig.run(), /Transaction failed/);
      else await rig.run();
    });
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.reconciled, 0);
    assert.equal(rig.operation(), undefined);
    assert.deepEqual(rig.pendingRecords(), []);
  });
}

const rejected = new WalletSignTransactionError(
  'User rejected the transaction', new TransactionExpiredTimeoutError(signature, 30),
);
const expiry = new TransactionExpiredBlockheightExceededError(signature);
const signing = new WalletSignTransactionError('User rejected the transaction', expiry);
const timeout = new TransactionExpiredTimeoutError(signature, 30);
const otherTimeout = new TransactionExpiredTimeoutError(bs58.encode(new Uint8Array(64).fill(8)), 30);
const duplicateSimulation = new SendTransactionError({
  action: 'simulate', signature, transactionMessage: 'This transaction has already been processed',
});
const conflictingSignatures = { signature, data: { signature: otherTimeout.signature } };
for (const [source, error] of [
  ['a signing rejection', rejected],
  ['a wrapped signing rejection', new WalletSendTransactionError('Wallet failed', rejected)],
  ['a shared expiry in .error and a signing rejection in .cause',
    Object.assign(new WalletSendTransactionError('Wallet failed', expiry), { cause: signing })],
  ['a signing rejection in .error and a shared expiry in .cause',
    Object.assign(new WalletSendTransactionError('Wallet failed', signing), { cause: expiry })],
  ['a signature on the outer send error', Object.assign(
    new WalletSendTransactionError('Wallet failed', new WalletSignTransactionError('Blockhash expired')),
    { data: { signature } },
  )],
  ['a cloned expiry', new Error('Wallet failed', { cause: structuredClone(expiry) })],
  ['a timeout conflicting with the outer signature',
    Object.assign(new WalletSendTransactionError('Wallet failed', otherTimeout), { signature })],
  ['conflicting wallet signatures on a copied SDK duplicate message',
    Object.assign(new WalletSendTransactionError(duplicateSimulation.message), conflictingSignatures)],
  ['conflicting provider signatures inside the wallet adapter error',
    new WalletSendTransactionError(duplicateSimulation.message, Object.assign(new Error(duplicateSimulation.message), conflictingSignatures))],
  ['a timeout conflicting with the signature in the wallet message',
    new WalletSendTransactionError(`Transaction expired. Check signature ${signature}`, otherTimeout)],
  ['conflicting timeouts in .error and .cause',
    Object.assign(new WalletSendTransactionError('Wallet failed', timeout), { cause: otherTimeout })],
  ['conflicting timeouts in reverse order',
    Object.assign(new WalletSendTransactionError('Wallet failed', otherTimeout), { cause: timeout })],
  ['an already-processed error with no signature and a nested blockhash expiry',
    new Error('This transaction has already been processed', { cause: new Error('Blockhash expired') })],
] as const) {
  test(`admin pack does not retry or poll a send-only wallet after ${source}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const sendTransaction = t.mock.fn(async () => { throw error; });
    await assertNoReceiptSubmission('admin pack', { ...walletContext(owner), signTransaction: undefined, sendTransaction });
    assert.equal(sendTransaction.mock.callCount(), 1);
  });
}

test('admin pack does not record or finalize a conflicting wallet response', async t => {
  t.mock.method(console, 'error', () => undefined);
  const wallet = walletContext(owner);
  wallet.signTransaction = undefined;
  wallet.sendTransaction = async tx => {
    assert.ok(tx instanceof VersionedTransaction);
    tx.signatures[0] = bs58.decode(signature);
    return otherTimeout.signature;
  };
  const notices = await assertNoReceiptSubmission('admin pack', wallet);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /conflicting transaction signatures/i);
});

for (const [source, failure] of [
  ['SDK', new SendTransactionError({
    action: 'simulate', signature: '', transactionMessage: 'Transaction simulation failed: Blockhash not found', logs: [],
  })],
  ['RPC', { code: -32002, message: 'Blockhash expired', data: { err: 'BlockhashNotFound' } }],
] as const) {
  test(`admin pack retries a definitive ${source} preflight expiry without recording the in-place signature`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const wallet = walletContext(owner);
    wallet.signTransaction = undefined;
    let attempts = 0;
    wallet.sendTransaction = async tx => {
      assert.ok(tx instanceof VersionedTransaction);
      if (++attempts === 1) {
        tx.signatures[0] = bs58.decode(otherTimeout.signature);
        throw new WalletSendTransactionError(failure.message, failure);
      }
      tx.signatures[0] = bs58.decode(signature);
      return signature;
    };
    const { calls, events } = await runReceiptSubmission('admin pack', wallet, 2);
    assert.equal(attempts, 2);
    assert.deepEqual(events, [`submitted:${signature}`, `poll:${signature}`]);
    assert.deepEqual(calls.finalized, [{ dropId: drop.dropId, requestId: 'request-2', transferSignature: signature }]);
  });
}

test('admin pack does not record or retry a signed wallet transaction rejected by preflight for another reason', async t => {
  t.mock.method(console, 'error', () => undefined);
  const wallet = walletContext(owner);
  wallet.signTransaction = undefined;
  wallet.sendTransaction = async tx => {
    assert.ok(tx instanceof VersionedTransaction);
    tx.signatures[0] = bs58.decode(signature);
    throw new WalletSendTransactionError('Blockhash expired', { code: -32002, data: { DuplicateInstruction: 0 } });
  };
  await assertNoReceiptSubmission('admin pack', wallet);
});

test('admin pack retains an in-place signature for ambiguous wallet sends without retrying', async () => {
  for (const failure of [
    new TypeError('Failed to fetch'),
    new WalletSendTransactionError('Failed to fetch', new SendTransactionError({
      action: 'simulate', signature: '', transactionMessage: 'BlockhashNotFound',
    })),
    new WalletSendTransactionError('Blockhash expired', { signature }),
    new WalletSendTransactionError('Transaction was rejected', { code: -32002, data: { err: 'AlreadyProcessed' } }),
    new WalletSendTransactionError('Transaction was rejected', new TransactionExpiredTimeoutError(signature, 30)),
  ]) {
    const wallet = walletContext(owner);
    wallet.signTransaction = undefined;
    wallet.sendTransaction = async tx => {
      assert.ok(tx instanceof VersionedTransaction);
      tx.signatures[0] = bs58.decode(signature);
      throw failure;
    };
    const { events } = await runReceiptSubmission('admin pack', wallet);
    assert.deepEqual(events, [`submitted:${signature}`, `poll:${signature}`]);
  }
});

for (const transactionMessage of ['Provider timeout', 'This transaction has already been processed']) {
  test(`admin pack recovers the wallet signature independently of the SDK message "${transactionMessage}"`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const failure = new SendTransactionError({ action: 'simulate', signature: '', transactionMessage });
    const nested = { data: { signature } };
    for (const error of [
      Object.assign(new WalletSendTransactionError(failure.message, failure), nested),
      Object.assign(new WalletSendTransactionError('Wallet failed', structuredClone(failure)), nested),
      Object.assign(new WalletSendTransactionError(failure.message), nested),
      Object.assign(new WalletSendTransactionError(failure.message), { signature }),
      new WalletSendTransactionError(failure.message, Object.assign(new Error(failure.message), { signature })),
    ]) {
      const sendTransaction = t.mock.fn(async () => { throw error; });
      const { calls, events } = await runReceiptSubmission('admin pack', {
        ...walletContext(owner), signTransaction: undefined, sendTransaction,
      });
      assert.equal(sendTransaction.mock.callCount(), 1);
      assert.deepEqual(events, [`submitted:${signature}`, `poll:${signature}`]);
      assert.deepEqual(calls.finalized, [{ dropId: drop.dropId, requestId: 'request-1', transferSignature: signature }]);
      assert.equal(calls.hidden, 1);
    }
  });
}

test('a sign-only wallet cannot claim a broadcast by throwing a send error', async t => {
  t.mock.method(console, 'error', () => undefined);
  const failure = new WalletSendTransactionError('Wallet failed', new TransactionExpiredTimeoutError(signature, 30));
  await assertNoReceiptSubmission('direct', { ...walletContext(owner), signTransaction: async () => { throw failure; } });
});

test('direct transfer does not prompt again when a user rejection wraps an expired blockhash', async t => {
  t.mock.method(console, 'error', () => undefined);
  const failure = Object.assign(new Error('User rejected the transaction', {
    cause: new Error('Blockhash expired'),
  }), { code: 4001 });
  const signTransaction = t.mock.fn(async () => { throw failure; });
  await assertNoReceiptSubmission('direct', { ...walletContext(owner), signTransaction });
  assert.equal(signTransaction.mock.callCount(), 1);
});

for (const [source, failure] of [
  ['simulation details', Object.assign(new Error('Blockhash expired'), { simulationError: { signature } })],
  ['a simulation timeout', Object.assign(new Error('Blockhash expired'), {
    simulationError: new TransactionExpiredTimeoutError(signature, 30),
  })],
  ['an SDK simulation error', new SendTransactionError({
    action: 'simulate', signature, transactionMessage: 'BlockhashNotFound', logs: [],
  })],
  ['an SDK duplicate simulation', duplicateSimulation],
] as const) {
  test(`admin pack does not retry or poll a send-only wallet signature from ${source}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const sendTransaction = t.mock.fn(async () => { throw new WalletSendTransactionError(failure.message, failure); });
    await assertNoReceiptSubmission('admin pack', { ...walletContext(owner), signTransaction: undefined, sendTransaction });
    assert.equal(sendTransaction.mock.callCount(), 1);
  });
}

test('admin pack does not retry or poll a cloned SDK confirmation failure from a send-only wallet', async t => {
  t.mock.method(console, 'error', () => undefined);
  const connection = {
    async sendRawTransaction() { return signature; },
    async confirmTransaction() { return { value: { err: 'BlockhashNotFound' } }; },
  } as unknown as Connection;
  const sdkStatusError = await sendAndConfirmRawTransaction(connection, Buffer.from(transaction.serialize()), {
    signature, blockhash: transaction.message.recentBlockhash, lastValidBlockHeight: 100,
  }, { skipPreflight: false }).catch(error => error);
  assert.ok(sdkStatusError instanceof SendTransactionError);
  const cause = structuredClone(sdkStatusError);
  const sendTransaction = t.mock.fn(async () => { throw new Error('Wallet failed', { cause }); });
  const notices = await assertNoReceiptSubmission('admin pack', { ...walletContext(owner), signTransaction: undefined, sendTransaction });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /check your wallet activity/i);
  assert.doesNotMatch(notices[0], /simulation failed|SendTransactionError|getLogs|Status:/i);
  assert.equal(sendTransaction.mock.callCount(), 1);
});

for (const signOut of [false, true]) {
  test(`admin pack reports a submitted expiry from a send-only wallet without retrying${signOut ? ' after sign-out' : ''}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const failure = new SubmittedTransactionFailureError(signature, 'BlockhashNotFound');
    const sendTransaction = t.mock.fn(async (): Promise<never> => {
      if (signOut) rig.session.abort();
      throw new WalletSendTransactionError('Wallet failed', failure);
    });
    const rig = receiptHarness('admin pack', { ...walletContext(owner), signTransaction: undefined, sendTransaction });
    rig.behavior.send = (options) => sendReceiptSubmission(options);
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(sendTransaction.mock.callCount(), 1);
    assert.equal(rig.calls.finalized.length, 0);
    assert.deepEqual(rig.pendingRecords(), []);
    assert.deepEqual(rig.toasts, [failure.message]);
  });
}

for (const mode of ['direct', 'admin receipt'] as const) {
  test(`${mode} still requires receipt signing support before preparation`, async () => {
    const rig = receiptHarness(mode, { ...walletContext(owner), signTransaction: undefined });
    await act(async () => {
      if (mode === 'direct') await assert.rejects(rig.run(), /cannot safely sign receipt transfers/);
      else await rig.run();
    });
    if (mode === 'admin receipt') assert.match(rig.toasts[0], /cannot safely sign receipt transfers/);
    assert.equal(rig.calls.prepared, 0);
  });
}

for (const [mode, signOut] of [['direct', false], ['admin receipt', false], ['admin receipt', true]] as const) {
  test(`${mode} reports a failure between broadcast and onSubmitted without retrying${signOut ? ' after sign-out' : ''}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const rig = receiptHarness(mode);
    const failure = new SubmittedTransactionFailureError(signature, 'BlockhashNotFound');
    rig.behavior.send = async (options) => {
      recordBroadcast(options);
      if (signOut) rig.session.abort();
      throw failure;
    };
    await act(async () => {
      if (mode === 'direct') await assert.rejects(rig.run(), error => error === failure);
      else await rig.run();
    });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.finalized.length, 0);
    assert.equal(rig.operation(), undefined);
    assert.deepEqual(rig.pendingRecords(), []);
    assert.deepEqual(rig.toasts, mode === 'direct' ? [] : [failure.message]);
  });
}

for (const mode of ['admin receipt', 'admin pack'] as const) {
  test(`${mode} finalization failure preserves recovery records after confirmation`, async (t) => {
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const rig = receiptHarness(mode);
    rig.behavior.finalize = async () => { throw new Error('Finalization unavailable'); };
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.finalized.length, 1);
    assert.equal(rig.calls.reconciled, 0);
    assert.equal(rig.operation()?.phase, mode === 'admin receipt' ? 'hidden' : undefined);
    assert.equal(rig.pendingRecords()[0]?.transferSignature, signature);
    assert.match(rig.toasts.at(-1) || '', /finalization details saved locally/);
  });
}

test('direct action reconciles a possible broadcast even when the submitted callback did not run', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const rig = receiptHarness('direct');
  rig.behavior.send = async (options) => {
    recordBroadcast(options);
    throw new PotentiallySubmittedTransactionError(signature, new Error('Network unavailable'));
  };
  await act(async () => { await rig.run(); });
  assert.equal(rig.calls.sent.length, 1);
  assert.equal(rig.calls.reconciled, 1);
  assert.equal(rig.operation()?.phase, 'unverified');
});

test('admin pack does not prepare when the live adapter has already changed accounts', async () => {
  const rig = receiptHarness('admin pack', { ...walletContext(owner), wallet: walletContext(destination).wallet });
  await act(async () => { await rig.run(); });
  assert.equal(rig.calls.prepared, 0);
  assert.equal(rig.calls.sent.length, 0);
});

for (const support of ['v0', 'omitted', 'null', 'legacy only', 'removed during preparation'] as const) {
  test(`native send-only admin pack requires explicit v0 support · ${support}`, async t => {
    t.mock.method(console, 'error', () => {});
    const wallet = walletContext(owner);
    const adapter = wallet.wallet!.adapter;
    wallet.signTransaction = undefined;
    Reflect.deleteProperty(adapter, 'signTransaction');
    if (support === 'omitted') delete adapter.supportedTransactionVersions;
    if (support === 'null') adapter.supportedTransactionVersions = null;
    if (support === 'legacy only') adapter.supportedTransactionVersions = new Set(['legacy']);
    const send = t.mock.fn(async () => signature);
    wallet.sendTransaction = send;
    const rig = receiptHarness('admin pack', wallet);
    if (support === 'removed during preparation') {
      rig.behavior.prepare = async () => { delete adapter.supportedTransactionVersions; };
    }
    rig.behavior.send = options => sendReceiptSubmission({
      ...options, connection: {
        getSignatureStatus: async () => ({
          context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' },
        }),
      } as unknown as Connection,
    });
    await act(async () => { await rig.run(); });
    assert.equal(rig.calls.prepared, support === 'v0' || support === 'removed during preparation' ? 1 : 0);
    assert.equal(send.mock.callCount(), support === 'v0' ? 1 : 0);
    assert.equal(rig.calls.finalized.length, support === 'v0' ? 1 : 0);
    assert.deepEqual(rig.pendingRecords(), []);
  });
}

for (const switchBack of [false, true]) {
  test(`admin pack does not retry an expired approval after switching wallets${switchBack ? ' and back' : ''}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const started = deferred<void>();
    const release = deferred<void>();
    const sendTransaction = t.mock.fn(async () => {
      started.resolve();
      await release.promise;
      throw new Error('Blockhash expired');
    });
    const wallet = { ...walletContext(owner), signTransaction: undefined, sendTransaction };
    const rig = receiptHarness('admin pack', wallet);
    rig.behavior.send = options => sendReceiptSubmission(options);
    let completion!: Promise<void>;
    await act(async () => { completion = rig.run(); await started.promise; });
    rig.rerender({ connectedWallet: destination, wallet: walletContext(destination) });
    if (switchBack) rig.rerender({ connectedWallet: owner, wallet });
    await act(async () => { release.resolve(); await completion; });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(sendTransaction.mock.callCount(), 1);
    assert.equal(rig.calls.finalized.length, 0);
    assert.deepEqual(rig.pendingRecords(), []);
    assert.deepEqual(rig.toasts, []);
  });
}

test('admin pack checks the adapter again after preparing a retry for the same account', async t => {
  t.mock.method(console, 'error', () => undefined);
  const started = deferred<void>();
  const release = deferred<void>();
  const sendTransaction = t.mock.fn(async () => { throw new Error('Blockhash expired'); });
  const wallet = { ...walletContext(owner), signTransaction: undefined, sendTransaction };
  const rig = receiptHarness('admin pack', wallet);
  rig.behavior.prepare = async () => {
    if (rig.calls.prepared === 2) {
      started.resolve();
      await release.promise;
    }
  };
  rig.behavior.send = options => sendReceiptSubmission(options);
  let completion!: Promise<void>;
  await act(async () => { completion = rig.run(); await started.promise; });
  rig.rerender({ connectedWallet: owner, wallet: { ...wallet, wallet: walletContext(owner).wallet } });
  await act(async () => { release.resolve(); await completion; });
  assert.equal(rig.calls.prepared, 2);
  assert.equal(sendTransaction.mock.callCount(), 1);
  assert.equal(rig.calls.finalized.length, 0);
  assert.deepEqual(rig.pendingRecords(), []);
});

test('admin pack checks the live adapter account between signing and broadcast', async t => {
  t.mock.method(console, 'error', () => undefined);
  const wallet = walletContext(owner);
  wallet.signTransaction = async tx => {
    Object.assign(wallet.wallet!.adapter, { publicKey: new PublicKey(destination) });
    return tx;
  };
  await assertNoReceiptSubmission('admin pack', wallet);
});

async function signedInStaff(t: TestContext) {
  const harness = new RuntimeHarness();
  const staff = { wallet: owner, token: 'original', refreshedAt: harness.nowMs, expiresAt: harness.nowMs + 10_000 };
  harness.staffSession = staff;
  harness.uid = owner;
  harness.nextState = readyState(owner);
  harness.runtime.isStaffWallet = address => address === owner;
  harness.reconcileImpl = () => new Promise(() => {});
  const auth = createSolanaAuthController(harness.runtime, walletState(owner));
  t.after(auth.attach());
  await auth.refreshProfileState();
  return { harness, staff, auth };
}

for (const replaced of [false, true]) {
  test(`admin preparation after a 401 ${replaced ? 'stops at a new sign-in for the same wallet' : 'retries once with the refreshed credential'}`, async t => {
    t.mock.method(console, 'error', () => {});
    const { harness, staff, auth } = await signedInStaff(t);
    const rig = receiptHarness('admin pack', walletContext(owner), auth.captureStaffSession);
    const refreshes: boolean[] = [];
    let requests = 0;
    const api = createCommerceApiClient((route, payload, capture, options) => requestProfileApi(route.path, payload, {
      origin: () => 'https://shop.invalid',
      timeoutMs: 1_000,
      getCredential: async refresh => {
        refreshes.push(refresh);
        if (refresh) harness.staffSession = { ...staff, token: replaced ? 'replacement' : staff.token, expiresAt: staff.expiresAt + 10_000 };
        return { authSubject: owner, token: harness.staffSession!.token };
      },
      fetch: async () => {
        if (++requests === 1) return Response.json({}, { status: 401 });
        return Response.json({ encodedTx, requestId: 'a'.repeat(20), dropId: drop.dropId, adminWallet: owner, itemCount: 1, targetKind: 'pack' });
      },
    }, capture, options));
    rig.behavior.adminPrepare = api.prepareAdminIrlRedeemTx;
    await act(async () => { await rig.run(); });
    assert.deepEqual(refreshes, [false, true]);
    assert.equal(requests, replaced ? 1 : 2);
    assert.equal(rig.calls.prepared, 1);
    assert.equal(rig.calls.sent.length, replaced ? 0 : 1);
    assert.equal(rig.calls.finalized.length, replaced ? 0 : 1);
    assert.deepEqual(rig.pendingRecords(), []);
  });
}

const staffSessionChanges = [
  'refresh', 'sign-out', 'expiry', 'credential-expired event', 'profile cleared', 'same-wallet restoration', 'replacement credential',
] as const;
for (const mode of ['admin pack', 'admin receipt'] as const) {
  test(`${mode} asks for a retry when the credential expires before the profile updates`, async t => {
    const { harness, auth } = await signedInStaff(t);
    const rig = receiptHarness(mode, walletContext(owner), auth.captureStaffSession);
    harness.advance(10_000);
    assert.ok(auth.hasAuthenticatedWalletSession(owner));
    assert.equal(auth.captureStaffSession(owner), null);

    await act(async () => { await rig.run(); });
    assert.deepEqual(rig.toasts, ['Sign in again and retry Admin IRL Redeem.']);
    assert.equal(rig.calls.prepared, 0);
    assert.equal(rig.calls.sent.length, 0);
    assert.equal(rig.calls.finalized.length, 0);
    assert.equal(rig.calls.closed, 0);
    assert.equal(rig.result.current.modals.deliveryOpen, mode === 'admin pack');
  });

  for (const change of staffSessionChanges) {
    test(`${mode} binds approval to the original staff session · ${change}`, async t => {
      const { harness, staff, auth } = await signedInStaff(t);
      const intent = auth.getSnapshot().intentCancellationSignal;
      const wallet = walletContext(owner);
      const rig = receiptHarness(mode, wallet, auth.captureStaffSession);
      const signing = deferred<void>();
      const release = deferred<void>();
      let approvals = 0;
      wallet.signTransaction = async tx => {
        assert.ok(tx instanceof VersionedTransaction);
        approvals++;
        signing.resolve();
        await release.promise;
        tx.signatures[0] = bs58.decode(signature);
        return tx;
      };
      let broadcasts = 0;
      const polled: string[] = [];
      rig.behavior.send = options => sendReceiptSubmission({
        ...options, connection: {
          sendRawTransaction: async () => { broadcasts++; return signature; },
          getSignatureStatus: async (value: string) => {
            polled.push(value);
            return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
          },
        } as unknown as Connection,
      });
      let completion!: Promise<void>;
      await act(async () => {
        completion = rig.run();
        await Promise.race([signing.promise, completion]);
      });
      assert.equal(approvals, 1);
      if (change === 'refresh') {
        harness.staffSession = { ...staff, expiresAt: staff.expiresAt + 10_000 };
        await auth.refreshProfileState();
      } else if (change === 'sign-out') {
        await auth.signOut();
      } else if (change === 'expiry') {
        harness.advance(10_000);
      } else if (change === 'credential-expired event') {
        harness.staffSession = null;
        harness.nextState = emptyState();
        harness.emitAuthSubject(null, 'credential-expired');
        assert.equal(auth.hasAuthenticatedWalletSession(owner), false);
      } else if (change === 'replacement credential') {
        harness.staffSession = { ...staff, token: 'replacement' };
      } else {
        harness.nextState = emptyState();
        await auth.refreshProfileState();
        assert.equal(auth.hasAuthenticatedWalletSession(owner), false);
        if (change === 'same-wallet restoration') {
          harness.nextState = readyState(owner);
          await auth.refreshProfileState();
          assert.ok(auth.hasAuthenticatedWalletSession(owner));
        }
      }
      assert.equal(intent.aborted, change === 'sign-out');
      await act(async () => { release.resolve(); await completion; });
      const valid = change === 'refresh';
      assert.equal(approvals, 1);
      assert.equal(rig.calls.prepared, 1);
      assert.equal(broadcasts, valid ? 1 : 0);
      assert.deepEqual(polled, valid ? [signature] : []);
      assert.deepEqual(rig.pendingRecords(), []);
      assert.equal(rig.calls.finalized.length, valid ? 1 : 0);
      if (!valid) {
        assert.equal(rig.operation(), undefined);
        assert.deepEqual(rig.toasts, []);
      }
    });
  }
}

test('admin redemption still finalizes a submitted pack after sign-out', async () => {
  const rig = receiptHarness('admin pack');
  rig.behavior.send = async options => {
    const sent = recordSubmission(options);
    rig.session.abort();
    return sent;
  };
  await act(async () => { await rig.run(); });
  assert.equal(rig.calls.finalized.length, 1);
  assert.deepEqual(rig.pendingRecords(), []);
});

async function finishSendOnlyAdminPack(change: (wallet: WalletContextState, session: AbortController) => WalletContextState) {
  const started = deferred<void>();
  const release = deferred<string>();
  const wallet = {
    ...walletContext(owner), signTransaction: undefined,
    sendTransaction: async () => { started.resolve(); return release.promise; },
  };
  const rig = receiptHarness('admin pack', wallet);
  const polled: string[] = [];
  rig.behavior.send = options => sendReceiptSubmission({
    ...options,
    connection: {
      async getSignatureStatus(value: string) {
        polled.push(value);
        return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
      },
    } as unknown as Connection,
  });
  let pendingAtFinalize: ReturnType<typeof rig.pendingRecords> = [];
  rig.behavior.finalize = async () => { pendingAtFinalize = rig.pendingRecords(); };
  let completion!: Promise<void>;
  await act(async () => { completion = rig.run(); await started.promise; });
  const next = change(wallet, rig.session);
  rig.rerender({ connectedWallet: next.publicKey!.toBase58(), wallet: next });
  await act(async () => { release.resolve(signature); await completion; });
  assert.equal(rig.calls.sent.length, 1);
  assert.deepEqual(polled, [signature]);
  assert.deepEqual(rig.calls.finalized, [{ dropId: drop.dropId, requestId: 'request-1', transferSignature: signature }]);
  assert.equal(pendingAtFinalize?.[0]?.transferSignature, signature);
  assert.deepEqual(rig.pendingRecords(), []);
  return rig;
}

test('admin pack keeps the signature when sign-out happens while the send-only wallet prompt is open', async () => {
  await finishSendOnlyAdminPack((wallet, session) => {
    session.abort();
    return wallet;
  });
});

test('admin pack records, polls and finalizes an already sent transfer for the original wallet', async () => {
  const rig = await finishSendOnlyAdminPack(() => walletContext(destination));
  assert.equal(rig.calls.hidden, 0);
  assert.equal(rig.calls.cleared, 0);
  assert.equal(rig.calls.refreshed, 0);
  assert.equal(rig.result.current.modals.deliveryOpen, true);
  assert.deepEqual(rig.toasts, []);
});

for (const change of ['adapter', 'signing support'] as const) {
  test(`admin pack reconciles after the same wallet changes ${change} during send`, async () => {
    const rig = await finishSendOnlyAdminPack(wallet => change === 'adapter'
      ? { ...wallet, wallet: walletContext(owner).wallet }
      : { ...wallet, signTransaction: walletContext(owner).signTransaction });
    assert.equal(rig.calls.hidden, 1);
    assert.equal(rig.selected.size, 0);
    assert.equal(rig.calls.refreshed, 1);
    assert.equal(rig.result.current.modals.deliveryOpen, false);
  });
}

for (const sameAccount of [true, false]) {
  test(`admin pack confirmation times out after switching ${sameAccount ? 'adapters' : 'accounts'}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const rig = receiptHarness('admin pack');
    const submitted = deferred<void>();
    const release = deferred<void>();
    rig.behavior.send = async options => {
      recordSubmission(options);
      submitted.resolve();
      await release.promise;
      throw transactionFailure({ stage: 'submitted', signature }, timeout);
    };
    let completion!: Promise<void>;
    await act(async () => { completion = rig.run(); await submitted.promise; });
    const pending = rig.pendingRecords();
    assert.equal(pending.length, 1);
    assert.partialDeepStrictEqual(pending[0], {
      wallet: owner, requestId: 'request-1', transferSignature: signature, itemIds: [pack.id],
    });
    const otherPack = address(8);
    rig.selected.add(otherPack);
    const connectedWallet = sameAccount ? owner : destination;
    rig.rerender({ connectedWallet, wallet: walletContext(connectedWallet) });
    await act(async () => { release.resolve(); await completion; });
    assert.equal(rig.calls.prepared, 1);
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.finalized.length, 0);
    assert.equal(rig.calls.hidden, 0);
    assert.deepEqual(rig.pendingRecords(), pending);
    assert.deepEqual([...rig.selected], sameAccount ? [otherPack] : [pack.id, otherPack]);
    assert.equal(rig.result.current.modals.deliveryOpen, !sameAccount);
    assert.equal(rig.calls.refreshed, sameAccount ? 1 : 0);
    assert.equal(rig.toasts.length, sameAccount ? 1 : 0);
    if (sameAccount) assert.match(rig.toasts[0], /finalization details saved locally/);
  });
}

test('admin pack only removes the redeemed IDs from a changed selection', async () => {
  const rig = receiptHarness('admin pack');
  const otherPack = address(8);
  rig.behavior.send = async options => {
    const sent = recordSubmission(options);
    rig.selected.add(otherPack);
    return sent;
  };
  await act(async () => { await rig.run(); });
  assert.deepEqual([...rig.selected], [otherPack]);
});

for (const [outcome, override] of [
  ['timeout', false], ['timeout', true],
  ['finalization failure', false], ['finalization failure', true],
  ['success', true],
] as const) {
  test(`admin pack ${outcome} after closing Shipment${override ? ' and viewing another inventory' : ''}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const wallet = walletContext(owner);
    const rig = receiptHarness('admin pack', wallet);
    const submitted = deferred<void>();
    const resume = deferred<void>();
    rig.behavior.send = async options => {
      recordSubmission(options);
      submitted.resolve();
      await resume.promise;
      if (outcome === 'timeout') throw transactionFailure({ stage: 'submitted', signature }, timeout);
      return signature;
    };
    if (outcome === 'finalization failure') {
      rig.behavior.finalize = async () => { throw new Error('Finalization unavailable'); };
    }
    let completion!: Promise<void>;
    await act(async () => { completion = rig.run(); await submitted.promise; });
    act(() => rig.result.current.modals.closeDelivery());
    if (override) rig.rerender({ connectedWallet: owner, wallet, viewedOwner: destination });
    await act(async () => { resume.resolve(); await completion; });
    assert.equal(rig.calls.sent.length, 1);
    assert.equal(rig.calls.hidden, outcome === 'timeout' ? 0 : 1);
    assert.equal(rig.calls.refreshed, override ? 0 : 1);
    assert.equal(rig.calls.cleared, 0);
    assert.equal(rig.result.current.modals.deliveryOpen, false);
    if (outcome === 'success') {
      assert.deepEqual(rig.pendingRecords(), []);
      assert.deepEqual(rig.warnings, []);
    } else {
      assert.equal(rig.pendingRecords()[0]?.transferSignature, signature);
      assert.equal(rig.warnings.length, 1);
      assert.match(rig.warnings[0], /finalization details saved locally/);
    }
    assert.deepEqual(rig.toasts, rig.warnings);
  });
}

for (const fail of [false, true]) {
  test(`late admin pack finalization ${fail ? 'failure' : 'success'} preserves a replacement shipment dialog`, async t => {
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const rig = receiptHarness('admin pack');
    const finalizing = deferred<void>();
    const finish = deferred<void>();
    rig.behavior.finalize = async () => {
      finalizing.resolve();
      await finish.promise;
      if (fail) throw new Error('Finalization unavailable');
    };
    let completion!: Promise<void>;
    await act(async () => { completion = rig.run(); await finalizing.promise; });
    act(() => {
      rig.result.current.modals.closeDelivery();
      rig.selected.add(address(8));
      rig.result.current.modals.openDelivery();
    });
    await act(async () => { finish.resolve(); await completion; });
    assert.equal(rig.calls.hidden, 1);
    assert.equal(rig.calls.refreshed, 1);
    assert.equal(rig.pendingRecords().length, fail ? 1 : 0);
    assert.deepEqual([...rig.selected], [address(8)]);
    assert.equal(rig.result.current.modals.deliveryOpen, true);
    assert.equal(rig.toasts.length, fail ? 2 : 1);
    assert.equal(rig.warnings.length, fail ? 1 : 0);
    if (fail) assert.match(rig.warnings[0], /finalization details saved locally/);
  });
}

test('wallet changes after preparation prevent receipt broadcast', async () => {
  const rig = receiptHarness('direct');
  const preparation = deferred<void>();
  const started = deferred<void>();
  rig.behavior.prepare = () => { started.resolve(); return preparation.promise; };
  let completion!: Promise<unknown>;
  await act(async () => {
    completion = assert.rejects(rig.run(), /wallet changed/);
    await started.promise;
  });
  rig.rerender({ connectedWallet: destination, wallet: walletContext(destination) });
  await act(async () => { preparation.resolve(); await completion; });
  assert.equal(rig.calls.sent.length, 1);
  assert.equal(rig.calls.refreshed, 0);
  assert.equal(rig.calls.closed, 0);
  assert.equal(rig.result.current.receiptState.receiptOperations.size, 0);
});

test('late direct submission callbacks cannot replace newer receipt operations or close their UI', async () => {
  const rig = receiptHarness('direct');
  const started = deferred<void>();
  const release = deferred<void>();
  rig.behavior.send = async (options) => {
    started.resolve();
    await release.promise;
    return recordSubmission(options);
  };
  let completion!: Promise<void>;
  await act(async () => { completion = rig.run(); await started.promise; });
  act(() => {
    rig.result.current.receiptState.beginReceiptOperation({ wallet: owner, assetId: receipt.id, dropId: drop.dropId });
  });
  const current = rig.operation();
  await act(async () => { release.resolve(); await completion; });
  assert.deepEqual(rig.operation(), current);
  assert.equal(rig.calls.closed, 0);
  assert.equal(rig.calls.refreshed, 0);
  assert.deepEqual(rig.toasts, []);
  assert.equal(rig.result.current.modals.receiptTransferTarget?.id, receipt.id);
});
