export const APP_NAVIGATION_EVENT = 'mons:navigate';
const STRIPE_RETURN_CONSUMED_EVENT = 'mons:stripe-return-consumed';

function checkoutPage(href: string) {
  return href.split('#', 1)[0];
}

export function onlyFragmentChanged(previous: string | undefined, current: string) {
  return previous !== undefined && previous !== current && checkoutPage(previous) === checkoutPage(current);
}

export function replaceStripeReturnUrl(url: URL) {
  const previous = checkoutPage(window.location.href);
  window.history.replaceState(window.history.state, '', url);
  window.dispatchEvent(new window.CustomEvent(STRIPE_RETURN_CONSUMED_EVENT, { detail: previous }));
}

export function watchPurchaseDeparture(onDeparture: (event: Event) => void, onSamePage?: (fragmentChanged: boolean) => void) {
  let href = window.location.href;
  const unsubscribe = subscribeToNavigation(event => {
    const previous = href;
    href = window.location.href;
    if (event.type === STRIPE_RETURN_CONSUMED_EVENT && (event as CustomEvent<string>).detail === checkoutPage(previous)) return;
    if (event.type === 'popstate' && checkoutPage(previous) === checkoutPage(href)) onSamePage?.(previous !== href);
    else onDeparture(event);
  }, { skipInitialPageShow: true });
  const navigation = window.navigation;
  const onNavigate = (event: NavigateEvent) => {
    if (!event.destination.sameDocument && !event.downloadRequest) onDeparture(event);
  };
  navigation?.addEventListener('navigate', onNavigate);
  window.addEventListener('beforeunload', onDeparture);
  window.addEventListener('pagehide', onDeparture);
  const stopWatchingDocument = () => {
    navigation?.removeEventListener('navigate', onNavigate);
    window.removeEventListener('beforeunload', onDeparture);
  };
  return {
    captureCurrentPage() {
      href = window.location.href;
    },
    stopWatchingDocument,
    dispose() {
      stopWatchingDocument();
      unsubscribe();
      window.removeEventListener('pagehide', onDeparture);
    },
  };
}

export const normalizePathname = (pathname: string): string => {
  const normalized = pathname.replace(/\/+$/, '');
  return normalized || '/';
};

export function withoutNfcScan(state: History['state']) {
  if (!state || !Object.hasOwn(state, 'nfcScan')) return state;
  const { nfcScan: _entry, ...rest } = state;
  return rest;
}

type CatalogScroll = { href: string; y: number };

function nextHistoryState(catalogScroll?: CatalogScroll) {
  const current = withoutNfcScan(window.history.state);
  if (catalogScroll) return { ...current, catalogScroll };
  if (!current?.catalogScroll) return current;
  const { catalogScroll: _previous, ...rest } = current;
  return rest;
}

export const navigate = (pathname: string, options?: { replace?: boolean; catalogScroll?: CatalogScroll }): void => {
  const url = normalizePathname(pathname.startsWith('/') ? pathname : `/${pathname}`);
  if (normalizePathname(window.location.pathname) === url) return;
  const state = nextHistoryState(options?.catalogScroll);
  if (options?.replace) {
    window.history.replaceState(state, '', url);
  } else {
    window.history.pushState(state, '', url);
  }

  window.dispatchEvent(new Event(APP_NAVIGATION_EVENT));
};

export const subscribeToNavigation = (onChange: (event: Event) => void, options?: { skipInitialPageShow?: boolean }): (() => void) => {
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted || !options?.skipInitialPageShow) onChange(event);
  };
  // Return recovery can remove the query before later popstate listeners see it.
  const events = ['popstate', APP_NAVIGATION_EVENT, STRIPE_RETURN_CONSUMED_EVENT];
  for (const type of events) window.addEventListener(type, onChange);
  window.addEventListener('pageshow', onPageShow);

  return () => {
    for (const type of events) window.removeEventListener(type, onChange);
    window.removeEventListener('pageshow', onPageShow);
  };
};
