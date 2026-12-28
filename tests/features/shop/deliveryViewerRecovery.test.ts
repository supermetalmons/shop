import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { PublicKey, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import bs58 from 'bs58';
import { FULFILLMENT_ADMIN_WALLET_ADDRESSES } from '../../../shared/fulfillmentAccess.ts';
import { ADDRESS_ENCRYPTION_PUBLIC_KEY } from '../../../src/config/addressEncryption.ts';
import { getFrontendDrop } from '../../../src/config/deployment.ts';
import { loadPendingPreparedTransaction } from '../../../src/lib/pendingPreparedTransactions.ts';
import { useDeliveryActions } from '../../../src/shop/commerce/useDeliveryActions.ts';
import { usePreparedTransactionRecovery } from '../../../src/shop/commerce/usePreparedTransactionRecovery.ts';
import { usePreparedTransactionState } from '../../../src/shop/commerce/usePreparedTransactionState.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
afterEach(() => { cleanup(); window.localStorage.clear(); });
after(() => dom.window.close());

const wallet = FULFILLMENT_ADMIN_WALLET_ADDRESSES[0];
const drop = getFrontendDrop('card_nft_2')!;
const signature = bs58.encode(Buffer.alloc(64, 4));
const delivery = { dropId: drop.dropId, deliveryId: 17 };
const address = { formatted: 'Test', country: 'United States', countryCode: 'US', email: 'test@example.com' };
const issue = { owner: wallet, ...delivery, signature };
const presence = { scope: 'wallet', expectedWallet: wallet, stripeSessionIds: [], deliveries: [delivery] };
const unavailable = () => Response.json({ error: { code: 'unavailable', message: 'Retry later' } }, { status: 503 });
const issued = () => Response.json({ processed: true, deliveryId: 17, receiptsMinted: 1, receiptTxs: [signature], closeDeliveryTx: null });
const preparation = ['address save', 'delivery preparation', 'wallet approval'] as const;
type PreparationStep = typeof preparation[number];

function renderDelivery(t: TestContext, outcome: 'issued' | 'unavailable', options: {
  pauseAt?: PreparationStep;
  shipmentPresence?: (poll: number) => Response;
} = {}) {
  installBrowserLocks(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const publicKey = new PublicKey(wallet);
  const item = { id: bs58.encode(Buffer.alloc(32, 3)), dropId: drop.dropId, kind: 'box' as const, name: 'Pack' };
  const message = new TransactionMessage({
    payerKey: publicKey, recentBlockhash: bs58.encode(Buffer.alloc(32, 5)), instructions: [],
  }).compileToV0Message();
  const encodedTx = Buffer.from(new VersionedTransaction(message).serialize()).toString('base64');
  const steps: string[] = [];
  const pause = Promise.withResolvers<void>();
  function step(name: PreparationStep) {
    steps.push(name);
    if (name === options.pauseAt) return pause.promise;
  }
  const adapter = {
    publicKey,
    signTransaction: async (tx: VersionedTransaction) => {
      await step('wallet approval');
      tx.signatures[0] = bs58.decode(signature);
      return tx;
    },
  } as WalletContextState;
  const connection = {
    sendRawTransaction: async () => { steps.push('broadcast'); return signature; },
    getSignatureStatus: async () => ({
      context: { slot: 123 }, value: { slot: 123, err: null, confirmations: 1, confirmationStatus: 'confirmed' },
    }),
  } as unknown as Connection;
  const firstIssue = Promise.withResolvers<Response>();
  const issues: unknown[] = [];
  const polls: unknown[] = [];
  const deliveries: (typeof delivery)[] = [];
  const profileResults: boolean[] = [];
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    switch (String(input)) {
      case '/api/auth/anonymous/session':
        return Response.json({ subject: 'anon:00000000-0000-4000-8000-000000000001', refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
      case '/api/profile/addresses':
        await step('address save');
        return Response.json(JSON.parse(String(init?.body)));
      case '/api/delivery/prepare':
        await step('delivery preparation');
        return Response.json({ encodedTx, deliveryId: 17, deliveryLamports: 1, blockhashContextSlot: 123 });
      case '/api/profile/shipment-presence':
        polls.push(JSON.parse(String(init?.body)));
        return options.shipmentPresence?.(polls.length) ?? Response.json({ stripeSessionIds: [], deliveries });
      case '/api/delivery/receipts/issue':
        issues.push(JSON.parse(String(init?.body)));
        if (issues.length === 1) return firstIssue.promise;
        if (outcome === 'unavailable') return unavailable();
        deliveries.push(delivery);
        return issued();
      default: assert.fail(`Unexpected request ${input}`);
    }
  });

  const connectedWalletRef = { current: wallet };
  const ownerRef = { current: wallet };
  const deliveryActionGenerationRef = { current: 0 };
  let sessionWallet: string | undefined = wallet;
  let session = new AbortController();
  const recoveries: unknown[] = [];
  const updates: string[] = [];
  const { result, rerender } = renderHook((owner: string) => {
    ownerRef.current = owner;
    const prepared = usePreparedTransactionState(wallet, connectedWalletRef);
    const shared = {
      connectedWallet: wallet, connectedWalletRef, ownerRef, prepared, requireKnownDropConfig: () => drop,
      getDropConnection: () => connection, hideAssetsForWallet: () => { updates.push('hide assets'); },
      refetchInventory: async () => { updates.push('inventory'); return { data: [] }; },
      refreshProfileState: async () => { updates.push('profile'); return profileResults.shift() ?? true; },
      showToast: (message: string) => { updates.push(message); },
    };
    const recovery = usePreparedTransactionRecovery({
      ...shared, isViewerMode: owner !== wallet, isSignedInWallet: sessionWallet === wallet, sessionSignal: session.signal, suspended: false,
      claimModalGenerationRef: { current: 0 }, hasAuthenticatedWalletSession: address => address === sessionWallet,
      presentConfirmedNumericClaim: () => assert.fail('Unexpected claim'),
      runDeliveryRecovery: async request => { recoveries.push(request); },
    });
    const { signAndSendPreparedViaConnection } = useWalletTransactions(adapter, shared.showToast);
    return useDeliveryActions({
      ...shared, publicKey, recovery, ensureSignedIn: async () => true, blockViewerModeAction: () => owner !== wallet,
      modals: { deliveryOpen: false, openDelivery: () => {}, setDeliveryOpen: () => { updates.push('modal'); }, deliveryActionGenerationRef },
      selected: new Set([item.id]), deliverableItems: [item], canShipSelected: true, addressEncryptionPublicKey: ADDRESS_ENCRYPTION_PUBLIC_KEY,
      replaceSelection: () => {}, removeSelected: () => { updates.push('selection'); }, setVisible: () => {},
      boxLabelForDropId: () => 'Pack', figureLabelForDropId: () => 'Card', signAndSendPreparedViaConnection,
    });
  }, { initialProps: wallet });

  return {
    result, rerender, issues, recoveries, updates, polls, profileResults, steps, resume: pause.resolve,
    rejectCredential: () => firstIssue.resolve(Response.json({ error: { code: 'unauthenticated' } }, { status: 401 })),
    failFirstIssue: () => firstIssue.resolve(unavailable()),
    finishFirstIssue: () => firstIssue.resolve(issued()),
    setSignedIn(signedIn: boolean) {
      sessionWallet = signedIn ? wallet : undefined;
      rerender(wallet);
    },
    replaceSession() {
      session.abort();
      session = new AbortController();
      rerender(wallet);
    },
  };
}

for (const [index, pauseAt] of preparation.entries()) {
  test(`replacing the session during ${pauseAt} cancels the unsubmitted delivery`, async t => {
    const { result, steps, issues, updates, replaceSession, resume } = renderDelivery(t, 'issued', { pauseAt });
    let shipment!: Promise<void>;
    await act(async () => { shipment = result.current.handleShip(address); });
    const expected = preparation.slice(0, index + 1);
    assert.deepEqual(steps, expected);
    if (pauseAt === 'wallet approval') assert.equal(loadPendingPreparedTransaction(wallet)?.phase, 'preparing');
    replaceSession();
    await act(async () => { resume(); await shipment; });
    assert.deepEqual(steps, expected);
    assert.equal(loadPendingPreparedTransaction(wallet), null);
    assert.deepEqual(issues, []);
    assert.deepEqual(updates, []);
  });
}

for (const replaced of [false, true]) {
  test(`receipt issuance after a 401 ${replaced ? 'stops in a replacement session' : 'retries in the original session'}`, async t => {
    const { result, issues, updates, recoveries, replaceSession, rejectCredential } = renderDelivery(t, 'issued');
    let shipment!: Promise<void>;
    await act(async () => { shipment = result.current.handleShip(address); });
    assert.deepEqual(issues, [issue]);
    updates.length = 0;
    if (replaced) replaceSession();
    await act(async () => { rejectCredential(); await shipment; });
    assert.deepEqual(issues, replaced ? [issue] : [issue, issue]);
    if (replaced) assert.deepEqual(updates, []);
    else assert.ok(updates.includes('profile'));
    assert.deepEqual(recoveries, []);
  });
}

for (const session of ['signed out', 'signed back in before retry', 'signed back in before success', 'session replaced'] as const) {
  test(`receipt issuance stops when the submitting session ends · ${session}`, async t => {
    const { result, issues, recoveries, updates, failFirstIssue, finishFirstIssue, setSignedIn, replaceSession } = renderDelivery(t, 'issued');
    let shipment!: Promise<void>;
    await act(async () => { shipment = result.current.handleShip(address); });
    assert.deepEqual(issues, [issue]);
    updates.length = 0;
    const awaitingSuccess = session === 'signed back in before success';
    if (!awaitingSuccess) await act(async () => failFirstIssue());
    if (session === 'session replaced') replaceSession();
    else {
      setSignedIn(false);
      if (session !== 'signed out') setSignedIn(true);
    }
    await act(async () => {
      if (awaitingSuccess) finishFirstIssue();
      else t.mock.timers.tick(500);
      await shipment;
    });
    assert.deepEqual(issues, [issue]);
    assert.deepEqual(updates, []);
    assert.deepEqual(recoveries, []);
  });
}

for (const found of [true, false]) {
  test(`direct issuance in viewer mode refreshes the owner once with ${found ? 'a completed watch' : 'a failed poll just before expiry'}`, async t => {
    const { result, rerender, issues, recoveries, updates, polls, finishFirstIssue } = renderDelivery(t, 'issued', {
      shipmentPresence: poll => poll === 1 ? Response.json({ stripeSessionIds: [], deliveries: found ? [delivery] : [] }) : unavailable(),
    });
    let shipment!: Promise<void>;
    await act(async () => { shipment = result.current.handleShip(address); });
    assert.deepEqual(issues, [issue]);
    assert.ok(updates.includes('profile'));
    assert.deepEqual(polls, [presence]);
    updates.length = 0;
    rerender(PublicKey.default.toBase58());
    await act(async () => { finishFirstIssue(); await shipment; });
    await act(async () => { t.mock.timers.tick(299_000); });
    assert.deepEqual(updates, []);
    assert.deepEqual(polls, [presence]);
    await act(async () => rerender(wallet));
    assert.deepEqual(updates.toSorted(), ['inventory', 'profile']);
    await act(async () => { t.mock.timers.tick(30_000); });
    assert.deepEqual(polls, found ? [presence] : [presence, presence]);
    assert.deepEqual(updates.toSorted(), ['inventory', 'profile']);
    assert.deepEqual(recoveries, []);
  });
}

for (const outcome of ['issued', 'unavailable'] as const) {
  test(`direct shipment retries keep the admin wallet while viewing another profile · ${outcome}`, async t => {
    const { result, rerender, issues, recoveries, updates, polls, profileResults, failFirstIssue } = renderDelivery(t, outcome);
    let shipment!: Promise<void>;
    await act(async () => { shipment = result.current.handleShip(address); });
    assert.deepEqual(issues, [issue]);
    assert.deepEqual(polls, [presence]);
    assert.equal(loadPendingPreparedTransaction(wallet), null);

    updates.length = 0;
    rerender(PublicKey.default.toBase58());
    await act(async () => failFirstIssue());
    await act(async () => { t.mock.timers.tick(500); });
    await act(async () => { t.mock.timers.tick(1_000); await shipment; });
    await act(async () => { t.mock.timers.tick(2_000); });
    assert.deepEqual(issues, outcome === 'issued' ? [issue, issue] : [issue, issue, issue]);
    assert.deepEqual(polls, [presence]);
    assert.equal(updates.length, 0);
    assert.equal(recoveries.length, 0);

    if (outcome === 'issued') profileResults.push(false);
    await act(async () => rerender(wallet));
    assert.deepEqual(recoveries, outcome === 'issued' ? [] : [{ ...delivery, force: true }]);
    if (outcome === 'issued') {
      assert.deepEqual(polls, [presence, presence]);
      assert.deepEqual(updates.toSorted(), ['inventory', 'profile']);
      await act(async () => { t.mock.timers.tick(1_999); });
      assert.equal(polls.length, 2);
      await act(async () => { t.mock.timers.tick(1); });
      assert.deepEqual(polls, [presence, presence, presence]);
      assert.deepEqual(updates.toSorted(), ['inventory', 'profile', 'profile']);
      await act(async () => { t.mock.timers.tick(30_000); });
      assert.equal(polls.length, 3);
    }
  });
}
