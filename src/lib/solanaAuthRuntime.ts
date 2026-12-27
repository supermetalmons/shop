import {
  ensureAuthenticated,
  loadProfileStateFromServer,
  reconcileProfileState,
  solanaAuth,
} from '../api/profile';
import { subscribeBrowserRefreshEvents } from './browserRefreshEvents';
import { isStaffWalletAddress } from '../../shared/fulfillmentAccess';
import {
  createStaffWalletChallenge,
  exchangeStaffWalletChallenge,
  installStaffWalletSessionIfUnchanged,
  readStaffWalletSession,
  subscribeStaffWalletSession,
} from './staffWalletSession';
import {
  currentAnonymousSubject,
  subscribeAnonymousSession,
} from './anonymousSession';
import { logoutSolanaSessions } from './logoutSolanaSessions';
import type { SolanaAuthRuntime } from './solanaAuthController';

export const browserSolanaAuthRuntime: SolanaAuthRuntime = {
  currentAuthSubject: () => readStaffWalletSession()?.wallet || currentAnonymousSubject(),
  currentAnonymousSubject,
  subscribeAuthSubject: (listener) => {
    const emit = (reason?: 'credential-expired' | 'session-renewed') => listener(readStaffWalletSession()?.wallet || currentAnonymousSubject(), reason);
    const unsubscribeStaff = subscribeStaffWalletSession((_wallet, reason) => emit(reason));
    const unsubscribeAnonymous = subscribeAnonymousSession((_subject, reason) => emit(reason));
    return () => {
      unsubscribeStaff();
      unsubscribeAnonymous();
    };
  },
  ensureAuthenticated,
  loadProfileState: loadProfileStateFromServer,
  reconcileProfileState,
  authenticateWallet: solanaAuth,
  signOut: logoutSolanaSessions,
  subscribeRefreshEvents: (listener) => subscribeBrowserRefreshEvents(() => {
    if (document.visibilityState !== 'hidden') listener();
  }, { online: true }),
  isPageVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  now: () => Date.now(),
  signInDomain: () => window.location.hostname,
  setTimer: (callback, delay) => setTimeout(callback, delay),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  isStaffWallet: isStaffWalletAddress,
  createStaffChallenge: createStaffWalletChallenge,
  authenticateStaffWallet: exchangeStaffWalletChallenge,
  currentStaffSession: readStaffWalletSession,
  installStaffSession: installStaffWalletSessionIfUnchanged,
  hasStaffSession: (wallet) => readStaffWalletSession()?.wallet === wallet,
};
