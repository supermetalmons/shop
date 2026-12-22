import { createElement, type ComponentProps } from 'react';
import DmxSaleRoute from '../../src/ethereum/DmxSaleRoute';

type RouteProps = ComponentProps<typeof DmxSaleRoute>;
type SalePageProps = Omit<RouteProps, 'chainId' | 'purchaseNotices'> & Partial<Pick<RouteProps, 'chainId' | 'purchaseNotices'>>;

export default function SalePage({ chainId = 11155111, ...props }: SalePageProps) {
  return createElement(DmxSaleRoute, { purchaseNotices: null, ...props, chainId });
}
