import { getShipmentPresence } from '../../api/profile';
import {
  DELIVERY_SHIPMENT_REFRESH_INITIAL_DELAY_MS,
  DELIVERY_SHIPMENT_REFRESH_MAX_DELAY_MS,
  DELIVERY_SHIPMENT_REFRESH_TIMEOUT_MS,
} from './transactionSupport';

export function watchShipment({
  wallet, dropId, deliveryId, isCurrent, refreshProfileState, onStop,
}: {
  wallet: string;
  dropId: string;
  deliveryId: number;
  isCurrent: () => boolean;
  refreshProfileState: () => Promise<boolean>;
  onStop: () => void;
}) {
  let retry: number | undefined;
  let generation = 0;
  let paused = true;
  let stopped = false;
  const deadline = window.setTimeout(stop, DELIVERY_SHIPMENT_REFRESH_TIMEOUT_MS);

  function pause() {
    paused = true;
    generation++;
    window.clearTimeout(retry);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    pause();
    window.clearTimeout(deadline);
    onStop();
  }

  function resume(profile?: Promise<boolean>) {
    if (!paused || stopped || !isCurrent()) return;
    paused = false;
    void refresh(generation, DELIVERY_SHIPMENT_REFRESH_INITIAL_DELAY_MS, profile);
  }

  async function refresh(attempt: number, delay: number, profile?: Promise<boolean>) {
    if (attempt !== generation) return;
    if (!isCurrent()) return stop();
    try {
      const presence = await getShipmentPresence({
        scope: 'wallet', expectedWallet: wallet, deliveries: [{ dropId, deliveryId }],
      });
      if (attempt !== generation) return;
      if (!isCurrent()) return stop();
      const refreshed = await (profile ?? refreshProfileState());
      if (attempt !== generation) return;
      if (refreshed && presence.deliveries.some(item => item.dropId === dropId && item.deliveryId === deliveryId)) {
        return stop();
      }
    } catch (err) {
      if (attempt !== generation) return;
      console.warn('[mons] failed to refresh pending shipment', err);
    }
    if (!isCurrent()) return stop();
    retry = window.setTimeout(() => refresh(attempt, Math.min(delay * 2, DELIVERY_SHIPMENT_REFRESH_MAX_DELAY_MS)), delay);
  }

  resume();
  return { pause, resume, stop };
}
