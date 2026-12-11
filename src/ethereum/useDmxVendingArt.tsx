import { useCallback, useEffect, useState } from 'react';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';
import { dmxRevealRetryDelays, dmxAssetLoadTimeout, dmxAssetRetryDelay, scheduleDmxRevealRetry } from './dmxVendingMedia';

export function useDmxVendingArt(verifiedId: number | undefined, uncertain = false) {
  const [requestedId, setRequestedId] = useState(verifiedId);
  if (!uncertain && requestedId !== verifiedId) setRequestedId(verifiedId);
  const [faces, setFaces] = useState(() => new Map<number, HTMLImageElement>());
  const [failedId, setFailedId] = useState<number>();
  const face = requestedId === undefined ? undefined : faces.get(requestedId);
  const failed = requestedId !== undefined && failedId === requestedId;
  useEffect(() => {
    if (requestedId === undefined || face) return;
    const src = dmxFulfillmentCardImage(requestedId);
    if (!src) return;
    const id = requestedId;
    let current: HTMLImageElement | undefined;
    let cancelRetry: (() => void) | undefined;
    let timeout: number | undefined;
    let cancelled = false;
    setFailedId(undefined);

    const load = (attempt: number) => {
      if (cancelled) return;
      const image = new window.Image();
      current = image;
      image.alt = '';
      image.draggable = false;
      image.decoding = 'async';
      const finish = (decoded: boolean) => {
        if (current !== image) return;
        window.clearTimeout(timeout);
        current = undefined;
        image.onload = image.onerror = null;
        if (decoded) {
          setFailedId(undefined);
          setFaces(previous => new Map(previous).set(id, image));
          return;
        }
        image.removeAttribute('src');
        if (attempt >= dmxRevealRetryDelays.length) setFailedId(id);
        cancelRetry = scheduleDmxRevealRetry(() => load(attempt + 1), dmxAssetRetryDelay(attempt));
      };
      timeout = window.setTimeout(() => finish(false), dmxAssetLoadTimeout);
      const canDecode = typeof image.decode === 'function';
      image.onerror = () => finish(false);
      if (!canDecode) image.onload = () => finish(image.naturalWidth > 0);
      image.src = attempt ? `${src}?retry=${Date.now()}-${attempt}` : src;
      if (canDecode) void image.decode().then(() => finish(true), () => finish(false));
      else if (image.complete && image.naturalWidth > 0) finish(true);
    };
    queueMicrotask(() => load(0));
    return () => {
      cancelled = true;
      cancelRetry?.();
      window.clearTimeout(timeout);
      if (!current) return;
      current.onload = current.onerror = null;
      current.removeAttribute('src');
      current = undefined;
    };
  }, [requestedId, face]);
  return { faces, face: uncertain ? undefined : face, failed: !uncertain && failed };
}

export function DmxCardFace({ image }: { image: HTMLImageElement }) {
  const attach = useCallback((host: HTMLSpanElement | null) => {
    if (!host) return;
    host.appendChild(image);
    return () => { if (image.parentNode === host) image.remove(); };
  }, [image]);
  return <span ref={attach} />;
}
