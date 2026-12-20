import type { ResolvedAppRoute } from '../routes';
import { routeLoader } from '../lib/routeLoading';

export function dmxSaleChainForRoute(route: ResolvedAppRoute) {
  if (route.ethereumDropId === 'divination_machina_x_testnet') return 11155111;
  if (route.upcoming?.path === '/divination_machina_x') return 1;
  return null;
}

export const loadDmxSaleRoute = routeLoader(() => import('../ethereum/DmxSaleRuntime'));

export const loadEthereum111kPage = routeLoader(() => import('../ethereum/Ethereum111kPage'));

export const loadTarotClaim = routeLoader(() => import('../components/TarotClaimRuntime'));
