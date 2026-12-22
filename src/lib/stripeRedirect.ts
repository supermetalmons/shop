import { markRouteLoadsInterrupted, trackDocumentRedirect } from './routeLoading';

function trackPendingImages() {
  const pending = new Map<HTMLImageElement, string>();
  const capture = () => {
    for (const image of document.images) {
      if (image.complete || image.srcset) continue;
      const src = image.getAttribute('src');
      if (src) pending.set(image, src);
    }
  };
  const retry = () => {
    for (const [image, src] of pending) {
      if (image.isConnected && image.complete && !image.naturalWidth && !image.srcset && image.getAttribute('src') === src) {
        image.src = src;
      }
    }
  };
  capture();
  return { capture, retry };
}

export function watchStripeRedirect(url: string, onInterrupted: () => void) {
  const navigation = window.navigation;
  const target = new URL(url).href;
  const images = trackPendingImages();
  const endRedirect = trackDocumentRedirect();
  let signal: AbortSignal | undefined;
  let interruption: ReturnType<typeof setTimeout> | undefined;
  let historyEdit = false;
  const onEntryChange = (event: NavigationCurrentEntryChangeEvent) => {
    historyEdit = event.navigationType === 'push' || event.navigationType === 'replace';
    if (historyEdit) clearTimeout(interruption);
  };
  const interrupted = () => {
    onInterrupted();
    images.retry();
  };
  const onAbort = () => {
    markRouteLoadsInterrupted();
    images.capture();
    // History edits can abort the signal and emit popstate without stopping the document load.
    interruption = setTimeout(interrupted, 0);
  };
  const onNavigate = (event: NavigateEvent) => {
    if (event.destination.url !== target) return;
    signal = event.signal;
    signal.addEventListener('abort', onAbort, { once: true });
  };
  navigation?.addEventListener('navigate', onNavigate, { once: true });
  navigation?.addEventListener('currententrychange', onEntryChange);
  return {
    onSamePage(fragmentChanged: boolean) {
      if (navigation ? historyEdit : fragmentChanged) return;
      interrupted();
    },
    cancelRedirect() {
      images.capture();
      markRouteLoadsInterrupted();
      window.stop();
      queueMicrotask(images.retry);
    },
    dispose() {
      endRedirect();
      clearTimeout(interruption);
      navigation?.removeEventListener('navigate', onNavigate);
      navigation?.removeEventListener('currententrychange', onEntryChange);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}
