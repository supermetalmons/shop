import { useState, type ComponentType } from 'react';
import { DropsPanel } from '../../components/DropsPanel';
import { ShopHeaderBar, ShopHeaderSpacer } from '../../components/ShopHeader';
import { useHomePageScrollRestoration } from '../../hooks/useHomePageScrollRestoration';
import { useStripeCheckoutPath } from '../../lib/stripeCheckoutReturn';
import type { ResolvedAppRoute } from '../../routes';

export type ShopRouteProps = {
  route: ResolvedAppRoute;
  headerActionsHost: HTMLDivElement | null;
};

function PendingProduct({ route }: { route: ResolvedAppRoute }) {
  const title = route.drop?.solanaCluster === 'mainnet-beta' ? route.drop.displayName || route.drop.collectionName
    : route.upcoming?.solanaCluster === 'mainnet-beta' ? route.upcoming.title : undefined;
  return (
    <div className="drop-page-frame drop-page-frame--active">
      <ShopHeaderSpacer showXLink />
      <div className="shop-loading" role="status">{title ? `Loading ${title}…` : 'Loading…'}</div>
    </div>
  );
}

export default function ShopLayout({ route, ShopRoute }: {
  route: ResolvedAppRoute;
  ShopRoute?: ComponentType<ShopRouteProps>;
}) {
  const [headerActionsHost, setHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const pending = useStripeCheckoutPath() !== null;
  const onNavigateHome = useHomePageScrollRestoration(route.shopPath);

  return (
    <div className="page">
      <ShopHeaderBar actionsRef={setHeaderActionsHost} onNavigateHome={onNavigateHome}
        scrollHomeToTop={route.shopPath === '/'} showXLink hidden={pending} />
      {route.kind === 'home' && !pending ? (
        <div className="drop-page-frame drop-page-frame--active drop-page-frame--drops-panel">
          <ShopHeaderSpacer showXLink />
          <DropsPanel />
        </div>
      ) : !ShopRoute ? <PendingProduct route={route} /> : null}
      {ShopRoute && <ShopRoute route={route} headerActionsHost={headerActionsHost} />}
    </div>
  );
}
