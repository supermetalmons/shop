export const DMX_CABINET_IMAGE = '/dmx/vending.webp';
export const DMX_COIN_IMAGE = 'https://cdn.lil.org/nft/dmx/coin_b.webp';

export const dmxRevealRetryDelays = [1_000, 3_000] as const;
export const dmxAssetLoadTimeout = 30_000;
export const dmxAssetRetryDelay = (attempt: number) => dmxRevealRetryDelays[attempt] ?? 10_000;

export function scheduleDmxRevealRetry(retry: () => void, delay: number) {
  let pending = true;
  const run = () => {
    if (!pending || window.navigator.onLine === false) return;
    pending = false;
    window.clearTimeout(timer);
    window.removeEventListener('online', run);
    retry();
  };
  const timer = window.setTimeout(run, delay);
  window.addEventListener('online', run);
  return () => {
    pending = false;
    window.clearTimeout(timer);
    window.removeEventListener('online', run);
  };
}
