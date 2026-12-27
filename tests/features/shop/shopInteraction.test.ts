import assert from 'node:assert/strict';
import test from 'node:test';
import { shopActionState, shopModalState, shopWalletGuards } from '../../../src/shop/interaction.ts';

test('sign-in belongs only to the waiting action and ends before the mutation finishes', () => {
  for (const key of ['ship', 'open-ship', 'claim', 'admin-redeem', 'discount', 'mint', 'open-box', 'pending-reveal', 'reveal']) {
    const waiting = shopActionState({ key, phase: 'authenticating' }, false);
    assert.deepEqual(waiting, {
      key, signingIn: key, awaitingSignIn: true, running: false, walletActionBusy: true,
      mintBlocked: key === 'mint', revealActionBusy: ['open-box', 'pending-reveal', 'reveal'].includes(key),
    });
    assert.deepEqual(shopActionState({ key, phase: 'running' }, false),
      { ...waiting, signingIn: undefined, awaitingSignIn: false, running: true });
  }
  assert.equal(shopActionState(null, false).walletActionBusy, false);
  assert.deepEqual(shopActionState(null, true), {
    key: undefined, signingIn: undefined, awaitingSignIn: false, running: false,
    walletActionBusy: true, mintBlocked: true, revealActionBusy: false,
  });
});

const closed = {
  wallet: false, transfer: false, reveal: false, claim: false, shipment: false, notify: false,
  suspended: false, ethereumModalOpen: false, viewerMode: undefined, revealClosing: false,
};

test('the wallet picker can belong to the header while still covering product controls and other dialogs', () => {
  const picker = shopModalState({ ...closed, wallet: true });
  assert.equal(picker.activeLayer, 'wallet');
  assert.equal(picker.productSuspended, true);
  assert.equal(picker.headerSuspended, false);
  const covered = shopModalState({ ...closed, wallet: true, reveal: true, transfer: true, notify: true });
  assert.equal(covered.activeLayer, 'wallet');
  assert.equal(covered.headerSuspended, true);
  assert.equal(covered.revealSuspended, true);
  assert.equal(covered.notifySuspended, true);
  assert.equal(covered.toastAboveModal, true);
  const ethereum = shopModalState({ ...closed, ethereumModalOpen: true });
  assert.equal(ethereum.headerSuspended, true);
  assert.equal(ethereum.productSuspended, false);
});

test('toasts stay above card, pack and image viewers without changing unboxing', () => {
  const reveal = { ...closed, reveal: true };
  assert.equal(shopModalState(reveal).toastAboveModal, false);
  for (const viewerMode of ['poncho-card', 'clear-card', 'clear-pack', 'mi-note-pack', 'receipt-image'] as const) {
    const viewer = { ...reveal, viewerMode };
    assert.equal(shopModalState(viewer).toastAboveModal, true, viewerMode);
    assert.equal(shopModalState({ ...viewer, revealClosing: true }).toastAboveModal, true, viewerMode);
  }
});

test('a closing reveal yields to lower dialogs but remains suspended beneath a transfer', () => {
  const closing = { ...closed, reveal: true, revealClosing: true };
  assert.deepEqual(shopModalState(closing), shopModalState(closed));
  assert.equal(shopModalState({ ...closing, transfer: true }).revealSuspended, true);
  const next = shopModalState({ ...closing, claim: true, shipment: true, notify: true });
  assert.equal(next.activeLayer, 'claim');
  assert.equal(next.notifySuspended, true);
  assert.equal(next.revealSuspended, false);
  const suspended = shopModalState({ ...closed, reveal: true, suspended: true, viewerMode: 'receipt-image' });
  assert.equal(suspended.toastAboveModal, true);
  assert.equal(suspended.revealSuspended, false);
  assert.equal(suspended.notifySuspended, true);
});

test('queued DMX checkout prevents logout while its runtime can still recover', () => {
  const idle = {
    walletActionBusy: false, running: false, walletBusy: false, ethereumWalletBusy: false,
    stripePaymentBusy: false, dmxStripeBusy: false, claimSubmitting: false,
  };
  assert.deepEqual(shopWalletGuards(idle), { mutationPending: false, routeRecoveryBlocked: false });
  assert.deepEqual(shopWalletGuards({ ...idle, dmxStripeBusy: true }), { mutationPending: true, routeRecoveryBlocked: false });
  for (const key of ['walletActionBusy', 'walletBusy', 'ethereumWalletBusy', 'claimSubmitting']) {
    assert.deepEqual(shopWalletGuards({ ...idle, [key]: true }), { mutationPending: false, routeRecoveryBlocked: true });
  }
  for (const busy of [{ dmxStripeBusy: true, ethereumWalletBusy: true }, { running: true, walletActionBusy: true }, { stripePaymentBusy: true }]) {
    assert.deepEqual(shopWalletGuards({ ...idle, ...busy }), { mutationPending: true, routeRecoveryBlocked: true });
  }
});
