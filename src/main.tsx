import React from 'react';
import { flushSync } from 'react-dom';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAppRoute } from './hooks/useAppRoute';
import { deferredModule } from './hooks/deferredModule';
import { getBuildInfo } from './lib/buildInfo';
import { installMobileInteractionGuards } from './lib/mobileInteractionGuards';
import { canonicalProductionUrl } from './lib/canonicalOrigin';
import { runBrowserBootstrap } from './bootstrap';
import { loadCheckoutPage } from './checkout/config';
import { discardLegacyBrowserState } from './lib/discardLegacyBrowserState';
import type { ResolvedAppRoute } from './routes';
import { BackgroundBlurProvider } from './components/BackgroundBlurLayer';
import { LazyRoute, RouteRecovery, RouteRetry } from './components/LazyRoute';
import { loadClaimForm } from './components/ShopForms';
import { hasInMemoryNfcCodes } from './ethereum/nfcScan';
import { routeLoader } from './lib/routeLoading';
import { ensureAnonymousSession } from './lib/anonymousSession';
import { readStaffWalletSession } from './lib/staffWalletSession';
import { useStripeCheckoutPath } from './lib/stripeCheckoutReturn';
import ShopLayout from './shop/ui/ShopLayout';
import { ArtworkRoute } from './shop/ui/ShopNfcPage';
import { ethereumProductLoaders, nfcPage, retryNfcChildren, tarotClaim } from './shop/productPages';
import './styles.css';

const shopRoute = deferredModule(() => import('./ShopRoute'));
const DrifRoute = React.lazy(routeLoader(() => import('./DrifRoute')));
const PasskeyWalletPage = React.lazy(routeLoader(() => import('./passkeys/WalletPage')));
const DirectPaymentPage = React.lazy(routeLoader(() => import('./ethereum/DirectPaymentPage')));
const FulfillmentRoute = React.lazy(routeLoader(() => import('./FulfillmentRoute')));
const CheckoutPage = React.lazy(routeLoader(loadCheckoutPage));
const CrateDevApp = import.meta.env?.DEV ? React.lazy(() => import('./ethereum/crate/CrateDevApp')) : null;
const WarehouseDevApp = import.meta.env?.DEV ? React.lazy(() => import('./ethereum/warehouse/WarehouseDevApp')) : null;

function RoutedApp() {
  const route = useAppRoute();
  const link = route.nfcLink;
  const loadProduct = route.kind === 'claim' ? loadClaimForm
    : route.ethereum ? ethereumProductLoaders[route.ethereum.page] : null;
  React.useEffect(() => {
    void loadProduct?.().catch(() => {});
    if (link) void nfcPage.preload(link).catch(() => {});
    if (link?.kind === 'tarot') void tarotClaim.preload(link.request).catch(() => {});
  }, [loadProduct, link]);

  React.useEffect(() => {
    if (route.kind === 'notify' || route.kind === 'direct-payment') return;
    document.body.classList.remove('drif-body');
  }, [route.kind]);

  return <RoutedContent route={route} />;
}

type RoutedContentProps = {
  route: ResolvedAppRoute;
};

function RoutedShop({ route }: RoutedContentProps) {
  const checkoutPath = useStripeCheckoutPath();
  const artworkOnly = route.nfcLink?.kind === 'artwork' && checkoutPath === null;
  const { module: shop, error, retry } = shopRoute.useModule({ enabled: !artworkOnly });
  const standalone = artworkOnly && !shop;
  const retryFailedShop = React.useEffectEvent(() => {
    if (error && !standalone) retry();
  });
  React.useEffect(() => { retryFailedShop(); }, [route, checkoutPath]);
  React.useEffect(() => {
    if (standalone) return;
    if (!readStaffWalletSession()) void ensureAnonymousSession().catch(() => {});
  }, [standalone]);
  if (error && !standalone) {
    if (!route.nfcLink && !hasInMemoryNfcCodes(window)) return <RouteRecovery />;
    return <RouteRetry label="the shop" retry={() => {
      if (route.nfcLink) retryNfcChildren(route.nfcLink, 'shop');
      retry();
    }} />;
  }
  return <ShopLayout route={route} ShopRoute={standalone ? ArtworkRoute : shop?.default} />;
}

function RoutedContent({ route }: RoutedContentProps) {
  if (route.kind === 'passkey-wallet') {
    return <LazyRoute key={String(route.passkeyWalletChainId) + ':' + (route.expectedPasskeyWallet ?? route.kind)}>
      <PasskeyWalletPage expectedWallet={route.expectedPasskeyWallet} chainId={route.passkeyWalletChainId} /></LazyRoute>;
  }
  if (route.kind === 'direct-payment') {
    return (
      <LazyRoute key={`${route.kind}:${route.path}`}>
        <DirectPaymentPage network={route.path === '/111k/relics_devnet' ? 'devnet' : 'mainnet'} />
      </LazyRoute>
    );
  }
  if (route.kind === 'checkout') {
    return (
      <LazyRoute key={route.kind}>
        <CheckoutPage key={`${route.checkoutId ?? ''}:${route.checkoutSearch ?? ''}`} checkoutId={route.checkoutId} search={route.checkoutSearch ?? ''} />
      </LazyRoute>
    );
  }
  if (route.kind === 'notify') {
    return (
      <LazyRoute key={route.kind}>
        <DrifRoute />
      </LazyRoute>
    );
  }

  if (route.kind === 'fulfillment') {
    return (
      <LazyRoute key={route.kind}>
        <FulfillmentRoute />
      </LazyRoute>
    );
  }

  return <LazyRoute key="shop"><RoutedShop route={route} /></LazyRoute>;
}

runBrowserBootstrap(canonicalProductionUrl(window.location.href), {
  redirect: (url) => window.location.replace(url),
  setup: () => {
    discardLegacyBrowserState();
    installMobileInteractionGuards();
    document.title = getBuildInfo() === 'local dev' ? 'localshop' : 'mons.shop';
  },
  mount: () => {
    const queryClient = new QueryClient();
    const root = document.getElementById('root')!;
    const app = (
      <React.StrictMode>
        <QueryClientProvider client={queryClient}>
          <BackgroundBlurProvider>
            {CrateDevApp && window.location.pathname === '/111k_devnet/crate-preview'
              ? <React.Suspense fallback={null}><CrateDevApp /></React.Suspense>
              : WarehouseDevApp && window.location.pathname === '/111k_devnet/warehouse-preview'
                ? <React.Suspense fallback={null}><WarehouseDevApp /></React.Suspense> : <RoutedApp />}
          </BackgroundBlurProvider>
        </QueryClientProvider>
      </React.StrictMode>
    );
    root.dispatchEvent(new window.Event('mons:mount'));
    if (root.hasAttribute('data-catalog')) {
      flushSync(() => ReactDOM.hydrateRoot(root, app));
    } else {
      ReactDOM.createRoot(root).render(app);
    }
  },
});
