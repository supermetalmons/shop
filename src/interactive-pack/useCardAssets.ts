import { useEffect, useRef, useState } from 'react';
import { getDrifCardAssetSources } from '../drifCards';
import {
  arePonchoDrifellaCardAssetsReady,
  loadProgressively,
  preloadPonchoDrifellaCardAssets,
} from './assets';
import type { PonchoDrifellaImageCache } from './imageCache';
import type { CardStackState } from './useCardStack';

export function useCardAssets(
  { cards, index, activeCard, stackKey }: CardStackState,
  cache: PonchoDrifellaImageCache,
  { generation, active, cardVisible, paused }: {
    generation: number;
    active: boolean;
    cardVisible: boolean;
    paused: boolean;
  },
) {
  const [ready, setReady] = useState(() => active && arePonchoDrifellaCardAssetsReady(activeCard, cache));
  const retained = useRef<string[]>([]);

  useEffect(() => {
    const sources = cards.flatMap(getDrifCardAssetSources);
    cache.release(retained.current.filter(src => !sources.includes(src)));
    retained.current = sources;
  }, [cache, cards]);

  useEffect(() => () => {
    cache.release(retained.current);
    retained.current = [];
  }, [cache]);

  useEffect(() => {
    if (!active || !activeCard) {
      setReady(false);
      return;
    }
    if (arePonchoDrifellaCardAssetsReady(activeCard, cache)) {
      setReady(true);
      return;
    }
    setReady(false);
    if (paused) return;
    const controller = new AbortController();
    const { signal } = controller;
    void loadProgressively(getDrifCardAssetSources(activeCard), cache, signal).then(loaded => {
      if (!signal.aborted) setReady(loaded);
    });
    return () => controller.abort();
  }, [active, activeCard, cache, generation, paused]);

  useEffect(() => {
    if (!active || !cardVisible) return;
    const [next, ...later] = cards.slice(index + 1);
    if (next) preloadPonchoDrifellaCardAssets(next, cache, { mode: 'resident', priority: 'high' });
    for (const card of later) preloadPonchoDrifellaCardAssets(card, cache, { mode: 'warm', priority: 'low' });
  }, [active, index, cardVisible, cache, stackKey]);

  return ready;
}
