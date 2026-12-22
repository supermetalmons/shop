import { hasUnsavedNfcScan } from '../ethereum/nfcScan';

export class RouteLoadError extends Error {
  constructor(cause: unknown) {
    super('The page module could not load.', { cause });
  }
}

let interruptions = 0;
let activeRedirect: symbol | undefined;

export function trackDocumentRedirect() {
  const redirect = Symbol();
  activeRedirect = redirect;
  const unblock = blockRouteReload();
  return () => {
    unblock();
    if (activeRedirect === redirect) activeRedirect = undefined;
  };
}

export function markRouteLoadsInterrupted() {
  interruptions++;
}

export function routeLoader<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  const loadWithRetry = async () => {
    let retriedDuring: symbol | undefined;
    for (let attempt = 0; ; attempt++) {
      const interruptionsAtStart = interruptions;
      try {
        return await load();
      } catch (cause) {
        if (typeof window === 'undefined') throw cause;
        // Browser Stop can abort the import without signaling that the redirect was canceled.
        const interrupted = interruptionsAtStart !== interruptions || (activeRedirect && retriedDuring !== activeRedirect);
        if (!interrupted && (attempt > 0 || !hasUnsavedNfcScan(window))) throw cause;
        retriedDuring = activeRedirect;
        if (!window.navigator.onLine) await new Promise(resolve => window.addEventListener('online', resolve, { once: true }));
      }
    }
  };
  return () => pending ??= Promise.resolve().then(loadWithRetry).catch(cause => { throw new RouteLoadError(cause); });
}

const reloadKey = 'mons.shop.route-reload-at';
const reloadCooldown = 30_000;
let lastReloadAt = 0;
const reloadBlockers = new Set<symbol>();

export function blockRouteReload() {
  const blocker = Symbol();
  reloadBlockers.add(blocker);
  return () => { reloadBlockers.delete(blocker); };
}

export function scheduleRouteReload(reload = () => window.location.reload()) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let storageAvailable = true;
  let earliestReload = 0;
  try {
    const saved = Number(window.sessionStorage.getItem(reloadKey));
    if (Number.isFinite(saved)) lastReloadAt = Math.max(lastReloadAt, Math.min(Date.now(), saved));
    window.sessionStorage.setItem(reloadKey, String(lastReloadAt));
  } catch {
    storageAvailable = false;
    earliestReload = Date.now() + reloadCooldown;
  }
  const recover = () => {
    clearTimeout(timer);
    if (cancelled || !window.navigator.onLine) return;
    if (reloadBlockers.size) {
      timer = setTimeout(recover, 1_000);
      return;
    }
    const now = Date.now();
    const delay = Math.max(lastReloadAt + reloadCooldown, earliestReload) - now;
    if (delay > 0) {
      timer = setTimeout(recover, delay);
      return;
    }
    if (storageAvailable) {
      try { window.sessionStorage.setItem(reloadKey, String(now)); }
      catch {
        storageAvailable = false;
        earliestReload = now + reloadCooldown;
        timer = setTimeout(recover, reloadCooldown);
        return;
      }
    }
    lastReloadAt = now;
    reload();
  };
  const retry = () => {
    clearTimeout(timer);
    if (!cancelled) timer = setTimeout(recover, 1_000);
  };
  window.addEventListener('online', retry);
  retry();
  return () => {
    cancelled = true;
    clearTimeout(timer);
    window.removeEventListener('online', retry);
  };
}
