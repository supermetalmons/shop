import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { IndexHtmlTransformContext } from 'vite';
import { BackgroundBlurProvider } from '../../src/components/BackgroundBlurLayer';
import { LazyRoute } from '../../src/components/LazyRoute';
import { storefrontProducts } from '../../src/shop/products';
import { resolveAppRoute } from '../../src/routes';
import { publicMintPreview } from '../../src/shop/purchase/media';
import ShopLayout from '../../src/shop/ui/ShopLayout';

function storefrontHints(bundle: NonNullable<IndexHtmlTransformContext['bundle']>) {
  const chunks = Object.values(bundle).filter(item => item.type === 'chunk');
  function dependencies(source: string) {
    const entry = chunks.find(item => item.facadeModuleId?.endsWith('/src/' + source));
    if (!entry) throw new Error(`Missing storefront module: ${source}`);
    const modules = new Set([entry.fileName]);
    for (const name of modules) {
      const chunk = bundle[name];
      if (chunk?.type === 'chunk' && !chunk.isEntry) {
        for (const dependency of chunk.imports) modules.add(dependency);
      }
    }
    return [...modules];
  }
  const images: Record<string, string> = {};
  for (const product of storefrontProducts.values()) {
    const image = publicMintPreview(product)?.image;
    if (image) images[product.path] = image;
  }
  return {
    images,
    preview: dependencies('shop/ui/PendingMintPanel.tsx'),
    nfc: dependencies('components/NfcPage.tsx'),
  };
}

export function storefrontStartup(html: string, { bundle }: IndexHtmlTransformContext) {
  const root = '<div id="root"></div>';
  if (!bundle || !html.includes(root)) return;
  const layout = createElement(ShopLayout, { route: resolveAppRoute({ pathname: '/' }) });
  const shop = createElement(LazyRoute, { children: layout });
  const catalog = renderToString(createElement(BackgroundBlurProvider, { children: shop }));
  const hints = JSON.stringify(storefrontHints(bundle)).replaceAll('<', '\\u003c');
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
        const { images, preview, nfc } = ${hints};
        const path = location.pathname.replace(/\\/+$/, '');
        const image = !checkout() && images[path];
        const link = attrs => document.head.append(Object.assign(document.createElement('link'), attrs));
        if (image) link({ rel: 'preload', as: 'image', href: image });
        const modules = image ? preview : path === '/nfc' ? nfc : [];
        for (const file of modules) {
          if (!document.querySelector('link[href="/' + file + '"], script[src="/' + file + '"]')) {
            link({ rel: 'modulepreload', crossOrigin: '', href: '/' + file });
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
