import { DMX_CARD_ASPECT_RATIO, dmxFulfillmentCardImage, dmxFulfillmentCardLabel } from '../../../shared/fulfillmentProducts';
import { getInventoryRevealRect } from '../../lib/inventoryMediaRect';
import type { ShopRevealController } from '../reveal/useShopReveal';

type Props = {
  cardIds: readonly number[];
  dropId: string;
  shipmentId: string | number;
  openImageViewer?: ShopRevealController['openImageViewer'];
};

export function DmxShipmentItems({ cardIds, dropId, shipmentId, openImageViewer }: Props) {
  const viewCard = (tokenId: number, element: HTMLDivElement) => openImageViewer?.({
    id: `shipment:${dropId}:${shipmentId}:dude:${tokenId}`,
    dropId,
    name: dmxFulfillmentCardLabel(tokenId),
    image: dmxFulfillmentCardImage(tokenId),
  }, getInventoryRevealRect(element), {
    aspectRatio: DMX_CARD_ASPECT_RATIO,
    size: 'shipment-figure',
    unavailableMessage: 'Card image unavailable',
    sourceElement: element,
  });
  return <div className="figure-grid shipment-item-grid">
    {cardIds.map(tokenId => <div key={tokenId}
      className={`figure-tile shipment-item-tile${openImageViewer ? ' shipment-item-tile--interactive' : ''}`}
      role={openImageViewer ? 'button' : undefined} tabIndex={openImageViewer ? 0 : undefined}
      aria-label={openImageViewer ? `View ${dmxFulfillmentCardLabel(tokenId)}` : undefined}
      draggable={false} onDragStart={event => event.preventDefault()}
      onClick={event => viewCard(tokenId, event.currentTarget)}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        viewCard(tokenId, event.currentTarget);
      }}>
      <img src={dmxFulfillmentCardImage(tokenId)} alt={dmxFulfillmentCardLabel(tokenId)}
        loading="lazy" className="figure-image dmx-card--listed" draggable={false} />
    </div>)}
  </div>;
}

export function DmxPendingShipment(props: Props) {
  return <div className="delivery-row">
    <div className="delivery-row__head">
      <div className="delivery-row__title">Divination Machina X</div>
      <div className="delivery-status" role="status">Processing</div>
    </div>
    <DmxShipmentItems {...props} />
  </div>;
}
