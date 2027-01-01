import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { useLayoutEffect, useMemo } from 'react';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { StandardWalletAdapter, type StandardWalletAdapterConfig } from '@solana/wallet-standard-wallet-adapter-base';
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { useCommerceSession } from '../../../src/shop/commerce/useCommerceSession.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, renderHook, cleanup } = await import('@testing-library/react');
afterEach(cleanup);
after(() => dom.window.close());

const sign = 'solana:signTransaction';
const send = 'solana:signAndSendTransaction';
type Features = StandardWalletAdapterConfig['wallet']['features'];
type Change = 'unchanged' | 'sign loses v0' | 'send loses v0' | 'sign removed' | 'other account' | 'same account';

async function renderWallet(t: TestContext, initial: Change = 'unchanged', duringMount?: Change) {
  const payer = Keypair.generate();
  const address = payer.publicKey.toBase58();
  const chains = ['solana:mainnet'] as const;
  const account = { address, publicKey: payer.publicKey.toBytes(), chains, features: [sign, send] as const };
  const sendOnly = { ...account, features: [send] as const };
  const otherAccount = { ...account, address: PublicKey.default.toBase58(), publicKey: PublicKey.default.toBytes() };
  const refreshedAccount = { ...account };
  const approval = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const listeners = new Set<Parameters<Features['standard:events']['on']>[1]>();
  const version = '1.0.0';
  const signing: Extract<Features, Record<typeof sign, unknown>>[typeof sign] = {
    version, supportedTransactionVersions: ['legacy', 0],
    async signTransaction({ transaction }) {
      started.resolve();
      await approval.promise;
      const tx = VersionedTransaction.deserialize(transaction);
      tx.sign([payer]);
      return [{ signedTransaction: tx.serialize() }];
    },
  };
  const signAndSendTransaction = t.mock.fn(async () => [{ signature: new Uint8Array(64).fill(7) }]);
  let change = initial;
  const adapter = new StandardWalletAdapter({ wallet: {
    version, name: 'Test wallet', icon: 'data:image/png;base64,', chains,
    get accounts() {
      if (change === 'other account') return [otherAccount];
      if (change === 'same account') return [refreshedAccount];
      return [change === 'sign removed' ? sendOnly : account];
    },
    get features(): Features {
      return {
        'standard:connect': { version, connect: async () => ({ accounts: this.accounts }) },
        'standard:events': { version, on: (_, listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        } },
        [send]: {
          version, supportedTransactionVersions: change === 'send loses v0' ? ['legacy'] : ['legacy', 0],
          signAndSendTransaction,
        },
        ...(change !== 'sign removed' && { [sign]: change === 'sign loses v0'
          ? { ...signing, supportedTransactionVersions: ['legacy'] as const } : signing }),
      };
    },
  } });
  await adapter.connect();
  t.after(() => adapter.destroy());
  const view = renderHook(() => {
    const signTransaction = useMemo<WalletContextState['signTransaction']>(() =>
      adapter.signTransaction ? tx => adapter.signTransaction!(tx) : undefined, [adapter, adapter.connected]);
    const wallet: WalletContextState = {
      wallet: { adapter, readyState: adapter.readyState }, wallets: [], publicKey: adapter.publicKey,
      connected: adapter.connected, connecting: false, disconnecting: false, autoConnect: false,
      select: () => {}, connect: () => adapter.connect(), disconnect: () => adapter.disconnect(),
      signTransaction, signAllTransactions: undefined, signMessage: undefined, signIn: undefined,
      sendTransaction: (tx, connection, options) => adapter.sendTransaction(tx, connection, options),
    };
    const { signer, captureClaimPresentation, beginDeliveryAction } = useCommerceSession({
      wallet, connectedWallet: wallet.publicKey?.toBase58(), claimDeepLinkCode: null, navigate: () => {},
    });
    useLayoutEffect(() => {
      if (duringMount) emit(duringMount);
    }, []);
    const { signAndSendPreparedViaConnection } = useWalletTransactions(wallet, () => {});
    return { signer, captureClaimPresentation, beginDeliveryAction, signTransaction, signAndSendPreparedViaConnection };
  });
  function emit(next: Change) {
    change = next;
    for (const notify of listeners) notify({ features: adapter.wallet.features, accounts: adapter.wallet.accounts });
  }
  function update(next: Change, notifyWallet = true) {
    if (notifyWallet) act(() => emit(next));
    else change = next;
  }
  const connection = new Connection('https://rpc.invalid', { fetch: () => assert.fail('Unexpected RPC request') });
  const broadcast = t.mock.method(connection, 'sendRawTransaction', async () => 'sent');
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: payer.publicKey, recentBlockhash: PublicKey.default.toBase58(), instructions: [],
  }).compileToV0Message());
  return { ...view, adapter, address, started, approval, update, emit, tx, connection, broadcast, signAndSendTransaction };
}

for (const [change, notify, allowed] of [
  ['unchanged', true, true], ['sign loses v0', true, false], ['sign loses v0', false, false],
  ['send loses v0', true, true], ['sign removed', true, false],
] as const) {
  test(`Wallet Standard approval follows the signing feature · ${change}${notify ? '' : ' before notification'}`, async t => {
    const { result, address, started, approval, update, tx, connection, broadcast, signAndSendTransaction } = await renderWallet(t);
    const guard = result.current.signer.captureSigner(address, 'receipt');
    const pending = result.current.signAndSendPreparedViaConnection(tx, connection, guard);
    await Promise.race([started.promise, pending]);
    update(change, notify);
    approval.resolve();
    if (allowed) await pending;
    else await assert.rejects(pending, /wallet changed|cannot safely sign/i);
    assert.equal(broadcast.mock.callCount(), allowed ? 1 : 0);
    assert.equal(signAndSendTransaction.mock.callCount(), 0);
    assert.equal(result.current.signer.matchesWallet(address), allowed);
  });
}

for (const [change, preserved] of [
  ['other account', false], ['sign removed', false], ['sign loses v0', false],
  ['same account', true], ['send loses v0', true],
] as const) {
  test(`Wallet Standard returns to its initial state in one React batch · ${change}`, async t => {
    const { result, address, started, approval, emit, tx, connection, broadcast, signAndSendTransaction } = await renderWallet(t);
    const original = result.current;
    const guard = original.signer.captureSigner(address, 'receipt');
    const sameClaim = original.captureClaimPresentation();
    const sameDelivery = original.beginDeliveryAction();
    const current = () => [guard.isWalletCurrent(), sameClaim(), sameDelivery()];
    const pending = original.signAndSendPreparedViaConnection(tx, connection, guard);
    await Promise.race([started.promise, pending]);
    let beforeCommit: boolean[] = [];
    act(() => {
      emit(change);
      emit('unchanged');
      assert.equal(result.current, original);
      beforeCommit = current();
    });
    approval.resolve();
    if (preserved) await pending;
    else await assert.rejects(pending, /wallet changed/i);
    assert.deepEqual(beforeCommit, [preserved, preserved, preserved]);
    assert.deepEqual(current(), beforeCommit);
    assert.equal(broadcast.mock.callCount(), preserved ? 1 : 0);
    assert.equal(signAndSendTransaction.mock.callCount(), 0);
    assert.doesNotThrow(result.current.signer.captureSigner(address, 'receipt').assertWalletCurrent);
  });
}

test('transfer controls reflect a feature change between render and listener setup', async t => {
  const { result } = await renderWallet(t, 'unchanged', 'sign loses v0');
  assert.equal(result.current.signer.receiptSigningSupported, false);
  assert.equal(result.current.signer.canSignReceipts(), false);
});

test('reconnecting the same adapter without a Wallet Standard change event invalidates approval', async t => {
  const { adapter, address, result } = await renderWallet(t);
  const guard = result.current.signer.captureSigner(address, 'admin-pack');
  await act(async () => {
    await adapter.disconnect();
    await adapter.connect();
    assert.equal(guard.isWalletCurrent(), false);
  });
  assert.throws(guard.assertWalletCurrent, /wallet changed/i);
  assert.doesNotThrow(result.current.signer.captureSigner(address, 'admin-pack').assertWalletCurrent);
});

test('a cached provider callback cannot restore a removed Wallet Standard signing method', async t => {
  const { result, rerender, update, address, tx, connection, broadcast, signAndSendTransaction } = await renderWallet(t);
  const wrapper = result.current.signTransaction;
  assert.ok(result.current.signer.canSignReceipts());
  update('sign removed');
  assert.equal(result.current.signer.receiptSigningSupported, false);
  assert.equal(result.current.signer.canSignReceipts(), false);
  rerender();
  assert.equal(result.current.signTransaction, wrapper);
  assert.equal(result.current.signer.receiptSigningSupported, false);
  assert.equal(result.current.signer.canSignReceipts(), false);
  assert.throws(result.current.signer.captureSigner(address, 'receipt').assertWalletCurrent, /cannot safely sign/i);
  const guard = result.current.signer.captureSigner(address, 'admin-pack');
  await result.current.signAndSendPreparedViaConnection(tx, connection, guard);
  assert.equal(signAndSendTransaction.mock.callCount(), 1);
  assert.equal(broadcast.mock.callCount(), 0);
});

test('a send-only adapter that gains signing can approve a new receipt transfer', async t => {
  const { result, update, address, approval, tx, connection, broadcast, signAndSendTransaction } = await renderWallet(t, 'sign removed');
  assert.equal(result.current.signer.canSignReceipts(), false);
  update('unchanged');
  assert.equal(result.current.signTransaction, undefined);
  assert.ok(result.current.signer.canSignReceipts());
  approval.resolve();
  const guard = result.current.signer.captureSigner(address, 'receipt');
  await result.current.signAndSendPreparedViaConnection(tx, connection, guard);
  assert.equal(broadcast.mock.callCount(), 1);
  assert.equal(signAndSendTransaction.mock.callCount(), 0);
});

test('only a fresh admin pack can use combined v0 send when separate signing is legacy-only', async t => {
  const { result, address, tx, connection, broadcast, signAndSendTransaction } = await renderWallet(t, 'sign loses v0');
  const { signer, signAndSendPreparedViaConnection } = result.current;
  assert.equal(signer.matchesWallet(address), false);
  assert.throws(signer.captureSigner(address, 'receipt').assertWalletCurrent, /cannot safely sign/i);
  const guard = signer.captureSigner(address, 'admin-pack');
  await signAndSendPreparedViaConnection(tx, connection, guard);
  assert.equal(signAndSendTransaction.mock.callCount(), 1);
  assert.equal(broadcast.mock.callCount(), 0);
});
