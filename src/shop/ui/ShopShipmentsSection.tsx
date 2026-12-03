import type { ReactNode } from 'react';
import {
  useCallback
} from 'react';
import {
  normalizeOptionalFulfillmentTrackingCode,
  resolveFulfillmentTrackingHref
} from '../../../shared/fulfillmentTracking.ts';
import {
  getFrontendDrop,
  isDropFamily,
  type FrontendDeploymentConfig
} from '../../config/deployment';
import { clearCardModelUrl } from '../../lib/clearCardModels';
import {
  joinDropAssetUrl,
  normalizeBoxDisplayImage,
  resolveDropContent
} from '../../lib/dropContent';
import {
  dropAssetReference
} from '../../../shared/dropLabels.ts';
import { getMediaIdForFigureId } from '../../lib/figureMediaMap';
import {
  figureMetadataCacheKey,
  figureMetadataHasImage,
  type FigureMetadataRecord
} from '../../lib/figureMetadata';
import {
  getInteractiveCardPackCardByFigureId
} from '../../lib/interactiveCardPackReveal';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import {
  DeliveryOrderSummary
} from '../../types';
import { displayOrderStatus, formatOrderDate, shouldShowDeliveryTrackingCode } from '../account/display';
import { FigureTileImage } from '../inventory/media';
import { getRenderedImagePreview } from '../reveal/layout';
import type { ShopRevealController } from '../reveal/useShopReveal';
import type { ShopShipments } from '../account/useShopShipments';
import { ShipmentHistoryContinuation } from './ShipmentHistoryContinuation';
import { isDmxStripeDropId } from '../../../shared/ethereum/dmxStripe';
import { dmxFulfillmentCardImage, dmxFulfillmentCardLabel, fulfillmentProductForDrop } from '../../../shared/fulfillmentProducts';

type ShopShipmentsSectionProps = Pick<ShopRevealController,
  'openClearCardModelViewer'
  | 'openImageViewer'
  | 'openInteractiveCardViewer'
  | 'usesClearCard3dRevealForDropId'
  | 'usesInteractiveCardPackRevealForDropId'
> & {
  shipmentsSectionReady: boolean;
  deliveryOrders: DeliveryOrderSummary[];
  shipmentsRetainedError: string | null;
  shipmentHistory: ShopShipments['shipmentHistory'];
  dropById: Map<string, FrontendDeploymentConfig>;
  shipmentsEmptyStateVisibility: 'visible' | 'hidden';
  shipmentsEmptyContent: ReactNode;
  figureMetadataByKey: Record<string, FigureMetadataRecord>;
  getDropContent: (dropId?: string) => ReturnType<typeof resolveDropContent>;
};
export function ShopShipmentsSection({
  openClearCardModelViewer,
  openImageViewer,
  openInteractiveCardViewer,
  usesClearCard3dRevealForDropId,
  usesInteractiveCardPackRevealForDropId,
  shipmentsSectionReady,
  deliveryOrders,
  shipmentsRetainedError,
  shipmentHistory,
  dropById,
  shipmentsEmptyStateVisibility,
  shipmentsEmptyContent,
  figureMetadataByKey,
  getDropContent,
}: ShopShipmentsSectionProps) {
  const renderShipmentItems = useCallback(
    (order: DeliveryOrderSummary) => {
      if (isDmxStripeDropId(order.dropId)) return <div className="figure-grid shipment-item-grid">
        {order.items.filter(item => item.kind === 'dude').map(item => <div
          className="figure-tile shipment-item-tile" key={`${order.dropId}:${order.deliveryId}:${item.refId}`}>
          <img src={dmxFulfillmentCardImage(item.refId)} alt={dmxFulfillmentCardLabel(item.refId)}
            loading="lazy" className="figure-image dmx-card--listed" draggable={false} />
          <span className="muted small">{dmxFulfillmentCardLabel(item.refId)}</span>
        </div>)}
      </div>;
      const dropConfig = getFrontendDrop(order.dropId);
      const dropContent = getDropContent(order.dropId);
      const figureMediaBase = dropContent.figures.fulfillmentMediaBaseUrl;
      const useMediaFolderPreview = dropContent.figures.fulfillmentPreviewMode === 'media_map_folder';
      return (
        <div className="figure-grid shipment-item-grid">
          {order.items.map((item, index) => {
            const previewId = `shipment:${order.dropId}:${order.deliveryId}:${item.kind}:${item.refId}:${index}`;
            if (item.kind === 'relic') return <div key={previewId} className="figure-tile shipment-item-tile">
              <span className="muted small">Relic #{item.refId}</span>
            </div>;
            const label = dropAssetReference(dropConfig, item.kind === 'box' ? 'box' : 'figure', item.refId);
            if (item.kind === 'box') {
              const boxImage = normalizeBoxDisplayImage({ dropId: order.dropId, boxId: item.refId });
              const openPreview = (element: HTMLDivElement) => {
                const originRect = getInventoryRevealRect(element);
                const previewImage = getRenderedImagePreview(element, boxImage);
                openImageViewer(
                  { id: previewId, dropId: order.dropId, name: label, image: previewImage.src },
                  originRect,
                  {
                    aspectRatio: previewImage.aspectRatio,
                    size: 'shipment',
                    unavailableMessage: 'Shipment image unavailable',
                    sourceElement: element,
                  },
                );
              };
              return (
                <div
                  key={previewId}
                  className="figure-tile shipment-item-tile shipment-item-tile--interactive"
                  role="button"
                  tabIndex={0}
                  aria-label={`View ${label}`}
                  draggable={false}
                  onDragStart={(evt) => evt.preventDefault()}
                  onClick={(evt) => openPreview(evt.currentTarget)}
                  onKeyDown={(evt) => {
                    if (evt.key !== 'Enter' && evt.key !== ' ') return;
                    evt.preventDefault();
                    openPreview(evt.currentTarget);
                  }}
                >
                  {boxImage ? (
                    <img
                      src={boxImage}
                      alt={label}
                      loading="lazy"
                      className="figure-image"
                      draggable={false}
                      onDragStart={(evt) => evt.preventDefault()}
                    />
                  ) : (
                    <div className="figure-image figure-image--placeholder" aria-hidden="true" />
                  )}
                </div>
              );
            }

            const cacheKey = figureMetadataCacheKey(order.dropId, item.refId);
            const metadata = figureMetadataByKey[cacheKey];
            const fallbackSrc = figureMetadataHasImage(metadata) ? metadata.image : undefined;
            const mediaId = useMediaFolderPreview
              ? getMediaIdForFigureId(item.refId, dropConfig?.figureMedia)
              : undefined;
            const primarySrc = mediaId ? joinDropAssetUrl(figureMediaBase, `${mediaId}.webp`) : undefined;
            const canViewInteractiveCard =
              (usesInteractiveCardPackRevealForDropId(order.dropId) || isDropFamily(order.dropId, 'mi_note_cards')) &&
              Boolean(getInteractiveCardPackCardByFigureId(order.dropId, item.refId));
            const canViewClearCardModel =
              usesClearCard3dRevealForDropId(order.dropId) &&
              Boolean(clearCardModelUrl(item.refId));
            const previewImage = primarySrc || fallbackSrc;
            const openPreview = (element: HTMLDivElement) => {
              const originRect = getInventoryRevealRect(element);
              const renderedPreviewImage = getRenderedImagePreview(element, previewImage);
              if (canViewClearCardModel) {
                openClearCardModelViewer({
                  overlayId: previewId,
                  dropId: order.dropId,
                  name: label,
                  image: renderedPreviewImage.src,
                  figureId: item.refId,
                  viewerMode: 'clear-card',
                  originRect,
                  sourceElement: element,
                });
                return;
              }
              if (canViewInteractiveCard) {
                openInteractiveCardViewer({
                  overlayId: previewId,
                  dropId: order.dropId,
                  name: label,
                  image: renderedPreviewImage.src,
                  figureId: item.refId,
                  originRect,
                  sourceElement: element,
                });
                return;
              }
              openImageViewer(
                { id: previewId, dropId: order.dropId, name: label, image: renderedPreviewImage.src },
                originRect,
                {
                  aspectRatio: renderedPreviewImage.aspectRatio,
                  size: 'shipment-figure',
                  unavailableMessage: 'Shipment image unavailable',
                  sourceElement: element,
                },
              );
            };

            return (
              <div
                key={previewId}
                className="figure-tile shipment-item-tile shipment-item-tile--interactive"
                role="button"
                tabIndex={0}
                aria-label={`View ${label}`}
                draggable={false}
                onDragStart={(evt) => evt.preventDefault()}
                onClick={(evt) => openPreview(evt.currentTarget)}
                onKeyDown={(evt) => {
                  if (evt.key !== 'Enter' && evt.key !== ' ') return;
                  evt.preventDefault();
                  openPreview(evt.currentTarget);
                }}
              >
                <FigureTileImage
                  dropId={order.dropId}
                  figureId={item.refId}
                  primarySrc={primarySrc}
                  fallbackSrc={fallbackSrc}
                  alt={label}
                />
              </div>
            );
          })}
        </div>
      );
    },
    [
      figureMetadataByKey,
      getDropContent,
      openClearCardModelViewer,
      openImageViewer,
      openInteractiveCardViewer,
      usesClearCard3dRevealForDropId,
      usesInteractiveCardPackRevealForDropId,
    ],
  );
  return (<section className="app-section shipments-section">
    <div className="app-section__head">
      <div className="app-section__title">Shipments</div>
    </div>
    {shipmentsSectionReady ? (
      deliveryOrders.length ? (
        <>
          {shipmentsRetainedError ? (
            <div className="muted small" role="status">
              {shipmentsRetainedError}
            </div>
          ) : null}
          <div className="delivery-list">
            {deliveryOrders.map((order) => {
              const trackingCode = shouldShowDeliveryTrackingCode(order)
                ? normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode)
                : '';
              const trackingHref = resolveFulfillmentTrackingHref(trackingCode);
              return (
                <div key={`${order.dropId}:${order.deliveryId}`} className="delivery-row">
                  <div className="delivery-row__head">
                    <div>
                      <div className="delivery-row__title">
                        {dropById.get(order.dropId)?.displayName || dropById.get(order.dropId)?.collectionName ||
                          fulfillmentProductForDrop(order.dropId)?.displayName || order.dropId}
                      </div>
                      <div className="muted small">{formatOrderDate(order)}</div>
                    </div>
                    <div className="delivery-status">
                      <div>{displayOrderStatus(order)}</div>
                      {trackingCode ? (
                        trackingHref ? (
                          <a className="tracking-link small" href={trackingHref} target="_blank" rel="noopener noreferrer">
                            Tracking
                          </a>
                        ) : (
                          <div className="tracking-code-readout mono small">{trackingCode}</div>
                        )
                      ) : null}
                    </div>
                  </div>
                  {order.items.length ? (
                    renderShipmentItems(order)
                  ) : (
                    <div className="muted small">Items unavailable.</div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div
          className={`muted small${shipmentsEmptyStateVisibility === 'hidden' ? ' empty-state--hidden' : ''}`}
          aria-hidden={shipmentsEmptyStateVisibility === 'hidden'}
        >
          {shipmentHistory.hasMore ? 'Loading shipments…' : shipmentsEmptyContent}
        </div>
      )
    ) : (
      <div className="muted small empty-state--hidden" aria-hidden="true">
        {shipmentsEmptyContent}
      </div>
    )}
    {shipmentsSectionReady ? <ShipmentHistoryContinuation {...shipmentHistory} /> : null}
  </section>);
}
