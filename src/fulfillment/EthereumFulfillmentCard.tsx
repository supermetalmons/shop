import { useEffect, useRef, useState } from 'react';
import type { EthereumItemKind } from '../../shared/ethereum/protocol';
import type { FulfillmentClaimCodes } from '../../shared/fulfillmentProducts';
import { ethereumPublicRoutes } from '../../shared/api/ethereumPublic';
import { decodeEthereumResponse } from '../ethereum/request';
import { ethereumExplorerTransaction } from '../../shared/ethereum/network';
import { raceWithSignal } from '../../shared/raceWithSignal';
import type { FulfillmentOrder } from '../types';
import { ethereumRetryAfterMs } from '../ethereum/retryAfter';
import { abortScope } from '../lib/abortScope';
import { monsApiOrigin } from '../lib/monsApiOrigin';
import { preventRepeatedActivation } from './exportFiles';
import { ethereumPreviewScope, fulfillmentOrderKey } from './orders';
import { fulfillmentBoxSecretCode, isUsedReceiptClaimStatus } from '../lib/fulfillmentCodes';
import { formatFulfillmentAddressText } from '../lib/fulfillmentExports';
import type { FulfillmentSecretCodeDownloadTarget } from './useFulfillmentExports';

const previews = new Map<string, { promise: Promise<string>; controller: AbortController; readers: number }>();

async function fetchPreview(origin: string, kind: EthereumItemKind, displayId: number, signal: AbortSignal): Promise<string> {
  const route = ethereumPublicRoutes.metadata;
  const url = `${origin}${route.path}?${new URLSearchParams({ kind, displayId: String(displayId) })}`;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const request = abortScope([signal], route.timeoutMs);
    let retryMs: number;
    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: request.signal, cache: 'no-store' });
      if (response.ok) {
        const value: unknown = await response.json();
        return decodeEthereumResponse(route, value, { kind, displayId }, 'Invalid Ethereum preview.').image;
      }
      void response.body?.cancel().catch(() => undefined);
      if (response.status !== 429 || attempt >= 2) break;
      retryMs = ethereumRetryAfterMs(response.headers.get('Retry-After')) ?? 60_000;
      if (retryMs > 2_147_483_647) break;
    } finally {
      request.dispose();
    }
    let timer: ReturnType<typeof setTimeout>;
    const delay = new Promise<void>(resolve => { timer = setTimeout(resolve, retryMs); });
    await raceWithSignal(delay, signal).finally(() => clearTimeout(timer));
  }
  throw new Error('The Ethereum preview is temporarily unavailable.');
}

function startPreview(key: string, origin: string, kind: EthereumItemKind, displayId: number) {
  const controller = new AbortController();
  const promise = fetchPreview(origin, kind, displayId, controller.signal).finally(() => {
    if (previews.get(key)?.promise === promise) previews.delete(key);
  });
  const pending = { promise, controller, readers: 0 };
  previews.set(key, pending);
  return pending;
}

export function loadEthereumFulfillmentPreview(kind: EthereumItemKind, displayId: number, scope = '', signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const origin = monsApiOrigin();
  const key = `${origin}:${scope}:${kind}:${displayId}`;
  const pending = previews.get(key) ?? startPreview(key, origin, kind, displayId);
  pending.readers++;
  if (!signal) return pending.promise;
  const onAbort = () => {
    pending.readers--;
    if (pending.readers > 0 || previews.get(key) !== pending) return;
    previews.delete(key);
    pending.controller.abort(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return raceWithSignal(pending.promise, signal).finally(() => signal.removeEventListener('abort', onAbort));
}

function EthereumPreview({ kind, displayId, scope }: { kind: EthereumItemKind; displayId: number; scope: string }) {
  const [image, setImage] = useState<string>();
  const frame = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      void loadEthereumFulfillmentPreview(kind, displayId, scope, controller.signal)
        .then(src => { if (!controller.signal.aborted) setImage(src); }).catch(() => {});
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin: '300px' });
    if (observer && frame.current) observer.observe(frame.current);
    else load();
    return () => { controller.abort(); observer?.disconnect(); };
  }, [kind, displayId, scope]);
  return <span ref={frame} className="fulfillment-image-frame" style={{ aspectRatio: 1 }}>
    {image ? <img src={image} alt={`${kind.replaceAll('_', ' ')} #${displayId}`} className="figure-image" loading="lazy" /> :
      <span className="figure-image figure-image--placeholder" aria-hidden="true" />}
  </span>;
}

export function EthereumFulfillmentCard({ order, claimCodes, showContactInfo, showFullAddress, canAdminEditFulfillmentAddress,
  secretCodeDownloadDisabled, onEditAddress, onEditStatus, onDownloadSecretCode }: {
  order: FulfillmentOrder;
  claimCodes: FulfillmentClaimCodes;
  showContactInfo: boolean;
  showFullAddress: boolean;
  canAdminEditFulfillmentAddress: boolean;
  secretCodeDownloadDisabled: boolean;
  onEditAddress: (order: FulfillmentOrder) => void;
  onEditStatus: (key: string) => void;
  onDownloadSecretCode: (order: FulfillmentOrder, target: FulfillmentSecretCodeDownloadTarget) => void | Promise<void>;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const canShowAddress = showFullAddress && order.address.full && order.address.full !== '***';
  const transaction = order.ethereumTransaction;
  const previewScope = ethereumPreviewScope(order);
  const transactionLink = transaction?.chainId === 11155111
    ? ethereumExplorerTransaction(transaction.chainId, transaction.hash)
    : null;
  return <div className="fulfillment-order-section">
    <div className="card__head">
      <div>
        <div className="card__title">Order {order.deliveryId}</div>
        <div className="muted small">111K · Ethereum test order</div>
        {transactionLink ? <a className="muted small" href={transactionLink} target="_blank" rel="noopener noreferrer">View delivery transaction</a> : null}
        {showContactInfo && order.address.full !== '***' && order.address.email ? <div className="muted small">{order.address.email}</div> : null}
      </div>
      <button type="button" className="secondary-light" aria-label="Edit status" onClick={() => onEditStatus(fulfillmentOrderKey(order))}>
        {order.fulfillmentStatus || 'Set status'}
      </button>
    </div>
    {canShowAddress ? <div className="fulfillment-address" style={{ whiteSpace: 'pre-line' }}>{formatFulfillmentAddressText(order.address)}</div> : null}
    {canAdminEditFulfillmentAddress && showFullAddress && showContactInfo ? <button type="button" className="secondary-light" onClick={() => onEditAddress(order)}>Edit address</button> : null}
    <div className="muted small">Test fulfillment. Shipping labels and customer emails are disabled.</div>
    {order.fulfillmentTrackingCode ? <div className="muted small">Tracking: {order.fulfillmentTrackingCode}</div> : null}
    {order.boxes.map((box, index) => {
      const code = fulfillmentBoxSecretCode(box, claimCodes);
      const codeUnavailable = isUsedReceiptClaimStatus(box.receiptClaimStatus);
      const open = expanded.has(box.boxId);
      return <div className="order-items" key={box.boxId}>
        <div className="figure-grid"><div className="figure-tile">
          <EthereumPreview kind="crate_receipt" displayId={box.boxId} scope={previewScope} />
          <span className="muted small">Crate #{box.boxId} · {box.dudeIds.length} artworks</span>
          {code ? <span className="muted small">{box.receiptClaimStatus === 'pending' ? 'Confirming' : codeUnavailable ? 'Claimed' : code}</span> : null}
          {code && !codeUnavailable ? <button type="button" className="secondary-light" disabled={secretCodeDownloadDisabled}
            onKeyDown={preventRepeatedActivation}
            onClick={() => void onDownloadSecretCode(order, { kind: 'box', index })}>Download code PNG</button> : null}
        </div></div>
        <button type="button" className="secondary-light" aria-expanded={open} onClick={() => setExpanded((previous) => {
          const next = new Set(previous); if (next.has(box.boxId)) next.delete(box.boxId); else next.add(box.boxId); return next;
        })}>{open ? 'Hide contents' : 'Show contents'}</button>
        {open ? <div className="figure-grid">{box.dudeIds.map((id) => <div className="figure-tile" key={id}>
          <EthereumPreview kind="artwork_receipt" displayId={id} scope={previewScope} /><span className="muted small">Artwork #{id}</span>
        </div>)}</div> : null}
      </div>;
    })}
    {order.looseDudes.length ? <div className="figure-grid">{order.looseDudes.map((id) => <div className="figure-tile" key={id}>
      <EthereumPreview kind="artwork_receipt" displayId={id} scope={previewScope} /><span className="muted small">Artwork #{id}</span>
    </div>)}</div> : null}
    {order.relics.length ? <div className="figure-grid">{order.relics.map((id) => <div className="figure-tile" key={id}>
      <EthereumPreview kind="relic_receipt" displayId={id} scope={previewScope} /><span className="muted small">Relic #{id}</span>
    </div>)}</div> : null}
  </div>;
}
