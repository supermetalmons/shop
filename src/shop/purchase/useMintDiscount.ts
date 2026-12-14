import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Connection, PublicKey } from '@solana/web3.js';
import { raceWithSignal } from '../../../shared/raceWithSignal';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { loadDiscountUsedCount, persistDiscountUsedCount } from '../persistedState';

const DISCOUNT_CHECK_TIMEOUT_MS = 15_000;

type MintDiscountOptions = {
  routeDrop: FrontendDeploymentConfig | null;
  routeConnection: Connection | null;
  connectedWallet: string | undefined;
  publicKey: PublicKey | null;
  walletBusy: boolean;
  mintedOut: boolean;
  activeDiscountAllowance: number;
  activeDiscountScope: string;
  activeDiscountVersion: string;
};

type MintDiscountRuntime = {
  isDiscountListed: typeof import('../../lib/discounts')['isDiscountListed'];
  fetchDiscountMintRecordUsedCount: typeof import('../../lib/boxMinter')['fetchDiscountMintRecordUsedCount'];
};

export function useMintDiscount({
  routeDrop, routeConnection, connectedWallet, publicKey, walletBusy, mintedOut,
  activeDiscountAllowance, activeDiscountScope, activeDiscountVersion,
}: MintDiscountOptions, { isDiscountListed, fetchDiscountMintRecordUsedCount }: MintDiscountRuntime) {
  const [discountEligible, setDiscountEligible] = useState(false);
  const [discountRemainingCount, setDiscountRemainingCount] = useState(0);
  const [status, setStatus] = useState<'checking' | 'ready' | 'unavailable'>('ready');
  const context = useMemo(() => ({}), [
    routeDrop, routeConnection, connectedWallet, publicKey, mintedOut,
    activeDiscountAllowance, activeDiscountScope, activeDiscountVersion,
  ]);
  const contextGenerationRef = useRef(0);
  const activeContextRef = useRef<{ context: object; generation: number } | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const refreshEligibilityRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const activeContext = { context, generation: ++contextGenerationRef.current };
    activeContextRef.current = activeContext;
    return () => {
      if (activeContextRef.current === activeContext) activeContextRef.current = null;
    };
  }, [context]);

  useLayoutEffect(() => {
    const usedCount = loadDiscountUsedCount(activeDiscountScope, activeDiscountVersion, connectedWallet);
    setDiscountRemainingCount(Math.max(0, activeDiscountAllowance - usedCount));
    setDiscountEligible(false);
  }, [activeDiscountAllowance, activeDiscountScope, activeDiscountVersion, connectedWallet]);

  useLayoutEffect(() => {
    const activeContext = activeContextRef.current;
    const check = () => {
      if (activeContextRef.current !== activeContext) return;
      if (!routeDrop || routeDrop.salesMode === 'stripe_receipt_only' || !routeConnection || !connectedWallet || !publicKey || mintedOut ||
        routeDrop.discountPriceSol >= routeDrop.priceSol || activeDiscountAllowance <= 0) {
        setDiscountEligible(false);
        setDiscountRemainingCount(0);
        setStatus('ready');
        return;
      }
      requestRef.current?.abort();
      const request = new AbortController();
      requestRef.current = request;
      const isCurrent = () => activeContextRef.current === activeContext && requestRef.current === request;
      const timer = setTimeout(() => request.abort(), DISCOUNT_CHECK_TIMEOUT_MS);
      setStatus('checking');
      void (async () => {
        try {
          const address = publicKey.toBase58();
          const listed = await raceWithSignal(isDiscountListed(routeDrop.dropId, address), request.signal);
          if (!isCurrent()) return;
          const usedCount = listed
            ? await raceWithSignal(fetchDiscountMintRecordUsedCount(routeConnection, publicKey, routeDrop), request.signal)
            : 0;
          if (!isCurrent()) return;
          const remainingCount = listed ? Math.max(0, activeDiscountAllowance - usedCount) : 0;
          setDiscountRemainingCount(remainingCount);
          setDiscountEligible(remainingCount > 0);
          setStatus('ready');
          persistDiscountUsedCount(activeDiscountScope, activeDiscountVersion, address, usedCount);
        } catch (error) {
          if (!isCurrent()) return;
          console.warn('[mons] failed to check discount eligibility', error);
          setDiscountEligible(false);
          setDiscountRemainingCount(0);
          setStatus('unavailable');
        } finally {
          clearTimeout(timer);
          if (isCurrent()) requestRef.current = null;
        }
      })();
    };
    refreshEligibilityRef.current = check;
    check();
    return () => {
      if (refreshEligibilityRef.current === check) refreshEligibilityRef.current = null;
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [
    context, routeDrop, routeConnection, connectedWallet, publicKey, mintedOut,
    activeDiscountAllowance, activeDiscountScope, activeDiscountVersion,
    isDiscountListed, fetchDiscountMintRecordUsedCount,
  ]);

  const captureDiscountUpdate = useCallback(() => {
    const activeContext = activeContextRef.current;
    const generation = activeContext?.generation;
    return (remainingCount: number, usedCount?: number) => {
      if (!activeContext || activeContext.context !== context || activeContextRef.current?.generation !== generation) {
        if (activeContextRef.current) refreshEligibilityRef.current?.();
        return;
      }
      requestRef.current?.abort();
      requestRef.current = null;
      setStatus('ready');
      setDiscountRemainingCount(remainingCount);
      setDiscountEligible(remainingCount > 0);
      if (usedCount !== undefined && connectedWallet) {
        persistDiscountUsedCount(activeDiscountScope, activeDiscountVersion, connectedWallet, usedCount);
      }
    };
  }, [context, activeDiscountScope, activeDiscountVersion, connectedWallet]);

  const discountAvailable = Boolean(connectedWallet && publicKey) && !mintedOut && !walletBusy &&
    status === 'ready' && discountEligible && discountRemainingCount > 0;

  return {
    discountEligible, discountRemainingCount, discountChecking: status === 'checking', discountAvailable, captureDiscountUpdate,
    retryDiscount: status === 'unavailable' ? () => refreshEligibilityRef.current?.() : undefined,
  };
}
