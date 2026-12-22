import { useCallback } from 'react';
import { useHeaderWallet } from './account/useHeaderWallet';
import { shopWalletGuards } from './interaction';
import type { useShopCommerce } from './useShopCommerce';
import type { ShopSession } from './useShopSession';

export function useShopHeader(session: ShopSession, suspended: boolean, { purchase, handlers }: ReturnType<typeof useShopCommerce>) {
  const { account, action, ethereum, setVisible, walletModalVisible } = session;
  const { mutationPending, routeRecoveryBlocked } = shopWalletGuards({
    walletActionBusy: action.walletActionBusy, running: action.running,
    walletBusy: session.walletBusy, ethereumWalletBusy: ethereum.walletBusy,
    stripePaymentBusy: purchase.stripePaymentBusy, dmxStripeBusy: ethereum.dmxStripeBusy, claimSubmitting: session.modals.claimSubmitting,
  });
  const walletControl = useHeaderWallet({
    auth: session.auth, wallet: session.wallet, signIn: handlers.handleHeaderSignIn, joinPendingSignIn: session.signIn.joinPendingSignIn,
    signInPending: action.awaitingSignIn, ethereumWallet: ethereum.wallet, ethereumMutationPending: ethereum.walletBusy,
    mutationPending, onDisconnectingChange: session.setWalletDisconnecting,
    suspended, walletModalVisible, scopeKey: session.drop.normalizedCurrentPath,
    onBeforeOpen: () => account.setSettingsOpen(false),
    onBeforeDisconnect: () => {
      session.continuation.cancel();
      setVisible(false);
      account.setSettingsOpen(false);
      account.setAdminViewedOwner(null);
    },
    showToast: session.feedback.showToast,
  });
  const { setModalOpen } = ethereum;
  const onModalOpenChange = useCallback((open: boolean) => {
    if (open) walletControl.close();
    setModalOpen(open);
  }, [walletControl.close, setModalOpen]);

  return {
    walletControl,
    productWallet: {
      wallet: ethereum.wallet, onModalOpenChange, onWalletBusyChange: ethereum.setWalletBusy,
      onStripeBusyChange: ethereum.setDmxStripeBusy, recoveryBlocked: routeRecoveryBlocked,
      headerWalletOpen: walletControl.open, headerWalletConnecting: walletControl.ownsEthereumConnection,
    },
  };
}
