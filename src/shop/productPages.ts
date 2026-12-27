import type { NfcLink } from '../ethereum/tarotLink';
import { deferredModule } from '../hooks/deferredModule';
import { routeLoader } from '../lib/routeLoading';
import type { StorefrontProduct } from './products';

export const loadDmxSaleRoute = routeLoader(() => import('../ethereum/DmxSaleRuntime'));
export const loadEthereum111kPage = routeLoader(() => import('../ethereum/Ethereum111kPage'));
export const tarotClaim = deferredModule(() => import('../components/TarotClaimRuntime'));
export const nfcPage = deferredModule(() => import('../components/NfcPage'));

export function retryNfcChildren(link: NfcLink, parent: 'shop' | 'card') {
  if (parent === 'shop') nfcPage.retryPreload(link);
  if (link.kind === 'tarot') tarotClaim.retryPreload(link.request);
}

export const ethereumProductLoaders = {
  dmx: loadDmxSaleRoute,
  '111k': loadEthereum111kPage,
} satisfies Record<NonNullable<StorefrontProduct['ethereum']>['page'], () => Promise<unknown>>;
