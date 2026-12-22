import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { act } from '@testing-library/react';
import { createElement, Fragment, useLayoutEffect, type ComponentProps } from 'react';
import DmxSaleRoute from '../../src/ethereum/DmxSaleRoute';
import { TOAST_VISIBLE_MS } from '../../src/shop/ui/feedback';
import { ShopStatus } from '../../src/shop/ui/ShopStatus';
import { useShopFeedback } from '../../src/shop/ui/useShopFeedback';

type RouteProps = ComponentProps<typeof DmxSaleRoute>;
type SalePageProps = Omit<RouteProps, 'chainId' | 'purchaseNotices'> & Partial<Pick<RouteProps, 'chainId' | 'purchaseNotices'>>;

export default function SalePage({ chainId = 11155111, ...props }: SalePageProps) {
  return createElement(DmxSaleRoute, { purchaseNotices: null, ...props, chainId });
}

type PageWithFeedbackProps = Omit<SalePageProps, 'showToast' | 'purchaseNotices'> & {
  showToast?: SalePageProps['showToast'];
  solanaWallet?: string;
  onFeedback?: (feedback: ReturnType<typeof useShopFeedback>) => void;
};

export function SalePageWithFeedback({solanaWallet, onFeedback, ...props}: PageWithFeedbackProps) {
  const feedback = useShopFeedback(props.suspended, solanaWallet, props.wallet.address);
  const purchaseNotices = props.showToast ? { ...feedback.dmxPurchaseNotices, showPurchaseError: props.showToast } : feedback.dmxPurchaseNotices;
  useLayoutEffect(() => { onFeedback?.(feedback); });
  return createElement(Fragment, null,
    createElement(ShopStatus, { feedback, suspended: props.suspended, toastAboveModal: false }),
    createElement(SalePage, { ...props, showToast: props.showToast ?? feedback.showToast, purchaseNotices }));
}

export function visibleToast() {
  return document.querySelector('.toast:not(.toast--hidden)')?.textContent;
}

export function watchToastTimer(t: TestContext) {
  const timers = t.mock.method(globalThis, 'setTimeout');
  return () => {
    const timer = timers.mock.calls.findLast(call => call.arguments[1] === TOAST_VISIBLE_MS);
    assert.ok(timer);
    act(() => { timer.arguments[0](); });
  };
}
