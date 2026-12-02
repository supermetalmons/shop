import { createElement, type ComponentProps } from 'react';
import DmxSalePage from '../../src/ethereum/DmxSalePage';
import { useDmxSaleConfig } from '../../src/ethereum/useDmxSaleConfig';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';

export default function SalePage({chainId = 11155111, ...props}:
  Omit<ComponentProps<typeof DmxSalePage>, 'chainId' | 'config' | 'configError'> & {chainId?: DmxSaleChainId}) {
  const {config, configError} = useDmxSaleConfig(chainId);
  return createElement(DmxSalePage, {...props, chainId, config, configError});
}
