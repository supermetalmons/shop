import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { useClaimActions } from '../../../src/shop/commerce/useClaimActions.ts';
import { useCommerceSession } from '../../../src/shop/commerce/useCommerceSession.ts';
import { usePreparedTransactionRecovery } from '../../../src/shop/commerce/usePreparedTransactionRecovery.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
afterEach(() => { cleanup(); window.localStorage.clear(); });
after(() => dom.window.close());

const publicKey = new PublicKey(Buffer.alloc(32, 1));
const connectedWallet = publicKey.toBase58();
const receipt = bs58.encode(Buffer.alloc(32, 2));
const walletContext = () => {
  const signTransaction = async () => assert.fail('Unexpected wallet approval');
  const adapter = { publicKey, signTransaction, supportedTransactionVersions: new Set([0]) };
  return { publicKey, wallet: { adapter }, signTransaction } as unknown as WalletContextState;
};

function renderClaim(t: TestContext, kind: 'numeric' | 'stripe') {
  const numeric = kind === 'numeric';
  const wallet = walletContext();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  mockMethod(t, globalThis, 'fetch', async input => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: 'anon:00000000-0000-4000-8000-000000000001', refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    assert.equal(String(input), numeric ? '/api/claims/irl/prepare' : '/api/receipts/stripe/claim/start');
    started.resolve();
    return response.promise;
  });
  const sessionSignal = new AbortController().signal;
  const showToast = t.mock.fn();
  const unhideAssetsForWallet = t.mock.fn();
  const refetchInventory = t.mock.fn(async () => ({ data: [] }));
  const unexpected = () => assert.fail('Unexpected transaction or recovery step');
  const { result, rerender } = renderHook((wallet: WalletContextState) => {
    const { modals, connectedWalletRef, prepared, receiptState, captureClaimPresentation, signer } = useCommerceSession({
      wallet, connectedWallet, claimDeepLinkCode: null, navigate: () => {},
    });
    const shared = {
      connectedWallet, connectedWalletRef, ownerRef: { current: connectedWallet }, prepared, captureClaimPresentation,
      showToast, refetchInventory, getDropConnection: unexpected, requireKnownDropConfig: unexpected, presentConfirmedNumericClaim: unexpected,
    };
    const recovery = usePreparedTransactionRecovery({
      ...shared, sessionSignal, isViewerMode: false, suspended: false, isSignedInWallet: numeric,
      hasAuthenticatedWalletSession: () => numeric, hideAssetsForWallet: unexpected, runDeliveryRecovery: unexpected, refreshProfileState: unexpected,
    });
    const { handleClaim } = useClaimActions({
      ...shared, modals, receiptState, recovery, signer, owner: connectedWallet, publicKey, inventory: [],
      blockViewerModeAction: () => false, ensureSignedIn: numeric ? async () => true : unexpected,
      signAndSendPreparedViaConnection: unexpected, unhideAssetsForWallet,
    });
    return { modals, handleClaim };
  }, { initialProps: wallet });

  act(() => result.current.modals.openClaim());
  return { result, rerender, wallet, response, started, showToast, refetchInventory, unhideAssetsForWallet };
}

test('a new numeric claim explains when the wallet lacks separate v0 signing', async t => {
  installBrowserLocks(t);
  const { result, wallet, rerender } = renderClaim(t, 'numeric');
  Object.assign(wallet.wallet!.adapter, { supportedTransactionVersions: null });
  rerender(wallet);
  await act(async () => {
    await assert.rejects(result.current.handleClaim({ code: '1234567890' }), /sign Solana v0 transactions separately/);
  });
  assert.equal(result.current.modals.claimOpen, true);
});

for (const change of ['account switch', 'loss of v0 support'] as const) {
  test(`numeric claims detect adapter changes before React updates · ${change}`, async t => {
    installBrowserLocks(t);
    const { result, wallet, started, response } = renderClaim(t, 'numeric');
    let pending!: ReturnType<typeof result.current.handleClaim>;
    await act(async () => {
      pending = result.current.handleClaim({ code: '1234567890' });
      await Promise.race([started.promise, pending]);
    });
    Object.assign(wallet.wallet!.adapter, change === 'account switch'
      ? { publicKey: PublicKey.default } : { supportedTransactionVersions: null });
    await act(async () => {
      response.resolve(Response.json({
        encodedTx: 'AA==', dropId: 'card_nft_2', blockhashContextSlot: 123,
        certificates: [1, 2, 3], certificateId: receipt, message: 'Claim prepared',
      }));
      await assert.rejects(pending, /Wallet changed while preparing claim/);
    });
    assert.equal(result.current.modals.claimOpen, true);
  });
}

for (const change of ['none', 'same-address adapter replacement', 'close and reopen'] as const) {
  test(`Stripe receipt claims refresh inventory but only dismiss the original dialog · ${change}`, async t => {
    const { result, rerender, response, started, showToast, refetchInventory, unhideAssetsForWallet } = renderClaim(t, 'stripe');
    const pending = result.current.handleClaim({ code: 'ABCDEF-1234567890', recipient: connectedWallet });
    await Promise.race([started.promise, pending]);
    if (change === 'same-address adapter replacement') rerender(walletContext());
    if (change === 'close and reopen') act(() => {
      result.current.modals.closeClaimModal();
      result.current.modals.openClaim();
    });
    await act(async () => {
      response.resolve(Response.json({
        processed: true, dropId: 'card_nft_2', deliveryId: 7, receiptsTransferred: 1,
        receiptTxs: [bs58.encode(Buffer.alloc(64, 3))], receiptAssetIds: [receipt],
      }));
      await pending;
    });
    assert.deepEqual(unhideAssetsForWallet.mock.calls.map(call => call.arguments), [[connectedWallet, [receipt]]]);
    assert.equal(refetchInventory.mock.callCount(), 1);
    assert.equal(result.current.modals.claimOpen, change !== 'none');
    assert.equal(showToast.mock.callCount(), change === 'none' ? 1 : 0);
  });
}
