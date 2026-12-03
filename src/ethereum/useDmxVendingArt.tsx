import { useCallback, useEffect, useState } from 'react';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';

export function useDmxVendingArt(verifiedId: number | undefined, uncertain = false) {
  const [requestedId, setRequestedId] = useState(verifiedId);
  if (!uncertain && requestedId !== verifiedId) setRequestedId(verifiedId);
  const [faces, setFaces] = useState(() => new Map<number, HTMLImageElement>());
  const [failedId, setFailedId] = useState<number>();
  const [retryRequest, setRetryRequest] = useState<{ id: number; time: number }>();
  const face = requestedId === undefined ? undefined : faces.get(requestedId);
  const failed = requestedId !== undefined && failedId === requestedId;
  useEffect(() => {
    if (requestedId === undefined || face || failed) return;
    const src = dmxFulfillmentCardImage(requestedId);
    if (!src) return;
    const image = new window.Image();
    image.alt = '';
    image.draggable = false;
    image.decoding = 'async';
    let pending = true;
    const clear = () => {
      pending = false;
      image.onload = image.onerror = null;
    };
    const finish = (decoded: boolean) => {
      if (!pending) return;
      clear();
      if (decoded) setFaces(previous => new Map(previous).set(requestedId, image));
      else {
        image.removeAttribute('src');
        setFailedId(requestedId);
      }
    };
    queueMicrotask(() => {
      if (!pending) return;
      const canDecode = typeof image.decode === 'function';
      image.onerror = () => finish(false);
      if (!canDecode) image.onload = () => finish(image.naturalWidth > 0);
      image.src = retryRequest?.id === requestedId ? `${src}?retry=${retryRequest.time}` : src;
      if (canDecode) void image.decode().then(() => finish(true), () => finish(false));
      else if (image.complete && image.naturalWidth > 0) finish(true);
    });
    return () => {
      if (!pending) return;
      clear();
      image.removeAttribute('src');
    };
  }, [requestedId, face, failed, retryRequest]);
  const retry = () => {
    if (face || requestedId === undefined) return;
    setRetryRequest({ id: requestedId, time: Date.now() });
    setFailedId(undefined);
  };
  return { faces, face: uncertain ? undefined : face, failed: !uncertain && failed, retry };
}

export function DmxCardFace({ image }: { image: HTMLImageElement }) {
  const attach = useCallback((host: HTMLSpanElement | null) => {
    if (!host) return;
    host.appendChild(image);
    return () => { if (image.parentNode === host) image.remove(); };
  }, [image]);
  return <span ref={attach} />;
}
