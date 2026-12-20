import { subscribeBrowserRefreshEvents } from '../lib/browserRefreshEvents';

export function watchRecovery(scope: string, subscribe: (scope: string, refresh: () => void) => () => void,
  scan: (keepPolling: () => void) => void) {
  let timer: ReturnType<typeof setInterval> | undefined;
  const refresh = () => {
    let needed = false;
    scan(() => {
      needed = true;
      timer ??= setInterval(refresh, 4_000);
    });
    if (!needed) { clearInterval(timer); timer = undefined; }
  };
  const unsubscribe = subscribe(scope, refresh);
  const stopRefresh = subscribeBrowserRefreshEvents(refresh);
  refresh();
  return { refresh, stop() { clearInterval(timer); unsubscribe(); stopRefresh(); } };
}
