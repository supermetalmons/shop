import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { IndexHtmlTransformContext } from 'vite';
import { BackgroundBlurProvider } from '../../src/components/BackgroundBlurLayer';
import { LazyRoute } from '../../src/components/LazyRoute';
import { listFrontendDrops } from '../../src/config/deployment';
import { DMX_CABINET_IMAGE } from '../../src/ethereum/dmxVendingMedia';
import { listUpcomingDropRoutes } from '../../src/lib/dropConfig';
import { resolveAppRoute } from '../../src/routes';
import { dmxSaleChainForRoute } from '../../src/shop/productPages';
import { purchaseDisplay } from '../../src/shop/purchase/media';
import ShopLayout from '../../src/shop/ui/ShopLayout';

function publicPreviews() {
  const paths = new Set([
    ...listFrontendDrops().map(drop => '/' + drop.dropId),
    ...listUpcomingDropRoutes().map(route => route.path),
  ]);
  const previews: Record<string, string> = {};
  for (const pathname of paths) {
    const route = resolveAppRoute({ pathname });
    if ((route.drop ?? route.upcoming)?.solanaCluster !== 'mainnet-beta') continue;
    const display = purchaseDisplay(route.drop, route.upcoming, []);
    const media = route.drop ? display.mintPreviewMedia : display.upcomingMintPreviewMedia;
    const image = dmxSaleChainForRoute(route) === 1 ? DMX_CABINET_IMAGE : media.imageSrc;
    if (image) previews[pathname] = image;
  }
  return previews;
}

export function storefrontStartup(html: string, { bundle }: IndexHtmlTransformContext) {
  const root = '<div id="root"></div>';
  if (!bundle || !html.includes(root)) return;
  const layout = createElement(ShopLayout, { route: resolveAppRoute({ pathname: '/' }) });
  const shop = createElement(LazyRoute, { children: layout });
  const catalog = renderToString(createElement(BackgroundBlurProvider, { children: shop }));
  const preview = Object.values(bundle).find(item => item.type === 'chunk' && item.facadeModuleId?.endsWith('/shop/ui/PendingMintPanel.tsx'));
  if (!preview) throw new Error('Missing mint preview module.');
  const modules = new Set([preview.fileName]);
  for (const name of modules) {
    const chunk = bundle[name];
    if (chunk?.type === 'chunk' && !chunk.isEntry) {
      for (const dependency of chunk.imports) modules.add(dependency);
    }
  }
  const hints = JSON.stringify({ images: publicPreviews(), modules: [...modules] }).replaceAll('<', '\\u003c');
  return html.replace(root, () => `${root}
    <template id="shop-home">${catalog}</template>
    <script>
      {
        const home = document.getElementById('shop-home');
        const root = document.getElementById('root');
        const checkout = () => new URLSearchParams(location.search).has('stripe_checkout');
        const scrollKey = 'mons:catalog-scroll';
        const rememberScroll = event => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          const tile = event.target.closest('a.drops-panel__tile[href]');
          if (!tile || tile.target || tile.hasAttribute('download') || tile.origin !== location.origin) return;
          try {
            sessionStorage.setItem(scrollKey, JSON.stringify({ href: tile.href, y: window.scrollY }));
          } catch {}
        };
        const syncCatalog = () => {
          const visible = location.pathname === '/' && !checkout();
          if (visible === root.hasAttribute('data-catalog')) return;
          root.toggleAttribute('data-catalog', visible);
          if (visible) root.append(home.content);
          else home.content.append(...root.childNodes);
        };
        syncCatalog();
        root.addEventListener('click', rememberScroll);
        window.addEventListener('popstate', syncCatalog);
        root.addEventListener('mons:mount', () => {
          root.removeEventListener('click', rememberScroll);
          window.removeEventListener('popstate', syncCatalog);
          syncCatalog();
        }, { once: true });
        if (location.pathname !== '/' && !checkout()) {
          const { images, modules } = ${hints};
          const image = images[location.pathname.replace(/\\/+$/, '')];
          if (image) {
            const link = attrs => document.head.append(Object.assign(document.createElement('link'), attrs));
            link({ rel: 'preload', as: 'image', href: image });
            for (const file of modules) {
              if (!document.querySelector('link[href="/' + file + '"], script[src="/' + file + '"]')) {
                link({ rel: 'modulepreload', crossOrigin: '', href: '/' + file });
              }
            }
          }
        }
        home.remove();
        try {
          const saved = sessionStorage.getItem(scrollKey);
          if (saved) {
            sessionStorage.removeItem(scrollKey);
            const scroll = JSON.parse(saved);
            if (scroll.href === location.href && Number.isFinite(scroll.y) && document.referrer.split('?')[0] === location.origin + '/' && !checkout()) {
              history.replaceState({ ...history.state, catalogScroll: scroll }, '');
            }
          }
        } catch {}
      }
    </script>`);
}
