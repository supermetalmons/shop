import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { browserSolanaAuthRuntime } from '../lib/solanaAuthRuntime';
import {
  connectedAddress, createSolanaAuthController, visibleSolanaAuth, type SolanaAuthRuntime, type SolanaAuthWalletState,
} from '../lib/solanaAuthController';

export type {
  SolanaAuthRuntime, SolanaAuthState, SolanaAuthWalletState, SessionResolution, WalletSessionRestoration,
} from '../lib/solanaAuthController';

export function useSolanaAuthWithRuntime(wallet: SolanaAuthWalletState, runtime: SolanaAuthRuntime) {
  const controller = useMemo(() => createSolanaAuthController(runtime, wallet), [runtime]);
  useLayoutEffect(() => controller.attach(), [controller]);
  useLayoutEffect(() => controller.setWallet(wallet));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const address = connectedAddress(wallet);
  const signIn = useCallback(() => controller.signIn(address), [controller, address]);
  return {
    ...visibleSolanaAuth(state, address),
    signIn,
    signOut: controller.signOut,
    reconcileProfile: controller.reconcileProfile,
    refreshProfileState: controller.refreshProfileState,
    awaitWalletSessionRestoration: controller.awaitWalletSessionRestoration,
    beginDeliveryRecoveryScheduleUpdate: controller.beginDeliveryRecoveryScheduleUpdate,
    hasAuthenticatedWalletSession: controller.hasAuthenticatedWalletSession,
    captureStaffSession: controller.captureStaffSession,
  };
}

export function useSolanaAuth() {
  return useSolanaAuthWithRuntime(useWallet(), browserSolanaAuthRuntime);
}
