import { isModalLayerSuspended, resolveActiveModalLayer, shouldToastAppearAboveModal, type ModalLayerState } from '../lib/modalLayers';
import type { useShopActionContinuation } from './account/useShopActionContinuation';
import type { RevealOverlayState } from './reveal/types';

type PendingAction = ReturnType<typeof useShopActionContinuation>['pendingAction'];

export function shopActionState(pendingAction: PendingAction, walletDisconnecting: boolean) {
  const key = pendingAction?.key;
  const awaitingSignIn = pendingAction?.phase === 'authenticating';
  return {
    key,
    walletActionBusy: Boolean(pendingAction) || walletDisconnecting,
    awaitingSignIn,
    signingIn: awaitingSignIn ? key : undefined,
    running: pendingAction?.phase === 'running',
    mintBlocked: walletDisconnecting || key === 'mint',
    revealActionBusy: key === 'open-box' || key === 'pending-reveal' || key === 'reveal',
  };
}

type ShopModals = ModalLayerState & {
  suspended: boolean;
  ethereumModalOpen: boolean;
  viewerMode: RevealOverlayState['viewerMode'];
  revealClosing: boolean;
};

export function shopModalState(state: ShopModals) {
  const { suspended, ethereumModalOpen, transfer, reveal, claim, shipment, notify } = state;
  const dialogs = { transfer, reveal: reveal && !state.revealClosing, claim, shipment, notify };
  const activeLayer = resolveActiveModalLayer({ wallet: state.wallet, ...dialogs });
  return {
    activeLayer,
    productSuspended: suspended || Boolean(activeLayer),
    headerSuspended: suspended || ethereumModalOpen || Object.values(dialogs).some(Boolean),
    revealSuspended: isModalLayerSuspended({ activeLayer, layer: 'reveal', open: reveal }),
    notifySuspended: isModalLayerSuspended({ activeLayer, appSuspended: suspended, layer: 'notify', open: notify }),
    toastAboveModal: shouldToastAppearAboveModal({ activeLayer, receiptTransferOpen: transfer, viewerOpen: Boolean(state.viewerMode) }),
  };
}

export function shopWalletGuards({
  walletActionBusy, running, walletBusy, ethereumWalletBusy, stripePaymentBusy, dmxStripeBusy, claimSubmitting,
}: {
  walletActionBusy: boolean;
  running: boolean;
  walletBusy: boolean;
  ethereumWalletBusy: boolean;
  stripePaymentBusy: boolean;
  dmxStripeBusy: boolean;
  claimSubmitting: boolean;
}) {
  return {
    mutationPending: running || stripePaymentBusy || dmxStripeBusy,
    routeRecoveryBlocked: walletActionBusy || walletBusy || ethereumWalletBusy || stripePaymentBusy || claimSubmitting,
  };
}
