import { ShopHeaderSpacer } from '../../components/ShopHeader';
import { DmxMintPanel } from '../../ethereum/DmxSalePage';
import type { ResolvedAppRoute } from '../../routes';
import { dmxSaleChainForRoute } from '../productPages';
import { purchaseDisplay } from '../purchase/media';
import { ShopPurchaseSection } from './ShopPurchaseSection';

export default function PendingMintPanel({ route, title }: { route: ResolvedAppRoute; title: string }) {
  return <>
    <span role="status" className="shop-loading-label">Loading {title}…</span>
    <div className="drop-page-frame drop-page-frame--active" inert aria-hidden="true">
      <ShopHeaderSpacer showXLink />
      {dmxSaleChainForRoute(route) === 1
        ? <DmxMintPanel />
        : <ShopPurchaseSection pending {...purchaseDisplay(route.drop, route.upcoming, [])} />}
    </div>
  </>;
}
