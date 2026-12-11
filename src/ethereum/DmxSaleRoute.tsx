import type { ComponentProps } from 'react';
import DmxSalePage from './DmxSalePage';

type DmxSaleRouteProps = Omit<ComponentProps<typeof DmxSalePage>, 'config' | 'configError'>;

export default function DmxSaleRoute(props: DmxSaleRouteProps) {
  return <DmxSalePage {...props} />;
}
