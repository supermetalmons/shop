import { useCallback, type ReactNode } from 'react';
import { dropAssetReference } from '../../../shared/dropLabels.ts';
import { isDmxStripeDropId } from '../../../shared/ethereum/dmxStripe';
import { getFrontendDrop, type FrontendDeploymentConfig } from '../../config/deployment';
import { joinDropAssetUrl, normalizeBoxDisplayImage, type resolveDropContent } from '../../lib/dropContent';
import { getMediaIdForFigureId } from '../../lib/figureMediaMap';
import {
  figureMetadataCacheKey,
  figureMetadataHasImage,
  type FigureMetadataRecord
} from '../../lib/figureMetadata';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import type { DeliveryOrderSummary } from '../../types';
import { FigureTileImage } from '../inventory/media';
import { getRenderedImagePreview } from '../reveal/layout';
import type { ShopRevealController } from '../reveal/useShopReveal';
import type { ShopShipments } from '../account/useShopShipments';
import { ShipmentHistoryContinuation } from './ShipmentHistoryContinuation';
import { ShopShipmentList } from './ShopShipmentList';
import { DmxShipmentItems } from './DmxShipmentItems';

type ShopShipmentsSectionProps = Pick<ShopRevealController, 'openItemViewer' | 'openImageViewer'> & {
  shipmentsSectionReady: boolean;
  deliveryOrders: DeliveryOrderSummary[];
  shipmentsRetainedError: string | null;
  shipmentHistory: ShopShipments['shipmentHistory'];
  dropById: Map<string, FrontendDeploymentConfig>;
  shipmentsEmptyStateVisibility: 'visible' | 'hidden';
  shipmentsEmptyContent: ReactNode;
  figureMetadataByKey: Record<string, FigureMetadataRecord>;
  getDropContent: (dropId?: string) => ReturnType<typeof resolveDropContent>;
  embedded?: boolean;
};
export function ShopShipmentsSection({
  openItemViewer,
  openImageViewer,
  shipmentsSectionReady,
  deliveryOrders,
  shipmentsRetainedError,
  shipmentHistory,
  dropById,
  shipmentsEmptyStateVisibility,
  shipmentsEmptyContent,
  figureMetadataByKey,
  getDropContent,
  embedded = false,
}: ShopShipmentsSectionProps) {
  const renderShipmentItems = useCallback(
    (order: DeliveryOrderSummary) => {
      if (isDmxStripeDropId(order.dropId)) return <DmxShipmentItems
        cardIds={order.items.filter(item => item.kind === 'dude').map(item => item.refId)}
        dropId={order.dropId} shipmentId={order.deliveryId} openImageViewer={openImageViewer} />;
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
            const openPreview = (element: HTMLDivElement) => {
              openItemViewer({
                id: previewId, dropId: order.dropId, name: label, image: primarySrc || fallbackSrc,
                kind: 'dude', dudeId: item.refId,
              }, { source: 'shipment', originRect: getInventoryRevealRect(element), sourceElement: element });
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
      openItemViewer,
      openImageViewer,
    ],
  );
  const content = <>
    {shipmentsSectionReady ? (
      deliveryOrders.length ? (
        <>
          {shipmentsRetainedError ? (
            <div className="muted small" role="status">
              {shipmentsRetainedError}
            </div>
          ) : null}
          <ShopShipmentList orders={deliveryOrders} renderItems={renderShipmentItems}
            titleForDrop={dropId => dropById.get(dropId)?.displayName || dropById.get(dropId)?.collectionName} />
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
  </>;
  return embedded ? content : <section className="app-section shipments-section">
    <div className="app-section__head"><div className="app-section__title">Shipments</div></div>
    {content}
  </section>;
}
