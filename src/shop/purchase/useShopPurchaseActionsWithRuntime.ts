import { useMemo, useRef, useState } from 'react';
import type { Connection, PublicKey } from '@solana/web3.js';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import type { MintStats } from '../../types';
import type { useStripeCheckoutRecovery } from '../../hooks/useStripeCheckoutRecovery';
import { useStripeCheckoutLaunch } from '../../hooks/useStripeCheckoutLaunch';
import { recoverAlreadyProcessedAccounts } from '../../lib/solana';
import { mintStatsFromConfig } from '../../lib/boxMinter';
import { classifyStripeCheckoutKind, stripeCheckoutModeForDrop } from '../../../shared/stripeCheckoutCore';
import { runMintWorkflow, type MintMode } from '../mint';
import type { useWalletTransactions } from '../commerce/useWalletTransactions';
import { useMintDiscount } from './useMintDiscount';

export type ShopPurchaseRuntime = {
  createStripeCheckoutSession: typeof import('../../api/commerce')['createStripeCheckoutSession'];
  buildMintBoxesTxWithAccounts: typeof import('../../lib/boxMinter')['buildMintBoxesTxWithAccounts'];
  buildMintDiscountedBoxTxWithAccounts: typeof import('../../lib/boxMinter')['buildMintDiscountedBoxTxWithAccounts'];
  buildMintDiscountedVariantBoxTxWithAccounts: typeof import('../../lib/boxMinter')['buildMintDiscountedVariantBoxTxWithAccounts'];
  buildMintVariantBoxTxWithAccounts: typeof import('../../lib/boxMinter')['buildMintVariantBoxTxWithAccounts'];
  fetchBoxMinterConfig: typeof import('../../lib/boxMinter')['fetchBoxMinterConfig'];
  fetchDiscountMintRecordUsedCount: typeof import('../../lib/boxMinter')['fetchDiscountMintRecordUsedCount'];
  getDiscountProof: typeof import('../../lib/discounts')['getDiscountProof'];
  isDiscountListed: typeof import('../../lib/discounts')['isDiscountListed'];
  registerRecentExpectedInventoryAssets: typeof import('../../lib/recentExpectedInventoryAssets')['registerRecentExpectedInventoryAssets'];
  redirect: (url: string, authSubject: string) => void;
};

export type ShopPurchaseActionsOptions = {
  routeDrop: FrontendDeploymentConfig | null;
  routeConnection: Connection | null;
  connectedWallet: string | undefined;
  publicKey: PublicKey | null;
  walletBusy: boolean;
  actionsBlocked?: boolean;
  authSubject: string | null;
  effectiveMintStats: MintStats | undefined;
  activeDiscountAllowance: number;
  activeDiscountScope: string;
  activeDiscountVersion: string;
  shouldFetchMintStats: boolean;
  refetchStats: () => Promise<unknown>;
  refetchInventory: () => Promise<unknown>;
  refreshInventoryAfterMint: () => Promise<unknown>;
  addLocalMintedBoxes: (quantity: number, dropId: string, assetIds: readonly string[]) => void;
  blockViewerModeAction: () => boolean;
  requireRouteDrop: (context: string) => FrontendDeploymentConfig;
  setVisible: (visible: boolean) => void;
  showToast: (message: string) => void;
  showSubmissionWarning: (message: string) => void;
  isUserRejectedError: (error: unknown) => boolean;
  rememberCheckoutStarted: ReturnType<typeof useStripeCheckoutRecovery>['rememberCheckoutStarted'];
  sendAndConfirmMintViaConnection: ReturnType<typeof useWalletTransactions>['sendAndConfirmMintViaConnection'];
};

export function useShopPurchaseActionsWithRuntime({
  routeDrop, routeConnection, connectedWallet, publicKey, walletBusy, actionsBlocked = false, authSubject,
  effectiveMintStats, activeDiscountAllowance, activeDiscountScope, activeDiscountVersion,
  shouldFetchMintStats, refetchStats, refetchInventory, refreshInventoryAfterMint,
  addLocalMintedBoxes, blockViewerModeAction, requireRouteDrop, setVisible, showToast, showSubmissionWarning,
  isUserRejectedError, rememberCheckoutStarted, sendAndConfirmMintViaConnection,
}: ShopPurchaseActionsOptions, runtime: ShopPurchaseRuntime) {
  const {
    createStripeCheckoutSession,
    buildMintBoxesTxWithAccounts, buildMintDiscountedBoxTxWithAccounts,
    buildMintDiscountedVariantBoxTxWithAccounts, buildMintVariantBoxTxWithAccounts,
    fetchBoxMinterConfig, fetchDiscountMintRecordUsedCount, getDiscountProof,
    registerRecentExpectedInventoryAssets,
  } = runtime;
  const [minting, setMinting] = useState(false);
  const [discountMinting, setDiscountMinting] = useState(false);
  const { launch, busy: stripePaymentBusy, stopWaiting: stopStripeRedirect } = useStripeCheckoutLaunch();
  const [successfulMintToken, setSuccessfulMintToken] = useState(0);
  const mintActionLockRef = useRef<MintMode | null>(null);
  const actionsBlockedRef = useRef(actionsBlocked);
  actionsBlockedRef.current = actionsBlocked;
  const mintedOut = useMemo(() => {
    return !effectiveMintStats || effectiveMintStats.remaining <= 0;
  }, [effectiveMintStats]);

  const {
    discountEligible, discountRemainingCount, discountChecking, discountAvailable, retryDiscount, captureDiscountUpdate,
  } = useMintDiscount({
    routeDrop, routeConnection, connectedWallet, publicKey, walletBusy, mintedOut,
    activeDiscountAllowance, activeDiscountScope, activeDiscountVersion,
  }, runtime);
  const discountMaxQuantity = discountChecking || retryDiscount ? activeDiscountAllowance : discountRemainingCount;
  const handleSolanaMint = async (mode: MintMode, quantity: number, variantKey?: string, signal?: AbortSignal) => {
    if (actionsBlockedRef.current) return;
    if (blockViewerModeAction()) return;
    const action = mode === 'discount' ? 'discount mint' : 'mint';
    const mintDrop = requireRouteDrop(action);
    if (mintDrop.salesMode === 'stripe_receipt_only') {
      showToast('This drop is available through Stripe checkout only');
      return;
    }
    if (!connectedWallet || !publicKey) {
      setVisible(true);
      return;
    }
    if (!routeConnection) throw new Error(`Missing route connection for ${action}`);
    if (!effectiveMintStats || mintedOut || minting || discountMinting || mintActionLockRef.current) return;
    if ((discountChecking || retryDiscount) && (mode === 'discount' || quantity <= discountMaxQuantity)) return;
    if (mode === 'mint' && discountEligible && quantity <= discountRemainingCount) return;
    if (mintDrop.mintSelection?.kind === 'size' && !variantKey) {
      showToast('Select a size');
      return;
    }
    const checkAvailability = (stats: MintStats) => {
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > Math.min(stats.remaining, stats.maxPerTx ?? mintDrop.maxPerTx)) {
        throw new Error('That quantity is no longer available.');
      }
      if (variantKey && (quantity !== 1 || (stats.mintSelectionAvailability?.[variantKey] ?? 0) < 1)) {
        throw new Error('That size is no longer available.');
      }
    };
    checkAvailability(effectiveMintStats);

    await runMintWorkflow({
      mode,
      quantity,
      signal,
      drop: mintDrop,
      activeDiscountAllowance,
      discountRemainingCount,
      lock: mintActionLockRef,
    }, {
      setBusy: mode === 'discount' ? setDiscountMinting : setMinting,
      getDiscountProof: () => getDiscountProof(mintDrop.dropId, publicKey.toBase58()),
      fetchConfig: () => fetchBoxMinterConfig(routeConnection, mintDrop),
      fetchDiscountUsedCount: () => fetchDiscountMintRecordUsedCount(routeConnection, publicKey, mintDrop),
      buildTransaction: (config, proof) => {
        checkAvailability(mintStatsFromConfig(config, mintDrop));
        if (proof) {
          return mintDrop.mintSelection?.kind === 'size'
            ? buildMintDiscountedVariantBoxTxWithAccounts(routeConnection, config, publicKey, variantKey || '', proof, mintDrop)
            : buildMintDiscountedBoxTxWithAccounts(routeConnection, config, publicKey, quantity, proof, mintDrop);
        }
        return mintDrop.mintSelection?.kind === 'size'
          ? buildMintVariantBoxTxWithAccounts(routeConnection, config, publicKey, variantKey || '', mintDrop)
          : buildMintBoxesTxWithAccounts(routeConnection, config, publicKey, quantity, mintDrop);
      },
      sendAndConfirm: ({ tx, boxAccounts }) => sendAndConfirmMintViaConnection(tx, routeConnection, {
        assertWalletCurrent: () => signal?.throwIfAborted(),
        onAlreadyProcessedWithoutSignature: () => recoverAlreadyProcessedAccounts(routeConnection, boxAccounts),
      }),
      onConfirmed: (mintedQuantity, assetIds) => {
        registerRecentExpectedInventoryAssets(publicKey.toBase58(), mintDrop.solanaCluster, assetIds);
        addLocalMintedBoxes(mintedQuantity, mintDrop.dropId, assetIds);
        setSuccessfulMintToken((prev) => prev + 1);
      },
      updateDiscount: captureDiscountUpdate(),
      refresh: (confirmed) => Promise.all([
        shouldFetchMintStats ? refetchStats() : Promise.resolve(),
        confirmed ? refreshInventoryAfterMint() : refetchInventory(),
      ]),
      isUserRejectedError,
      showToast,
      showSubmissionWarning,
      warn: (message, error) => console.warn(message, error),
    });
  };

  const handleMint = (quantity: number, variantKey?: string, signal?: AbortSignal) => handleSolanaMint('mint', quantity, variantKey, signal);
  const handleDiscountMint = (quantity: number, variantKey?: string, signal?: AbortSignal) => handleSolanaMint('discount', quantity, variantKey, signal);

  const handleStripePayment = async (quantity: number, variantKey?: string) => {
    if (actionsBlockedRef.current) return;
    if (blockViewerModeAction()) return;
    const mintDrop = requireRouteDrop('Stripe payment');
    const stripePaymentMode = stripeCheckoutModeForDrop(mintDrop);
    if (!stripePaymentMode) {
      showToast('Stripe payment is not enabled for this drop');
      return;
    }
    const stripeCheckoutKind = classifyStripeCheckoutKind(mintDrop);
    if (!stripeCheckoutKind) {
      showToast('Stripe payment is not available for this drop');
      return;
    }
    const checkoutQuantity = stripeCheckoutKind === 'size_variant' ? 1 : quantity;
    try {
      await launch({
        authSubject,
        request: {
          dropId: mintDrop.dropId,
          quantity: checkoutQuantity,
          variantKey,
          returnUrl: typeof window !== 'undefined' ? window.location.href : undefined,
        },
        createSession: createStripeCheckoutSession,
        remember: session => rememberCheckoutStarted({
          sessionId: session.id,
          dropId: mintDrop.dropId,
          authSubject: session.authSubject,
          createdAt: Date.now(),
          quantity: checkoutQuantity,
          remainingBeforeCheckout: effectiveMintStats?.remaining,
          variantKey,
          variantRemainingBeforeCheckout: variantKey
            ? effectiveMintStats?.mintSelectionAvailability?.[variantKey]
            : undefined,
        }),
        redirect: session => runtime.redirect(session.url, session.authSubject),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start Stripe payment');
    }
  };

  return {
    minting, discountMinting, stripePaymentBusy, stopStripeRedirect, successfulMintToken,
    discountEligible, discountRemainingCount, discountMaxQuantity, discountChecking, discountAvailable, retryDiscount, mintedOut,
    handleMint, handleDiscountMint, handleStripePayment,
  };
}
