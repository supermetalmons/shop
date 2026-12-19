import { Buffer } from 'buffer';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAppRoute } from './hooks/useAppRoute';
import { getBuildInfo } from './lib/buildInfo';
import { installMobileInteractionGuards } from './lib/mobileInteractionGuards';
import { canonicalProductionUrl } from './lib/canonicalOrigin';
import { runBrowserBootstrap } from './bootstrap';
import { loadCheckoutPage } from './checkout/config';
import { discardLegacyBrowserState } from './lib/discardLegacyBrowserState';
import type { ResolvedAppRoute } from './routes';
import { BackgroundBlurProvider } from './components/BackgroundBlurLayer';
import { LazyRoute } from './components/LazyRoute';
import { routeLoader } from './lib/routeLoading';
import { dmxSaleChainForRoute, loadDmxSaleRoute, loadEthereum111kPage } from './shop/productPages';
import './styles.css';

const loadShopLayout = routeLoader(() => import('./shop/ui/ShopLayout'));
const loadShopRoute = routeLoader(() => import('./ShopRoute'));
const DrifRoute = React.lazy(routeLoader(() => import('./DrifRoute')));
const PasskeyWalletPage = React.lazy(routeLoader(() => import('./passkeys/WalletPage')));
const DirectPaymentPage = React.lazy(routeLoader(() => import('./ethereum/DirectPaymentPage')));
const FulfillmentRoute = React.lazy(routeLoader(() => import('./FulfillmentRoute')));
const CheckoutPage = React.lazy(routeLoader(loadCheckoutPage));
const CrateDevApp = import.meta.env?.DEV ? React.lazy(() => import('./ethereum/crate/CrateDevApp')) : null;
const WarehouseDevApp = import.meta.env?.DEV ? React.lazy(() => import('./ethereum/warehouse/WarehouseDevApp')) : null;

function RoutedApp() {
  const route = useAppRoute();
  const loadProduct = route.ethereumDropId === '111k_devnet' ? loadEthereum111kPage
    : dmxSaleChainForRoute(route) !== null ? loadDmxSaleRoute : null;
  React.useEffect(() => {
    void loadProduct?.().catch(() => {});
  }, [loadProduct]);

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
  const [layout, setLayout] = React.useState<Awaited<ReturnType<typeof loadShopLayout>>>();
  const [shop, setShop] = React.useState<Awaited<ReturnType<typeof loadShopRoute>>>();
  const [error, setError] = React.useState<Error>();
  React.useEffect(() => {
    void loadShopLayout().then(setLayout, setError);
    void loadShopRoute().then(setShop, setError);
  }, []);
  if (error) throw error;
  return layout ? <layout.default route={route} ShopRoute={shop?.default} /> : null;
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
    if (!window.Buffer) window.Buffer = Buffer;
    discardLegacyBrowserState();
    installMobileInteractionGuards();
    document.title = getBuildInfo() === 'local dev' ? 'localshop' : 'mons.shop';
  },
  mount: () => {
    const queryClient = new QueryClient();
    ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
      <React.StrictMode>
        <QueryClientProvider client={queryClient}>
          <BackgroundBlurProvider>
            {CrateDevApp && window.location.pathname === '/111k_devnet/crate-preview'
              ? <React.Suspense fallback={null}><CrateDevApp /></React.Suspense>
              : WarehouseDevApp && window.location.pathname === '/111k_devnet/warehouse-preview'
                ? <React.Suspense fallback={null}><WarehouseDevApp /></React.Suspense> : <RoutedApp />}
          </BackgroundBlurProvider>
        </QueryClientProvider>
      </React.StrictMode>,
    );
  },
});
