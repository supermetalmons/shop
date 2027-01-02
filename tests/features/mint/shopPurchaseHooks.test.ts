import assert from 'node:assert/strict';
import test, { after, afterEach, mock } from 'node:test';
import { createElement, useState, type PropsWithChildren } from 'react';
import { hexToBytes } from '@noble/hashes/utils.js';
import bs58 from 'bs58';
import { Connection, PublicKey, TransactionExpiredTimeoutError, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { WalletSendTransactionError } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import * as boxMinter from '../../../src/lib/boxMinter.ts';
import { navigate } from '../../../src/navigation.ts';
import { scheduleRouteReload } from '../../../src/lib/routeLoading.ts';
import { TOAST_FADE_MS, TOAST_VISIBLE_MS } from '../../../src/shop/ui/feedback.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useHeaderWallet } = await import('../../../src/shop/account/useHeaderWallet.ts');
const { useStripeCheckoutLaunch } = await import('../../../src/hooks/useStripeCheckoutLaunch.ts');
const { useShopActionContinuation } = await import('../../../src/shop/account/useShopActionContinuation.ts');
const { useShopActionHandlers } = await import('../../../src/shop/useShopActionHandlers.ts');
const { useWalletTransactions } = await import('../../../src/shop/commerce/useWalletTransactions.ts');
const { useShopFeedback } = await import('../../../src/shop/ui/useShopFeedback.ts');
const { useMintPanelForm } = await import('../../../src/shop/purchase/useMintPanelForm.ts');
const { useShopPurchaseActionsWithRuntime: useShopPurchaseActions } = await import('../../../src/shop/purchase/useShopPurchaseActionsWithRuntime.ts');
const { useEffectiveMintStats } = await import('../../../src/shop/purchase/useShopPurchaseState.ts');
const { discountUsedKey } = await import('../../../src/shop/persistedState.ts');
type Options = Parameters<typeof useShopPurchaseActions>[0];
type Runtime = NonNullable<Parameters<typeof useShopPurchaseActions>[1]>;
const queryClients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }));
  mock.restoreAll();
  queryClients.splice(0).forEach((client) => client.clear());
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
after(() => dom.window.close());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(discountMintsPerWallet = 2) {
  const drop = { ...getFrontendDrop('card_nft_2')!, discountMintsPerWallet, forceSoldOut: false, stripeCheckoutEnabled: true };
  assert.ok(drop.dropId);
  const publicKey = new PublicKey(new Uint8Array(32).fill(1));
  const asset = new PublicKey(new Uint8Array(32).fill(2));
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: publicKey,
    recentBlockhash: publicKey.toBase58(),
    instructions: [],
  }).compileToV0Message());
  const events: string[] = [];
  const options: Options = {
    routeDrop: drop,
    routeConnection: {} as Connection,
    connectedWallet: publicKey.toBase58(),
    publicKey,
    walletBusy: false,
    authSubject: null,
    effectiveMintStats: { minted: 5, total: 100, remaining: 95, maxPerTx: 5 },
    activeDiscountAllowance: discountMintsPerWallet,
    activeDiscountScope: 'test-discount',
    activeDiscountVersion: 'test-version',
    shouldFetchMintStats: true,
    refetchStats: async () => { events.push('stats'); },
    refetchInventory: async () => { events.push('inventory'); },
    refreshInventoryAfterMint: async () => { events.push('inventory-after-mint'); },
    addLocalMintedBoxes: (quantity, dropId, ids) => {
      events.push('local-boxes');
      assert.equal(quantity, 2);
      assert.equal(dropId, drop.dropId);
      assert.deepEqual(ids, [asset.toBase58()]);
    },
    blockViewerModeAction: () => false,
    requireRouteDrop: () => drop,
    setVisible: () => { events.push('wallet-modal'); },
    showToast: (message) => { events.push(`toast:${message}`); },
    showSubmissionWarning: (message) => { events.push(`toast:${message}`); },
    isUserRejectedError: () => false,
    rememberCheckoutStarted: () => { events.push('remember-checkout'); },
    sendAndConfirmMintViaConnection: async (tx, connection) => {
      assert.equal(tx, transaction);
      assert.equal(connection, options.routeConnection);
      events.push('confirm');
      return false;
    },
  };
  const runtime: Runtime = {
    ...boxMinter,
    getDiscountProof: async () => null,
    createStripeCheckoutSession: async () => { throw new Error('Unexpected checkout'); },
    isDiscountListed: async () => false,
    fetchBoxMinterConfig: async () => ({
      maxSupply: 100, minted: 5, maxPerTx: 5,
      priceLamports: 440_000_000n, discountPriceLamports: 360_000_000n, discountMintsPerWallet,
      discountMerkleRoot: hexToBytes(drop.discountMerkleRoot),
    } as boxMinter.BoxMinterConfigAccount),
    buildMintBoxesTxWithAccounts: async () => {
      events.push('build');
      return { tx: transaction, boxAccounts: [asset] };
    },
    registerRecentExpectedInventoryAssets: (owner, cluster, ids) => {
      events.push('expected-assets');
      assert.equal(owner, publicKey.toBase58());
      assert.equal(cluster, drop.solanaCluster);
      assert.deepEqual(ids, [asset.toBase58()]);
    },
    redirect: () => { events.push('redirect'); },
  };
  return { options, runtime, events, drop };
}

function discountHarness() {
  const h = harness();
  h.options.activeDiscountScope = 'monsDiscountUsed:regression';
  h.options.activeDiscountVersion = 'regression:v1';
  h.options.addLocalMintedBoxes = (quantity) => {
    assert.equal(quantity, 1);
    h.events.push('local-boxes');
  };
  h.runtime.isDiscountListed = async () => true;
  h.runtime.fetchDiscountMintRecordUsedCount = async () => 0;
  h.runtime.getDiscountProof = async () => [new Uint8Array(32)];
  h.runtime.buildMintDiscountedBoxTxWithAccounts = (connection, config, payer, quantity, proof, drop) => {
    assert.equal(proof.length, 1);
    return h.runtime.buildMintBoxesTxWithAccounts(connection, config, payer, quantity, drop);
  };
  return h;
}

test('confirmed mint resets controls and registers expected assets before a slow refresh finishes', async () => {
  const { options, runtime, events } = harness();
  const refresh = deferred<void>();
  options.refreshInventoryAfterMint = () => {
    events.push('inventory-after-mint');
    return refresh.promise;
  };
  const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
  await waitFor(() => assert.equal(result.current.discountChecking, false));
  let mint!: Promise<void>;
  await act(async () => { mint = result.current.handleMint(2); });
  assert.equal(result.current.successfulMintToken, 1);
  assert.equal(result.current.minting, true);
  assert.deepEqual(events, ['build', 'confirm', 'expected-assets', 'local-boxes', 'stats', 'inventory-after-mint']);
  await act(async () => { await result.current.handleMint(2); });
  assert.equal(events.filter((event) => event === 'build').length, 1);
  await act(async () => {
    refresh.resolve();
    await mint;
  });
  assert.equal(result.current.minting, false);
  assert.equal(result.current.successfulMintToken, 1);
});

test('a failed lookup only blocks quantities that could qualify for the discount', async t => {
  t.mock.method(console, 'warn', () => {});
  const { options, runtime, events } = harness(1);
  runtime.isDiscountListed = async () => { throw new Error('Offline'); };
  const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
  await waitFor(() => assert.ok(result.current.retryDiscount));
  await act(async () => { await result.current.handleMint(1); });
  assert.deepEqual(events, []);
  await act(async () => { await result.current.handleMint(2); });
  assert.equal(result.current.successfulMintToken, 1);
  assert.ok(result.current.retryDiscount);
});

test('a failed lookup cannot authorize full price when the live allowance covers the order', async t => {
  t.mock.method(console, 'warn', () => {});
  const { options, runtime, events } = harness(1);
  runtime.isDiscountListed = async () => { throw new Error('Offline'); };
  const fetchConfig = runtime.fetchBoxMinterConfig;
  runtime.fetchBoxMinterConfig = async (...args) => ({ ...await fetchConfig(...args), discountMintsPerWallet: 2 });
  const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
  await waitFor(() => assert.ok(result.current.retryDiscount));
  await act(async () => { await assert.rejects(result.current.handleMint(2), /discount.*Refresh/i); });
  assert.deepEqual(events, []);
  assert.equal(result.current.minting, false);
});

function useMintActions(props: Options, runtime: Runtime) {
  const purchase = useShopPurchaseActions(props, runtime);
  const continuation = useShopActionContinuation({
    connectedWallet: props.connectedWallet, scopeKey: props.routeDrop?.dropId ?? '/', showToast: props.showToast,
    ensureWalletConnected: async () => props.connectedWallet ?? null,
    ensureSignedIn: async () => assert.fail('Mint does not need a sign-in'),
  });
  const handlers = useShopActionHandlers({
    continuation, purchase, routeDropId: props.routeDrop?.dropId,
    blockViewerModeAction: props.blockViewerModeAction, showToast: props.showToast,
  } as Parameters<typeof useShopActionHandlers>[0]);
  return { purchase, handlers, pending: continuation.pendingAction };
}

function renderWalletMint(options: Options, runtime: Runtime, wallet: WalletContextState) {
  return renderHook(({ suspended, buyer }) => {
    const feedback = useShopFeedback(suspended, buyer.connectedWallet);
    const { sendAndConfirmMintViaConnection } = useWalletTransactions(wallet, feedback.showToast);
    const actions = useMintActions({ ...buyer, ...feedback, sendAndConfirmMintViaConnection }, runtime);
    return { ...actions, feedback };
  }, { initialProps: { suspended: false, buyer: options } });
}

test('hidden submission warnings get a full display interval and ordinary toasts never replay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { result, rerender } = renderHook((hidden: boolean) => useShopFeedback(hidden, 'buyer'), { initialProps: true });
  act(() => result.current.showSubmissionWarning('Check wallet'));
  act(() => t.mock.timers.tick(60_000));
  assert.equal(result.current.toast, null);
  rerender(false);
  act(() => result.current.showToast('Unrelated notice'));
  assert.equal(result.current.toast, 'Check wallet');
  assert.equal(result.current.toastVisible, true);
  act(() => t.mock.timers.tick(TOAST_VISIBLE_MS));
  assert.equal(result.current.toastVisible, false);
  act(() => t.mock.timers.tick(TOAST_FADE_MS));
  assert.equal(result.current.toast, null);
  rerender(true);
  act(() => result.current.showToast('Hidden notice'));
  rerender(false);
  assert.equal(result.current.toast, null);
});

for (const timing of ['before', 'during'] as const) {
  test(`switching tabs ${timing} a submission warning preserves a full visible interval`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let visible = timing === 'during';
    t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
    const switchTab = (active: boolean) => act(() => {
      visible = active;
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
    const { result } = renderHook(() => useShopFeedback(false, 'buyer'));
    act(() => result.current.showSubmissionWarning('Check wallet'));
    if (visible) {
      assert.equal(result.current.toastVisible, true);
      act(() => t.mock.timers.tick(TOAST_VISIBLE_MS - 1));
      switchTab(false);
    }
    act(() => t.mock.timers.tick(60_000));
    assert.equal(result.current.toast, null);
    switchTab(true);
    assert.equal(result.current.toast, 'Check wallet');
    act(() => t.mock.timers.tick(TOAST_VISIBLE_MS - 1));
    assert.equal(result.current.toastVisible, true);
    act(() => t.mock.timers.tick(1));
    assert.equal(result.current.toastVisible, false);
    act(() => t.mock.timers.tick(TOAST_FADE_MS));
    assert.equal(result.current.toast, null);
  });
}

test('a submission warning from the background is discarded when the wallet changes', t => {
  let visible = false;
  t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
  const { result, rerender } = renderHook((wallet: string) => useShopFeedback(false, wallet), { initialProps: 'buyer' });
  act(() => result.current.showSubmissionWarning('Check wallet'));
  assert.equal(result.current.toast, null);
  rerender('other');
  rerender('buyer');
  visible = true;
  act(() => { document.dispatchEvent(new window.Event('visibilitychange')); });
  assert.equal(result.current.toast, null);
});

test('a wallet change clears visible warnings and invalidates callbacks from the old session', () => {
  const { result, rerender } = renderHook((wallet: string) => useShopFeedback(false, wallet), { initialProps: 'buyer' });
  const report = result.current.showSubmissionWarning;
  act(() => report('Original warning'));
  rerender('other');
  assert.equal(result.current.toast, null);
  rerender('buyer');
  act(() => report('Stale warning'));
  assert.equal(result.current.toast, null);
});

for (const mode of ['mint', 'discount'] as const) {
  for (const destination of ['product', 'preview', 'other wallet'] as const) {
    test(`${mode} keeps an unresolved wallet warning scoped to the buyer on ${destination}`, async () => {
      const { options, runtime, events } = mode === 'mint' ? harness() : discountHarness();
      const reply = deferred<void>();
      const wallet = {
        async sendTransaction() {
          events.push('wallet send');
          await reply.promise;
          throw new WalletSendTransactionError('Failed to fetch', new TypeError('Failed to fetch'));
        },
      } as unknown as WalletContextState;
      const { result, rerender } = renderWalletMint(options, runtime, wallet);
      await waitFor(() => assert.equal(result.current.purchase.discountChecking, false));
      await act(async () => {
        const { handlers } = result.current;
        void (mode === 'mint' ? handlers.handleMint(2) : handlers.handleDiscountMint(1));
      });
      assert.deepEqual(events, ['build', 'wallet send']);
      if (destination !== 'product') rerender({ suspended: true, buyer: { ...options, routeDrop: null, routeConnection: null } });
      await act(async () => reply.resolve());
      await waitFor(() => assert.equal(result.current.pending, null));
      if (destination !== 'product') {
        assert.equal(result.current.feedback.toast, null);
        act(() => result.current.feedback.showToast('ordinary notice'));
        if (destination === 'other wallet') {
          const publicKey = new PublicKey(new Uint8Array(32).fill(3));
          await act(async () => rerender({ suspended: true, buyer: { ...options, connectedWallet: publicKey.toBase58(), publicKey } }));
        }
        await act(async () => rerender({ suspended: false, buyer: options }));
      }
      if (destination === 'other wallet') assert.equal(result.current.feedback.toast, null);
      else assert.match(result.current.feedback.toast!, /check your wallet activity/i);
      assert.deepEqual(events, ['build', 'wallet send']);
    });
  }
}

for (const mode of ['mint', 'discount'] as const) {
  for (const [phase, change, started] of [
    ['build', 'route', ['build']],
    ['signing', 'wallet', ['build', 'sign']],
    ['expiry', 'route', ['build', 'sign', 'send']],
    ['expiry', 'wallet', ['build', 'sign', 'send']],
    ['lost response', 'route', ['build', 'sign', 'send']],
    ['lost response', 'wallet', ['build', 'sign', 'send']],
    ['wallet timeout', 'route', ['build', 'wallet send']],
    ['wallet timeout', 'wallet', ['build', 'wallet send']],
    ['broadcast', 'route', ['build', 'sign', 'send']],
    ['wallet send', 'wallet', ['build', 'wallet send']],
  ] as const) {
    test(`${mode} handles a ${change} change during ${phase}`, async () => {
      const { options, runtime, events } = mode === 'mint' ? harness() : discountHarness();
      const gate = deferred<void>();
      const build = runtime.buildMintBoxesTxWithAccounts;
      runtime.buildMintBoxesTxWithAccounts = async (...args) => {
        const mint = await build(...args);
        if (phase === 'build') await gate.promise;
        return mint;
      };
      const signature = bs58.encode(new Uint8Array(64).fill(7));
      const timeout = phase === 'wallet timeout' ? structuredClone(new TransactionExpiredTimeoutError(signature, 30)) : null;
      const wallet = {
        signTransaction: phase === 'wallet send' || timeout ? undefined : async (tx: VersionedTransaction) => {
          events.push('sign');
          if (phase === 'signing') await gate.promise;
          tx.signatures[0].fill(7);
          return tx;
        },
        async sendTransaction() {
          events.push('wallet send');
          await gate.promise;
          if (timeout) throw new WalletSendTransactionError(timeout.message, timeout);
          return signature;
        },
      } as unknown as WalletContextState;
      options.routeConnection = {
        async sendRawTransaction() {
          events.push('send');
          await gate.promise;
          if (phase === 'expiry') throw new Error('Transaction simulation failed: Blockhash not found');
          if (phase === 'lost response') throw new TypeError('Failed to fetch');
          return signature;
        },
        async getSignatureStatus(polled: string) {
          events.push('poll');
          assert.equal(polled, signature);
          return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
        },
      } as unknown as Connection;
      const { result, rerender } = renderWalletMint(options, runtime, wallet);
      await waitFor(() => assert.equal(result.current.purchase.discountChecking, false));
      await act(async () => {
        const { handlers } = result.current;
        void (mode === 'mint' ? handlers.handleMint(2) : handlers.handleDiscountMint(1));
      });
      assert.deepEqual(events, started);
      const publicKey = new PublicKey(new Uint8Array(32).fill(3));
      const buyer = change === 'route' ? { ...options, routeDrop: null, routeConnection: null }
        : { ...options, publicKey, connectedWallet: publicKey.toBase58() };
      rerender({ suspended: false, buyer });
      assert.equal(result.current.pending?.phase, 'running');
      await act(async () => gate.resolve());
      await waitFor(() => assert.equal(result.current.pending, null));
      const { toast } = result.current.feedback;
      assert.deepEqual(events.slice(started.length), phase === 'broadcast' || phase === 'wallet send'
        ? ['poll', 'expected-assets', 'local-boxes', 'stats', 'inventory-after-mint'] : []);
      if (timeout && change === 'route') {
        assert.equal('signature' in timeout, false);
        assert.equal(toast, timeout.message);
      } else if (phase === 'lost response' && change === 'route') {
        assert.match(toast!, /^Transaction may have been submitted/);
        assert.ok(toast?.includes(signature));
      } else {
        assert.equal(toast, null);
      }
    });
  }
}

function renderMintRetry(options: Options, runtime: Runtime) {
  const lookup = Promise.withResolvers<boolean>();
  let attempts = 0;
  runtime.isDiscountListed = async () => {
    if (++attempts === 1) throw new Error('Offline');
    return lookup.promise;
  };
  const view = renderHook((props: Options) => {
    const { purchase, handlers, pending } = useMintActions(props, runtime);
    const form = useMintPanelForm({
      ...props.routeDrop!, stats: props.effectiveMintStats,
      onMint: handlers.handleMint, onDiscountMint: handlers.handleDiscountMint,
      busy: purchase.minting, actionsBlocked: Boolean(pending),
      discountAvailable: purchase.discountAvailable, discountMaxQuantity: purchase.discountMaxQuantity,
    });
    return { purchase, handlers, form, pending };
  }, { initialProps: options });
  return { ...view, lookup, attempts: () => attempts };
}

for (const outcome of ['regular', 'discount', 'unavailable', 'wallet change', 'price change']) {
  test(`Mint retries the failed wallet lookup once and checks the original price (${outcome})`, async t => {
    t.mock.method(console, 'warn', () => {});
    const { options, runtime, events } = discountHarness();
    const { result, rerender, lookup, attempts } = renderMintRetry(options, runtime);
    await waitFor(() => assert.ok(result.current.purchase.retryDiscount));
    await act(async () => {
      void result.current.handlers.handleMint(1);
      void result.current.handlers.handleMint(1);
    });
    assert.equal(attempts(), 2);
    assert.equal(result.current.purchase.discountChecking, true);
    assert.equal(result.current.purchase.minting, false);
    assert.deepEqual(events, []);
    if (outcome === 'wallet change') {
      const publicKey = new PublicKey(new Uint8Array(32).fill(3));
      rerender({ ...options, publicKey, connectedWallet: publicKey.toBase58() });
    }
    if (outcome === 'price change') {
      const fetchConfig = runtime.fetchBoxMinterConfig;
      runtime.fetchBoxMinterConfig = async (...args) => ({ ...await fetchConfig(...args), priceLamports: 500_000_000n });
    }
    await act(async () => {
      if (outcome === 'unavailable') lookup.reject(new Error('Offline'));
      else lookup.resolve(outcome === 'discount');
    });
    await waitFor(() => assert.equal(result.current.pending, null));
    if (outcome === 'unavailable') assert.deepEqual(events, ['toast:Couldn’t verify the mint price. Please try again.']);
    else if (outcome === 'price change') assert.match(events.join(), /^toast:Mint prices changed/);
    else if (outcome === 'regular') assert.deepEqual(events, ['build', 'confirm', 'expected-assets', 'local-boxes', 'stats', 'inventory-after-mint']);
    else {
      assert.deepEqual(events, []);
      if (outcome === 'discount') {
        assert.equal(result.current.purchase.discountAvailable, true);
        await act(async () => { void result.current.handlers.handleDiscountMint(1); });
        await waitFor(() => assert.equal(result.current.purchase.successfulMintToken, 1));
      }
    }
  });
}

for (const source of ['shop', 'chain']) for (const change of ['size', 'stock', 'transaction limit']) {
  test(`Mint stops when ${change} changes in the ${source} during an eligibility retry`, async t => {
    t.mock.method(console, 'warn', () => {});
    const { options, runtime, events, drop } = harness();
    if (change === 'size') {
      drop.mintSelection = getFrontendDrop('little_swag_hoodies')!.mintSelection;
      options.effectiveMintStats = { ...options.effectiveMintStats!, mintSelectionAvailability: { L: 1, XL: 15, '2XL': 4 } };
      runtime.buildMintVariantBoxTxWithAccounts = async () => assert.fail('A sold-out size must not reach the builder');
    }
    const { result, rerender, lookup, attempts } = renderMintRetry(options, runtime);
    await waitFor(() => assert.ok(result.current.purchase.retryDiscount));
    act(() => {
      if (change === 'size') result.current.form.toggleSize('L');
      else result.current.form.setQuantity(2);
    });
    await act(async () => { void result.current.form.handleMint(); });
    assert.equal(attempts(), 2);
    assert.equal(result.current.purchase.discountChecking, true);
    if (source === 'shop') {
      runtime.fetchBoxMinterConfig = async () => assert.fail('A stale selection must stop before fetching the config');
      const update = change === 'size' ? { mintSelectionAvailability: { L: 0, XL: 15, '2XL': 4 } }
        : change === 'stock' ? { remaining: 1 } : { maxPerTx: 1 };
      rerender({ ...options, effectiveMintStats: { ...options.effectiveMintStats!, ...update } });
      assert.equal(result.current.form.selectedSize, null);
      assert.equal(result.current.form.quantity, 1);
    } else {
      const fetchConfig = runtime.fetchBoxMinterConfig;
      runtime.fetchBoxMinterConfig = async (...args) => {
        const config = await fetchConfig(...args);
        if (change === 'size') return { ...config, mintVariantKind: 1, mintVariantStartIds: [1, 16, 31],
          mintVariantEndIds: [15, 30, 34], mintVariantNextIds: [16, 16, 31] };
        return change === 'stock' ? { ...config, minted: 99 } : { ...config, maxPerTx: 1 };
      };
    }
    await act(async () => lookup.resolve(false));
    await waitFor(() => assert.equal(result.current.pending, null));
    assert.deepEqual(events, [change === 'size' ? 'toast:That size is no longer available.' : 'toast:That quantity is no longer available.']);
  });
}

test('Stripe retry retains the operation after credential resolution and stores the size purchase before redirect', async () => {
  const { options, runtime, events, drop } = harness();
  const sizedDrop = {
    ...drop,
    itemsPerBox: 0,
    mintSelection: { kind: 'size' as const, options: [{ key: 'L', label: 'L', startId: 1, endId: 10 }] },
  };
  options.routeDrop = sizedDrop;
  options.requireRouteDrop = () => sizedDrop;
  options.effectiveMintStats = { minted: 5, total: 100, remaining: 95, mintSelectionAvailability: { L: 10 } };
  const requests: Array<{ id: string; quantity?: number }> = [];
  const markers: Parameters<Options['rememberCheckoutStarted']>[0][] = [];
  runtime.createStripeCheckoutSession = async (request, operationId, onCredential) => {
    requests.push({ id: operationId, quantity: request.quantity });
    onCredential?.('anonymous-subject');
    if (requests.length === 1) throw new TypeError('fetch failed');
    return { id: 'cs_test_retry', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'anonymous-subject' };
  };
  options.rememberCheckoutStarted = (marker) => { markers.push(marker); events.push('remember-checkout'); };
  const { result, rerender } = renderHook((props: Options) => useShopPurchaseActions(props, runtime), { initialProps: options });
  assert.equal(result.current.stripePaymentBusy, false);
  await act(async () => { await result.current.handleStripePayment(3, 'L'); });
  assert.equal(result.current.stripePaymentBusy, false);
  assert.equal(markers.length, 0);
  rerender({ ...options, authSubject: 'anonymous-subject' });
  await act(async () => { await result.current.handleStripePayment(3, 'L'); });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].id, requests[1].id);
  assert.deepEqual(requests.map((request) => request.quantity), [1, 1]);
  assert.deepEqual(markers.map(({ createdAt, ...marker }) => {
    assert.equal(typeof createdAt, 'number');
    return marker;
  }), [{
    sessionId: 'cs_test_retry', dropId: drop.dropId, authSubject: 'anonymous-subject',
    quantity: 1, remainingBeforeCheckout: 95, variantKey: 'L', variantRemainingBeforeCheckout: 10,
  }]);
  assert.deepEqual(events.slice(-2), ['remember-checkout', 'redirect']);
  assert.equal(result.current.stripePaymentBusy, true);
});

for (const returningBy of ['pageshow', 'app navigation'] as const) {
  test(`Stripe redirect remains protected until ${returningBy}`, async () => {
    const { options, runtime, events } = harness();
    const createSession = mock.fn(async () => ({
      id: 'cs_test_redirect', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'anonymous-subject',
    }));
    runtime.createStripeCheckoutSession = createSession;
    const { result, rerender } = renderHook((props: Options) => useShopPurchaseActions(props, runtime), { initialProps: options });
    assert.equal(result.current.stripePaymentBusy, false);
    const start = result.current.handleStripePayment;
    await act(async () => { await Promise.all([start(1), start(1)]); });
    assert.equal(result.current.stripePaymentBusy, true);
    rerender({ ...options, authSubject: 'anonymous-subject' });
    act(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: false })));
    await act(async () => { await start(1); });
    assert.equal(createSession.mock.callCount(), 1);
    assert.deepEqual(events, ['remember-checkout', 'redirect']);
    assert.equal(result.current.stripePaymentBusy, true);
    if (returningBy === 'pageshow') {
      act(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true })));
    } else {
      const previousEvent = globalThis.Event;
      Object.defineProperty(globalThis, 'Event', { configurable: true, value: dom.window.Event });
      try { act(() => navigate('/divination_machina_x')); }
      finally { Object.defineProperty(globalThis, 'Event', { configurable: true, value: previousEvent }); }
      assert.equal(window.location.pathname, '/divination_machina_x');
    }
    assert.equal(result.current.stripePaymentBusy, false);
  });
}

test('a failed Stripe redirect clears navigation protection and leaves checkout retryable', async () => {
  const { options, runtime, events } = harness();
  runtime.createStripeCheckoutSession = async () => ({
    id: 'cs_test_redirect_failure', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'anonymous-subject',
  });
  runtime.redirect = () => { throw new Error('Navigation blocked'); };
  const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
  await act(async () => { await result.current.handleStripePayment(1); });
  assert.equal(result.current.stripePaymentBusy, false);
  assert.deepEqual(events, ['remember-checkout', 'toast:Navigation blocked']);
  runtime.redirect = () => { events.push('redirect'); };
  await act(async () => { await result.current.handleStripePayment(1); });
  assert.equal(result.current.stripePaymentBusy, true);
  assert.deepEqual(events.slice(-2), ['remember-checkout', 'redirect']);
});

function visitHistoryEntry(url: string) {
  act(() => {
    window.history.pushState(null, '', url);
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
}

for (const [change, url, redirects] of [
  ['fragment', '#inventory', true], ['query', '?item=2#inventory', false], ['product', '/', false],
] as const) {
  test(`a ${change} change during Stripe session creation ${redirects ? 'keeps' : 'cancels'} the redirect`, async () => {
    const { options, runtime, events } = harness();
    const response = deferred<void>();
    runtime.createStripeCheckoutSession = async () => {
      await response.promise;
      return { id: 'cs_test_pending', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'buyer' };
    };
    window.history.replaceState(null, '', '/card_nft_2?item=1#art');
    const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
    let checkout!: Promise<void>;
    act(() => { checkout = result.current.handleStripePayment(1); });
    visitHistoryEntry(url);
    const busy = result.current.stripePaymentBusy;
    await act(async () => { response.resolve(); await checkout; });
    assert.equal(busy, redirects);
    assert.deepEqual(events, redirects ? ['remember-checkout', 'redirect'] : ['remember-checkout']);
  });
}

let recoveryTime = 1_800_000_000_000;
test('stopping a stalled redirect releases reload protection and only retries the interrupted checkout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: recoveryTime += 120_000 });
  const stop = t.mock.method(window, 'stop', () => {});
  const { options, runtime } = harness();
  window.history.replaceState(null, '', '/card_nft_2?item=1#art');
  const returnUrls: Array<string | undefined> = [];
  const operations: string[] = [];
  runtime.createStripeCheckoutSession = async (request, operationId, onCredential) => {
    returnUrls.push(request.returnUrl);
    operations.push(operationId);
    onCredential?.('buyer');
    return { id: 'cs_test_wait', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'buyer' };
  };
  const { result } = renderHook(() => useShopPurchaseActions({ ...options, authSubject: 'buyer' }, runtime));
  const start = (quantity = 1) => act(async () => { await result.current.handleStripePayment(quantity); });
  await start();
  visitHistoryEntry('#inventory');
  let reloads = 0;
  const cancelRecovery = scheduleRouteReload(() => { reloads++; });
  t.after(cancelRecovery);
  act(() => { t.mock.timers.tick(9_999); });
  assert.equal(result.current.stopStripeRedirect, undefined);
  act(() => { t.mock.timers.tick(30_001); });
  const stopFirst = result.current.stopStripeRedirect;
  assert.ok(stopFirst);
  assert.equal(reloads, 0);
  assert.equal(result.current.stripePaymentBusy, true);
  await start();
  assert.equal(operations.length, 1);
  act(stopFirst);
  assert.equal(result.current.stripePaymentBusy, false);
  assert.equal(result.current.stopStripeRedirect, undefined);
  t.mock.timers.tick(1_000);
  assert.equal(reloads, 1);

  visitHistoryEntry('#details');
  await start();
  assert.equal(operations[1], operations[0]);
  assert.equal(returnUrls[0], 'https://mons.shop/card_nft_2?item=1#art');
  assert.equal(returnUrls[1], returnUrls[0]);
  act(stopFirst);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(result.current.stripePaymentBusy, true);
  act(() => { window.dispatchEvent(new window.PageTransitionEvent('pagehide')); });
  act(() => { window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true })); });
  await start();
  assert.notEqual(operations[2], operations[1]);
  assert.equal(returnUrls[2], window.location.href);
  act(() => { t.mock.timers.tick(10_000); });
  act(result.current.stopStripeRedirect!);
  await start(2);
  assert.notEqual(operations[3], operations[2]);
  assert.equal(operations.length, 4);
  act(() => { t.mock.timers.tick(10_000); });
  act(result.current.stopStripeRedirect!);
  act(() => { window.dispatchEvent(new window.Event('popstate')); });
  await start(2);
  assert.notEqual(operations[4], operations[3]);
});

for (const leaving of [false, true]) {
  test(`Stripe waits for marker persistence ${leaving ? 'without redirecting an unmounted drop' : 'before redirecting'}`, async () => {
    const { drop, events } = harness();
    const saving = deferred<void>();
    const release = deferred<void>();
    const { result, unmount } = renderHook(() => useStripeCheckoutLaunch(drop.dropId));
    let launch!: Promise<void>;
    await act(async () => {
      launch = result.current.launch({
        authSubject: 'buyer', request: { dropId: drop.dropId, quantity: 1 },
        createSession: async () => ({ id: 'cs_test_saved', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'buyer' }),
        async remember(_session, _operation, isActive) {
          saving.resolve();
          await release.promise;
          events.push('saved');
          if (isActive()) events.push('published');
        },
        redirect: () => events.push('redirect'),
      }).then(() => { events.push('finished'); });
      await saving.promise;
    });
    assert.deepEqual(events, []);
    assert.equal(result.current.busy, true);
    if (leaving) unmount();
    await act(async () => { release.resolve(); await launch; });
    assert.deepEqual(events, leaving ? ['saved', 'finished'] : ['saved', 'published', 'redirect', 'finished']);
  });
}

for (const stage of ['response', 'marker write']) test(`a checkout abandoned during the ${stage} cannot redirect or unlock a newer checkout`, async () => {
  const { options, runtime } = harness();
  const first = deferred<void>();
  const operations: string[] = [];
  const saved: string[] = [];
  const redirects: string[] = [];
  runtime.createStripeCheckoutSession = async (_, operationId) => {
    const id = 'cs_test_' + operations.length;
    operations.push(operationId);
    if (stage === 'response' && id === 'cs_test_0') await first.promise;
    return { id, url: 'https://checkout.stripe.com/' + id, livemode: false, authSubject: 'buyer' };
  };
  runtime.redirect = url => redirects.push(url);
  options.rememberCheckoutStarted = async marker => {
    if (stage === 'marker write' && marker.sessionId === 'cs_test_0') await first.promise;
    saved.push(marker.sessionId);
  };
  const visit = (path: string) => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new window.Event('mons:navigate'));
  };
  visit('/card_nft_2');
  const { result } = renderHook(() => useShopPurchaseActions({ ...options, authSubject: 'buyer' }, runtime));
  let abandoned!: Promise<void>;
  await act(async () => { abandoned = result.current.handleStripePayment(1); });
  act(() => visit('/'));
  assert.equal(result.current.stripePaymentBusy, false);
  act(() => visit('/card_nft_2'));
  let current!: Promise<void>;
  await act(async () => { current = result.current.handleStripePayment(1); });
  assert.equal(operations.length, 2);
  assert.notEqual(operations[0], operations[1]);
  assert.deepEqual(saved, ['cs_test_1']);
  assert.deepEqual(redirects, []);
  assert.equal(result.current.stripePaymentBusy, true);
  await act(async () => { first.resolve(); await Promise.all([abandoned, current]); });
  assert.deepEqual(saved, ['cs_test_1', 'cs_test_0']);
  assert.deepEqual(redirects, ['https://checkout.stripe.com/cs_test_1']);
  assert.equal(result.current.stripePaymentBusy, true);
});

for (const outcome of ['pageshow', 'navigation', 'session failure', 'redirect failure'] as const) {
  test(`root recovery protects an unmounted Stripe checkout until ${outcome}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: recoveryTime += 120_000 });
    const { options, runtime, events } = harness();
    const response = deferred<void>();
    runtime.createStripeCheckoutSession = async () => {
      await response.promise;
      if (outcome === 'session failure') throw new Error('Checkout failed');
      return { id: 'cs_test_unmounted', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'anonymous-subject' };
    };
    if (outcome === 'redirect failure') runtime.redirect = () => { throw new Error('Navigation blocked'); };
    const { result, unmount } = renderHook(() => useShopPurchaseActions(options, runtime));
    let checkout!: Promise<void>;
    await act(async () => { checkout = result.current.handleStripePayment(1); });
    unmount();
    window.dispatchEvent(new window.Event('popstate'));
    let reloads = 0;
    const cancelRecovery = scheduleRouteReload(() => { reloads++; });
    try {
      t.mock.timers.tick(1_000);
      assert.equal(reloads, 0);
      assert.deepEqual(events, []);
      await act(async () => { response.resolve(); await checkout; });
      if (outcome === 'pageshow' || outcome === 'navigation') {
        assert.deepEqual(events, ['remember-checkout', 'redirect']);
        t.mock.timers.tick(30_000);
        assert.equal(reloads, 0);
        window.dispatchEvent(outcome === 'pageshow'
          ? new window.PageTransitionEvent('pageshow', { persisted: true })
          : new window.Event('popstate'));
      } else {
        assert.deepEqual(events, outcome === 'session failure'
          ? ['toast:Checkout failed'] : ['remember-checkout', 'toast:Navigation blocked']);
      }
      t.mock.timers.tick(1_000);
      assert.equal(reloads, 1);
    } finally {
      cancelRecovery();
      await act(async () => { response.resolve(); await checkout; });
    }
  });
}

for (const outcome of ['success', 'failure'] as const) {
  test(`pending Stripe checkout prevents disconnect until ${outcome}`, async () => {
    mock.method(Connection.prototype, 'getAccountInfo', async () => null);
    const { options, runtime, events } = harness();
    options.authSubject = 'signed-in-subject';
    const checkout = deferred<void>();
    runtime.createStripeCheckoutSession = async () => {
      await checkout.promise;
      if (outcome === 'failure') throw new Error('Checkout failed');
      return { id: 'cs_test_pending', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: options.authSubject! };
    };
    const intentCancellationSignal = new AbortController().signal;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClients.push(client);
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => {
      const purchase = useShopPurchaseActions(options, runtime);
      const walletControl = useHeaderWallet({
        auth: {
          authenticated: true, sessionWallet: options.connectedWallet!, sessionResolution: 'settled',
          error: null, refreshProfileState: async () => true,
          intentCancellationSignal, signOut: async () => { events.push('sign-out'); },
        },
        wallet: {
          connected: true, publicKey: options.publicKey, wallet: null, connecting: false, disconnecting: false,
          disconnect: async () => { events.push('disconnect'); },
        },
        mutationPending: purchase.stripePaymentBusy,
        signIn: async () => true,
        showToast: options.showToast,
      });
      return { purchase, walletControl };
    }, { wrapper });
    let completion!: Promise<void>;
    act(() => { completion = result.current.purchase.handleStripePayment(1); });
    assert.equal(result.current.purchase.stripePaymentBusy, true);
    await act(async () => { await result.current.walletControl.activate(); });
    assert.equal(result.current.walletControl.open, true);
    assert.equal(result.current.walletControl.disconnectDisabled, true);
    await act(async () => { await result.current.walletControl.disconnect(); });
    assert.deepEqual(events, []);
    await act(async () => { checkout.resolve(); await completion; });
    assert.equal(result.current.purchase.stripePaymentBusy, outcome === 'success');
    if (outcome === 'success') {
      assert.equal(result.current.walletControl.disconnectDisabled, true);
      act(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true })));
    }
    assert.equal(result.current.purchase.stripePaymentBusy, false);
    assert.equal(result.current.walletControl.disconnectDisabled, false);
    assert.deepEqual(events, outcome === 'success' ? ['remember-checkout', 'redirect'] : ['toast:Checkout failed']);
    await act(async () => { await result.current.walletControl.disconnect(); });
    assert.deepEqual(events.slice(-2), ['sign-out', 'disconnect']);
  });
}

test('logout blocks retained mint and Stripe callbacks until the adapter disconnect completes', async () => {
  const { options, runtime, events } = harness();
  const logout = deferred<void>();
  const intentCancellationSignal = new AbortController().signal;
  runtime.createStripeCheckoutSession = async () => {
    events.push('checkout');
    return { id: 'cs_test_after_logout', url: 'https://checkout.stripe.com/test', livemode: false, authSubject: 'anonymous-subject' };
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const { result } = renderHook(() => {
    const [actionsBlocked, setActionsBlocked] = useState(false);
    const purchase = useShopPurchaseActions({ ...options, actionsBlocked }, runtime);
    const walletControl = useHeaderWallet({
      auth: {
        authenticated: true, sessionWallet: options.connectedWallet!, sessionResolution: 'settled',
        error: null, refreshProfileState: async () => true,
        intentCancellationSignal, signOut: async () => { events.push('sign-out'); await logout.promise; },
      },
      wallet: {
        connected: true, publicKey: options.publicKey, wallet: null, connecting: false, disconnecting: false,
        disconnect: async () => { events.push('disconnect'); },
      },
      mutationPending: purchase.stripePaymentBusy,
      onDisconnectingChange: setActionsBlocked,
      signIn: async () => true,
      showToast: options.showToast,
    });
    return { purchase, walletControl };
  }, { wrapper });
  const mint = result.current.purchase.handleMint;
  const checkout = result.current.purchase.handleStripePayment;
  let completion!: Promise<void>;
  act(() => { completion = result.current.walletControl.disconnect(); });
  await act(async () => { await mint(1); await checkout(1); });
  assert.deepEqual(events, ['sign-out']);
  assert.equal(result.current.purchase.stripePaymentBusy, false);
  await act(async () => { logout.resolve(); await completion; });
  assert.deepEqual(events, ['sign-out', 'disconnect']);
  await act(async () => { await checkout(1); });
  assert.deepEqual(events, ['sign-out', 'disconnect', 'checkout', 'remember-checkout', 'redirect']);
});

test('viewer mode stops both payment paths before any wallet or network work', async () => {
  const { options, runtime, events } = harness();
  options.blockViewerModeAction = () => true;
  const { result } = renderHook(() => useShopPurchaseActions(options, runtime));
  await act(async () => {
    await result.current.handleMint(2);
    await result.current.handleStripePayment(2);
  });
  assert.deepEqual(events, []);
  assert.equal(result.current.successfulMintToken, 0);
});

test('a confirmed discount mint cannot apply its allowance to a different wallet', async () => {
  const { options, runtime, events } = discountHarness();
  const nextKey = new PublicKey(new Uint8Array(32).fill(3));
  const confirmation = deferred<boolean>();
  let confirming = false;
  runtime.isDiscountListed = async (_drop, wallet) => wallet === options.connectedWallet;
  options.sendAndConfirmMintViaConnection = () => { confirming = true; return confirmation.promise; };
  const { result, rerender } = renderHook((props: Options) => useShopPurchaseActions(props, runtime), { initialProps: options });
  await waitFor(() => assert.equal(result.current.discountAvailable, true));
  let mint!: Promise<void>;
  await act(async () => { mint = result.current.handleDiscountMint(1); });
  assert.equal(confirming, true);
  rerender({ ...options, connectedWallet: nextKey.toBase58(), publicKey: nextKey });
  await waitFor(() => assert.equal(result.current.discountChecking, false));
  await act(async () => { confirmation.resolve(false); await mint; });
  assert.equal(result.current.discountRemainingCount, 0);
  assert.equal(result.current.discountEligible, false);
  assert.equal(result.current.discountAvailable, false);
  assert.equal(result.current.successfulMintToken, 1);
  assert.equal(result.current.discountMinting, false);
  assert.ok(events.includes('expected-assets'));
  assert.ok(events.includes('inventory-after-mint'));
  assert.equal(dom.window.localStorage.getItem(discountUsedKey(options.activeDiscountVersion, options.connectedWallet)), null);
});

test('a confirmed discount mint cannot overwrite a newer discount version in storage', async () => {
  const { options, runtime } = discountHarness();
  const confirmation = deferred<boolean>();
  let confirming = false;
  options.sendAndConfirmMintViaConnection = () => { confirming = true; return confirmation.promise; };
  const { result, rerender } = renderHook((props: Options) => useShopPurchaseActions(props, runtime), { initialProps: options });
  await waitFor(() => assert.equal(result.current.discountAvailable, true));
  let mint!: Promise<void>;
  await act(async () => { mint = result.current.handleDiscountMint(1); });
  assert.equal(confirming, true);
  runtime.fetchDiscountMintRecordUsedCount = async () => 1;
  const nextVersion = 'regression:v2';
  const nextCacheKey = discountUsedKey(nextVersion, options.connectedWallet);
  rerender({ ...options, activeDiscountVersion: nextVersion });
  await waitFor(() => assert.equal(result.current.discountChecking, false));
  assert.equal(dom.window.localStorage.getItem(nextCacheKey), '1');
  await act(async () => { confirmation.resolve(false); await mint; });
  assert.equal(result.current.discountRemainingCount, 1);
  assert.equal(result.current.successfulMintToken, 1);
  assert.equal(dom.window.localStorage.getItem(nextCacheKey), '1');
  assert.equal(dom.window.localStorage.getItem(discountUsedKey(options.activeDiscountVersion, options.connectedWallet)), null);
});

for (const contextChange of ['wallet', 'route'] as const) {
  test(`a discount mint refreshes allowance after switching ${contextChange} away and back before confirmation`, async () => {
    const { options, runtime, events } = discountHarness();
    const nextKey = new PublicKey(new Uint8Array(32).fill(3));
    const confirmation = deferred<boolean>();
    let confirming = false;
    let usedCount = 0;
    let usedReads = 0;
    runtime.fetchDiscountMintRecordUsedCount = async () => { usedReads += 1; return usedCount; };
    options.sendAndConfirmMintViaConnection = () => { confirming = true; return confirmation.promise; };
    options.refetchStats = async () => {
      events.push('stats');
      rerender({ ...options, effectiveMintStats: { minted: 6, total: 100, remaining: 94, maxPerTx: 5 } });
    };
    const { result, rerender } = renderHook((props: Options) => useShopPurchaseActions(props, runtime), { initialProps: options });
    await waitFor(() => assert.equal(result.current.discountAvailable, true));
    let mint!: Promise<void>;
    await act(async () => { mint = result.current.handleDiscountMint(1); });
    assert.equal(confirming, true);
    rerender(contextChange === 'wallet'
      ? { ...options, connectedWallet: nextKey.toBase58(), publicKey: nextKey }
      : {
        ...options, routeDrop: null, routeConnection: null, effectiveMintStats: undefined,
        activeDiscountAllowance: 0, activeDiscountScope: 'monsDiscountUsed:none', activeDiscountVersion: 'none',
      });
    await waitFor(() => assert.equal(result.current.discountChecking, false));
    rerender(options);
    await waitFor(() => assert.equal(result.current.discountAvailable, true));
    assert.equal(result.current.discountRemainingCount, 2);
    const readsBeforeConfirmation = usedReads;
    usedCount = 1;
    await act(async () => { confirmation.resolve(false); await mint; });
    await waitFor(() => assert.equal(result.current.discountRemainingCount, 1));
    assert.equal(result.current.discountChecking, false);
    assert.equal(result.current.discountAvailable, true);
    assert.equal(result.current.discountMinting, false);
    assert.equal(result.current.successfulMintToken, 1);
    assert.ok(usedReads > readsBeforeConfirmation);
    assert.ok(events.includes('stats'));
    assert.ok(events.includes('inventory-after-mint'));
    assert.equal(dom.window.localStorage.getItem(discountUsedKey(options.activeDiscountVersion, options.connectedWallet)), '1');
  });
}

test('effective supply retains forced sold-out and route-scoped Stripe adjustments', () => {
  const { drop } = harness();
  const initial: Parameters<typeof useEffectiveMintStats>[0] = {
    routeDrop: drop,
    mintStats: { minted: 5, total: 100, remaining: 95 },
    stripeCheckoutOptimisticMintProgress: { dropId: drop.dropId, quantity: 2, remainingBeforeCheckout: 95 },
  };
  const { result, rerender } = renderHook(useEffectiveMintStats, { initialProps: initial });
  assert.equal(result.current?.remaining, 93);
  rerender({ ...initial, routeDrop: { ...drop, forceSoldOut: true } });
  assert.equal(result.current?.remaining, 0);
  rerender({ ...initial, stripeCheckoutOptimisticMintProgress: { ...initial.stripeCheckoutOptimisticMintProgress!, dropId: 'another-drop' } });
  assert.equal(result.current?.remaining, 95);
});
