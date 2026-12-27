import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSuccessHud } from '../../components/SuccessHud';
import type { StripeCheckoutStatusHandler } from '../../hooks/useStripeCheckoutReturn';
import { subscribeBrowserRefreshEvents } from '../../lib/browserRefreshEvents';
import { TOAST_FADE_MS, TOAST_VISIBLE_MS } from './feedback';

type RecoveryOptions = { isCurrent?: () => boolean; afterInterval?: boolean };
type Notice = { message: string; fading?: boolean } & (
  | { kind: 'toast' | 'checkout' | 'stripe-warning' }
  | { kind: 'submission' | 'retry'; wallet: symbol }
  | { kind: 'recovery'; wallet: symbol; acknowledge: () => void } & RecoveryOptions
);

export type RecoveryToast = ((message: string, acknowledge: () => void, options?: RecoveryOptions) => void) | null;

export type DmxPurchaseNotices = {
  byScope: Map<string, Map<string, { identity: string; notified: boolean }>>;
  show: RecoveryToast;
  setVendingOpen: (open: boolean) => void;
  showCheckoutError: (message: string) => void;
  showPurchaseError: (message: string, pending?: boolean) => void;
};

function isWarning(notice: Notice) {
  return notice.kind === 'submission' || notice.kind === 'checkout' || notice.kind === 'stripe-warning';
}

function useRecoveryToast(wallet: symbol | null, enqueue: (notice: Notice) => void): RecoveryToast {
  return useMemo<RecoveryToast>(() => wallet && ((message, acknowledge, options) => {
    enqueue({ kind: 'recovery', message, wallet, acknowledge, ...options });
  }), [wallet, enqueue]);
}

export function useShopFeedback(statusUiSuspended: boolean, connectedWallet?: string, ethereumAddress?: string | null) {
  const wallet = useMemo(() => connectedWallet ? Symbol(connectedWallet) : null, [connectedWallet]);
  const ethereum = useMemo(() => Symbol(ethereumAddress ?? 'guest'), [ethereumAddress]);
  const hidden = useSyncExternalStore(subscribeBrowserRefreshEvents, () => document.visibilityState === 'hidden', () => false);
  const current = useRef({ wallet, suspended: statusUiSuspended });
  const [notices, setNotices] = useState<Notice[]>([]);
  const notice = notices[0];
  const [stripeDialogOpen, setStripeDialogOpen] = useState(false);
  const [pendingWarning, setPendingWarning] = useState<string | null>(null);
  const [vendingOpen, setVending] = useState(false);
  const vendingRef = useRef(false);
  const setVendingOpen = useCallback((open: boolean) => {
    vendingRef.current = open;
    if (open) setNotices(queue => queue.filter(isWarning));
    setVending(open);
  }, []);
  const enqueue = useCallback((next: Notice) => {
    setNotices(queue => {
      const active = queue[0];
      if (!active || active.fading) return [next];
      if (next.kind === 'recovery') return queue;
      if (!isWarning(active)) return [next];
      return next.kind === 'toast' ? queue : [...queue.filter(isWarning), next];
    });
  }, []);

  useLayoutEffect(() => {
    current.current = { wallet, suspended: statusUiSuspended };
    return () => { current.current = { wallet: null, suspended: true }; };
  }, [wallet, statusUiSuspended]);

  const showToast = useCallback((message: string) => {
    if (current.current.suspended || vendingRef.current) return;
    enqueue({ kind: 'toast', message });
  }, [enqueue]);
  const showStripeStatus = useCallback<StripeCheckoutStatusHandler>(message => {
    setPendingWarning(message);
    if (!message) setNotices(queue => queue.filter(notice => notice.kind !== 'stripe-warning'));
  }, []);

  const showSubmissionWarning = useCallback((message: string) => {
    if (wallet && current.current.wallet === wallet) enqueue({ kind: 'submission', message, wallet });
  }, [wallet, enqueue]);
  const showCheckoutError = useCallback((message: string) => enqueue({ kind: 'checkout', message }), [enqueue]);
  const showPurchaseError = useCallback((message: string, pending = false) => {
    enqueue({ kind: pending ? 'submission' : 'retry', message, wallet: ethereum });
  }, [ethereum, enqueue]);

  const stale = notice && 'wallet' in notice && notice.wallet !== wallet && notice.wallet !== ethereum;
  const stripeBlocked = statusUiSuspended || vendingOpen || hidden || stripeDialogOpen;
  useLayoutEffect(() => {
    if (stripeBlocked || !pendingWarning) return;
    enqueue({ kind: 'stripe-warning', message: pendingWarning });
    setPendingWarning(null);
  }, [stripeBlocked, pendingWarning, enqueue]);

  const suspended = notice?.kind === 'stripe-warning'
    ? stripeBlocked : statusUiSuspended || vendingOpen || (hidden && notice?.kind !== 'toast');
  useLayoutEffect(() => {
    if (!notice) return;
    const remove = () => setNotices(queue => queue[0] === notice ? queue.slice(1) : queue);
    if (stale) {
      remove();
      return;
    }
    if (suspended || vendingRef.current) {
      if (notice.kind === 'stripe-warning' && !notice.fading) setPendingWarning(notice.message);
      if (!isWarning(notice) || notice.fading || notice.kind === 'stripe-warning') remove();
      return;
    }
    if (notice.kind === 'recovery' && !notice.fading) {
      if (notice.isCurrent?.() === false) {
        remove();
        return;
      }
      if (!notice.afterInterval) notice.acknowledge();
    }
    const timer = setTimeout(() => {
      if (notice.kind === 'recovery' && notice.afterInterval && !notice.fading) notice.acknowledge();
      setNotices(queue => {
        if (queue[0] !== notice) return queue;
        return notice.fading || queue.length > 1 ? queue.slice(1) : [{ ...notice, fading: true }];
      });
    }, notice.fading ? TOAST_FADE_MS : TOAST_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [notice, suspended, stale]);

  const toast = suspended || stale ? null : notice?.message ?? null;
  const toastVisible = Boolean(toast && !notice?.fading);
  const available = !suspended && !hidden && (!notice || notice.fading);
  const showRecoveryToast = useRecoveryToast(available ? wallet : null, enqueue);
  const byScope = useMemo<DmxPurchaseNotices['byScope']>(() => new Map(), [ethereum]);
  const show = useRecoveryToast(available && ethereumAddress ? ethereum : null, enqueue);
  const dmxPurchaseNotices = useMemo(() => ({ byScope, show, setVendingOpen, showCheckoutError, showPurchaseError }),
    [byScope, show, setVendingOpen, showCheckoutError, showPurchaseError]);
  const { phase: successHudPhase, announcement: successAnnouncement, show: showSuccessHud } = useSuccessHud(statusUiSuspended);
  const [pendingSuccess, setPendingSuccess] = useState<(() => void) | null>(null);
  const showStripeSuccess = useCallback((message: string) => {
    let cancelled = false;
    let dismiss: ReturnType<typeof showSuccessHud>;
    setPendingSuccess(() => () => {
      if (!cancelled) dismiss = showSuccessHud(message);
    });
    return () => {
      cancelled = true;
      dismiss?.();
    };
  }, [showSuccessHud]);

  useEffect(() => {
    if (stripeBlocked || successHudPhase || !pendingSuccess) return;
    setPendingSuccess(null);
    pendingSuccess();
  }, [stripeBlocked, successHudPhase, pendingSuccess]);

  return {
    toast, toastVisible, showToast, showSubmissionWarning, showRecoveryToast, dmxPurchaseNotices,
    setStripeDialogOpen, showStripeStatus, showStripeSuccess, showSuccessHud, successHudPhase, successAnnouncement,
  };
}
