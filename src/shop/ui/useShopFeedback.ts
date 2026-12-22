import { type Dispatch, type SetStateAction, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSuccessHud } from '../../components/SuccessHud';
import { TOAST_FADE_MS, TOAST_VISIBLE_MS } from './feedback';

type Notice = { message: string; fading?: boolean } & (
  | { kind: 'toast' }
  | { kind: 'submission'; wallet: symbol }
  | { kind: 'recovery'; wallet: symbol; onDisplayed: () => void }
);

export type RecoveryToast = ((message: string, onDisplayed: () => void) => void) | null;

export type DmxPurchaseNotices = {
  byScope: Map<string, Map<string, { identity: string; notified: boolean }>>;
  show: RecoveryToast;
};

function useWalletSession(address?: string | null) {
  return useMemo(() => address ? Symbol(address) : null, [address]);
}

function useRecoveryToast(wallet: symbol | null, setNotice: Dispatch<SetStateAction<Notice | null>>): RecoveryToast {
  return useMemo<RecoveryToast>(() => wallet && ((message, onDisplayed) => {
    setNotice(previous => previous && !previous.fading ? previous : { kind: 'recovery', message, wallet, onDisplayed });
  }), [wallet, setNotice]);
}

export function useShopFeedback(statusUiSuspended: boolean, connectedWallet?: string, ethereumAddress?: string | null) {
  const wallet = useWalletSession(connectedWallet);
  const ethereum = useWalletSession(ethereumAddress);
  const current = useRef({ wallet, suspended: statusUiSuspended });
  const [notice, setNotice] = useState<Notice | null>(null);

  useLayoutEffect(() => {
    current.current = { wallet, suspended: statusUiSuspended };
    return () => { current.current = { wallet: null, suspended: true }; };
  }, [wallet, statusUiSuspended]);

  const showToast = useCallback((message: string) => {
    if (current.current.suspended) return;
    setNotice(previous => previous?.kind === 'submission' && !previous.fading ? previous : { kind: 'toast', message });
  }, []);

  const showSubmissionWarning = useCallback((message: string) => {
    if (wallet && current.current.wallet === wallet) setNotice({ kind: 'submission', message, wallet });
  }, [wallet]);

  const stale = notice && notice.kind !== 'toast' && notice.wallet !== wallet && notice.wallet !== ethereum;
  useLayoutEffect(() => {
    if (!notice) return;
    if (stale) {
      setNotice(null);
      return;
    }
    if (statusUiSuspended) {
      if (notice.kind !== 'submission' || notice.fading) setNotice(null);
      return;
    }
    if (notice.kind === 'recovery' && !notice.fading) notice.onDisplayed();
    const timer = setTimeout(() => {
      setNotice(previous => previous !== notice ? previous : notice.fading ? null : { ...notice, fading: true });
    }, notice.fading ? TOAST_FADE_MS : TOAST_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [notice, statusUiSuspended, stale]);

  const toast = statusUiSuspended || stale ? null : notice?.message ?? null;
  const toastVisible = Boolean(toast && !notice?.fading);
  const available = !statusUiSuspended && (!notice || notice.fading);
  const showRecoveryToast = useRecoveryToast(available ? wallet : null, setNotice);
  const byScope = useMemo<DmxPurchaseNotices['byScope']>(() => new Map(), [ethereum]);
  const show = useRecoveryToast(available ? ethereum : null, setNotice);
  const dmxPurchaseNotices = useMemo(() => ethereum && { byScope, show }, [ethereum, byScope, show]);
  const { phase: successHudPhase, announcement: successAnnouncement, show: showSuccessHud } = useSuccessHud(statusUiSuspended);
  return {
    toast, toastVisible, showToast, showSubmissionWarning, showRecoveryToast, dmxPurchaseNotices,
    showSuccessHud, successHudPhase, successAnnouncement,
  };
}
