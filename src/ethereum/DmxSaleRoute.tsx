import type { ComponentProps } from 'react';
import DmxSalePage from './DmxSalePage';
import { useDmxSaleConfig } from './useDmxSaleConfig';

type DmxSaleRouteProps = Omit<ComponentProps<typeof DmxSalePage>, 'config' | 'configError'>;

export default function DmxSaleRoute(props: DmxSaleRouteProps) {
  const { config, configError } = useDmxSaleConfig(props.chainId);
  return <DmxSalePage {...props} config={config} configError={configError} />;
}
