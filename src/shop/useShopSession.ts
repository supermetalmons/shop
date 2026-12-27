import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { useEffect, useRef, useState } from 'react';
import { useSolanaAuth } from '../hooks/useSolanaAuth';
import { useEthereumWallet } from '../ethereum/useEthereumWallet';
import { useStripeCheckoutInventoryRecovery } from '../hooks/useStripeCheckoutInventoryRecovery';
import { useStripeCheckoutRecovery } from '../hooks/useStripeCheckoutRecovery';
import { navigate } from '../navigation';
import type { ResolvedAppRoute } from '../routes';
import { ADMIN_VIEWER_READ_ONLY_MESSAGE } from './account/display';
import { useDeliveryRecovery } from './account/useDeliveryRecovery';
import { useShopAccount, useShopAccountEffects } from './account/useShopAccount';
import { useShopSignIn } from './account/useShopSignIn';
import { useShopActionContinuation } from './account/useShopActionContinuation';
import type { CommerceWalletContext } from './commerce/contracts';
import { isUserRejectedError } from './commerce/transactionSupport';
import { useCommerceModals } from './commerce/useCommerceModals';
import { usePreparedTransactionState } from './commerce/usePreparedTransactionState';
import { useReceiptOperationState } from './commerce/useReceiptOperationState';
import { useWalletTransactions } from './commerce/useWalletTransactions';
import { useShopInventoryQueries } from './inventory/useShopInventoryQueries';
import { useShopInventorySelectionState } from './inventory/useShopInventorySelection';
import { useShopInventorySource } from './inventory/useShopInventorySource';
import { shopActionState } from './interaction';
import { useShopPreorderRecovery } from './purchase/useShopPreorderRecovery';
import { useEffectiveMintStats, useShopPurchaseState } from './purchase/useShopPurchaseState';
import { useShopFeedback } from './ui/useShopFeedback';
import { useShopDrop } from './useShopDrop';

export type ShopSession = ReturnType<typeof useShopSession>;

function sessionError(
  auth: ReturnType<typeof useSolanaAuth>,
  account: ReturnType<typeof useShopAccount>,
  history: ReturnType<typeof useStripeCheckoutRecovery>['anonymousHistory'],
  signingIn: boolean,
) {
  if (auth.error && !signingIn && !isUserRejectedError(auth.error)) return auth.error;
  if (account.canReadOwnProfile && auth.profileError) return auth.profileError;
  if (account.viewedProfileError instanceof Error && account.viewedProfileError.message) return account.viewedProfileError.message;
  return history.visible && history.error instanceof Error ? history.error.message : '';
}

export function useShopSession(route: ResolvedAppRoute, suspended: boolean) {
  const wallet = useWallet();
  const { visible: walletModalVisible, setVisible } = useWalletModal();
  const { publicKey } = wallet;
  const connectedWallet = wallet.connected ? publicKey?.toBase58() : undefined;
  const connectedWalletRef = useRef<string | null>(connectedWallet || null);
  const walletBusy = wallet.connecting || wallet.disconnecting;
  const [walletDisconnecting, setWalletDisconnecting] = useState(false);
  const [ethereumModalOpen, setEthereumModalOpen] = useState(false);
  const [ethereumWalletBusy, setEthereumWalletBusy] = useState(false);
  const [dmxStripeBusy, setDmxStripeBusy] = useState(false);
  const auth = useSolanaAuth();
  const drop = useShopDrop(route);
  const isNfcPage = route.kind === 'nfc';
  const commerceUiSuspended = suspended || isNfcPage;
  const statusUiSuspended = commerceUiSuspended || walletModalVisible;
  const ethereumWallet = useEthereumWallet((!isNfcPage || route.nfcLink?.kind === 'tarot') && !suspended);
  const ethereumRoute = useRef(drop.normalizedCurrentPath);
  useEffect(() => {
    if (ethereumRoute.current === drop.normalizedCurrentPath) return;
    ethereumRoute.current = drop.normalizedCurrentPath;
    ethereumWallet.cancel({ interactiveOnly: true });
  }, [drop.normalizedCurrentPath, ethereumWallet.cancel]);

  const feedback = useShopFeedback(statusUiSuspended, connectedWallet, ethereumWallet.address);
  const { showToast } = feedback;
  const purchaseState = useShopPurchaseState(drop);
  const stripeRecovery = useStripeCheckoutRecovery({
    routePath: route.kind === 'claim' ? '/claim' : route.path,
    auth,
    connectedWallet,
    dropId: drop.routeDrop?.dropId,
    mintStats: purchaseState.mintStats,
    shouldFetchMintStats: purchaseState.shouldFetchMintStats,
    refetchStats: purchaseState.refetchStats,
    onStatus: feedback.showStripeStatus,
    onCompleted: feedback.showStripeSuccess,
  });
  const account = useShopAccount({ auth, connectedWallet, stripeCheckoutDataOwner: stripeRecovery.dataOwner,
    routeCluster: route.drop?.solanaCluster });
  useEffect(() => {
    if (isNfcPage) account.setSettingsOpen(false);
  }, [isNfcPage, account.setSettingsOpen]);
  const { owner, localAccountWallet, isViewerMode, isSignedInWallet } = account;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  const queries = useShopInventoryQueries(owner, account.includeDevnetInventory, isViewerMode);
  const stripeCheckoutInventoryRefreshPending = useStripeCheckoutInventoryRecovery({
    recoveredProfile: stripeRecovery.recoveredProfile,
    owner,
  });
  const effectiveMintStats = useEffectiveMintStats({
    routeDrop: drop.routeDrop,
    mintStats: purchaseState.mintStats,
    stripeCheckoutOptimisticMintProgress: stripeRecovery.optimisticMintProgress,
  });
  const inventorySource = useShopInventorySource({
    ...queries, owner, connectedWallet, localAccountWallet, isViewerMode,
    requireKnownDropConfig: drop.requireKnownDropConfig,
  });
  const selectionState = useShopInventorySelectionState({ connectedWallet, owner });
  const prepared = usePreparedTransactionState(connectedWallet, connectedWalletRef);
  const receiptState = useReceiptOperationState(connectedWallet);
  const modals = useCommerceModals({
    wallet, connectedWallet, connectedWalletRef,
    rebaseReceiptOperations: receiptState.rebaseReceiptOperations,
    claimDeepLinkCode: route.claimDeepLinkCode, navigate,
  });
  useShopAccountEffects(account);

  const blockViewerModeAction = () => {
    if (!isViewerMode) return false;
    showToast(ADMIN_VIEWER_READ_ONLY_MESSAGE);
    return true;
  };
  const signIn = useShopSignIn({
    auth, connectedWallet, publicKey, wallet, walletModalVisible, setVisible,
    showToast, isUserRejectedError,
  });
  const continuation = useShopActionContinuation({
    connectedWallet,
    blocked: walletDisconnecting,
    cancellationSignal: auth.intentCancellationSignal,
    scopeKey: `${drop.normalizedCurrentPath}:${commerceUiSuspended}`,
    ensureSignedIn: signIn.ensureSignedIn,
    ensureWalletConnected: signIn.ensureWalletConnected,
    showToast,
  });
  const action = shopActionState(continuation.pendingAction, walletDisconnecting);
  const access: CommerceWalletContext = {
    connectedWallet, publicKey, connectedWalletRef, owner, ownerRef,
    ensureSignedIn: continuation.ensureActionSignedIn, blockViewerModeAction,
  };

  useShopPreorderRecovery({
    connectedWallet,
    authenticatedWallet: account.authenticatedWallet,
    isSignedInWallet,
    isViewerMode,
    statusUiSuspended,
    refreshInventoryAfterMint: queries.refreshInventoryAfterMint,
    showRecoveryToast: feedback.showRecoveryToast,
  });
  const transactions = useWalletTransactions(wallet, showToast);
  const runDeliveryRecovery = useDeliveryRecovery({
    auth,
    authenticatedWallet: account.authenticatedWallet,
    hasAuthenticatedAccount: account.hasAuthenticatedAccount,
    isViewerMode,
    currentOwnerDeliveryRecoveryNextCheckAt: account.currentOwnerDeliveryRecoveryNextCheckAt,
    refetchInventory: queries.refetchInventory,
  });

  return {
    drop, account, auth, access, signIn, continuation, action, feedback,
    activeError: sessionError(auth, account, stripeRecovery.anonymousHistory, action.awaitingSignIn),
    suspended, statusUiSuspended, commerceUiSuspended,
    wallet, walletBusy, walletModalVisible, setVisible, walletDisconnecting, setWalletDisconnecting,
    ethereum: {
      wallet: ethereumWallet, modalOpen: ethereumModalOpen, setModalOpen: setEthereumModalOpen,
      walletBusy: ethereumWalletBusy, setWalletBusy: setEthereumWalletBusy, dmxStripeBusy, setDmxStripeBusy,
    },
    purchase: { purchaseState, stripeRecovery, effectiveMintStats },
    inventory: { queries, source: inventorySource, selectionState, stripeCheckoutInventoryRefreshPending },
    transactions, prepared, receiptState, modals, runDeliveryRecovery,
  };
}
