import { useEffect, useRef, useState, type ComponentType } from 'react';
import { DropsPanel } from '../../components/DropsPanel';
import { ShopHeaderBar, ShopHeaderSpacer } from '../../components/ShopHeader';
import { useHomePageScrollRestoration } from '../../hooks/useHomePageScrollRestoration';
import { useStripeCheckoutPath } from '../../lib/stripeCheckoutReturn';
import type { ResolvedAppRoute } from '../../routes';

export type ShopRouteProps = {
  route: ResolvedAppRoute;
  headerActionsHost: HTMLDivElement | null;
};

function PendingProduct({ route, checkout }: { route: ResolvedAppRoute; checkout: boolean }) {
  const title = route.drop?.solanaCluster === 'mainnet-beta' ? route.drop.displayName || route.drop.collectionName
    : route.upcoming?.solanaCluster === 'mainnet-beta' ? route.upcoming.title : undefined;
  const [preview, setPreview] = useState<typeof import('./PendingMintPanel')>();
  const previewTitle = checkout ? undefined : title;
  useEffect(() => {
    if (previewTitle) void import('./PendingMintPanel').then(setPreview, () => {});
  }, [previewTitle]);
  const Panel = preview?.default;
  if (Panel && previewTitle) return <Panel route={route} title={previewTitle} />;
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
  const previewTouch = useRef(false);
  const pending = useStripeCheckoutPath() !== null;
  const onNavigateHome = useHomePageScrollRestoration(route.shopPath);

  return (
    <>
      <ShopHeaderBar actionsRef={setHeaderActionsHost} homeLinkDisabled={!headerActionsHost} onNavigateHome={onNavigateHome}
        scrollHomeToTop={route.shopPath === '/'} showXLink hidden={pending} />
      <div className="page"
        onTouchStart={event => { previewTouch.current = !ShopRoute && event.target === event.currentTarget; }}
        onTouchEnd={event => { if (previewTouch.current && event.cancelable) event.preventDefault(); }}>
        {route.kind === 'home' && !pending ? (
          <div className="drop-page-frame drop-page-frame--active drop-page-frame--drops-panel">
            <ShopHeaderSpacer showXLink />
            <DropsPanel />
          </div>
        ) : !ShopRoute ? <PendingProduct route={route} checkout={pending} /> : null}
        {ShopRoute && <ShopRoute route={route} headerActionsHost={headerActionsHost} />}
      </div>
    </>
  );
}
