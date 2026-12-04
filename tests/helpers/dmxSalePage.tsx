import { createElement, type ComponentProps } from 'react';
import DmxSaleRoute from '../../src/ethereum/DmxSaleRoute';

type RouteProps = ComponentProps<typeof DmxSaleRoute>;
type SalePageProps = Omit<RouteProps, 'chainId'> & { chainId?: RouteProps['chainId'] };

export default function SalePage({ chainId = 11155111, ...props }: SalePageProps) {
  return createElement(DmxSaleRoute, { ...props, chainId });
}
