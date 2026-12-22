import { routeLoader } from '../lib/routeLoading';
import type { StorefrontProduct } from './products';

export const loadDmxSaleRoute = routeLoader(() => import('../ethereum/DmxSaleRuntime'));
export const loadEthereum111kPage = routeLoader(() => import('../ethereum/Ethereum111kPage'));
export const loadTarotClaim = routeLoader(() => import('../components/TarotClaimRuntime'));

export const ethereumProductLoaders = {
  dmx: loadDmxSaleRoute,
  '111k': loadEthereum111kPage,
} satisfies Record<NonNullable<StorefrontProduct['ethereum']>['page'], () => Promise<unknown>>;
