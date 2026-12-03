import { dmxFulfillmentCardImage, dmxFulfillmentCardLabel } from '../../../shared/fulfillmentProducts';

export function DmxShipmentItems({ cardIds }: { cardIds: readonly number[] }) {
  return <div className="figure-grid shipment-item-grid">
    {cardIds.map(tokenId => <div className="figure-tile shipment-item-tile" key={tokenId}>
      <img src={dmxFulfillmentCardImage(tokenId)} alt={dmxFulfillmentCardLabel(tokenId)}
        loading="lazy" className="figure-image dmx-card--listed" draggable={false} />
    </div>)}
  </div>;
}

export function DmxPendingShipment({ cardIds }: { cardIds: readonly number[] }) {
  return <div className="delivery-row">
    <div className="delivery-row__head">
      <div className="delivery-row__title">Divination Machina X</div>
      <div className="delivery-status" role="status">Processing</div>
    </div>
    <DmxShipmentItems cardIds={cardIds} />
  </div>;
}
